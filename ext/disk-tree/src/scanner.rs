use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread;
use std::time::{Instant, UNIX_EPOCH};

use crate::tree::{
    DiskArena, NODE_FLAG_CLOUD_PLACEHOLDER, NODE_FLAG_COMPRESSED_OR_SPARSE, classify_category,
};
use crate::types::{DiskNodeView, DiskSearchResult, HealthReport, ScanProgress};

const MAX_RETAINED_SCANS: usize = 6;
const DEFAULT_IDLE_TTL_MS: u64 = 30 * 60 * 1000;
const MONOTONIC_EPOCH_OFFSET_MS: u64 = 1_000_000_000;

fn monotonic_ms() -> u64 {
    static BOOT: OnceLock<Instant> = OnceLock::new();
    MONOTONIC_EPOCH_OFFSET_MS + BOOT.get_or_init(Instant::now).elapsed().as_millis() as u64
}

/// Returns the logical CPU core count on the host machine.
pub fn cpu_count() -> u32 {
    thread::available_parallelism()
        .map(|n| u32::try_from(n.get()).unwrap_or(u32::MAX).max(1))
        .unwrap_or(4)
}

#[cfg(windows)]
fn compact_process_heap() {
    unsafe {
        let heap = GetProcessHeap();
        if !heap.is_null() {
            let _ = HeapCompact(heap, 0);
        }
    }
}

#[cfg(not(windows))]
fn compact_process_heap() {}

struct ScannedEntry {
    name: String,
    path_buf: Option<PathBuf>,
    size: u64,
    category: &'static str,
    modified_secs: u64,
    flags: u8,
}

struct WorkQueue {
    queue: VecDeque<(usize, PathBuf)>,
    active_workers: usize,
    finished: bool,
}

#[derive(Clone)]
enum ScanLifecycle {
    Scanning,
    Done,
    Cancelled,
    Error(String),
}

pub(crate) struct ScanJob {
    id: u32,
    root_path: String,
    pub(crate) apparent_size: bool,
    started_at: Instant,
    last_accessed_ms: AtomicU64,
    cancel: AtomicBool,
    scanned_files: AtomicU64,
    scanned_dirs: AtomicU64,
    scanned_bytes: AtomicU64,
    skipped_errors: AtomicU64,
    finished_ms: Mutex<Option<f64>>,
    status: Mutex<ScanLifecycle>,
    pub(crate) arena: Mutex<Option<DiskArena>>,
}

impl ScanJob {
    pub(crate) fn touch(&self) {
        self.last_accessed_ms.store(monotonic_ms(), Ordering::Relaxed);
    }
}

pub(crate) fn lookup_scan_job(scan_id: u32) -> Result<Arc<ScanJob>, String> {
    let job = registry()
        .lock()
        .map_err(|_| "Scan registry lock poisoned".to_owned())?
        .get(&scan_id)
        .cloned()
        .ok_or_else(|| "Scan session was not found.".to_owned())?;
    job.touch();
    Ok(job)
}

static NEXT_SCAN_ID: AtomicU32 = AtomicU32::new(1);

fn registry() -> &'static Mutex<HashMap<u32, Arc<ScanJob>>> {
    static MAP: OnceLock<Mutex<HashMap<u32, Arc<ScanJob>>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn is_reparse_point(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn is_hidden(name: &str, meta: &fs::Metadata) -> bool {
    if name.starts_with('.') {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x0002;
        (meta.file_attributes() & FILE_ATTRIBUTE_HIDDEN) != 0
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        false
    }
}

fn file_modified_secs(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCompressedFileSizeW(lpFileName: *const u16, lpFileSizeHigh: *mut u32) -> u32;
    fn GetLastError() -> u32;
    fn GetProcessHeap() -> *mut std::ffi::c_void;
    fn HeapCompact(h_heap: *mut std::ffi::c_void, dw_flags: u32) -> usize;
}

fn measure_file_size(path: &Path, meta: &fs::Metadata, apparent_size: bool) -> u64 {
    if apparent_size {
        return meta.len();
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use std::os::windows::fs::MetadataExt;

        const FILE_ATTRIBUTE_SPARSE_FILE: u32 = 0x0200;
        const FILE_ATTRIBUTE_COMPRESSED: u32 = 0x0800;
        const FILE_ATTRIBUTE_RECALL_ON_OPEN: u32 = 0x0004_0000;
        const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;

        let attrs = meta.file_attributes();
        if (attrs & (FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS | FILE_ATTRIBUTE_RECALL_ON_OPEN)) != 0 {
            return 0;
        }
        let len = meta.len();
        if len == 0 {
            return 0;
        }
        if (attrs & (FILE_ATTRIBUTE_SPARSE_FILE | FILE_ATTRIBUTE_COMPRESSED)) != 0 {
            let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
            let mut high: u32 = 0;
            let low = unsafe { GetCompressedFileSizeW(wide.as_ptr(), &mut high) };
            if low != u32::MAX || unsafe { GetLastError() } == 0 {
                return (u64::from(high) << 32) | u64::from(low);
            }
        }
        len.div_ceil(4096) * 4096
    }
    #[cfg(all(unix, not(windows)))]
    {
        use std::os::unix::fs::MetadataExt;
        let _ = path;
        meta.blocks().saturating_mul(512)
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = path;
        meta.len()
    }
}

fn file_node_flags(meta: &fs::Metadata) -> u8 {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_SPARSE_FILE: u32 = 0x0200;
        const FILE_ATTRIBUTE_COMPRESSED: u32 = 0x0800;
        const FILE_ATTRIBUTE_OFFLINE: u32 = 0x1000;
        const FILE_ATTRIBUTE_RECALL_ON_OPEN: u32 = 0x0004_0000;
        const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
        let attrs = meta.file_attributes();
        let mut flags = 0u8;
        if (attrs
            & (FILE_ATTRIBUTE_OFFLINE
                | FILE_ATTRIBUTE_RECALL_ON_OPEN
                | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS))
            != 0
        {
            flags |= NODE_FLAG_CLOUD_PLACEHOLDER;
        }
        if (attrs & (FILE_ATTRIBUTE_SPARSE_FILE | FILE_ATTRIBUTE_COMPRESSED)) != 0 {
            flags |= NODE_FLAG_COMPRESSED_OR_SPARSE;
        }
        flags
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        0
    }
}

fn read_directory_entries(
    dir_path: &Path,
    job: &ScanJob,
    include_hidden: bool,
    apparent_size: bool,
) -> (Vec<ScannedEntry>, u64) {
    let mut entries = Vec::new();
    let mut local_errors = 0u64;

    let read_dir = match fs::read_dir(dir_path) {
        Ok(rd) => rd,
        Err(_) => return (entries, 1),
    };

    for entry_res in read_dir {
        if job.cancel.load(Ordering::Relaxed) {
            break;
        }
        let Ok(entry) = entry_res else {
            local_errors += 1;
            continue;
        };
        let child_path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(meta) = fs::symlink_metadata(&child_path) else {
            local_errors += 1;
            continue;
        };
        // Skip junctions & symbolic links so directory graphs cannot cycle or double-count.
        if meta.file_type().is_symlink() || is_reparse_point(&meta) {
            continue;
        }
        if !include_hidden && is_hidden(&name, &meta) {
            continue;
        }
        let modified_secs = file_modified_secs(&meta);
        if meta.is_dir() {
            job.scanned_dirs.fetch_add(1, Ordering::Relaxed);
            entries.push(ScannedEntry {
                name,
                path_buf: Some(child_path),
                size: 0,
                category: "folder",
                modified_secs,
                flags: 0,
            });
        } else {
            let size = measure_file_size(&child_path, &meta, apparent_size);
            let flags = file_node_flags(&meta);
            let ext = child_path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
                .unwrap_or_default();
            let category = classify_category(&ext);
            job.scanned_files.fetch_add(1, Ordering::Relaxed);
            job.scanned_bytes.fetch_add(size, Ordering::Relaxed);
            entries.push(ScannedEntry {
                name,
                path_buf: None,
                size,
                category,
                modified_secs,
                flags,
            });
        }
    }

    (entries, local_errors)
}

fn finish_job(job: &ScanJob, lifecycle: ScanLifecycle, arena: Option<DiskArena>) {
    if !job.cancel.load(Ordering::Acquire) {
        if let Some(a) = arena
            && let Ok(mut guard) = job.arena.lock()
        {
            *guard = Some(a);
        }
    } else if let Ok(mut guard) = job.arena.lock() {
        *guard = None;
    }
    if let Ok(mut ms) = job.finished_ms.lock()
        && ms.is_none()
    {
        *ms = Some(job.started_at.elapsed().as_secs_f64() * 1000.0);
    }
    if let Ok(mut st) = job.status.lock() {
        *st = lifecycle;
    }
    job.touch();
}

fn run_scan_worker(
    job: Arc<ScanJob>,
    root: PathBuf,
    include_hidden: bool,
    apparent_size: bool,
    workers: u32,
) {
    let root_meta = match fs::symlink_metadata(&root) {
        Ok(m) => m,
        Err(e) => {
            finish_job(
                &job,
                ScanLifecycle::Error(format!("Could not access “{}”: {e}", job.root_path)),
                None,
            );
            return;
        }
    };
    if !root_meta.is_dir() {
        finish_job(
            &job,
            ScanLifecycle::Error(format!("“{}” is not a directory.", job.root_path)),
            None,
        );
        return;
    }

    let max_cpus = cpu_count().max(1);
    let worker_count = if workers == 0 {
        (max_cpus / 4).clamp(2, 4) as usize
    } else {
        workers.clamp(1, max_cpus) as usize
    };

    let shared_q = Arc::new((
        Mutex::new(WorkQueue {
            queue: VecDeque::from([(0usize, root)]),
            active_workers: 0,
            finished: false,
        }),
        Condvar::new(),
    ));
    let arena_lock = Arc::new(Mutex::new(DiskArena::new(&job.root_path)));

    let mut handles = Vec::with_capacity(worker_count);
    for _ in 0..worker_count {
        let q_pair = Arc::clone(&shared_q);
        let j = Arc::clone(&job);
        let a_lock = Arc::clone(&arena_lock);
        handles.push(thread::spawn(move || {
            loop {
                let (dir_id, dir_path) = {
                    let (lock, cv) = &*q_pair;
                    let mut guard = match lock.lock() {
                        Ok(g) => g,
                        Err(_) => return,
                    };
                    loop {
                        if j.cancel.load(Ordering::Acquire) {
                            guard.finished = true;
                            cv.notify_all();
                            return;
                        }
                        if let Some(next) = guard.queue.pop_front() {
                            guard.active_workers += 1;
                            break next;
                        }
                        if guard.active_workers == 0 || guard.finished {
                            guard.finished = true;
                            cv.notify_all();
                            return;
                        }
                        guard = match cv.wait(guard) {
                            Ok(g) => g,
                            Err(_) => return,
                        };
                    }
                };

                let (entries, errors) =
                    read_directory_entries(&dir_path, &j, include_hidden, apparent_size);
                if errors > 0 {
                    j.skipped_errors.fetch_add(errors, Ordering::Relaxed);
                }

                let mut subdirs: Vec<(usize, PathBuf)> = Vec::new();
                if !j.cancel.load(Ordering::Acquire)
                    && let Ok(mut arena) = a_lock.lock()
                {
                    for item in entries {
                        let is_dir = item.path_buf.is_some();
                        let node_id = arena.add_node_with_flags(
                            dir_id,
                            &item.name,
                            is_dir,
                            item.size,
                            item.category,
                            item.modified_secs,
                            item.flags,
                        );
                        if let Some(pb) = item.path_buf {
                            subdirs.push((node_id, pb));
                        }
                    }
                }

                let (lock, cv) = &*q_pair;
                if let Ok(mut guard) = lock.lock() {
                    guard.active_workers = guard.active_workers.saturating_sub(1);
                    if !subdirs.is_empty() && !guard.finished && !j.cancel.load(Ordering::Acquire) {
                        for sub in subdirs {
                            guard.queue.push_back(sub);
                        }
                        cv.notify_all();
                    } else if guard.queue.is_empty() && guard.active_workers == 0 {
                        guard.finished = true;
                        cv.notify_all();
                    }
                }
            }
        }));
    }

    for h in handles {
        let _ = h.join();
    }

    if job.cancel.load(Ordering::Acquire) {
        if let Ok(mut arena) = arena_lock.lock() {
            *arena = DiskArena::new("");
        }
        drop(arena_lock);
        finish_job(&job, ScanLifecycle::Cancelled, None);
        compact_process_heap();
        return;
    }

    let Ok(mut arena) = arena_lock.lock() else {
        finish_job(
            &job,
            ScanLifecycle::Error("Directory scan lock poisoned".to_owned()),
            None,
        );
        return;
    };
    let mut completed = std::mem::replace(&mut *arena, DiskArena::new(""));
    drop(arena);
    drop(arena_lock);
    completed.finalize();
    finish_job(&job, ScanLifecycle::Done, Some(completed));
    compact_process_heap();
}

fn prune_finished_jobs(map: &mut HashMap<u32, Arc<ScanJob>>) -> usize {
    let now_ms = monotonic_ms();
    let mut finished: Vec<(u64, u32)> = map
        .iter()
        .filter_map(|(&id, job)| {
            let is_done = job
                .status
                .lock()
                .map(|s| !matches!(*s, ScanLifecycle::Scanning))
                .unwrap_or(true);
            is_done.then_some((job.last_accessed_ms.load(Ordering::Relaxed), id))
        })
        .collect();

    let mut evicted: Vec<Arc<ScanJob>> = Vec::new();
    for &(last_ms, id) in &finished {
        if now_ms.saturating_sub(last_ms) >= DEFAULT_IDLE_TTL_MS
            && let Some(job) = map.remove(&id)
        {
            evicted.push(job);
        }
    }

    if map.len() >= MAX_RETAINED_SCANS {
        finished.retain(|&(_, id)| map.contains_key(&id));
        finished.sort_unstable();
        for (_, oldest_id) in finished {
            if map.len() < MAX_RETAINED_SCANS {
                break;
            }
            if let Some(job) = map.remove(&oldest_id) {
                evicted.push(job);
            }
        }
    }

    let evicted_count = evicted.len();
    for job in evicted {
        job.cancel.store(true, Ordering::Release);
        if let Ok(mut guard) = job.arena.lock() {
            *guard = None;
        }
    }
    evicted_count
}

/// Evicts finished/cancelled/errored scan arenas that have remained untouched for at least `max_idle_secs`.
pub fn prune_idle_scans(max_idle_secs: u64) -> u32 {
    let ttl_ms = max_idle_secs.saturating_mul(1000);
    let now_ms = monotonic_ms();
    let evicted: Vec<Arc<ScanJob>> = match registry().lock() {
        Ok(mut map) => {
            let stale_ids: Vec<u32> = map
                .iter()
                .filter_map(|(&id, job)| {
                    let is_done = job
                        .status
                        .lock()
                        .map(|s| !matches!(*s, ScanLifecycle::Scanning))
                        .unwrap_or(true);
                    if !is_done {
                        return None;
                    }
                    let last = job.last_accessed_ms.load(Ordering::Relaxed);
                    (now_ms.saturating_sub(last) >= ttl_ms).then_some(id)
                })
                .collect();
            stale_ids.into_iter().filter_map(|id| map.remove(&id)).collect()
        }
        Err(_) => Vec::new(),
    };
    let count = evicted.len() as u32;
    if count > 0 {
        for job in evicted {
            crate::watch::stop_watch(job.id);
            crate::dedupe::release_jobs_for_scan(job.id);
            job.cancel.store(true, Ordering::Release);
            if let Ok(mut guard) = job.arena.lock() {
                *guard = None;
            }
        }
        compact_process_heap();
    }
    count
}

/// Starts an asynchronous multi-threaded directory space scan rooted at `root_path`.
pub fn start_scan(
    root_path: String,
    include_hidden: bool,
    apparent_size: bool,
    workers: u32,
) -> Result<u32, String> {
    let trimmed = root_path.trim();
    if trimmed.is_empty() {
        return Err("Root path cannot be empty.".to_owned());
    }
    let clean_root = trimmed.to_owned();
    let root_buf = PathBuf::from(&clean_root);
    let scan_id = NEXT_SCAN_ID.fetch_add(1, Ordering::AcqRel);

    let job = Arc::new(ScanJob {
        id: scan_id,
        root_path: clean_root,
        apparent_size,
        started_at: Instant::now(),
        last_accessed_ms: AtomicU64::new(monotonic_ms()),
        cancel: AtomicBool::new(false),
        scanned_files: AtomicU64::new(0),
        scanned_dirs: AtomicU64::new(0),
        scanned_bytes: AtomicU64::new(0),
        skipped_errors: AtomicU64::new(0),
        finished_ms: Mutex::new(None),
        status: Mutex::new(ScanLifecycle::Scanning),
        arena: Mutex::new(None),
    });

    let evicted_any = if let Ok(mut map) = registry().lock() {
        let evicted = prune_finished_jobs(&mut map);
        map.insert(scan_id, Arc::clone(&job));
        evicted > 0
    } else {
        false
    };
    if evicted_any {
        compact_process_heap();
    }

    thread::spawn(move || {
        run_scan_worker(job, root_buf, include_hidden, apparent_size, workers);
    });

    Ok(scan_id)
}

/// Cancels an active scan job and immediately frees any buffered arena memory.
pub fn cancel_scan(scan_id: u32) {
    let job = registry()
        .lock()
        .ok()
        .and_then(|map| map.get(&scan_id).cloned());
    if let Some(job) = job {
        job.cancel.store(true, Ordering::Release);
        if let Ok(mut guard) = job.arena.lock() {
            *guard = None;
        }
        drop(job);
        compact_process_heap();
    }
}

/// Cancels, removes from registry, and frees all memory for a specific scan job.
pub fn release_scan(scan_id: u32) {
    crate::watch::stop_watch(scan_id);
    crate::dedupe::release_jobs_for_scan(scan_id);
    let removed = registry().lock().ok().and_then(|mut map| map.remove(&scan_id));
    if let Some(job) = removed {
        job.cancel.store(true, Ordering::Release);
        if let Ok(mut guard) = job.arena.lock() {
            *guard = None;
        }
        drop(job);
        compact_process_heap();
    }
}

/// Cancels, clears from registry, and frees all active or completed scan jobs.
pub fn cancel_all() {
    crate::watch::stop_all();
    crate::dedupe::cancel_all_dedupe_jobs();
    let jobs: Vec<Arc<ScanJob>> = registry()
        .lock()
        .map(|mut map| map.drain().map(|(_, j)| j).collect())
        .unwrap_or_default();
    if jobs.is_empty() {
        return;
    }
    for job in &jobs {
        job.cancel.store(true, Ordering::Release);
        if let Ok(mut guard) = job.arena.lock() {
            *guard = None;
        }
    }
    drop(jobs);
    compact_process_heap();
}

#[cfg(test)]
pub fn active_scan_count() -> usize {
    registry().lock().map(|m| m.len()).unwrap_or(0)
}

#[cfg(test)]
pub fn backdate_scan_access_for_test(scan_id: u32, age_ms: u64) {
    if let Ok(map) = registry().lock()
        && let Some(job) = map.get(&scan_id)
    {
        let cur = job.last_accessed_ms.load(Ordering::Relaxed);
        job.last_accessed_ms
            .store(cur.saturating_sub(age_ms), Ordering::Relaxed);
    }
}

/// Polls current progress and totals for a scan job.
pub fn poll_status(scan_id: u32) -> ScanProgress {
    let job = registry()
        .lock()
        .ok()
        .and_then(|map| map.get(&scan_id).cloned());
    let Some(job) = job else {
        return ScanProgress {
            scan_id,
            state: "error".to_owned(),
            root_path: String::new(),
            scanned_files: 0.0,
            scanned_dirs: 0.0,
            scanned_bytes: 0.0,
            skipped_errors: 0.0,
            elapsed_ms: 0.0,
            error: Some("Scan session was not found.".to_owned()),
        };
    };
    job.touch();

    let (state, error) = match job.status.lock().map(|s| s.clone()) {
        Ok(ScanLifecycle::Scanning) => ("scanning".to_owned(), None),
        Ok(ScanLifecycle::Done) => ("done".to_owned(), None),
        Ok(ScanLifecycle::Cancelled) => ("cancelled".to_owned(), None),
        Ok(ScanLifecycle::Error(msg)) => ("error".to_owned(), Some(msg)),
        Err(_) => ("error".to_owned(), Some("Scan state lock poisoned".to_owned())),
    };

    let elapsed_ms = job
        .finished_ms
        .lock()
        .ok()
        .and_then(|ms| *ms)
        .unwrap_or_else(|| job.started_at.elapsed().as_secs_f64() * 1000.0);

    ScanProgress {
        scan_id: job.id,
        state,
        root_path: job.root_path.clone(),
        scanned_files: job.scanned_files.load(Ordering::Relaxed) as f64,
        scanned_dirs: job.scanned_dirs.load(Ordering::Relaxed) as f64,
        scanned_bytes: job.scanned_bytes.load(Ordering::Relaxed) as f64,
        skipped_errors: job.skipped_errors.load(Ordering::Relaxed) as f64,
        elapsed_ms,
        error,
    }
}

/// Inspects a directory node inside a completed scan, returning breadcrumbs, ranked children,
/// Treemap hierarchy rows, file-type breakdown, and largest individual files.
pub fn inspect_node(
    scan_id: u32,
    node_path: String,
    max_children: u32,
    treemap_depth: u32,
    treemap_limit: u32,
    metric: String,
    sort_by: String,
) -> Result<DiskNodeView, String> {
    let job = registry()
        .lock()
        .map_err(|_| "Scan registry lock poisoned".to_owned())?
        .get(&scan_id)
        .cloned()
        .ok_or_else(|| "Scan session was not found.".to_owned())?;
    job.touch();

    let arena_guard = job
        .arena
        .lock()
        .map_err(|_| "Scan tree lock poisoned".to_owned())?;
    let arena = arena_guard
        .as_ref()
        .ok_or_else(|| "Scan results are not ready yet.".to_owned())?;

    arena.inspect_node(
        scan_id,
        &node_path,
        max_children,
        treemap_depth,
        treemap_limit,
        &metric,
        &sort_by,
    )
}

/// Searches matching files inside a completed scan subtree filtered by query and/or category.
pub fn search_files(
    scan_id: u32,
    node_path: String,
    query: String,
    category: String,
    limit: u32,
) -> Result<DiskSearchResult, String> {
    let job = registry()
        .lock()
        .map_err(|_| "Scan registry lock poisoned".to_owned())?
        .get(&scan_id)
        .cloned()
        .ok_or_else(|| "Scan session was not found.".to_owned())?;
    job.touch();

    let arena_guard = job
        .arena
        .lock()
        .map_err(|_| "Scan tree lock poisoned".to_owned())?;
    let arena = arena_guard
        .as_ref()
        .ok_or_else(|| "Scan results are not ready yet.".to_owned())?;

    arena.search_files(&node_path, &query, &category, limit as usize)
}

/// Runs instantaneous Smart Space Health analysis over a completed scan subtree.
pub fn analyze_health(
    scan_id: u32,
    node_path: String,
    min_age_days: u32,
    min_size_bytes: f64,
) -> Result<HealthReport, String> {
    let job = lookup_scan_job(scan_id)?;
    let arena_guard = job
        .arena
        .lock()
        .map_err(|_| "Scan tree lock poisoned".to_owned())?;
    let arena = arena_guard
        .as_ref()
        .ok_or_else(|| "Scan results are not ready yet.".to_owned())?;
    let min_bytes = if min_size_bytes.is_finite() && min_size_bytes > 0.0 {
        min_size_bytes as u64
    } else {
        0
    };
    crate::health::analyze_health(arena, scan_id, &node_path, min_age_days, min_bytes)
}

/// Removes a deleted file or directory from the cached scan tree without rescanning the disk.
pub fn remove_path(scan_id: u32, target_path: String) -> bool {
    let job = registry()
        .lock()
        .ok()
        .and_then(|map| map.get(&scan_id).cloned());
    let Some(job) = job else {
        return false;
    };
    job.touch();
    let Ok(mut guard) = job.arena.lock() else {
        return false;
    };
    let Some(arena) = guard.as_mut() else {
        return false;
    };
    arena.remove_path(&target_path)
}
