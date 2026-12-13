//! Graceful non-elevated parallel indexer for user folders & current workspace.
//!
//! Runs when the process is not elevated as Administrator so file search still works
//! immediately out of the box before the user opts to restart as Admin for full-disk NTFS MFT.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::volume::{NTFS_ROOT_FRN, VolumeIndex};

const MAX_FALLBACK_ENTRIES_PER_ROOT: usize = 45_000;
const MAX_FALLBACK_DEPTH: u32 = 8;

/// Scans standard user folders and current workspace in parallel without Administrator privileges.
pub fn scan_user_folders() -> Vec<VolumeIndex> {
    let roots = resolve_fallback_roots();
    std::thread::scope(|scope| {
        let handles: Vec<_> = roots
            .into_iter()
            .map(|root| scope.spawn(move || scan_single_root(&root)))
            .collect();
        handles
            .into_iter()
            .filter_map(|h| h.join().ok())
            .filter(|v| !v.entries.is_empty())
            .collect()
    })
}

fn resolve_fallback_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut seen = HashSet::new();

    let mut push_unique = |p: PathBuf| {
        if !p.exists() || !p.is_dir() {
            return;
        }
        let key = p.to_string_lossy().to_lowercase();
        if seen.insert(key) {
            roots.push(p);
        }
    };

    if let Ok(cwd) = std::env::current_dir() {
        push_unique(cwd);
    }

    #[cfg(windows)]
    {
        use windows::Win32::System::Com::CoTaskMemFree;
        use windows::Win32::UI::Shell::{
            FOLDERID_Desktop, FOLDERID_Documents, FOLDERID_Downloads, FOLDERID_Music,
            FOLDERID_Pictures, FOLDERID_Videos, KF_FLAG_DEFAULT, SHGetKnownFolderPath,
        };
        for guid in [
            &FOLDERID_Desktop,
            &FOLDERID_Documents,
            &FOLDERID_Downloads,
            &FOLDERID_Pictures,
            &FOLDERID_Music,
            &FOLDERID_Videos,
        ] {
            if let Ok(pwstr) = unsafe { SHGetKnownFolderPath(guid, KF_FLAG_DEFAULT, None) } {
                let path_str = unsafe { pwstr.to_string() }.ok();
                unsafe { CoTaskMemFree(Some(pwstr.0.cast())) };
                if let Some(p) = path_str.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()) {
                    push_unique(PathBuf::from(p));
                }
            }
        }
    }

    if let Ok(profile) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        let home = PathBuf::from(profile);
        for sub in ["Desktop", "Documents", "Downloads", "Pictures", "Music", "Videos"] {
            push_unique(home.join(sub));
        }
    }

    roots
}

fn should_skip_dir(name: &str) -> bool {
    name.eq_ignore_ascii_case("node_modules")
        || name.eq_ignore_ascii_case(".git")
        || name.eq_ignore_ascii_case(".nsh")
        || name.eq_ignore_ascii_case("target")
        || name.eq_ignore_ascii_case("$Recycle.Bin")
        || name.eq_ignore_ascii_case("System Volume Information")
}

fn scan_single_root(root: &Path) -> VolumeIndex {
    let mut vol = VolumeIndex::new(root.to_string_lossy().into_owned());
    let mut next_frn: u64 = NTFS_ROOT_FRN + 1;
    let mut stack: Vec<(PathBuf, u64, u32)> = vec![(root.to_path_buf(), NTFS_ROOT_FRN, 0)];

    while let Some((dir, parent_frn, depth)) = stack.pop() {
        if depth > MAX_FALLBACK_DEPTH || vol.entries.len() >= MAX_FALLBACK_ENTRIES_PER_ROOT {
            continue;
        }
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            if vol.entries.len() >= MAX_FALLBACK_ENTRIES_PER_ROOT {
                break;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            // Avoid symlink loops.
            if ft.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.is_empty() {
                continue;
            }
            let is_dir = ft.is_dir();
            let frn = next_frn;
            next_frn += 1;

            vol.push_bulk(frn, parent_frn, &name, is_dir);

            if is_dir && depth < MAX_FALLBACK_DEPTH && !should_skip_dir(&name) {
                stack.push((entry.path(), frn, depth + 1));
            }
        }
    }

    vol.finalize_scan();
    vol
}
