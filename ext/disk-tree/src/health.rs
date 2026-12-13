use std::time::{Instant, SystemTime, UNIX_EPOCH};

use crate::tree::DiskArena;
use crate::types::{HealthCategorySummary, HealthFindingItem, HealthReport};

const SECS_PER_DAY: u64 = 86_400;
const MAX_HEALTH_ITEMS: usize = 300;
const DEFAULT_MIN_SIZE_BYTES: u64 = 5 * 1024 * 1024; // 5 MB

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn idle_days(modified_secs: u64, now_secs: u64) -> u32 {
    if modified_secs == 0 || now_secs <= modified_secs {
        return 0;
    }
    ((now_secs - modified_secs) / SECS_PER_DAY).min(u32::MAX as u64) as u32
}

fn has_sibling_named(arena: &DiskArena, parent_id: usize, target_lower: &str) -> bool {
    for &cid in arena.node_children(parent_id) {
        let c = cid as usize;
        if !arena.node(c).removed && arena.node_name(c).eq_ignore_ascii_case(target_lower) {
            return true;
        }
    }
    false
}

fn has_sibling_any(arena: &DiskArena, parent_id: usize, names_lower: &[&str]) -> bool {
    for &cid in arena.node_children(parent_id) {
        let c = cid as usize;
        if arena.node(c).removed {
            continue;
        }
        let n = arena.node_name(c);
        if names_lower.iter().any(|t| n.eq_ignore_ascii_case(t)) {
            return true;
        }
    }
    false
}

fn has_sibling_ext(arena: &DiskArena, parent_id: usize, exts_lower: &[&str]) -> bool {
    for &cid in arena.node_children(parent_id) {
        let c = cid as usize;
        if arena.node(c).removed || arena.node_is_dir(c) {
            continue;
        }
        let n = arena.node_name(c);
        if let Some((_, ext)) = n.rsplit_once('.')
            && exts_lower.iter().any(|e| ext.eq_ignore_ascii_case(e))
        {
            return true;
        }
    }
    false
}

fn has_child_named(arena: &DiskArena, dir_id: usize, target_lower: &str) -> bool {
    for &cid in arena.node_children(dir_id) {
        let c = cid as usize;
        if !arena.node(c).removed && arena.node_name(c).eq_ignore_ascii_case(target_lower) {
            return true;
        }
    }
    false
}

/// Checks if a directory matches a high-confidence regenerable developer cache / build output rule.
fn match_dev_cache_rule(
    arena: &DiskArena,
    dir_id: usize,
    parent_id: usize,
    name: &str,
) -> Option<(&'static str, &'static str)> {
    let lower = name.to_ascii_lowercase();
    match lower.as_str() {
        "target" => {
            if has_sibling_named(arena, parent_id, "cargo.toml") {
                return Some(("rust_target", "safe"));
            }
            if has_sibling_named(arena, parent_id, "pom.xml") {
                return Some(("maven_target", "safe"));
            }
        }
        "node_modules" => {
            if has_sibling_any(
                arena,
                parent_id,
                &[
                    "package.json",
                    "pnpm-lock.yaml",
                    "yarn.lock",
                    "package-lock.json",
                    "bun.lockb",
                    "bun.lock",
                ],
            ) {
                return Some(("node_modules", "safe"));
            }
        }
        ".next" | ".nuxt" | ".svelte-kit" | ".angular" | ".turbo" | ".parcel-cache" | ".vite" => {
            if has_sibling_named(arena, parent_id, "package.json") {
                return Some(("frontend_cache", "safe"));
            }
        }
        "dist" | "out" | "build" => {
            if has_sibling_any(
                arena,
                parent_id,
                &[
                    "package.json",
                    "tsconfig.json",
                    "vite.config.ts",
                    "vite.config.js",
                    "vite.config.mjs",
                    "cmakelists.txt",
                    "build.gradle",
                    "build.gradle.kts",
                    "settings.gradle",
                    "settings.gradle.kts",
                    "pom.xml",
                    "makefile",
                    "meson.build",
                ],
            ) {
                return Some(("build_output", "review"));
            }
        }
        "__pycache__" | ".pytest_cache" | ".mypy_cache" | ".ruff_cache" | ".tox" => {
            return Some(("python_cache", "safe"));
        }
        ".venv" | "venv" => {
            if has_child_named(arena, dir_id, "pyvenv.cfg")
                || has_sibling_any(
                    arena,
                    parent_id,
                    &["pyproject.toml", "requirements.txt", "setup.py", "pipfile"],
                )
            {
                return Some(("python_venv", "review"));
            }
        }
        ".gradle" => {
            return Some(("gradle_cache", "safe"));
        }
        "pods" => {
            if has_sibling_named(arena, parent_id, "podfile") {
                return Some(("cocoapods", "safe"));
            }
        }
        "deriveddata" => {
            return Some(("xcode_derived", "safe"));
        }
        "obj" | "bin" => {
            if has_sibling_ext(arena, parent_id, &["csproj", "fsproj", "vbproj", "sln"]) {
                return Some(("dotnet_build", "safe"));
            }
        }
        ".vs" => {
            if has_sibling_ext(arena, parent_id, &["sln"]) {
                return Some(("vs_cache", "safe"));
            }
        }
        _ => {
            if lower.starts_with("cmake-build-") {
                return Some(("cmake_build", "safe"));
            }
        }
    }
    None
}

fn archive_stem(name: &str) -> Option<&str> {
    let lower = name.to_ascii_lowercase();
    for compound in [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst"] {
        if lower.ends_with(compound) && name.len() > compound.len() {
            return Some(&name[..name.len() - compound.len()]);
        }
    }
    for single in [".zip", ".7z", ".rar", ".tar", ".tgz"] {
        if lower.ends_with(single) && name.len() > single.len() {
            return Some(&name[..name.len() - single.len()]);
        }
    }
    None
}

fn is_installed_app_path(dir_path_lower: &str) -> bool {
    let with_sep = if dir_path_lower.ends_with(['\\', '/']) {
        dir_path_lower.to_owned()
    } else {
        format!("{dir_path_lower}\\")
    };
    with_sep.contains(r"\windows\")
        || with_sep.contains(r"\program files\")
        || with_sep.contains(r"\program files (x86)\")
        || with_sep.contains(r"\appdata\local\programs\")
        || with_sep.contains("/usr/")
        || with_sep.contains("/applications/")
}

fn is_downloads_or_temp_path(path_lower: &str) -> bool {
    path_lower.contains(r"\downloads")
        || path_lower.contains(r"\desktop")
        || path_lower.contains(r"\temp")
        || path_lower.contains(r"\installers")
        || path_lower.contains("/downloads")
        || path_lower.contains("/desktop")
        || path_lower.contains("/tmp")
}

fn looks_like_installer_exe(name_lower: &str) -> bool {
    let tokens = [
        "setup",
        "install",
        "installer",
        "update",
        "updater",
        "redist",
        "vcredist",
        "x64",
        "x86",
        "arm64",
        "win64",
        "win32",
        "portable",
        "release",
    ];
    tokens.iter().any(|t| name_lower.contains(t))
}

fn find_extracted_sibling_dir(
    arena: &DiskArena,
    parent_id: usize,
    stem: &str,
    archive_size: u64,
) -> Option<(usize, u64)> {
    let min_dir_size = archive_size / 2;
    for &cid in arena.node_children(parent_id) {
        let c = cid as usize;
        let node = arena.node(c);
        if node.removed || !arena.node_is_dir(c) {
            continue;
        }
        if arena.node_name(c).eq_ignore_ascii_case(stem)
            && arena.node_file_count(c) > 0
            && node.size >= min_dir_size
        {
            return Some((c, node.size));
        }
    }
    None
}

pub fn analyze_health(
    arena: &DiskArena,
    scan_id: u32,
    node_path: &str,
    min_age_days: u32,
    min_size_bytes: u64,
) -> Result<HealthReport, String> {
    let started = Instant::now();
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

    let now_secs = now_unix_secs();
    let base_min = if min_size_bytes > 0 {
        min_size_bytes
    } else {
        DEFAULT_MIN_SIZE_BYTES
    };
    let min_cache_bytes = if min_size_bytes == 0 || min_size_bytes == DEFAULT_MIN_SIZE_BYTES {
        1024 * 1024 // >= 1 MB for dev caches under the default 5 MB general threshold
    } else {
        base_min
    };
    let min_installer_bytes = base_min;
    let min_archive_bytes = base_min;
    let min_temp_bytes = base_min.max(10 * 1024 * 1024); // >= 10 MB for dumps/logs
    let log_min_age = min_age_days.min(14);

    let mut findings: Vec<HealthFindingItem> = Vec::new();
    let mut stack: Vec<usize> = vec![root_id];

    while let Some(dir_id) = stack.pop() {
        let dir_node = arena.node(dir_id);
        if dir_node.removed || !arena.node_is_dir(dir_id) {
            continue;
        }
        let dir_path_str = arena.node_path(dir_id);
        let dir_path_lower = dir_path_str.to_ascii_lowercase();
        let in_installed_apps = is_installed_app_path(&dir_path_lower);
        let in_downloads = is_downloads_or_temp_path(&dir_path_lower);

        for &cid in arena.node_children(dir_id) {
            let c_id = cid as usize;
            let node = arena.node(c_id);
            if node.removed || node.size == 0 {
                continue;
            }
            let name = arena.node_name(c_id);

            if arena.node_is_dir(c_id) {
                if let Some((rule_id, risk)) = match_dev_cache_rule(arena, c_id, dir_id, name) {
                    if node.size >= min_cache_bytes {
                        findings.push(HealthFindingItem {
                            path: arena.node_path(c_id),
                            name: name.to_owned(),
                            parent_path: dir_path_str.clone(),
                            is_dir: true,
                            category: "dev_cache".to_owned(),
                            rule_id: rule_id.to_owned(),
                            risk: risk.to_owned(),
                            size: node.size as f64,
                            file_count: arena.node_file_count(c_id) as f64,
                            modified_secs: node.modified_secs as f64,
                            idle_days: idle_days(node.modified_secs, now_secs),
                            related_path: None,
                            related_size: 0.0,
                        });
                    }
                    // Do NOT recurse into matched dev cache folders to avoid double-counting.
                    continue;
                }
                stack.push(c_id);
                continue;
            }

            // Regular file rules
            let file_age = idle_days(node.modified_secs, now_secs);

            // Rule 3: Extracted archive with matching non-empty sibling folder
            if node.size >= min_archive_bytes
                && let Some(stem) = archive_stem(name)
                && let Some((sib_id, sib_size)) =
                    find_extracted_sibling_dir(arena, dir_id, stem, node.size)
            {
                findings.push(HealthFindingItem {
                    path: arena.node_path(c_id),
                    name: name.to_owned(),
                    parent_path: dir_path_str.clone(),
                    is_dir: false,
                    category: "extracted_archive".to_owned(),
                    rule_id: "extracted_archive".to_owned(),
                    risk: "review".to_owned(),
                    size: node.size as f64,
                    file_count: 1.0,
                    modified_secs: node.modified_secs as f64,
                    idle_days: file_age,
                    related_path: Some(arena.node_path(sib_id)),
                    related_size: sib_size as f64,
                });
                continue;
            }

            let ext = name
                .rsplit_once('.')
                .map(|(_, e)| e.to_ascii_lowercase())
                .unwrap_or_default();

            // Rule 2: Old installers & disk images
            if !in_installed_apps && node.size >= min_installer_bytes && file_age >= min_age_days {
                match ext.as_str() {
                    "msi" | "msix" | "msixbundle" | "appx" | "appxbundle" | "msp" | "cab"
                    | "dmg" | "pkg" | "deb" | "rpm" => {
                        findings.push(HealthFindingItem {
                            path: arena.node_path(c_id),
                            name: name.to_owned(),
                            parent_path: dir_path_str.clone(),
                            is_dir: false,
                            category: "old_installer".to_owned(),
                            rule_id: "old_installer_pkg".to_owned(),
                            risk: "safe".to_owned(),
                            size: node.size as f64,
                            file_count: 1.0,
                            modified_secs: node.modified_secs as f64,
                            idle_days: file_age,
                            related_path: None,
                            related_size: 0.0,
                        });
                        continue;
                    }
                    "iso" => {
                        findings.push(HealthFindingItem {
                            path: arena.node_path(c_id),
                            name: name.to_owned(),
                            parent_path: dir_path_str.clone(),
                            is_dir: false,
                            category: "old_installer".to_owned(),
                            rule_id: "old_iso_image".to_owned(),
                            risk: "review".to_owned(),
                            size: node.size as f64,
                            file_count: 1.0,
                            modified_secs: node.modified_secs as f64,
                            idle_days: file_age,
                            related_path: None,
                            related_size: 0.0,
                        });
                        continue;
                    }
                    "exe" => {
                        let name_lower = name.to_ascii_lowercase();
                        let has_inst_name = looks_like_installer_exe(&name_lower);
                        if in_downloads || has_inst_name {
                            let risk = if in_downloads && has_inst_name {
                                "safe"
                            } else {
                                "review"
                            };
                            findings.push(HealthFindingItem {
                                path: arena.node_path(c_id),
                                name: name.to_owned(),
                                parent_path: dir_path_str.clone(),
                                is_dir: false,
                                category: "old_installer".to_owned(),
                                rule_id: "old_installer_exe".to_owned(),
                                risk: risk.to_owned(),
                                size: node.size as f64,
                                file_count: 1.0,
                                modified_secs: node.modified_secs as f64,
                                idle_days: file_age,
                                related_path: None,
                                related_size: 0.0,
                            });
                            continue;
                        }
                    }
                    _ => {}
                }
            }

            // Rule 4: Crash dumps, temporary files, and large stale logs/backups
            if node.size >= min_temp_bytes {
                let matched_temp = match ext.as_str() {
                    "dmp" | "mdmp" | "hdmp" => Some(("crash_dump", "safe")),
                    "tmp" => Some(("temp_file", "safe")),
                    "log" if file_age >= log_min_age => Some(("large_log", "safe")),
                    "bak" | "old" if file_age >= log_min_age => Some(("stale_backup", "review")),
                    _ => None,
                };
                if let Some((rule_id, risk)) = matched_temp {
                    findings.push(HealthFindingItem {
                        path: arena.node_path(c_id),
                        name: name.to_owned(),
                        parent_path: dir_path_str.clone(),
                        is_dir: false,
                        category: "temp_logs".to_owned(),
                        rule_id: rule_id.to_owned(),
                        risk: risk.to_owned(),
                        size: node.size as f64,
                        file_count: 1.0,
                        modified_secs: node.modified_secs as f64,
                        idle_days: file_age,
                        related_path: None,
                        related_size: 0.0,
                    });
                }
            }
        }
    }

    findings.sort_by(|a, b| {
        b.size
            .total_cmp(&a.size)
            .then_with(|| a.path.cmp(&b.path))
    });

    // Aggregate full category summaries before capping display rows.
    const CAT_ORDER: [&str; 4] = [
        "dev_cache",
        "old_installer",
        "extracted_archive",
        "temp_logs",
    ];
    let mut cat_counts = [0u32; 4];
    let mut cat_bytes = [0.0f64; 4];
    let mut cat_safe_bytes = [0.0f64; 4];
    let mut total_reclaimable = 0.0f64;
    let mut safe_reclaimable = 0.0f64;

    for item in &findings {
        total_reclaimable += item.size;
        if item.risk == "safe" {
            safe_reclaimable += item.size;
        }
        if let Some(slot) = CAT_ORDER.iter().position(|&c| c == item.category) {
            cat_counts[slot] = cat_counts[slot].saturating_add(1);
            cat_bytes[slot] += item.size;
            if item.risk == "safe" {
                cat_safe_bytes[slot] += item.size;
            }
        }
    }

    let categories: Vec<HealthCategorySummary> = CAT_ORDER
        .iter()
        .enumerate()
        .map(|(i, &cat)| HealthCategorySummary {
            category: cat.to_owned(),
            item_count: cat_counts[i],
            total_bytes: cat_bytes[i],
            safe_bytes: cat_safe_bytes[i],
        })
        .collect();

    findings.truncate(MAX_HEALTH_ITEMS);

    Ok(HealthReport {
        scan_id,
        node_path: arena.node_path(root_id),
        total_reclaimable_bytes: total_reclaimable,
        safe_reclaimable_bytes: safe_reclaimable,
        categories,
        items: findings,
        elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}
