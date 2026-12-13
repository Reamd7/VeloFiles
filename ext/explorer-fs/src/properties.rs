use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::time::UNIX_EPOCH;

use nsh_core::prelude::*;
use sha2::{Digest, Sha256};

/// Detailed properties for a file or folder (including recursive folder statistics).
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct EntryProperties {
    /// Entry display name.
    pub name: String,
    /// Full path on disk.
    pub path: String,
    /// Parent directory path (empty for filesystem roots).
    pub parent_path: String,
    /// Whether this entry is a directory.
    pub is_dir: bool,
    /// Whether this entry is read-only.
    pub is_readonly: bool,
    /// Whether this entry is hidden.
    pub is_hidden: bool,
    /// Total size in bytes (recursive for directories).
    pub total_bytes: f64,
    /// Recursive file count (1 for files, recursive total for directories).
    pub file_count: u32,
    /// Recursive subdirectory count (0 for files).
    pub folder_count: u32,
    /// Created timestamp in Unix epoch ms (0 if unavailable).
    pub created_ms: f64,
    /// Modified timestamp in Unix epoch ms (0 if unavailable).
    pub modified_ms: f64,
}

/// Inspects metadata and (for directories) recursively computes total size, file count, and folder count.
pub fn inspect_properties(path: &str) -> Result<EntryProperties, String> {
    let target = Path::new(path);
    let meta = fs::metadata(target).map_err(|e| format!("Cannot inspect “{path}”: {e}"))?;

    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_owned())
        .unwrap_or_else(|| path.to_owned());
    let parent_path = target
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();

    let is_dir = meta.is_dir();
    let is_readonly = meta.permissions().readonly();
    let is_hidden = is_path_hidden(&name, &meta);

    let created_ms = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0);
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0);

    let (total_bytes, file_count, folder_count) = if is_dir {
        walk_dir_stats(target)
    } else {
        (meta.len() as f64, 1, 0)
    };

    Ok(EntryProperties {
        name,
        path: path.to_owned(),
        parent_path,
        is_dir,
        is_readonly,
        is_hidden,
        total_bytes,
        file_count,
        folder_count,
        created_ms,
        modified_ms,
    })
}

/// Computes the lowercase hex SHA-256 checksum of a file.
pub fn compute_sha256(path: &str) -> Result<String, String> {
    let target = Path::new(path);
    let mut file = File::open(target).map_err(|e| format!("Cannot open “{path}”: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("Failed reading file for SHA-256: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    Ok(hex)
}

fn walk_dir_stats(dir: &Path) -> (f64, u32, u32) {
    let mut total_bytes = 0.0f64;
    let mut files = 0u32;
    let mut folders = 0u32;
    let mut stack = vec![dir.to_path_buf()];

    while let Some(current) = stack.pop() {
        let Ok(entries) = fs::read_dir(&current) else {
            continue;
        };
        for item in entries.flatten() {
            let Ok(meta) = item.metadata() else {
                continue;
            };
            if meta.is_dir() {
                folders = folders.saturating_add(1);
                stack.push(item.path());
            } else {
                files = files.saturating_add(1);
                total_bytes += meta.len() as f64;
            }
        }
    }

    (total_bytes, files, folders)
}

fn is_path_hidden(name: &str, meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        let _ = name;
        (meta.file_attributes() & FILE_ATTRIBUTE_HIDDEN) != 0
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        name.starts_with('.')
    }
}
