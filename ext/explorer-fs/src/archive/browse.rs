use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufReader, Read};
use std::path::Path;
use std::time::UNIX_EPOCH;

use flate2::read::GzDecoder;
use zip::ZipArchive;

use crate::types::{DirListing, FileEntry};

use super::{
    archive_worker_threads, classify_rar_error, classify_sevenz_error, decode_zip_name_bytes,
    has_non_empty_password, invalid_password_err, is_tar_archive, normalize_rel_entry,
    open_rar_archive, open_zip_entry, safe_join, sevenz_password,
};

fn collect_tar_entries<R: Read>(reader: R) -> Result<Vec<(String, bool, f64)>, String> {
    let mut archive = tar::Archive::new(reader);
    let entries = archive
        .entries()
        .map_err(|e| format!("Could not read TAR entries: {e}"))?;
    let mut raw_entries = Vec::new();
    for entry_res in entries {
        let Ok(entry) = entry_res else {
            continue;
        };
        let Ok(path) = entry.path() else {
            continue;
        };
        let norm = normalize_rel_entry(&path.to_string_lossy());
        if norm.is_empty() {
            continue;
        }
        let is_dir = entry.header().entry_type().is_dir();
        let size = if is_dir { 0.0 } else { entry.size() as f64 };
        raw_entries.push((norm, is_dir, size));
    }
    Ok(raw_entries)
}

pub(super) fn list_tar_entries_raw(src: &Path, lower: &str) -> Result<Vec<(String, bool, f64)>, String> {
    if lower.ends_with(".tar") {
        let file = File::open(src).map_err(|e| format!("Could not open TAR archive: {e}"))?;
        collect_tar_entries(BufReader::new(file))
    } else if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
        let file = File::open(src).map_err(|e| format!("Could not open TAR.GZ archive: {e}"))?;
        collect_tar_entries(GzDecoder::new(BufReader::new(file)))
    } else if lower.ends_with(".tar.bz2") || lower.ends_with(".tbz2") {
        let file = File::open(src).map_err(|e| format!("Could not open TAR.BZ2 archive: {e}"))?;
        collect_tar_entries(bzip2_rs::DecoderReader::new(BufReader::new(file)))
    } else if lower.ends_with(".tar.xz") || lower.ends_with(".txz") {
        let file = File::open(src).map_err(|e| format!("Could not open TAR.XZ archive: {e}"))?;
        let decoder = lzma_rust2::XzReader::new(BufReader::with_capacity(64 * 1024, file), true);
        collect_tar_entries(decoder)
    } else if lower.ends_with(".tar.zst") || lower.ends_with(".tzst") {
        let file = File::open(src).map_err(|e| format!("Could not open TAR.ZST archive: {e}"))?;
        let decoder = ruzstd::StreamingDecoder::new(BufReader::new(file))
            .map_err(|e| format!("Could not open ZST stream: {e}"))?;
        collect_tar_entries(decoder)
    } else {
        Err("Unsupported TAR archive format.".to_owned())
    }
}

pub(super) fn list_rar_entries_raw(
    src: &Path,
    password: Option<&str>,
) -> Result<Vec<(String, bool, f64)>, String> {
    let archive = open_rar_archive(src, password)?;
    let mut entries = Vec::with_capacity(archive.len());
    for member in archive.entries() {
        let norm = normalize_rel_entry(&member.name);
        if norm.is_empty() {
            continue;
        }
        let size = if member.is_directory {
            0.0
        } else {
            member.unpacked_size.unwrap_or(0) as f64
        };
        entries.push((norm, member.is_directory, size));
    }
    Ok(entries)
}

/// Lists direct children (virtual folders and files) inside `.zip`, `.3mf`, `.7z`, `.tar.*`, or `.rar`.
pub fn list_archive_dir(
    archive_path: &str,
    inner_dir: &str,
    password: Option<&str>,
) -> Result<DirListing, String> {
    let src = Path::new(archive_path);
    if !src.is_file() {
        return Err(format!("Archive “{archive_path}” does not exist."));
    }
    let archive_modified_ms = fs::metadata(src)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0);

    let lower = archive_path.to_ascii_lowercase();
    let has_pw = has_non_empty_password(password);
    let mut raw_entries: Vec<(String, bool, f64)> = Vec::new();

    if lower.ends_with(".zip") || lower.ends_with(".3mf") {
        let file = File::open(src).map_err(|e| format!("Could not open archive: {e}"))?;
        let mut archive =
            ZipArchive::new(file).map_err(|e| format!("Invalid ZIP/3MF archive: {e}"))?;
        for i in 0..archive.len() {
            if let Ok(entry) = archive.by_index_raw(i) {
                let decoded_name = decode_zip_name_bytes(entry.name_raw(), entry.name());
                raw_entries.push((
                    normalize_rel_entry(&decoded_name),
                    entry.is_dir(),
                    if entry.is_dir() { 0.0 } else { entry.size() as f64 },
                ));
            }
        }
    } else if lower.ends_with(".7z") {
        let reader = sevenz_rust2::ArchiveReader::open(src, sevenz_password(password))
            .map_err(|e| classify_sevenz_error(&e, has_pw))?;
        for entry in &reader.archive().files {
            raw_entries.push((
                normalize_rel_entry(entry.name()),
                entry.is_directory(),
                if entry.is_directory() {
                    0.0
                } else {
                    entry.size() as f64
                },
            ));
        }
    } else if is_tar_archive(&lower) {
        raw_entries = list_tar_entries_raw(src, &lower)?;
    } else if lower.ends_with(".rar") {
        raw_entries = list_rar_entries_raw(src, password)?;
    } else {
        return Err(
            "Virtual directory browsing is supported for .zip, .7z, .3mf, .tar.*, and .rar archives."
                .to_owned(),
        );
    }

    let prefix = normalize_rel_entry(inner_dir);
    let prefix_slash = if prefix.is_empty() {
        String::new()
    } else {
        format!("{prefix}/")
    };

    let mut children: BTreeMap<String, (bool, f64)> = BTreeMap::new();
    for (norm, is_dir, size) in raw_entries {
        if norm.is_empty() {
            continue;
        }
        let rest = if prefix.is_empty() {
            norm.as_str()
        } else if let Some(stripped) = norm.strip_prefix(&prefix_slash) {
            stripped
        } else {
            continue;
        };
        if rest.is_empty() {
            continue;
        }

        if let Some(slash) = rest.find('/') {
            let child_name = &rest[..slash];
            if !child_name.is_empty() {
                children.insert(child_name.to_owned(), (true, 0.0));
            }
        } else if is_dir {
            children.insert(rest.to_owned(), (true, 0.0));
        } else {
            children.entry(rest.to_owned()).or_insert((false, size));
        }
    }

    let current_virtual = if prefix.is_empty() {
        format!("archive://{archive_path}")
    } else {
        format!("archive://{archive_path}|{prefix}")
    };

    let entries = children
        .into_iter()
        .map(|(name, (is_dir, size))| {
            let rel = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            let ext = if is_dir {
                String::new()
            } else {
                Path::new(&name)
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.to_ascii_lowercase())
                    .unwrap_or_default()
            };
            FileEntry {
                name,
                path: format!("archive://{archive_path}|{rel}"),
                is_dir,
                is_hidden: false,
                size,
                modified_ms: archive_modified_ms,
                kind: crate::ops::classify_kind(is_dir, &ext),
                extension: ext,
                has_custom_icon: None,
            }
        })
        .collect();

    Ok(DirListing {
        path: current_virtual,
        entries,
    })
}

fn match_selected_target(entry_norm: &str, targets: &[String]) -> Option<(String, String)> {
    for target in targets {
        if entry_norm == target {
            let file_or_dir_name = target.rsplit('/').next().unwrap_or(target).to_owned();
            return Some((file_or_dir_name.clone(), file_or_dir_name));
        }
        let target_slash = format!("{target}/");
        if let Some(rest) = entry_norm.strip_prefix(&target_slash) {
            let folder_name = target.rsplit('/').next().unwrap_or(target);
            let rel_out = if rest.is_empty() {
                folder_name.to_owned()
            } else {
                format!("{folder_name}/{rest}")
            };
            return Some((folder_name.to_owned(), rel_out));
        }
    }
    None
}

fn extract_tar_entries_selective<R: Read>(
    reader: R,
    targets: &[String],
    dest: &Path,
    push_top: &mut impl FnMut(&str),
) -> Result<(), String> {
    let mut archive = tar::Archive::new(reader);
    let entries = archive
        .entries()
        .map_err(|e| format!("Could not read TAR entries: {e}"))?;
    for entry_res in entries {
        let mut entry = entry_res.map_err(|e| format!("Invalid TAR entry: {e}"))?;
        let rel = entry
            .path()
            .map_err(|e| format!("Invalid TAR path: {e}"))?
            .into_owned();
        let entry_norm = normalize_rel_entry(&rel.to_string_lossy());
        if entry_norm.is_empty() {
            continue;
        }
        let Some((top_name, rel_out)) = match_selected_target(&entry_norm, targets) else {
            continue;
        };
        let out_path = safe_join(dest, Path::new(&rel_out))?;
        if entry.header().entry_type().is_dir() {
            fs::create_dir_all(&out_path)
                .map_err(|e| format!("Could not create directory: {e}"))?;
        } else if entry.header().entry_type().is_file() {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("Could not create parent directory: {e}"))?;
            }
            let mut out_file =
                File::create(&out_path).map_err(|e| format!("Could not write file: {e}"))?;
            io::copy(&mut entry, &mut out_file)
                .map_err(|e| format!("Could not extract file: {e}"))?;
        }
        push_top(&top_name);
    }
    Ok(())
}

fn extract_rar_entries_selective(
    src: &Path,
    targets: &[String],
    dest: &Path,
    password: Option<&str>,
    push_top: &mut impl FnMut(&str),
) -> Result<(), String> {
    let has_pw = has_non_empty_password(password);
    let mut archive = open_rar_archive(src, password)?;
    let matched_members: Vec<(usize, String, String, bool)> = archive
        .entries()
        .enumerate()
        .filter_map(|(idx, member)| {
            let entry_norm = normalize_rel_entry(&member.name);
            if entry_norm.is_empty() {
                return None;
            }
            let (top_name, rel_out) = match_selected_target(&entry_norm, targets)?;
            Some((idx, top_name, rel_out, member.is_directory))
        })
        .collect();

    for (idx, top_name, rel_out, is_dir) in matched_members {
        let out_path = safe_join(dest, Path::new(&rel_out))?;
        if is_dir {
            fs::create_dir_all(&out_path)
                .map_err(|e| format!("Could not create directory: {e}"))?;
        } else {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("Could not create parent directory: {e}"))?;
            }
            let mut out_file =
                File::create(&out_path).map_err(|e| format!("Could not write file: {e}"))?;
            let copy_res = archive
                .by_index(idx)
                .and_then(|entry| entry.copy_to(&mut out_file))
                .map_err(|e| classify_rar_error(&e, has_pw));
            if let Err(err) = copy_res {
                let _ = fs::remove_file(&out_path);
                return Err(err);
            }
        }
        push_top(&top_name);
    }
    Ok(())
}

/// Extracts specific inner file or folder paths from `.zip`, `.3mf`, `.7z`, `.tar.*`, or `.rar` into `dest_dir`,
/// returning the top-level created paths inside `dest_dir`.
pub fn extract_archive_entries(
    archive_path: &str,
    entry_paths: &[String],
    dest_dir: &str,
    password: Option<&str>,
) -> Result<Vec<String>, String> {
    let src = Path::new(archive_path);
    if !src.is_file() {
        return Err(format!("Archive “{archive_path}” does not exist."));
    }
    let dest = Path::new(dest_dir);
    if !dest.is_dir() {
        return Err(format!("Destination “{dest_dir}” is not a directory."));
    }

    let targets: Vec<String> = entry_paths
        .iter()
        .map(|s| normalize_rel_entry(s))
        .filter(|s| !s.is_empty())
        .collect();
    if targets.is_empty() {
        return Err("No archive entries specified for extraction.".to_owned());
    }

    let lower = archive_path.to_ascii_lowercase();
    let has_pw = has_non_empty_password(password);
    let mut created_top: Vec<String> = Vec::new();
    let mut seen_top: HashSet<String> = HashSet::new();
    let mut push_top = |top_name: &str| {
        let top_path = dest.join(top_name);
        let key = top_path.to_string_lossy().to_ascii_lowercase();
        if seen_top.insert(key) {
            created_top.push(top_path.to_string_lossy().into_owned());
        }
    };

    if lower.ends_with(".zip") || lower.ends_with(".3mf") {
        let file = File::open(src).map_err(|e| format!("Could not open archive: {e}"))?;
        let mut archive =
            ZipArchive::new(file).map_err(|e| format!("Invalid ZIP/3MF archive: {e}"))?;
        let mut matched: Vec<(usize, String, String, bool, bool)> = Vec::new();
        for i in 0..archive.len() {
            let raw = archive
                .by_index_raw(i)
                .map_err(|e| format!("Could not read ZIP entry: {e}"))?;
            let decoded_name = decode_zip_name_bytes(raw.name_raw(), raw.name());
            let entry_norm = normalize_rel_entry(&decoded_name);
            if entry_norm.is_empty() {
                continue;
            }
            if let Some((top_name, rel_out)) = match_selected_target(&entry_norm, &targets) {
                matched.push((i, top_name, rel_out, raw.is_dir(), raw.encrypted()));
            }
        }
        for (i, top_name, rel_out, is_dir, encrypted) in matched {
            let out_path = safe_join(dest, Path::new(&rel_out))?;
            if is_dir {
                fs::create_dir_all(&out_path)
                    .map_err(|e| format!("Could not create directory: {e}"))?;
            } else {
                let mut entry = open_zip_entry(&mut archive, i, encrypted, password)?;
                if let Some(parent) = out_path.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("Could not create parent directory: {e}"))?;
                }
                let mut out_file =
                    File::create(&out_path).map_err(|e| format!("Could not write file: {e}"))?;
                if let Err(e) = io::copy(&mut entry, &mut out_file) {
                    let _ = fs::remove_file(&out_path);
                    if encrypted {
                        return Err(invalid_password_err(&format!(
                            "Incorrect password or corrupted ZIP entry: {e}"
                        )));
                    }
                    return Err(format!("Could not extract file: {e}"));
                }
            }
            push_top(&top_name);
        }
    } else if lower.ends_with(".7z") {
        let mut reader = sevenz_rust2::ArchiveReader::open(src, sevenz_password(password))
            .map_err(|e| classify_sevenz_error(&e, has_pw))?;
        reader.set_thread_count(archive_worker_threads(8));
        let mut op_err: Option<String> = None;
        let res = reader.for_each_entries(|entry, entry_reader| {
            let entry_norm = normalize_rel_entry(entry.name());
            if entry_norm.is_empty() {
                return Ok(true);
            }
            let Some((top_name, rel_out)) = match_selected_target(&entry_norm, &targets) else {
                return Ok(true);
            };
            let out_path = match safe_join(dest, Path::new(&rel_out)) {
                Ok(p) => p,
                Err(msg) => {
                    op_err = Some(msg);
                    return Ok(false);
                }
            };
            if entry.is_directory() {
                if let Err(e) = fs::create_dir_all(&out_path) {
                    op_err = Some(format!("Could not create directory: {e}"));
                    return Ok(false);
                }
            } else {
                if let Some(parent) = out_path.parent()
                    && let Err(e) = fs::create_dir_all(parent)
                {
                    op_err = Some(format!("Could not create parent directory: {e}"));
                    return Ok(false);
                }
                let mut out_file = match File::create(&out_path) {
                    Ok(f) => f,
                    Err(e) => {
                        op_err = Some(format!("Could not write file: {e}"));
                        return Ok(false);
                    }
                };
                if let Err(e) = io::copy(entry_reader, &mut out_file) {
                    let _ = fs::remove_file(&out_path);
                    op_err = Some(if has_pw {
                        invalid_password_err(&format!("Incorrect password for 7z archive: {e}"))
                    } else {
                        format!("Could not extract file: {e}")
                    });
                    return Ok(false);
                }
            }
            push_top(&top_name);
            Ok(true)
        });
        if let Some(err) = op_err {
            return Err(err);
        }
        res.map_err(|e| classify_sevenz_error(&e, has_pw))?;
    } else if lower.ends_with(".tar") {
        let file = File::open(src).map_err(|e| format!("Could not open TAR archive: {e}"))?;
        extract_tar_entries_selective(BufReader::new(file), &targets, dest, &mut push_top)?;
    } else if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
        let file = File::open(src).map_err(|e| format!("Could not open TAR.GZ archive: {e}"))?;
        extract_tar_entries_selective(
            GzDecoder::new(BufReader::new(file)),
            &targets,
            dest,
            &mut push_top,
        )?;
    } else if lower.ends_with(".tar.bz2") || lower.ends_with(".tbz2") {
        let file = File::open(src).map_err(|e| format!("Could not open TAR.BZ2 archive: {e}"))?;
        extract_tar_entries_selective(
            bzip2_rs::DecoderReader::new(BufReader::new(file)),
            &targets,
            dest,
            &mut push_top,
        )?;
    } else if lower.ends_with(".tar.xz") || lower.ends_with(".txz") {
        let file = File::open(src).map_err(|e| format!("Could not open TAR.XZ archive: {e}"))?;
        let decoder = lzma_rust2::XzReader::new(BufReader::with_capacity(64 * 1024, file), true);
        extract_tar_entries_selective(decoder, &targets, dest, &mut push_top)?;
    } else if lower.ends_with(".tar.zst") || lower.ends_with(".tzst") {
        let file = File::open(src).map_err(|e| format!("Could not open TAR.ZST archive: {e}"))?;
        let decoder = ruzstd::StreamingDecoder::new(BufReader::new(file))
            .map_err(|e| format!("Could not open ZST stream: {e}"))?;
        extract_tar_entries_selective(decoder, &targets, dest, &mut push_top)?;
    } else if lower.ends_with(".rar") {
        extract_rar_entries_selective(src, &targets, dest, password, &mut push_top)?;
    } else {
        return Err(
            "Selective extraction is supported for .zip, .7z, .3mf, .tar.*, and .rar archives."
                .to_owned(),
        );
    }

    if created_top.is_empty() {
        return Err("None of the selected entries were found in the archive.".to_owned());
    }
    Ok(created_top)
}
