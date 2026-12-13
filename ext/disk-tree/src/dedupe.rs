use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::Instant;

use crate::scanner;
use crate::tree::{DiskArena, NODE_FLAG_CLOUD_PLACEHOLDER, NODE_FLAG_COMPRESSED_OR_SPARSE};
use crate::types::{
    DedupeFileItem, DedupeProgress, DedupeResult, DuplicateGroup, LinkedPathPair,
};

const PARTIAL_HASH_CHUNK: usize = 4 * 1024;
const PARTIAL_FULL_THRESHOLD: u64 = 16 * 1024;
const FULL_HASH_BUF_SIZE: usize = 256 * 1024;
const CANCEL_CHECK_EVERY_BYTES: u64 = 4 * 1024 * 1024;
const NTFS_SAFE_MAX_LINKS: u32 = 1020;
const MAX_RETAINED_DEDUPE_JOBS: usize = 8;

#[derive(Clone)]
enum DedupeLifecycle {
    Bucketing,
    Metadata,
    PartialHash,
    FullHash,
    Done,
    Cancelled,
    Error(String),
}

impl DedupeLifecycle {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Bucketing => "bucketing",
            Self::Metadata => "metadata",
            Self::PartialHash => "partial_hash",
            Self::FullHash => "full_hash",
            Self::Done => "done",
            Self::Cancelled => "cancelled",
            Self::Error(_) => "error",
        }
    }
}

struct DedupeJob {
    id: u32,
    scan_id: u32,
    started_at: Instant,
    cancel: AtomicBool,
    candidate_files: AtomicU64,
    hashed_files: AtomicU64,
    total_to_hash: AtomicU64,
    hashed_bytes: AtomicU64,
    total_bytes_to_hash: AtomicU64,
    group_count: AtomicU32,
    total_reclaimable_bytes: AtomicU64,
    finished_ms: Mutex<Option<f64>>,
    status: Mutex<DedupeLifecycle>,
    groups: Mutex<Vec<DuplicateGroup>>,
}

static NEXT_DEDUPE_JOB_ID: AtomicU32 = AtomicU32::new(1);

fn dedupe_registry() -> &'static Mutex<HashMap<u32, Arc<DedupeJob>>> {
    static MAP: OnceLock<Mutex<HashMap<u32, Arc<DedupeJob>>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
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

pub(crate) fn normalize_path_key(path: &str) -> String {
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

fn is_protected_system_path(norm_lower: &str) -> bool {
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
        patterns.iter().any(|p| norm_lower.contains(p))
            || norm_lower.ends_with(r"\windows")
            || norm_lower.ends_with(r"\program files")
            || norm_lower.ends_with(r"\program files (x86)")
            || norm_lower.ends_with(r"\programdata")
    }
    #[cfg(not(windows))]
    {
        let lower = norm_lower.to_ascii_lowercase();
        lower.starts_with("/system/")
            || lower.starts_with("/usr/")
            || lower.starts_with("/bin/")
            || lower.starts_with("/sbin/")
            || lower.starts_with("/etc/")
            || lower.starts_with("/proc/")
            || lower.starts_with("/sys/")
    }
}

fn is_vcs_internal_path(norm_lower: &str) -> bool {
    #[cfg(windows)]
    {
        norm_lower.contains(r"\.git\")
            || norm_lower.contains(r"\.hg\")
            || norm_lower.contains(r"\.svn\")
    }
    #[cfg(not(windows))]
    {
        norm_lower.contains("/.git/")
            || norm_lower.contains("/.hg/")
            || norm_lower.contains("/.svn/")
    }
}

fn is_under_cloud_root(norm_lower: &str, cloud_roots: &[String]) -> bool {
    for root in cloud_roots {
        if root.is_empty() {
            continue;
        }
        if norm_lower == root {
            return true;
        }
        #[cfg(windows)]
        {
            if norm_lower.starts_with(root)
                && norm_lower.as_bytes().get(root.len()) == Some(&b'\\')
            {
                return true;
            }
        }
        #[cfg(not(windows))]
        {
            if norm_lower.starts_with(root)
                && norm_lower.as_bytes().get(root.len()) == Some(&b'/')
            {
                return true;
            }
        }
    }
    false
}

#[derive(Clone, Copy)]
struct FileIdentity {
    logical_size: u64,
    volume_serial: u32,
    file_index: u64,
    link_count: u32,
    encrypted_or_system: bool,
    supports_hardlinks: bool,
}

#[cfg(windows)]
fn inspect_file_identity(
    path: &Path,
    vol_caps: &Mutex<HashMap<u32, bool>>,
) -> Option<FileIdentity> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, GetFileInformationByHandle,
        GetVolumeInformationByHandleW, OPEN_EXISTING,
    };
    use windows::core::PCWSTR;

    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0010;
    const FILE_ATTRIBUTE_SYSTEM: u32 = 0x0004;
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
    .ok()?;

    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let got_info = unsafe { GetFileInformationByHandle(handle, &mut info) }.is_ok();
    if !got_info {
        let _ = unsafe { CloseHandle(handle) };
        return None;
    }

    let attrs = info.dwFileAttributes;
    let skip_mask = FILE_ATTRIBUTE_DIRECTORY
        | FILE_ATTRIBUTE_REPARSE_POINT
        | FILE_ATTRIBUTE_OFFLINE
        | FILE_ATTRIBUTE_RECALL_ON_OPEN
        | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS;
    if (attrs & skip_mask) != 0 {
        let _ = unsafe { CloseHandle(handle) };
        return None;
    }

    let vol_serial = info.dwVolumeSerialNumber;
    let cached_cap = vol_caps.lock().ok().and_then(|m| m.get(&vol_serial).copied());
    let supports_hardlinks = if let Some(cap) = cached_cap {
        cap
    } else {
        let mut fs_flags: u32 = 0;
        let mut fs_name_buf = [0u16; 32];
        let cap = if unsafe {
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
        if let Ok(mut m) = vol_caps.lock() {
            m.insert(vol_serial, cap);
        }
        cap
    };

    let _ = unsafe { CloseHandle(handle) };

    let logical_size = (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow);
    let file_index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    let encrypted_or_system = (attrs & (FILE_ATTRIBUTE_ENCRYPTED | FILE_ATTRIBUTE_SYSTEM)) != 0;

    Some(FileIdentity {
        logical_size,
        volume_serial: vol_serial,
        file_index,
        link_count: info.nNumberOfLinks.max(1),
        encrypted_or_system,
        supports_hardlinks,
    })
}

#[cfg(all(unix, not(windows)))]
fn inspect_file_identity(
    path: &Path,
    _vol_caps: &Mutex<HashMap<u32, bool>>,
) -> Option<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let meta = std::fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || meta.is_dir() {
        return None;
    }
    Some(FileIdentity {
        logical_size: meta.len(),
        volume_serial: meta.dev() as u32,
        file_index: meta.ino(),
        link_count: meta.nlink().max(1) as u32,
        encrypted_or_system: false,
        supports_hardlinks: true,
    })
}

#[cfg(not(any(windows, unix)))]
fn inspect_file_identity(
    path: &Path,
    _vol_caps: &Mutex<HashMap<u32, bool>>,
) -> Option<FileIdentity> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || meta.is_dir() {
        return None;
    }
    Some(FileIdentity {
        logical_size: meta.len(),
        volume_serial: 0,
        file_index: 0,
        link_count: 1,
        encrypted_or_system: false,
        supports_hardlinks: false,
    })
}

fn evaluate_file_hardlink_policy(
    path: &str,
    id: &FileIdentity,
    cloud_roots: &[String],
) -> (bool, &'static str) {
    if !id.supports_hardlinks {
        return (false, "non_ntfs");
    }
    if id.encrypted_or_system {
        return (false, "encrypted_or_system");
    }
    if id.link_count >= NTFS_SAFE_MAX_LINKS {
        return (false, "link_limit");
    }
    let norm = normalize_path_key(path);
    if is_protected_system_path(&norm) {
        return (false, "protected_path");
    }
    if is_vcs_internal_path(&norm) {
        return (false, "vcs_internal");
    }
    if is_under_cloud_root(&norm, cloud_roots) {
        return (false, "cloud_sync");
    }
    (true, "")
}

struct ArenaCandidate {
    path: String,
    name: String,
    parent_path: String,
    modified_secs: u64,
    category: &'static str,
}

struct VerifiedCandidate {
    path: String,
    name: String,
    parent_path: String,
    modified_secs: u64,
    category: &'static str,
    identity: FileIdentity,
}

struct PhysicalUnit {
    logical_size: u64,
    inode_key: (u32, u64),
    members: Vec<VerifiedCandidate>,
    partial_hash: [u8; 32],
    full_hash: Option<[u8; 32]>,
}

fn collect_arena_candidates(
    arena: &DiskArena,
    node_path: &str,
    min_size_bytes: u64,
    apparent_size: bool,
) -> Result<Vec<ArenaCandidate>, String> {
    let root_id = if node_path.trim().is_empty() {
        0
    } else {
        let Some(id) = arena.find_node(node_path) else {
            return Err(format!("Path “{node_path}” is not in this scan."));
        };
        if arena.node(id).removed {
            0
        } else {
            id
        }
    };

    // Pass 1: count file sizes in subtree without allocating path strings.
    let mut size_counts: HashMap<u64, u32> = HashMap::new();
    let mut stack: Vec<usize> = vec![root_id];
    let mut compressed_ids: Vec<usize> = Vec::new();
    let min_arena_threshold = if apparent_size {
        min_size_bytes.max(1)
    } else {
        // When `apparent_size == false`, a file of `min_size_bytes` allocates at least `min_size_bytes`
        // (cluster-rounded up), except sparse/compressed files handled separately via `compressed_ids`.
        min_size_bytes.max(1)
    };

    while let Some(id) = stack.pop() {
        let node = arena.node(id);
        if node.removed {
            continue;
        }
        if arena.node_is_dir(id) {
            for &cid in arena.node_children(id) {
                stack.push(cid as usize);
            }
            continue;
        }
        if (node.flags & NODE_FLAG_CLOUD_PLACEHOLDER) != 0 {
            continue;
        }
        if !apparent_size && (node.flags & NODE_FLAG_COMPRESSED_OR_SPARSE) != 0 && node.size > 0 {
            compressed_ids.push(id);
            continue;
        }
        if node.size < min_arena_threshold {
            continue;
        }
        *size_counts.entry(node.size).or_insert(0) += 1;
    }

    // Pass 2: materialize paths ONLY for colliding size buckets (count >= 2) + compressed outliers.
    let mut out = Vec::new();
    stack.push(root_id);
    while let Some(id) = stack.pop() {
        let node = arena.node(id);
        if node.removed {
            continue;
        }
        if arena.node_is_dir(id) {
            for &cid in arena.node_children(id) {
                stack.push(cid as usize);
            }
            continue;
        }
        if (node.flags & NODE_FLAG_CLOUD_PLACEHOLDER) != 0 {
            continue;
        }
        if !apparent_size && (node.flags & NODE_FLAG_COMPRESSED_OR_SPARSE) != 0 {
            continue;
        }
        if node.size >= min_arena_threshold
            && size_counts.get(&node.size).copied().unwrap_or(0) >= 2
        {
            let parent_path = if node.parent != u32::MAX {
                arena.node_path(node.parent as usize)
            } else {
                String::new()
            };
            out.push(ArenaCandidate {
                path: arena.node_path(id),
                name: arena.node_name(id).to_owned(),
                parent_path,
                modified_secs: node.modified_secs,
                category: arena.node_category(id),
            });
        }
    }

    for id in compressed_ids {
        let node = arena.node(id);
        let parent_path = if node.parent != u32::MAX {
            arena.node_path(node.parent as usize)
        } else {
            String::new()
        };
        out.push(ArenaCandidate {
            path: arena.node_path(id),
            name: arena.node_name(id).to_owned(),
            parent_path,
            modified_secs: node.modified_secs,
            category: arena.node_category(id),
        });
    }

    Ok(out)
}

fn read_exact_or_eof(file: &mut File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut total = 0usize;
    while total < buf.len() {
        match file.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => total += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(total)
}

fn compute_partial_blake3(path: &Path, logical_size: u64) -> Option<([u8; 32], bool)> {
    let fs_path = to_fs_path(path);
    let mut file = File::open(fs_path.as_ref()).ok()?;
    let mut hasher = blake3::Hasher::new();

    if logical_size <= PARTIAL_FULL_THRESHOLD {
        let mut buf = vec![0u8; logical_size as usize];
        let n = read_exact_or_eof(&mut file, &mut buf).ok()?;
        if n as u64 != logical_size {
            return None;
        }
        hasher.update(&buf[..n]);
        return Some((*hasher.finalize().as_bytes(), true));
    }

    let mut chunk = [0u8; PARTIAL_HASH_CHUNK];
    // 1) Head 4 KB
    let n_head = read_exact_or_eof(&mut file, &mut chunk).ok()?;
    if n_head != PARTIAL_HASH_CHUNK {
        return None;
    }
    hasher.update(&chunk);

    // 2) Middle 4 KB
    let mid_offset = (logical_size / 2).saturating_sub((PARTIAL_HASH_CHUNK / 2) as u64);
    file.seek(SeekFrom::Start(mid_offset)).ok()?;
    let n_mid = read_exact_or_eof(&mut file, &mut chunk).ok()?;
    if n_mid != PARTIAL_HASH_CHUNK {
        return None;
    }
    hasher.update(&chunk);

    // 3) Tail 4 KB
    let tail_offset = logical_size.saturating_sub(PARTIAL_HASH_CHUNK as u64);
    file.seek(SeekFrom::Start(tail_offset)).ok()?;
    let n_tail = read_exact_or_eof(&mut file, &mut chunk).ok()?;
    if n_tail != PARTIAL_HASH_CHUNK {
        return None;
    }
    hasher.update(&chunk);

    Some((*hasher.finalize().as_bytes(), false))
}

fn compute_full_blake3(
    path: &Path,
    expected_size: u64,
    cancel: &AtomicBool,
    hashed_bytes: &AtomicU64,
) -> Option<[u8; 32]> {
    let fs_path = to_fs_path(path);
    let mut file = File::open(fs_path.as_ref()).ok()?;
    let mut hasher = blake3::Hasher::new();
    let mut buf = vec![0u8; FULL_HASH_BUF_SIZE];
    let mut total_read = 0u64;
    let mut since_check = 0u64;

    loop {
        if since_check >= CANCEL_CHECK_EVERY_BYTES {
            since_check = 0;
            if cancel.load(Ordering::Relaxed) {
                return None;
            }
        }
        let n = match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return None,
        };
        hasher.update(&buf[..n]);
        let n_u64 = n as u64;
        total_read = total_read.saturating_add(n_u64);
        since_check = since_check.saturating_add(n_u64);
        hashed_bytes.fetch_add(n_u64, Ordering::Relaxed);
    }

    if total_read != expected_size {
        return None;
    }
    Some(*hasher.finalize().as_bytes())
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

fn set_lifecycle(job: &DedupeJob, next: DedupeLifecycle) {
    if matches!(
        next,
        DedupeLifecycle::Done | DedupeLifecycle::Cancelled | DedupeLifecycle::Error(_)
    ) && let Ok(mut ms) = job.finished_ms.lock()
        && ms.is_none()
    {
        *ms = Some(job.started_at.elapsed().as_secs_f64() * 1000.0);
    }
    if let Ok(mut st) = job.status.lock() {
        *st = next;
    }
}

fn run_dedupe_worker(
    job: Arc<DedupeJob>,
    node_path: String,
    min_size_bytes: u64,
    workers: u32,
    cloud_roots: Vec<String>,
) {
    let cloud_roots_norm: Vec<String> = cloud_roots
        .iter()
        .map(|r| normalize_path_key(r))
        .filter(|r| !r.is_empty())
        .collect();

    // Stage 0: Fast in-memory size bucketing under short Arena lock.
    let candidates = {
        let scan_job = match scanner::lookup_scan_job(job.scan_id) {
            Ok(j) => j,
            Err(e) => {
                set_lifecycle(&job, DedupeLifecycle::Error(e));
                return;
            }
        };
        let arena_guard = match scan_job.arena.lock() {
            Ok(g) => g,
            Err(_) => {
                set_lifecycle(
                    &job,
                    DedupeLifecycle::Error("Scan tree lock poisoned.".to_owned()),
                );
                return;
            }
        };
        let Some(arena) = arena_guard.as_ref() else {
            set_lifecycle(
                &job,
                DedupeLifecycle::Error("Scan results are not ready yet.".to_owned()),
            );
            return;
        };
        match collect_arena_candidates(arena, &node_path, min_size_bytes, scan_job.apparent_size) {
            Ok(c) => c,
            Err(e) => {
                set_lifecycle(&job, DedupeLifecycle::Error(e));
                return;
            }
        }
    };

    if job.cancel.load(Ordering::Acquire) {
        set_lifecycle(&job, DedupeLifecycle::Cancelled);
        return;
    }

    job.candidate_files
        .store(candidates.len() as u64, Ordering::Relaxed);
    if candidates.len() < 2 {
        set_lifecycle(&job, DedupeLifecycle::Done);
        return;
    }

    let io_workers = if workers == 0 {
        (scanner::cpu_count() / 2).clamp(2, 6) as usize
    } else {
        workers.clamp(1, 8) as usize
    };

    // Stage 1: Parallel metadata + exact logical size + (vol_serial, file_index) hardlink identity check.
    set_lifecycle(&job, DedupeLifecycle::Metadata);
    let vol_caps: Mutex<HashMap<u32, bool>> = Mutex::new(HashMap::new());
    let next_cand = AtomicUsize::new(0);
    let verified: Mutex<Vec<VerifiedCandidate>> = Mutex::new(Vec::with_capacity(candidates.len()));

    thread::scope(|scope| {
        let count = io_workers.min(candidates.len()).max(1);
        for _ in 0..count {
            scope.spawn(|| {
                let mut local = Vec::new();
                loop {
                    if job.cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    let idx = next_cand.fetch_add(1, Ordering::Relaxed);
                    if idx >= candidates.len() {
                        break;
                    }
                    let cand = &candidates[idx];
                    let Some(identity) = inspect_file_identity(Path::new(&cand.path), &vol_caps)
                    else {
                        continue;
                    };
                    if identity.logical_size < min_size_bytes.max(1) {
                        continue;
                    }
                    local.push(VerifiedCandidate {
                        path: cand.path.clone(),
                        name: cand.name.clone(),
                        parent_path: cand.parent_path.clone(),
                        modified_secs: cand.modified_secs,
                        category: cand.category,
                        identity,
                    });
                }
                if !local.is_empty()
                    && let Ok(mut guard) = verified.lock()
                {
                    guard.extend(local);
                }
            });
        }
    });

    if job.cancel.load(Ordering::Acquire) {
        set_lifecycle(&job, DedupeLifecycle::Cancelled);
        return;
    }

    // Re-bucket by exact logical size, collapsing paths that already share (vol_serial, file_index).
    let verified_list = verified.into_inner().unwrap_or_default();
    let mut by_exact_size: HashMap<u64, Vec<VerifiedCandidate>> = HashMap::new();
    for item in verified_list {
        by_exact_size
            .entry(item.identity.logical_size)
            .or_default()
            .push(item);
    }

    let mut physical_units: Vec<PhysicalUnit> = Vec::new();
    for (logical_size, members) in by_exact_size {
        if members.len() < 2 {
            continue;
        }
        let mut by_inode: HashMap<(u32, u64), Vec<VerifiedCandidate>> = HashMap::new();
        let mut fallback_idx = 0u64;
        for m in members {
            let key = if m.identity.file_index != 0 {
                (m.identity.volume_serial, m.identity.file_index)
            } else {
                fallback_idx += 1;
                (m.identity.volume_serial, fallback_idx)
            };
            by_inode.entry(key).or_default().push(m);
        }
        // Only keep size buckets with >= 2 DISTINCT physical files (already-hardlinked pairs have 0 waste).
        if by_inode.len() < 2 {
            continue;
        }
        for (inode_key, inode_members) in by_inode {
            physical_units.push(PhysicalUnit {
                logical_size,
                inode_key,
                members: inode_members,
                partial_hash: [0u8; 32],
                full_hash: None,
            });
        }
    }

    if physical_units.len() < 2 {
        set_lifecycle(&job, DedupeLifecycle::Done);
        return;
    }

    // Stage 2: Parallel partial BLAKE3 (head + middle + tail 4 KB each; <= 16 KB full).
    set_lifecycle(&job, DedupeLifecycle::PartialHash);
    job.total_to_hash
        .store(physical_units.len() as u64, Ordering::Relaxed);
    job.hashed_files.store(0, Ordering::Relaxed);

    let next_unit = AtomicUsize::new(0);
    let partial_results: Mutex<Vec<(usize, [u8; 32], bool)>> =
        Mutex::new(Vec::with_capacity(physical_units.len()));

    thread::scope(|scope| {
        let count = io_workers.min(physical_units.len()).max(1);
        for _ in 0..count {
            scope.spawn(|| {
                let mut local = Vec::new();
                loop {
                    if job.cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    let idx = next_unit.fetch_add(1, Ordering::Relaxed);
                    if idx >= physical_units.len() {
                        break;
                    }
                    let u = &physical_units[idx];
                    if let Some((digest, is_full)) =
                        compute_partial_blake3(Path::new(&u.members[0].path), u.logical_size)
                    {
                        local.push((idx, digest, is_full));
                    }
                    job.hashed_files.fetch_add(1, Ordering::Relaxed);
                }
                if !local.is_empty()
                    && let Ok(mut guard) = partial_results.lock()
                {
                    guard.extend(local);
                }
            });
        }
    });

    if job.cancel.load(Ordering::Acquire) {
        set_lifecycle(&job, DedupeLifecycle::Cancelled);
        return;
    }

    let mut hashed_flags = vec![false; physical_units.len()];
    for (idx, digest, is_full) in partial_results.into_inner().unwrap_or_default() {
        physical_units[idx].partial_hash = digest;
        if is_full {
            physical_units[idx].full_hash = Some(digest);
        }
        hashed_flags[idx] = true;
    }

    let mut by_partial: HashMap<(u64, [u8; 32]), Vec<usize>> = HashMap::new();
    for (idx, u) in physical_units.iter().enumerate() {
        if hashed_flags[idx] {
            by_partial
                .entry((u.logical_size, u.partial_hash))
                .or_default()
                .push(idx);
        }
    }

    let mut surviving_indices: Vec<usize> = Vec::new();
    let mut need_full_indices: Vec<usize> = Vec::new();
    let mut total_full_bytes = 0u64;
    for (_, indices) in by_partial {
        if indices.len() < 2 {
            continue;
        }
        for idx in indices {
            surviving_indices.push(idx);
            if physical_units[idx].full_hash.is_none() {
                need_full_indices.push(idx);
                total_full_bytes =
                    total_full_bytes.saturating_add(physical_units[idx].logical_size);
            }
        }
    }

    // Stage 3: Full BLAKE3 streaming hash on surviving multi-copy partial buckets.
    if !need_full_indices.is_empty() {
        set_lifecycle(&job, DedupeLifecycle::FullHash);
        job.total_to_hash
            .store(need_full_indices.len() as u64, Ordering::Relaxed);
        job.hashed_files.store(0, Ordering::Relaxed);
        job.total_bytes_to_hash
            .store(total_full_bytes, Ordering::Relaxed);
        job.hashed_bytes.store(0, Ordering::Relaxed);

        let next_full = AtomicUsize::new(0);
        let full_results: Mutex<Vec<(usize, [u8; 32])>> =
            Mutex::new(Vec::with_capacity(need_full_indices.len()));

        thread::scope(|scope| {
            let count = io_workers.min(need_full_indices.len()).max(1);
            for _ in 0..count {
                scope.spawn(|| {
                    let mut local = Vec::new();
                    loop {
                        if job.cancel.load(Ordering::Relaxed) {
                            break;
                        }
                        let slot = next_full.fetch_add(1, Ordering::Relaxed);
                        if slot >= need_full_indices.len() {
                            break;
                        }
                        let idx = need_full_indices[slot];
                        let u = &physical_units[idx];
                        if let Some(digest) = compute_full_blake3(
                            Path::new(&u.members[0].path),
                            u.logical_size,
                            &job.cancel,
                            &job.hashed_bytes,
                        ) {
                            local.push((idx, digest));
                        }
                        job.hashed_files.fetch_add(1, Ordering::Relaxed);
                    }
                    if !local.is_empty()
                        && let Ok(mut guard) = full_results.lock()
                    {
                        guard.extend(local);
                    }
                });
            }
        });

        if job.cancel.load(Ordering::Acquire) {
            set_lifecycle(&job, DedupeLifecycle::Cancelled);
            return;
        }

        for (idx, digest) in full_results.into_inner().unwrap_or_default() {
            physical_units[idx].full_hash = Some(digest);
        }
    }

    // Assemble final duplicate groups keyed by (logical_size, full_hash).
    let mut by_full: HashMap<(u64, [u8; 32]), Vec<usize>> = HashMap::new();
    for idx in surviving_indices {
        if let Some(fh) = physical_units[idx].full_hash {
            by_full
                .entry((physical_units[idx].logical_size, fh))
                .or_default()
                .push(idx);
        }
    }

    let mut groups: Vec<DuplicateGroup> = Vec::new();
    let mut total_reclaimable = 0u64;

    for ((file_size, digest), unit_indices) in by_full {
        if unit_indices.len() < 2 {
            continue;
        }
        let physical_copies = unit_indices.len() as u32;
        let reclaimable = file_size.saturating_mul(u64::from(physical_copies - 1));
        total_reclaimable = total_reclaimable.saturating_add(reclaimable);

        let content_hash = hex_encode(&digest);
        let group_id = format!("{file_size}:{}", &content_hash[..16]);
        let mut files: Vec<DedupeFileItem> = Vec::new();
        let mut rep_category = "other";

        for idx in unit_indices {
            let u = &physical_units[idx];
            let inode_key = format!("{:08x}:{:016x}", u.inode_key.0, u.inode_key.1);
            for m in &u.members {
                rep_category = m.category;
                let (eligible, reason) =
                    evaluate_file_hardlink_policy(&m.path, &m.identity, &cloud_roots_norm);
                files.push(DedupeFileItem {
                    path: m.path.clone(),
                    name: m.name.clone(),
                    parent_path: m.parent_path.clone(),
                    modified_secs: m.modified_secs as f64,
                    category: m.category.to_owned(),
                    inode_key: inode_key.clone(),
                    link_count: m.identity.link_count,
                    volume_serial: m.identity.volume_serial,
                    hardlink_eligible: eligible,
                    hardlink_ineligible_reason: reason.to_owned(),
                });
            }
        }

        // Deterministic member ordering: oldest non-zero mtime first, then shortest path, then path asc.
        files.sort_by(|a, b| {
            let az = a.modified_secs <= 0.0;
            let bz = b.modified_secs <= 0.0;
            az.cmp(&bz)
                .then_with(|| a.modified_secs.total_cmp(&b.modified_secs))
                .then_with(|| a.path.len().cmp(&b.path.len()))
                .then_with(|| a.path.cmp(&b.path))
        });

        let total_paths = files.len() as u32;
        groups.push(DuplicateGroup {
            group_id,
            content_hash,
            file_size: file_size as f64,
            physical_copies,
            total_paths,
            reclaimable_bytes: reclaimable as f64,
            category: rep_category.to_owned(),
            files,
        });
    }

    groups.sort_by(|a, b| {
        b.reclaimable_bytes
            .total_cmp(&a.reclaimable_bytes)
            .then_with(|| b.file_size.total_cmp(&a.file_size))
            .then_with(|| a.group_id.cmp(&b.group_id))
    });

    job.group_count
        .store(groups.len() as u32, Ordering::Relaxed);
    job.total_reclaimable_bytes
        .store(total_reclaimable, Ordering::Relaxed);
    if let Ok(mut g) = job.groups.lock() {
        *g = groups;
    }
    set_lifecycle(&job, DedupeLifecycle::Done);
}

fn prune_excess_dedupe_jobs(map: &mut HashMap<u32, Arc<DedupeJob>>) {
    if map.len() < MAX_RETAINED_DEDUPE_JOBS {
        return;
    }
    let mut finished_ids: Vec<u32> = map
        .iter()
        .filter_map(|(&id, j)| {
            let done = j
                .status
                .lock()
                .map(|s| {
                    matches!(
                        *s,
                        DedupeLifecycle::Done
                            | DedupeLifecycle::Cancelled
                            | DedupeLifecycle::Error(_)
                    )
                })
                .unwrap_or(true);
            done.then_some(id)
        })
        .collect();
    finished_ids.sort_unstable();
    for id in finished_ids {
        if map.len() < MAX_RETAINED_DEDUPE_JOBS {
            break;
        }
        if let Some(j) = map.remove(&id) {
            j.cancel.store(true, Ordering::Release);
        }
    }
}

pub fn start_dedupe_scan(
    scan_id: u32,
    node_path: String,
    min_size_bytes: f64,
    workers: u32,
    cloud_roots: Vec<String>,
) -> Result<u32, String> {
    // Verify scan session exists and is ready before spawning.
    let _ = scanner::lookup_scan_job(scan_id)?;
    let min_bytes = if min_size_bytes.is_finite() && min_size_bytes >= 1.0 {
        min_size_bytes as u64
    } else {
        1
    };

    let job_id = NEXT_DEDUPE_JOB_ID.fetch_add(1, Ordering::AcqRel);
    let job = Arc::new(DedupeJob {
        id: job_id,
        scan_id,
        started_at: Instant::now(),
        cancel: AtomicBool::new(false),
        candidate_files: AtomicU64::new(0),
        hashed_files: AtomicU64::new(0),
        total_to_hash: AtomicU64::new(0),
        hashed_bytes: AtomicU64::new(0),
        total_bytes_to_hash: AtomicU64::new(0),
        group_count: AtomicU32::new(0),
        total_reclaimable_bytes: AtomicU64::new(0),
        finished_ms: Mutex::new(None),
        status: Mutex::new(DedupeLifecycle::Bucketing),
        groups: Mutex::new(Vec::new()),
    });

    if let Ok(mut map) = dedupe_registry().lock() {
        prune_excess_dedupe_jobs(&mut map);
        map.insert(job_id, Arc::clone(&job));
    }

    thread::spawn(move || {
        run_dedupe_worker(job, node_path, min_bytes, workers, cloud_roots);
    });

    Ok(job_id)
}

fn snapshot_progress(job: &DedupeJob) -> DedupeProgress {
    let (stage, error) = match job.status.lock().map(|s| s.clone()) {
        Ok(DedupeLifecycle::Error(msg)) => ("error".to_owned(), Some(msg)),
        Ok(other) => (other.as_str().to_owned(), None),
        Err(_) => (
            "error".to_owned(),
            Some("Dedupe state lock poisoned.".to_owned()),
        ),
    };
    let elapsed_ms = job
        .finished_ms
        .lock()
        .ok()
        .and_then(|ms| *ms)
        .unwrap_or_else(|| job.started_at.elapsed().as_secs_f64() * 1000.0);

    DedupeProgress {
        job_id: job.id,
        stage,
        candidate_files: job.candidate_files.load(Ordering::Relaxed) as f64,
        hashed_files: job.hashed_files.load(Ordering::Relaxed) as f64,
        total_to_hash: job.total_to_hash.load(Ordering::Relaxed) as f64,
        hashed_bytes: job.hashed_bytes.load(Ordering::Relaxed) as f64,
        total_bytes_to_hash: job.total_bytes_to_hash.load(Ordering::Relaxed) as f64,
        group_count: job.group_count.load(Ordering::Relaxed),
        total_reclaimable_bytes: job.total_reclaimable_bytes.load(Ordering::Relaxed) as f64,
        elapsed_ms,
        error,
    }
}

pub fn poll_dedupe_status(job_id: u32) -> DedupeProgress {
    let job = dedupe_registry()
        .lock()
        .ok()
        .and_then(|m| m.get(&job_id).cloned());
    let Some(job) = job else {
        return DedupeProgress {
            job_id,
            stage: "error".to_owned(),
            candidate_files: 0.0,
            hashed_files: 0.0,
            total_to_hash: 0.0,
            hashed_bytes: 0.0,
            total_bytes_to_hash: 0.0,
            group_count: 0,
            total_reclaimable_bytes: 0.0,
            elapsed_ms: 0.0,
            error: Some("Dedupe job was not found.".to_owned()),
        };
    };
    snapshot_progress(&job)
}

pub fn get_dedupe_result(job_id: u32, offset: u32, limit: u32) -> Result<DedupeResult, String> {
    let job = dedupe_registry()
        .lock()
        .map_err(|_| "Dedupe registry lock poisoned.".to_owned())?
        .get(&job_id)
        .cloned()
        .ok_or_else(|| "Dedupe job was not found.".to_owned())?;
    let guard = job
        .groups
        .lock()
        .map_err(|_| "Dedupe groups lock poisoned.".to_owned())?;
    let total_groups = guard.len() as u32;
    let start = (offset as usize).min(guard.len());
    let take = (limit.clamp(1, 500) as usize).min(guard.len().saturating_sub(start));
    let slice = guard[start..start + take].to_vec();
    Ok(DedupeResult {
        job_id,
        total_groups,
        total_reclaimable_bytes: job.total_reclaimable_bytes.load(Ordering::Relaxed) as f64,
        groups: slice,
    })
}

/// Applies completed deletions and hardlink merges to an active dedupe job's cached groups
/// so the UI reflects freed bytes and linked badges instantaneously without rescanning.
pub fn apply_dedupe_mutations(
    job_id: u32,
    deleted_paths: Vec<String>,
    linked_pairs: Vec<LinkedPathPair>,
) -> Option<DedupeProgress> {
    let job = dedupe_registry()
        .lock()
        .ok()
        .and_then(|m| m.get(&job_id).cloned())?;

    let deleted_set: HashSet<String> = deleted_paths
        .iter()
        .map(|p| normalize_path_key(p))
        .collect();
    let linked_map: HashMap<String, String> = linked_pairs
        .iter()
        .map(|p| (normalize_path_key(&p.target_path), normalize_path_key(&p.master_path)))
        .collect();

    if let Ok(mut groups) = job.groups.lock() {
        let mut active_groups = 0u32;
        let mut total_reclaimable = 0u64;

        groups.retain_mut(|group| {
            if !deleted_set.is_empty() {
                group
                    .files
                    .retain(|f| !deleted_set.contains(&normalize_path_key(&f.path)));
            }
            if !linked_map.is_empty() {
                let inode_by_path: HashMap<String, String> = group
                    .files
                    .iter()
                    .map(|f| (normalize_path_key(&f.path), f.inode_key.clone()))
                    .collect();
                let mut added_links: HashMap<String, u32> = HashMap::new();
                for f in &mut group.files {
                    let key = normalize_path_key(&f.path);
                    if let Some(master_key) = linked_map.get(&key)
                        && let Some(master_inode) = inode_by_path.get(master_key)
                        && f.inode_key != *master_inode
                    {
                        f.inode_key = master_inode.clone();
                        *added_links.entry(master_inode.clone()).or_insert(0) += 1;
                    }
                }
                if !added_links.is_empty() {
                    for f in &mut group.files {
                        if let Some(&delta) = added_links.get(&f.inode_key) {
                            f.link_count = f.link_count.saturating_add(delta);
                        }
                    }
                }
            }

            if group.files.len() < 2 {
                return false;
            }
            let distinct_inodes: HashSet<&str> =
                group.files.iter().map(|f| f.inode_key.as_str()).collect();
            let phys = distinct_inodes.len() as u32;
            group.physical_copies = phys;
            group.total_paths = group.files.len() as u32;
            let file_sz = group.file_size.max(0.0) as u64;
            let reclaimable = if phys >= 2 {
                file_sz.saturating_mul(u64::from(phys - 1))
            } else {
                0
            };
            group.reclaimable_bytes = reclaimable as f64;
            if phys >= 2 {
                active_groups += 1;
                total_reclaimable = total_reclaimable.saturating_add(reclaimable);
            }
            true
        });

        groups.sort_by(|a, b| {
            b.reclaimable_bytes
                .total_cmp(&a.reclaimable_bytes)
                .then_with(|| b.file_size.total_cmp(&a.file_size))
                .then_with(|| a.group_id.cmp(&b.group_id))
        });

        job.group_count.store(active_groups, Ordering::Relaxed);
        job.total_reclaimable_bytes
            .store(total_reclaimable, Ordering::Relaxed);
    }

    Some(snapshot_progress(&job))
}

pub fn cancel_dedupe_scan(job_id: u32) {
    if let Ok(map) = dedupe_registry().lock()
        && let Some(job) = map.get(&job_id)
    {
        job.cancel.store(true, Ordering::Release);
    }
}

pub fn release_dedupe_scan(job_id: u32) {
    if let Ok(mut map) = dedupe_registry().lock()
        && let Some(job) = map.remove(&job_id)
    {
        job.cancel.store(true, Ordering::Release);
        if let Ok(mut g) = job.groups.lock() {
            g.clear();
        }
    }
}

pub fn release_jobs_for_scan(scan_id: u32) {
    let removed: Vec<Arc<DedupeJob>> = match dedupe_registry().lock() {
        Ok(mut map) => {
            let ids: Vec<u32> = map
                .iter()
                .filter_map(|(&id, j)| (j.scan_id == scan_id).then_some(id))
                .collect();
            ids.into_iter().filter_map(|id| map.remove(&id)).collect()
        }
        Err(_) => Vec::new(),
    };
    for job in removed {
        job.cancel.store(true, Ordering::Release);
        if let Ok(mut g) = job.groups.lock() {
            g.clear();
        }
    }
}

pub fn cancel_all_dedupe_jobs() {
    let jobs: Vec<Arc<DedupeJob>> = dedupe_registry()
        .lock()
        .map(|mut map| map.drain().map(|(_, j)| j).collect())
        .unwrap_or_default();
    for job in jobs {
        job.cancel.store(true, Ordering::Release);
        if let Ok(mut g) = job.groups.lock() {
            g.clear();
        }
    }
}
