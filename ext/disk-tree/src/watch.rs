//! Lightweight per-scan recursive directory change watcher backed by Windows
//! `ReadDirectoryChangesW` with overlapped I/O and immediate cancel-on-stop semantics.
//!
//! Tracks only an atomic change counter per active `DiskTree` scan tab — no event history,
//! no background Windows service dependency, and instant handle release when a tab closes.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

const MAX_WATCHERS: usize = 6;
const MONOTONIC_EPOCH_OFFSET_MS: u64 = 1_000_000_000;

fn monotonic_ms() -> u64 {
    static BOOT: OnceLock<Instant> = OnceLock::new();
    MONOTONIC_EPOCH_OFFSET_MS + BOOT.get_or_init(Instant::now).elapsed().as_millis() as u64
}

fn is_ignored_relative_path(rel: &str) -> bool {
    let norm = format!("\\{}", rel.replace('/', "\\").to_ascii_lowercase());
    norm.contains(r"\$recycle.bin\")
        || norm == r"\$recycle.bin"
        || norm.contains(r"\system volume information\")
        || norm == r"\system volume information"
        || norm.contains(r"\windows\prefetch\")
        || norm.contains(r"\windows\logs\")
        || norm.contains(r"\appdata\local\velofiles\")
        || norm.contains(r"\.velofiles_hl_")
}

struct WatchState {
    changed_count: AtomicU32,
    suppress_until_ms: AtomicU64,
}

impl WatchState {
    fn new() -> Self {
        Self {
            changed_count: AtomicU32::new(0),
            suppress_until_ms: AtomicU64::new(0),
        }
    }

    fn record_changes(&self, delta: u32) {
        if delta == 0 {
            return;
        }
        if monotonic_ms() < self.suppress_until_ms.load(Ordering::Acquire) {
            return;
        }
        let cur = self.changed_count.load(Ordering::Acquire);
        if cur <= u32::MAX - delta {
            self.changed_count.fetch_add(delta, Ordering::AcqRel);
        } else {
            self.changed_count.store(u32::MAX, Ordering::Release);
        }
    }

    fn suppress_for(&self, duration_ms: u32) {
        let clamped = u64::from(duration_ms.min(30_000));
        self.suppress_until_ms
            .store(monotonic_ms().saturating_add(clamped), Ordering::Release);
        self.changed_count.store(0, Ordering::Release);
    }

    fn count(&self) -> u32 {
        self.changed_count.load(Ordering::Acquire)
    }
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::thread::{self, JoinHandle};

    const INVALID_HANDLE_VALUE: isize = -1;
    const FILE_LIST_DIRECTORY: u32 = 0x0001;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const FILE_SHARE_DELETE: u32 = 0x0000_0004;
    const OPEN_EXISTING: u32 = 3;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
    const NOTIFY_FILTER: u32 = 0x0000_0001 // FILE_NOTIFY_CHANGE_FILE_NAME
        | 0x0000_0002 // FILE_NOTIFY_CHANGE_DIR_NAME
        | 0x0000_0008 // FILE_NOTIFY_CHANGE_SIZE
        | 0x0000_0010; // FILE_NOTIFY_CHANGE_LAST_WRITE
    const WAIT_OBJECT_0: u32 = 0;
    const INFINITE: u32 = 0xFFFF_FFFF;

    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        h_event: isize,
    }

    #[repr(C)]
    struct FileNotifyInformation {
        next_entry_offset: u32,
        action: u32,
        file_name_length: u32,
        file_name: [u16; 1],
    }

    unsafe extern "system" {
        fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *mut c_void,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: *mut c_void,
        ) -> isize;
        fn CreateEventW(
            lp_event_attributes: *mut c_void,
            b_manual_reset: i32,
            b_initial_state: i32,
            lp_name: *const u16,
        ) -> isize;
        fn SetEvent(h_event: isize) -> i32;
        fn ResetEvent(h_event: isize) -> i32;
        fn CloseHandle(h_object: isize) -> i32;
        fn CancelIoEx(h_file: isize, lp_overlapped: *const Overlapped) -> i32;
        fn ReadDirectoryChangesW(
            h_directory: isize,
            lp_buffer: *mut c_void,
            n_buffer_length: u32,
            b_watch_subtree: i32,
            dw_notify_filter: u32,
            lp_bytes_returned: *mut u32,
            lp_overlapped: *mut Overlapped,
            lp_completion_routine: *const c_void,
        ) -> i32;
        fn GetOverlappedResult(
            h_file: isize,
            lp_overlapped: *const Overlapped,
            lp_number_of_bytes_transferred: *mut u32,
            b_wait: i32,
        ) -> i32;
        fn WaitForMultipleObjects(
            n_count: u32,
            lp_handles: *const isize,
            b_wait_all: i32,
            dw_milliseconds: u32,
        ) -> u32;
    }

    pub(super) struct SubtreeWatcher {
        pub(super) state: Arc<WatchState>,
        stop_flag: Arc<AtomicBool>,
        stop_event: isize,
        thread: Option<JoinHandle<()>>,
    }

    impl SubtreeWatcher {
        pub(super) fn spawn(root_path: String) -> Option<Self> {
            let p = Path::new(&root_path);
            if !p.is_dir() {
                return None;
            }
            let wide: Vec<u16> = p.as_os_str().encode_wide().chain(Some(0)).collect();
            let dir_handle = unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    FILE_LIST_DIRECTORY,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    std::ptr::null_mut(),
                    OPEN_EXISTING,
                    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
                    std::ptr::null_mut(),
                )
            };
            if dir_handle == INVALID_HANDLE_VALUE || dir_handle == 0 {
                return None;
            }

            let io_event = unsafe { CreateEventW(std::ptr::null_mut(), 1, 0, std::ptr::null()) };
            if io_event == 0 {
                unsafe {
                    CloseHandle(dir_handle);
                }
                return None;
            }

            let stop_event = unsafe { CreateEventW(std::ptr::null_mut(), 1, 0, std::ptr::null()) };
            if stop_event == 0 {
                unsafe {
                    CloseHandle(io_event);
                    CloseHandle(dir_handle);
                }
                return None;
            }

            let state = Arc::new(WatchState::new());
            let stop_flag = Arc::new(AtomicBool::new(false));
            let loop_state = Arc::clone(&state);
            let loop_stop = Arc::clone(&stop_flag);

            let thread = match thread::Builder::new()
                .name("disktree-subtree-watch".into())
                .spawn(move || {
                    watch_loop(dir_handle, io_event, stop_event, loop_stop, loop_state);
                }) {
                Ok(t) => t,
                Err(_) => {
                    unsafe {
                        CloseHandle(stop_event);
                        CloseHandle(io_event);
                        CloseHandle(dir_handle);
                    }
                    return None;
                }
            };

            Some(Self {
                state,
                stop_flag,
                stop_event,
                thread: Some(thread),
            })
        }

        pub(super) fn signal_stop(&self) {
            self.stop_flag.store(true, Ordering::Release);
            unsafe {
                SetEvent(self.stop_event);
            }
        }

        pub(super) fn stop(mut self) {
            self.signal_stop();
            if let Some(handle) = self.thread.take() {
                let _ = handle.join();
            }
            unsafe {
                CloseHandle(self.stop_event);
            }
        }
    }

    fn count_relevant_records(buf: &[u8], transferred: usize) -> u32 {
        if transferred == 0 {
            // Kernel notification buffer overflow: changes definitely occurred.
            return 1;
        }
        let mut count = 0u32;
        let mut offset = 0usize;
        let header_size = std::mem::offset_of!(FileNotifyInformation, file_name);
        while offset + header_size <= transferred {
            let info = unsafe { &*(buf.as_ptr().add(offset) as *const FileNotifyInformation) };
            let name_bytes = info.file_name_length as usize;
            let name_start = offset + header_size;
            if name_bytes > 0 && name_start + name_bytes <= transferred {
                let utf16_len = name_bytes / 2;
                let name_ptr = unsafe { buf.as_ptr().add(name_start) as *const u16 };
                let name_slice = unsafe { std::slice::from_raw_parts(name_ptr, utf16_len) };
                let rel = String::from_utf16_lossy(name_slice);
                if !rel.is_empty() && !is_ignored_relative_path(&rel) {
                    count = count.saturating_add(1);
                }
            }
            if info.next_entry_offset == 0 {
                break;
            }
            let next = offset.saturating_add(info.next_entry_offset as usize);
            if next <= offset || next >= transferred {
                break;
            }
            offset = next;
        }
        count
    }

    fn watch_loop(
        dir_handle: isize,
        io_event: isize,
        stop_event: isize,
        stop_flag: Arc<AtomicBool>,
        state: Arc<WatchState>,
    ) {
        let mut buf = vec![0u8; 32 * 1024];
        let mut overlapped = Box::new(Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            h_event: io_event,
        });
        // Place `stop_event` at index 0 so stop requests always win over a write flood.
        let handles = [stop_event, io_event];

        loop {
            if stop_flag.load(Ordering::Acquire) {
                break;
            }
            overlapped.internal = 0;
            overlapped.internal_high = 0;
            overlapped.offset = 0;
            overlapped.offset_high = 0;
            overlapped.h_event = io_event;

            unsafe {
                ResetEvent(io_event);
            }

            let ok = unsafe {
                ReadDirectoryChangesW(
                    dir_handle,
                    buf.as_mut_ptr().cast::<c_void>(),
                    buf.len() as u32,
                    1, // watch entire scanned subtree recursively
                    NOTIFY_FILTER,
                    std::ptr::null_mut(),
                    &mut *overlapped as *mut Overlapped,
                    std::ptr::null(),
                )
            };
            if ok == 0 {
                break;
            }

            let wait = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) };
            if wait == WAIT_OBJECT_0 + 1 && !stop_flag.load(Ordering::Acquire) {
                let mut transferred: u32 = 0;
                let got = unsafe {
                    GetOverlappedResult(
                        dir_handle,
                        &*overlapped as *const Overlapped,
                        &mut transferred,
                        0,
                    )
                };
                if got == 0 {
                    // Watched directory may have been deleted/unmounted; signal once and stop.
                    state.record_changes(1);
                    break;
                }
                let relevant = count_relevant_records(&buf, transferred as usize);
                state.record_changes(relevant);
            } else {
                // Cancel pending overlapped I/O and wait for completion before freeing `buf` / `overlapped`.
                unsafe {
                    let cancelled = CancelIoEx(dir_handle, &*overlapped as *const Overlapped);
                    if cancelled != 0 {
                        let mut transferred: u32 = 0;
                        let _ = GetOverlappedResult(
                            dir_handle,
                            &*overlapped as *const Overlapped,
                            &mut transferred,
                            1,
                        );
                    }
                }
                break;
            }
        }

        unsafe {
            CloseHandle(io_event);
            CloseHandle(dir_handle);
        }
    }
}

#[cfg(not(windows))]
mod win {
    use super::*;

    pub(super) struct SubtreeWatcher {
        pub(super) state: Arc<WatchState>,
    }

    impl SubtreeWatcher {
        pub(super) fn spawn(_root_path: String) -> Option<Self> {
            Some(Self {
                state: Arc::new(WatchState::new()),
            })
        }

        pub(super) fn signal_stop(&self) {}
        pub(super) fn stop(self) {}
    }
}

fn watchers() -> &'static Mutex<HashMap<u32, win::SubtreeWatcher>> {
    static MAP: OnceLock<Mutex<HashMap<u32, win::SubtreeWatcher>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Starts a lightweight recursive change watcher for `scan_id` on `root_path` if not already
/// watching `scan_id`, preserving any accumulated external-change count across tab switches.
pub fn start_watch(scan_id: u32, root_path: String) -> bool {
    if let Ok(map) = watchers().lock()
        && map.contains_key(&scan_id)
    {
        return true;
    }
    let Some(watcher) = win::SubtreeWatcher::spawn(root_path) else {
        return false;
    };
    let evicted = {
        let Ok(mut map) = watchers().lock() else {
            watcher.stop();
            return false;
        };
        let mut to_stop = Vec::new();
        while map.len() >= MAX_WATCHERS {
            if let Some(&oldest_id) = map.keys().min() {
                if let Some(old) = map.remove(&oldest_id) {
                    to_stop.push(old);
                }
            } else {
                break;
            }
        }
        map.insert(scan_id, watcher);
        to_stop
    };
    for old in evicted {
        old.stop();
    }
    true
}

/// Returns the number of observed external filesystem changes under `scan_id` since scan completion.
pub fn poll_changes(scan_id: u32) -> u32 {
    watchers()
        .lock()
        .ok()
        .and_then(|map| map.get(&scan_id).map(|w| w.state.count()))
        .unwrap_or(0)
}

/// Resets the change counter to 0 and suppresses incoming watcher notifications for `duration_ms`
/// (used while DiskTree performs its own delete or hardlink-merge mutations).
pub fn suppress_watch(scan_id: u32, duration_ms: u32) {
    if let Ok(map) = watchers().lock()
        && let Some(w) = map.get(&scan_id)
    {
        w.state.suppress_for(duration_ms);
    }
}

/// Immediately stops and frees the directory watcher associated with `scan_id`.
pub fn stop_watch(scan_id: u32) {
    let removed = watchers().lock().ok().and_then(|mut map| map.remove(&scan_id));
    if let Some(w) = removed {
        w.stop();
    }
}

/// Immediately stops and frees all active DiskTree directory watchers.
pub fn stop_all() {
    let drained: Vec<win::SubtreeWatcher> = watchers()
        .lock()
        .map(|mut map| map.drain().map(|(_, w)| w).collect())
        .unwrap_or_default();
    for w in &drained {
        w.signal_stop();
    }
    for w in drained {
        w.stop();
    }
}
