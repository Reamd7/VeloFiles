use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};

use crate::types::{FolderSizeEntry, FolderSizeJobProgress};

struct FolderSizeState {
    done: bool,
    cancelled: bool,
    completed_folders: u32,
    ready: Vec<FolderSizeEntry>,
}

struct WorkQueueState {
    items: VecDeque<(usize, PathBuf)>,
    active_workers: usize,
}

struct WorkQueue {
    state: Mutex<WorkQueueState>,
    cvar: Condvar,
}

impl WorkQueue {
    fn new(initial: VecDeque<(usize, PathBuf)>) -> Self {
        Self {
            state: Mutex::new(WorkQueueState {
                items: initial,
                active_workers: 0,
            }),
            cvar: Condvar::new(),
        }
    }

    fn notify_all(&self) {
        let _guard = self.state.lock();
        self.cvar.notify_all();
    }
}

struct FolderAccum {
    path: String,
    bytes: AtomicU64,
    file_count: AtomicU32,
    pending_dirs: AtomicUsize,
}

struct FolderSizeJob {
    id: u32,
    total_folders: u32,
    cancel: Arc<AtomicBool>,
    queue: Arc<WorkQueue>,
    state: Mutex<FolderSizeState>,
}

static NEXT_FOLDER_SIZE_JOB_ID: AtomicU32 = AtomicU32::new(1);
static FOLDER_SIZE_JOBS: OnceLock<Mutex<HashMap<u32, Arc<FolderSizeJob>>>> = OnceLock::new();

fn jobs_map() -> &'static Mutex<HashMap<u32, Arc<FolderSizeJob>>> {
    FOLDER_SIZE_JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

struct DirScanOutcome {
    bytes: u64,
    file_count: u32,
    subdirs: Vec<PathBuf>,
}

#[cfg(windows)]
fn build_win32_search_pattern(dir: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;

    let raw = dir.as_os_str();
    let mut wide: Vec<u16> = raw.encode_wide().collect();
    // Normalize forward slashes to backslashes for Win32 FindFirstFileExW.
    for ch in &mut wide {
        if *ch == b'/' as u16 {
            *ch = b'\\' as u16;
        }
    }
    while wide.len() > 1 && *wide.last().unwrap() == b'\\' as u16 {
        // Keep trailing slash on drive root like `C:\`.
        if wide.len() == 3 && wide[1] == b':' as u16 {
            break;
        }
        wide.pop();
    }

    let already_extended = wide.len() >= 4
        && wide[0] == b'\\' as u16
        && wide[1] == b'\\' as u16
        && (wide[2] == b'?' as u16 || wide[2] == b'.' as u16)
        && wide[3] == b'\\' as u16;

    // Prepend extended-length prefix when approaching MAX_PATH so deep trees never fail.
    if !already_extended && wide.len() >= 240 {
        let is_unc = wide.len() >= 2 && wide[0] == b'\\' as u16 && wide[1] == b'\\' as u16;
        let mut prefixed = Vec::with_capacity(wide.len() + 10);
        if is_unc {
            for &b in b"\\\\?\\UNC\\" {
                prefixed.push(b as u16);
            }
            prefixed.extend_from_slice(&wide[2..]);
        } else {
            for &b in b"\\\\?\\" {
                prefixed.push(b as u16);
            }
            prefixed.extend_from_slice(&wide);
        }
        wide = prefixed;
    }

    if wide.last().copied() != Some(b'\\' as u16) {
        wide.push(b'\\' as u16);
    }
    wide.push(b'*' as u16);
    wide.push(0);
    wide
}

/// Scans a single directory level on Windows using `FindFirstFileExW(FindExInfoBasic,
/// FIND_FIRST_EX_LARGE_FETCH)` — avoids 8.3 name generation, uses large kernel buffers, and
/// reads file sizes & attributes directly from `WIN32_FIND_DATAW` with zero per-file syscalls.
#[cfg(windows)]
fn scan_single_dir(dir: &Path, cancel: &AtomicBool) -> Option<DirScanOutcome> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FIND_FIRST_EX_LARGE_FETCH,
        FindClose, FindExInfoBasic, FindExSearchNameMatch, FindFirstFileExW, FindNextFileW,
        WIN32_FIND_DATAW,
    };
    use windows::core::PCWSTR;

    const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;
    const IO_REPARSE_TAG_SYMLINK: u32 = 0xA000_000C;

    if cancel.load(Ordering::Relaxed) {
        return None;
    }

    let pattern = build_win32_search_pattern(dir);
    let mut data = WIN32_FIND_DATAW::default();
    let handle = unsafe {
        FindFirstFileExW(
            PCWSTR(pattern.as_ptr()),
            FindExInfoBasic,
            (&mut data as *mut WIN32_FIND_DATAW).cast(),
            FindExSearchNameMatch,
            None,
            FIND_FIRST_EX_LARGE_FETCH,
        )
    };
    let Ok(handle) = handle else {
        return Some(DirScanOutcome {
            bytes: 0,
            file_count: 0,
            subdirs: Vec::new(),
        });
    };
    if handle == INVALID_HANDLE_VALUE {
        return Some(DirScanOutcome {
            bytes: 0,
            file_count: 0,
            subdirs: Vec::new(),
        });
    }

    struct FindHandleGuard(windows::Win32::Foundation::HANDLE);
    impl Drop for FindHandleGuard {
        fn drop(&mut self) {
            let _ = unsafe { FindClose(self.0) };
        }
    }
    let _guard = FindHandleGuard(handle);

    let mut bytes = 0u64;
    let mut file_count = 0u32;
    let mut subdirs = Vec::new();
    let mut inspected = 0u32;

    loop {
        inspected = inspected.wrapping_add(1);
        if inspected & 63 == 0 && cancel.load(Ordering::Relaxed) {
            return None;
        }

        let name = &data.cFileName;
        let is_dot = name[0] == b'.' as u16
            && (name[1] == 0 || (name[1] == b'.' as u16 && name[2] == 0));

        if !is_dot {
            let attrs = data.dwFileAttributes;
            let is_reparse = (attrs & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0;
            let is_symlink_or_junction = is_reparse
                && matches!(
                    data.dwReserved0,
                    IO_REPARSE_TAG_SYMLINK | IO_REPARSE_TAG_MOUNT_POINT
                );

            if !is_symlink_or_junction {
                if (attrs & FILE_ATTRIBUTE_DIRECTORY.0) != 0 {
                    let len = name.iter().position(|&c| c == 0).unwrap_or(name.len());
                    let os_name = OsString::from_wide(&name[..len]);
                    subdirs.push(dir.join(os_name));
                } else {
                    file_count = file_count.saturating_add(1);
                    let size = ((data.nFileSizeHigh as u64) << 32) | (data.nFileSizeLow as u64);
                    bytes = bytes.saturating_add(size);
                }
            }
        }

        let has_next = unsafe { FindNextFileW(handle, &mut data) }.is_ok();
        if !has_next {
            break;
        }
    }

    Some(DirScanOutcome {
        bytes,
        file_count,
        subdirs,
    })
}

#[cfg(not(windows))]
fn scan_single_dir(dir: &Path, cancel: &AtomicBool) -> Option<DirScanOutcome> {
    if cancel.load(Ordering::Relaxed) {
        return None;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return Some(DirScanOutcome {
            bytes: 0,
            file_count: 0,
            subdirs: Vec::new(),
        });
    };

    let mut bytes = 0u64;
    let mut file_count = 0u32;
    let mut subdirs = Vec::new();
    let mut inspected = 0u32;

    for item in entries.flatten() {
        inspected = inspected.wrapping_add(1);
        if inspected & 63 == 0 && cancel.load(Ordering::Relaxed) {
            return None;
        }
        let Ok(ft) = item.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            subdirs.push(item.path());
        } else if let Ok(meta) = item.metadata() {
            file_count = file_count.saturating_add(1);
            bytes = bytes.saturating_add(meta.len());
        }
    }

    Some(DirScanOutcome {
        bytes,
        file_count,
        subdirs,
    })
}

fn emit_completed_folder(job: &FolderSizeJob, entry: FolderSizeEntry) {
    if let Ok(mut guard) = job.state.lock() {
        guard.ready.push(entry);
        guard.completed_folders = guard.completed_folders.saturating_add(1);
    }
}

fn worker_loop(job: Arc<FolderSizeJob>, accums: Arc<Vec<FolderAccum>>) {
    loop {
        let next_item = {
            let Ok(mut guard) = job.queue.state.lock() else {
                return;
            };
            loop {
                if job.cancel.load(Ordering::Relaxed) {
                    return;
                }
                if let Some(item) = guard.items.pop_front() {
                    guard.active_workers += 1;
                    break Some(item);
                }
                if guard.active_workers == 0 {
                    break None;
                }
                guard = match job.queue.cvar.wait(guard) {
                    Ok(g) => g,
                    Err(_) => return,
                };
            }
        };

        let Some((folder_idx, mut current_dir)) = next_item else {
            return;
        };

        // Process linear subdirectory chains on the same thread without touching the shared queue,
        // and spill sibling subdirectories into the shared queue so idle workers help in parallel.
        loop {
            if job.cancel.load(Ordering::Relaxed) {
                break;
            }
            let Some(mut outcome) = scan_single_dir(&current_dir, &job.cancel) else {
                break;
            };

            let acc = &accums[folder_idx];
            if outcome.bytes > 0 {
                acc.bytes.fetch_add(outcome.bytes, Ordering::Relaxed);
            }
            if outcome.file_count > 0 {
                acc.file_count.fetch_add(outcome.file_count, Ordering::Relaxed);
            }

            if let Some(next_dir) = outcome.subdirs.pop() {
                if !outcome.subdirs.is_empty() {
                    acc.pending_dirs
                        .fetch_add(outcome.subdirs.len(), Ordering::AcqRel);
                    if let Ok(mut guard) = job.queue.state.lock() {
                        for sub in outcome.subdirs {
                            guard.items.push_back((folder_idx, sub));
                        }
                    }
                    job.queue.cvar.notify_all();
                }
                current_dir = next_dir;
                continue;
            }

            // Reached a leaf directory: release this thread's 1 unit of pending_dirs.
            if acc.pending_dirs.fetch_sub(1, Ordering::AcqRel) == 1 {
                emit_completed_folder(
                    &job,
                    FolderSizeEntry {
                        path: acc.path.clone(),
                        bytes: acc.bytes.load(Ordering::Acquire) as f64,
                        file_count: acc.file_count.load(Ordering::Acquire),
                    },
                );
            }
            break;
        }

        if let Ok(mut guard) = job.queue.state.lock() {
            guard.active_workers = guard.active_workers.saturating_sub(1);
            if guard.items.is_empty() && guard.active_workers == 0 {
                job.queue.cvar.notify_all();
            }
        }
    }
}

fn run_folder_size_job(job: Arc<FolderSizeJob>, paths: Vec<String>) {
    let mut accums = Vec::new();
    let mut initial_work = VecDeque::new();

    for raw_path in paths {
        if job.cancel.load(Ordering::Relaxed) {
            if let Ok(mut guard) = job.state.lock() {
                guard.cancelled = true;
                guard.done = true;
            }
            return;
        }

        let dir = Path::new(&raw_path);
        let is_valid_dir = fs::symlink_metadata(dir)
            .map(|m| !m.file_type().is_symlink() && m.is_dir())
            .unwrap_or(false);

        if !is_valid_dir {
            emit_completed_folder(
                &job,
                FolderSizeEntry {
                    path: raw_path,
                    bytes: 0.0,
                    file_count: 0,
                },
            );
            continue;
        }

        let idx = accums.len();
        accums.push(FolderAccum {
            path: raw_path.clone(),
            bytes: AtomicU64::new(0),
            file_count: AtomicU32::new(0),
            pending_dirs: AtomicUsize::new(1),
        });
        initial_work.push_back((idx, PathBuf::from(raw_path)));
    }

    if !accums.is_empty() {
        if let Ok(mut guard) = job.queue.state.lock() {
            guard.items = initial_work;
        }

        let accums = Arc::new(accums);
        let worker_count = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(2)
            .clamp(2, 4);

        let mut handles = Vec::with_capacity(worker_count - 1);
        for _ in 1..worker_count {
            let job_clone = Arc::clone(&job);
            let accums_clone = Arc::clone(&accums);
            if let Ok(handle) = std::thread::Builder::new()
                .name("folder-size".to_owned())
                .spawn(move || worker_loop(job_clone, accums_clone))
            {
                handles.push(handle);
            }
        }

        worker_loop(Arc::clone(&job), accums);

        for handle in handles {
            let _ = handle.join();
        }
    }

    if let Ok(mut guard) = job.state.lock() {
        if job.cancel.load(Ordering::Relaxed) {
            guard.cancelled = true;
        }
        guard.done = true;
    }
}

/// Starts a background recursive size calculation job for `paths` and returns its `job_id`.
pub fn start_folder_size_job(paths: Vec<String>) -> u32 {
    let job_id = NEXT_FOLDER_SIZE_JOB_ID.fetch_add(1, Ordering::Relaxed);
    let total_folders = paths.len() as u32;
    let job = Arc::new(FolderSizeJob {
        id: job_id,
        total_folders,
        cancel: Arc::new(AtomicBool::new(false)),
        queue: Arc::new(WorkQueue::new(VecDeque::new())),
        state: Mutex::new(FolderSizeState {
            done: paths.is_empty(),
            cancelled: false,
            completed_folders: 0,
            ready: Vec::new(),
        }),
    });

    if let Ok(mut guard) = jobs_map().lock() {
        guard.insert(job_id, Arc::clone(&job));
    }

    if !paths.is_empty() {
        std::thread::spawn(move || {
            run_folder_size_job(job, paths);
        });
    }

    job_id
}

/// Polls progress for a background folder-size job and drains newly finished folder entries.
pub fn poll_folder_size_job(job_id: u32) -> Option<FolderSizeJobProgress> {
    let job = jobs_map()
        .lock()
        .ok()
        .and_then(|guard| guard.get(&job_id).cloned())?;
    let mut guard = job.state.lock().ok()?;
    let newly_completed = std::mem::take(&mut guard.ready);
    Some(FolderSizeJobProgress {
        job_id: job.id,
        done: guard.done,
        cancelled: guard.cancelled,
        total_folders: job.total_folders,
        completed_folders: guard.completed_folders,
        newly_completed,
    })
}

/// Requests cancellation of an active background folder-size job.
pub fn cancel_folder_size_job(job_id: u32) {
    if let Ok(guard) = jobs_map().lock()
        && let Some(job) = guard.get(&job_id)
    {
        job.cancel.store(true, Ordering::Relaxed);
        job.queue.notify_all();
    }
}

/// Cancels if still running and releases memory held by a background folder-size job.
pub fn release_folder_size_job(job_id: u32) {
    if let Ok(mut guard) = jobs_map().lock()
        && let Some(job) = guard.remove(&job_id)
    {
        job.cancel.store(true, Ordering::Relaxed);
        job.queue.notify_all();
    }
}

/// Cancels and releases all active background folder-size jobs.
pub fn cancel_all_folder_size_jobs() {
    if let Ok(mut guard) = jobs_map().lock() {
        for (_, job) in guard.drain() {
            job.cancel.store(true, Ordering::Relaxed);
            job.queue.notify_all();
        }
    }
}
