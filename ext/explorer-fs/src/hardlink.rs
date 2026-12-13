use std::borrow::Cow;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::types::{HardlinkFailure, HardlinkJobProgress, HardlinkTaskItem, TransferJobState};

const HASH_BUF_SIZE: usize = 256 * 1024;
const CANCEL_CHECK_EVERY_BYTES: u64 = 4 * 1024 * 1024;
const NTFS_SAFE_MAX_LINKS: u32 = 1020;

struct HardlinkSnapshot {
    state: TransferJobState,
    current_name: String,
    succeeded_targets: Vec<String>,
    failures: Vec<HardlinkFailure>,
    error: Option<String>,
}

struct HardlinkJob {
    id: u32,
    cancel: Arc<AtomicBool>,
    total_items: AtomicU32,
    processed_items: AtomicU32,
    linked_count: AtomicU32,
    skipped_already_linked: AtomicU32,
    reclaimed_bytes: AtomicU64,
    snapshot: Mutex<HardlinkSnapshot>,
}

static NEXT_HARDLINK_JOB_ID: AtomicU32 = AtomicU32::new(1);
static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);
static HARDLINK_JOBS: OnceLock<Mutex<HashMap<u32, Arc<HardlinkJob>>>> = OnceLock::new();

fn hardlink_jobs_map() -> &'static Mutex<HashMap<u32, Arc<HardlinkJob>>> {
    HARDLINK_JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(windows)]
fn to_fs_path(path: &Path) -> Cow<'_, Path> {
    let raw = path.to_string_lossy();
    if raw.len() < 240 || raw.starts_with(r"\\?\") || raw.starts_with(r"\\.\") {
        return Cow::Borrowed(path);
    }
    let normalized = raw.replace('/', "\\");
    if let Some(unc_rest) = normalized.strip_prefix(r"\\") {
        Cow::Owned(PathBuf::from(format!(r"\\?\UNC\{unc_rest}")))
    } else if normalized.as_bytes().get(1) == Some(&b':') {
        Cow::Owned(PathBuf::from(format!(r"\\?\{normalized}")))
    } else {
        Cow::Borrowed(path)
    }
}

#[cfg(not(windows))]
fn to_fs_path(path: &Path) -> Cow<'_, Path> {
    Cow::Borrowed(path)
}

fn normalize_path_key(path: &str) -> String {
    #[cfg(windows)]
    {
        let mut s = path.trim().replace('/', "\\").to_lowercase();
        while s.len() > 3 && s.ends_with('\\') {
            s.pop();
        }
        s
    }
    #[cfg(not(windows))]
    {
        let mut s = path.trim().to_owned();
        while s.len() > 1 && s.ends_with('/') {
            s.pop();
        }
        s
    }
}

fn is_protected_system_path(norm: &str) -> bool {
    #[cfg(windows)]
    {
        let patterns = [
            r"\windows\",
            r"\program files\",
            r"\program files (x86)\",
            r"\programdata\",
            r"\$recycle.bin\",
            r"\system volume information\",
            r"\recovery\",
            r"\boot\",
        ];
        patterns.iter().any(|p| norm.contains(p))
            || norm.ends_with(r"\windows")
            || norm.ends_with(r"\program files")
            || norm.ends_with(r"\program files (x86)")
            || norm.ends_with(r"\programdata")
    }
    #[cfg(not(windows))]
    {
        let lower = norm.to_ascii_lowercase();
        lower.starts_with("/system/")
            || lower.starts_with("/usr/")
            || lower.starts_with("/bin/")
            || lower.starts_with("/sbin/")
            || lower.starts_with("/etc/")
            || lower.starts_with("/proc/")
            || lower.starts_with("/sys/")
    }
}

fn is_vcs_internal_path(norm: &str) -> bool {
    #[cfg(windows)]
    {
        norm.contains(r"\.git\") || norm.contains(r"\.hg\") || norm.contains(r"\.svn\")
    }
    #[cfg(not(windows))]
    {
        norm.contains("/.git/") || norm.contains("/.hg/") || norm.contains("/.svn/")
    }
}

fn is_under_cloud_root(norm: &str, cloud_roots: &[String]) -> bool {
    for root in cloud_roots {
        if root.is_empty() {
            continue;
        }
        if norm == root {
            return true;
        }
        #[cfg(windows)]
        {
            if norm.starts_with(root) && norm.as_bytes().get(root.len()) == Some(&b'\\') {
                return true;
            }
        }
        #[cfg(not(windows))]
        {
            if norm.starts_with(root) && norm.as_bytes().get(root.len()) == Some(&b'/') {
                return true;
            }
        }
    }
    false
}

fn validate_path_policy(raw_path: &str, cloud_roots: &[String]) -> Result<(), String> {
    let norm = normalize_path_key(raw_path);
    if norm.is_empty() {
        return Err("File path is empty.".to_owned());
    }
    if is_protected_system_path(&norm) {
        return Err("Hardlinking inside protected operating system paths is blocked.".to_owned());
    }
    if is_vcs_internal_path(&norm) {
        return Err("Hardlinking inside VCS repository internals (.git/.hg/.svn) is blocked.".to_owned());
    }
    if is_under_cloud_root(&norm, cloud_roots) {
        return Err("Hardlinking inside cloud sync folders is blocked to protect sync state.".to_owned());
    }
    Ok(())
}

#[derive(Clone, Copy, Debug)]
struct FileIdentity {
    logical_size: u64,
    volume_serial: u32,
    file_index: u64,
    link_count: u32,
    supports_hardlinks: bool,
}

#[cfg(windows)]
fn inspect_identity(path: &Path) -> Result<FileIdentity, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, GetFileInformationByHandle,
        GetVolumeInformationByHandleW, OPEN_EXISTING,
    };
    use windows::core::PCWSTR;

    const FILE_ATTRIBUTE_SYSTEM: u32 = 0x0004;
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0010;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    const FILE_ATTRIBUTE_OFFLINE: u32 = 0x1000;
    const FILE_ATTRIBUTE_ENCRYPTED: u32 = 0x4000;
    const FILE_ATTRIBUTE_RECALL_ON_OPEN: u32 = 0x0004_0000;
    const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
    const FILE_SUPPORTS_HARD_LINKS: u32 = 0x0040_0000;

    let fs_path = to_fs_path(path);
    let wide: Vec<u16> = fs_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let handle = unsafe {
        CreateFileW(
            PCWSTR(wide.as_ptr()),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
            None,
        )
    }
    .map_err(|e| format!("Could not open “{}”: {e}", path.display()))?;

    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let info_res = unsafe { GetFileInformationByHandle(handle, &mut info) };
    if let Err(e) = info_res {
        let _ = unsafe { CloseHandle(handle) };
        return Err(format!("Could not inspect “{}”: {e}", path.display()));
    }

    let attrs = info.dwFileAttributes;
    if (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 {
        let _ = unsafe { CloseHandle(handle) };
        return Err("Cannot hardlink a directory.".to_owned());
    }
    if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        let _ = unsafe { CloseHandle(handle) };
        return Err("Cannot hardlink a symlink, junction, or reparse point.".to_owned());
    }
    if (attrs
        & (FILE_ATTRIBUTE_OFFLINE
            | FILE_ATTRIBUTE_RECALL_ON_OPEN
            | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS))
        != 0
    {
        let _ = unsafe { CloseHandle(handle) };
        return Err("Cannot hardlink an offline cloud placeholder file.".to_owned());
    }
    if (attrs & (FILE_ATTRIBUTE_ENCRYPTED | FILE_ATTRIBUTE_SYSTEM)) != 0 {
        let _ = unsafe { CloseHandle(handle) };
        return Err("Cannot hardlink encrypted (EFS) or system files.".to_owned());
    }

    let mut fs_flags: u32 = 0;
    let mut fs_name_buf = [0u16; 32];
    let supports_hardlinks = if unsafe {
        GetVolumeInformationByHandleW(
            handle,
            None,
            None,
            None,
            Some(&mut fs_flags),
            Some(&mut fs_name_buf),
        )
    }
    .is_ok()
    {
        if (fs_flags & FILE_SUPPORTS_HARD_LINKS) != 0 {
            true
        } else {
            let end = fs_name_buf
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(fs_name_buf.len());
            let fs_name = String::from_utf16_lossy(&fs_name_buf[..end]);
            fs_name.eq_ignore_ascii_case("NTFS")
        }
    } else {
        false
    };

    let _ = unsafe { CloseHandle(handle) };

    Ok(FileIdentity {
        logical_size: (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow),
        volume_serial: info.dwVolumeSerialNumber,
        file_index: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        link_count: info.nNumberOfLinks.max(1),
        supports_hardlinks,
    })
}

#[cfg(all(unix, not(windows)))]
fn inspect_identity(path: &Path) -> Result<FileIdentity, String> {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::symlink_metadata(path)
        .map_err(|e| format!("Could not inspect “{}”: {e}", path.display()))?;
    if meta.file_type().is_symlink() {
        return Err("Cannot hardlink a symbolic link.".to_owned());
    }
    if meta.is_dir() {
        return Err("Cannot hardlink a directory.".to_owned());
    }
    Ok(FileIdentity {
        logical_size: meta.len(),
        volume_serial: meta.dev() as u32,
        file_index: meta.ino(),
        link_count: meta.nlink().max(1) as u32,
        supports_hardlinks: true,
    })
}

#[cfg(not(any(windows, unix)))]
fn inspect_identity(path: &Path) -> Result<FileIdentity, String> {
    let _ = path;
    Err("Hardlink deduplication is not supported on this platform.".to_owned())
}

/// Checks if a Windows file carries custom Alternate Data Streams beyond `::$DATA` and `Zone.Identifier`.
#[cfg(windows)]
fn has_custom_alternate_streams(path: &Path) -> bool {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Storage::FileSystem::{
        FindClose, FindFirstStreamW, FindNextStreamW, FindStreamInfoStandard,
        WIN32_FIND_STREAM_DATA,
    };
    use windows::core::PCWSTR;

    let fs_path = to_fs_path(path);
    let wide: Vec<u16> = fs_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let mut data = WIN32_FIND_STREAM_DATA::default();
    let Ok(handle) = (unsafe {
        FindFirstStreamW(
            PCWSTR(wide.as_ptr()),
            FindStreamInfoStandard,
            (&mut data as *mut WIN32_FIND_STREAM_DATA).cast::<c_void>(),
            0,
        )
    }) else {
        return false;
    };

    let mut found_custom = false;
    loop {
        let len = data
            .cStreamName
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(data.cStreamName.len());
        let stream_name = String::from_utf16_lossy(&data.cStreamName[..len]);
        let lower = stream_name.to_ascii_lowercase();
        if !lower.is_empty() && lower != "::$data" && lower != ":zone.identifier:$data" {
            found_custom = true;
            break;
        }
        data = WIN32_FIND_STREAM_DATA::default();
        if unsafe {
            FindNextStreamW(
                handle,
                (&mut data as *mut WIN32_FIND_STREAM_DATA).cast::<c_void>(),
            )
        }
        .is_err()
        {
            break;
        }
    }
    let _ = unsafe { FindClose(handle) };
    found_custom
}

#[cfg(not(windows))]
fn has_custom_alternate_streams(_path: &Path) -> bool {
    false
}

fn compute_blake3_hex(
    path: &Path,
    expected_size: u64,
    cancel: &AtomicBool,
) -> Result<String, String> {
    let fs_path = to_fs_path(path);
    let mut file = File::open(fs_path.as_ref())
        .map_err(|e| format!("Could not read “{}”: {e}", path.display()))?;
    let mut hasher = blake3::Hasher::new();
    let mut buf = vec![0u8; HASH_BUF_SIZE];
    let mut total = 0u64;
    let mut since_check = 0u64;

    loop {
        if since_check >= CANCEL_CHECK_EVERY_BYTES {
            since_check = 0;
            if cancel.load(Ordering::Relaxed) {
                return Err("CANCELLED".to_owned());
            }
        }
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("Failed reading “{}”: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total = total.saturating_add(n as u64);
        since_check = since_check.saturating_add(n as u64);
    }

    if total != expected_size {
        return Err("File size changed since scan (TOCTOU check failed).".to_owned());
    }
    Ok(hasher.finalize().to_hex().to_string())
}

fn unique_sibling_temp(dir: &Path, prefix: &str) -> PathBuf {
    let pid = std::process::id();
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    loop {
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let candidate = dir.join(format!("{prefix}_{pid}_{stamp}_{seq}"));
        if !to_fs_path(&candidate).exists() {
            return candidate;
        }
    }
}

fn set_readonly(fs_path: &Path, readonly: bool) {
    if let Ok(meta) = fs::symlink_metadata(fs_path) {
        let mut perms = meta.permissions();
        if perms.readonly() != readonly {
            perms.set_readonly(readonly);
            let _ = fs::set_permissions(fs_path, perms);
        }
    }
}

enum SingleReplaceOutcome {
    Linked(u64),
    LinkedBackupLeftover(PathBuf),
    AlreadyLinked,
}

fn remove_backup_with_retry(backup_fs: &Path) -> Result<(), std::io::Error> {
    const BACKOFF_MS: [u64; 5] = [20, 40, 80, 120, 200];
    set_readonly(backup_fs, false);
    let mut last_err = None;
    for (attempt, delay_ms) in std::iter::once(&0u64).chain(BACKOFF_MS.iter()).enumerate() {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(*delay_ms));
            set_readonly(backup_fs, false);
        }
        match fs::remove_file(backup_fs) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => last_err = Some(e),
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("could not delete temporary backup")))
}

fn replace_one_with_hardlink(
    item: &HardlinkTaskItem,
    cloud_roots: &[String],
    cancel: &AtomicBool,
) -> Result<SingleReplaceOutcome, String> {
    if cancel.load(Ordering::Relaxed) {
        return Err("CANCELLED".to_owned());
    }

    let master_norm = normalize_path_key(&item.master_path);
    let target_norm = normalize_path_key(&item.target_path);
    if master_norm == target_norm {
        return Err("Cannot hardlink a file to itself.".to_owned());
    }
    validate_path_policy(&item.master_path, cloud_roots)?;
    validate_path_policy(&item.target_path, cloud_roots)?;

    let master_path = Path::new(&item.master_path);
    let target_path = Path::new(&item.target_path);
    let target_parent = target_path
        .parent()
        .ok_or_else(|| "Target file has no parent directory.".to_owned())?;

    let expected_size = if item.expected_size.is_finite() && item.expected_size > 0.0 {
        item.expected_size as u64
    } else {
        return Err("Expected file size must be greater than zero.".to_owned());
    };
    let expected_hash = item.expected_hash.trim().to_ascii_lowercase();
    if expected_hash.len() != 64 {
        return Err("Invalid expected BLAKE3 content hash.".to_owned());
    }

    // 1. Inspect OS physical identity & volume hardlink capabilities.
    let master_id = inspect_identity(master_path)?;
    let target_id = inspect_identity(target_path)?;

    if !master_id.supports_hardlinks || !target_id.supports_hardlinks {
        return Err("Volume does not support NTFS hardlinks.".to_owned());
    }
    if master_id.volume_serial != target_id.volume_serial {
        return Err("Files are on different volumes; NTFS hardlinks require the same volume.".to_owned());
    }
    if master_id.file_index != 0 && master_id.file_index == target_id.file_index {
        return Ok(SingleReplaceOutcome::AlreadyLinked);
    }
    if master_id.link_count >= NTFS_SAFE_MAX_LINKS {
        return Err("Master file has reached the safe NTFS hardlink limit.".to_owned());
    }
    if master_id.logical_size != expected_size || target_id.logical_size != expected_size {
        return Err("File size changed since scan (TOCTOU check failed).".to_owned());
    }
    if has_custom_alternate_streams(target_path) {
        return Err(
            "Target file contains custom NTFS Alternate Data Streams; skipped to preserve metadata."
                .to_owned(),
        );
    }

    // 2. TOCTOU full-content BLAKE3 verification on both master and target before touching disk.
    let master_hash = compute_blake3_hex(master_path, expected_size, cancel)?;
    if master_hash != expected_hash {
        return Err("Master file content changed since scan (TOCTOU check failed).".to_owned());
    }
    let target_hash = compute_blake3_hex(target_path, expected_size, cancel)?;
    if target_hash != expected_hash {
        return Err("Target file content changed since scan (TOCTOU check failed).".to_owned());
    }

    if cancel.load(Ordering::Relaxed) {
        return Err("CANCELLED".to_owned());
    }

    // 3. Crash-safe 4-step swap: create temp hardlink FIRST, rename target -> backup,
    //    rename temp hardlink -> target, verify shared inode, then remove backup.
    let master_fs = to_fs_path(master_path);
    let target_fs = to_fs_path(target_path);
    let tmp_link = unique_sibling_temp(target_parent, ".velofiles_hl_new");
    let backup = unique_sibling_temp(target_parent, ".velofiles_hl_bak");
    let tmp_link_fs = to_fs_path(&tmp_link);
    let backup_fs = to_fs_path(&backup);

    // Step A: Pre-create temp hardlink (proves permissions, same NTFS volume, link limit & AV OK).
    fs::hard_link(master_fs.as_ref(), tmp_link_fs.as_ref()).map_err(|e| {
        format!(
            "Could not create hardlink in “{}”: {e}",
            target_parent.display()
        )
    })?;

    // Step B: Move original target to sibling backup (fails safely if locked by another process).
    let was_readonly = fs::symlink_metadata(target_fs.as_ref())
        .map(|m| m.permissions().readonly())
        .unwrap_or(false);
    if was_readonly {
        set_readonly(target_fs.as_ref(), false);
    }

    if let Err(e) = fs::rename(target_fs.as_ref(), backup_fs.as_ref()) {
        let _ = fs::remove_file(tmp_link_fs.as_ref());
        if was_readonly {
            set_readonly(target_fs.as_ref(), true);
        }
        return Err(format!(
            "Could not swap “{}” (file may be in use): {e}",
            target_path.display()
        ));
    }

    // Step C: Move pre-created hardlink into target's exact path; rollback on any error.
    if let Err(e) = fs::rename(tmp_link_fs.as_ref(), target_fs.as_ref()) {
        let _ = fs::rename(backup_fs.as_ref(), target_fs.as_ref());
        let _ = fs::remove_file(tmp_link_fs.as_ref());
        if was_readonly {
            set_readonly(target_fs.as_ref(), true);
        }
        return Err(format!(
            "Could not commit hardlink for “{}”: {e}",
            target_path.display()
        ));
    }

    // Step D: Verify target now shares master's physical inode before deleting backup.
    let verified_linked = inspect_identity(target_path)
        .map(|new_id| {
            new_id.volume_serial == master_id.volume_serial
                && new_id.file_index == master_id.file_index
        })
        .unwrap_or(false);

    if !verified_linked {
        let _ = fs::remove_file(target_fs.as_ref());
        let _ = fs::rename(backup_fs.as_ref(), target_fs.as_ref());
        if was_readonly {
            set_readonly(target_fs.as_ref(), true);
        }
        return Err("Post-swap hardlink verification failed; rolled back original file.".to_owned());
    }

    // Remove temporary backup now that target is verified linked to master.
    // Retry briefly in case antivirus/Windows Defender transiently scans the newly renamed backup.
    if remove_backup_with_retry(backup_fs.as_ref()).is_err() {
        return Ok(SingleReplaceOutcome::LinkedBackupLeftover(backup));
    }

    Ok(SingleReplaceOutcome::Linked(expected_size))
}

fn display_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_owned())
}

fn run_hardlink_job(
    job: Arc<HardlinkJob>,
    items: Vec<HardlinkTaskItem>,
    cloud_roots: Vec<String>,
) {
    let cloud_roots_norm: Vec<String> = cloud_roots
        .iter()
        .map(|r| normalize_path_key(r))
        .filter(|r| !r.is_empty())
        .collect();

    for item in items {
        if job.cancel.load(Ordering::Relaxed) {
            if let Ok(mut snap) = job.snapshot.lock() {
                snap.state = TransferJobState::Cancelled;
                snap.current_name.clear();
            }
            return;
        }

        if let Ok(mut snap) = job.snapshot.lock() {
            snap.current_name = display_name(&item.target_path);
        }

        match replace_one_with_hardlink(&item, &cloud_roots_norm, &job.cancel) {
            Ok(SingleReplaceOutcome::Linked(bytes)) => {
                job.linked_count.fetch_add(1, Ordering::Relaxed);
                job.reclaimed_bytes.fetch_add(bytes, Ordering::Relaxed);
                if let Ok(mut snap) = job.snapshot.lock() {
                    snap.succeeded_targets.push(item.target_path);
                }
            }
            Ok(SingleReplaceOutcome::LinkedBackupLeftover(backup_path)) => {
                job.linked_count.fetch_add(1, Ordering::Relaxed);
                if let Ok(mut snap) = job.snapshot.lock() {
                    snap.succeeded_targets.push(item.target_path.clone());
                    snap.failures.push(HardlinkFailure {
                        target_path: item.target_path,
                        reason: format!(
                            "Hardlinked successfully, but temporary backup “{}” is still locked; delete it manually to reclaim space.",
                            backup_path.display()
                        ),
                    });
                }
            }
            Ok(SingleReplaceOutcome::AlreadyLinked) => {
                job.skipped_already_linked.fetch_add(1, Ordering::Relaxed);
                if let Ok(mut snap) = job.snapshot.lock() {
                    snap.succeeded_targets.push(item.target_path);
                }
            }
            Err(reason) if reason == "CANCELLED" => {
                if let Ok(mut snap) = job.snapshot.lock() {
                    snap.state = TransferJobState::Cancelled;
                    snap.current_name.clear();
                }
                return;
            }
            Err(reason) => {
                if let Ok(mut snap) = job.snapshot.lock() {
                    snap.failures.push(HardlinkFailure {
                        target_path: item.target_path,
                        reason,
                    });
                }
            }
        }
        job.processed_items.fetch_add(1, Ordering::Relaxed);
    }

    if let Ok(mut snap) = job.snapshot.lock() {
        snap.state = TransferJobState::Done;
        snap.current_name.clear();
    }
}

pub fn start_hardlink_dedupe_job(items: Vec<HardlinkTaskItem>, cloud_roots: Vec<String>) -> u32 {
    let id = NEXT_HARDLINK_JOB_ID.fetch_add(1, Ordering::AcqRel);
    let total = u32::try_from(items.len()).unwrap_or(u32::MAX);
    let initial_name = items
        .first()
        .map(|i| display_name(&i.target_path))
        .unwrap_or_default();

    let job = Arc::new(HardlinkJob {
        id,
        cancel: Arc::new(AtomicBool::new(false)),
        total_items: AtomicU32::new(total),
        processed_items: AtomicU32::new(0),
        linked_count: AtomicU32::new(0),
        skipped_already_linked: AtomicU32::new(0),
        reclaimed_bytes: AtomicU64::new(0),
        snapshot: Mutex::new(HardlinkSnapshot {
            state: TransferJobState::Running,
            current_name: initial_name,
            succeeded_targets: Vec::new(),
            failures: Vec::new(),
            error: None,
        }),
    });

    if let Ok(mut map) = hardlink_jobs_map().lock() {
        map.insert(id, Arc::clone(&job));
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        std::thread::spawn(move || run_hardlink_job(job, items, cloud_roots));
    }
    #[cfg(target_arch = "wasm32")]
    {
        run_hardlink_job(job, items, cloud_roots);
    }

    id
}

pub fn poll_hardlink_dedupe_job(job_id: u32) -> Option<HardlinkJobProgress> {
    let job = hardlink_jobs_map().lock().ok()?.get(&job_id).cloned()?;
    let snap = job.snapshot.lock().ok()?;
    Some(HardlinkJobProgress {
        job_id: job.id,
        state: snap.state,
        total_items: job.total_items.load(Ordering::Relaxed),
        processed_items: job.processed_items.load(Ordering::Relaxed),
        linked_count: job.linked_count.load(Ordering::Relaxed),
        skipped_already_linked: job.skipped_already_linked.load(Ordering::Relaxed),
        reclaimed_bytes: job.reclaimed_bytes.load(Ordering::Relaxed) as f64,
        current_name: snap.current_name.clone(),
        succeeded_targets: snap.succeeded_targets.clone(),
        failures: snap.failures.clone(),
        error: snap.error.clone(),
    })
}

pub fn cancel_hardlink_dedupe_job(job_id: u32) {
    if let Ok(map) = hardlink_jobs_map().lock()
        && let Some(job) = map.get(&job_id)
    {
        job.cancel.store(true, Ordering::Release);
    }
}

pub fn release_hardlink_dedupe_job(job_id: u32) {
    if let Ok(mut map) = hardlink_jobs_map().lock()
        && let Some(job) = map.remove(&job_id)
    {
        job.cancel.store(true, Ordering::Release);
    }
}

#[cfg(test)]
pub(crate) fn file_identity_for_test(path: &Path) -> Option<(u32, u64, u32)> {
    inspect_identity(path)
        .ok()
        .map(|id| (id.volume_serial, id.file_index, id.link_count))
}
