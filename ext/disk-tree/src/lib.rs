//! Standalone DiskTree-style storage analyzer `nshm` crate (`disk-tree`).
//!
//! Performs multi-threaded filesystem traversal, aggregates folder sizes and
//! file-type breakdowns bottom-up, formats stratified Treemap nodes for
//! `nsh/base/plot`, and supports incremental deletion updates.

mod dedupe;
mod health;
mod scanner;
mod tree;
mod types;
mod watch;

use nsh_core::prelude::*;

pub use types::{
    CategoryBreakdown, CrowdedFolderItem, DedupeFileItem, DedupeProgress, DedupeResult,
    DiskBreadcrumb, DiskChildItem, DiskNodeView, DiskSearchResult, DuplicateGroup,
    HealthCategorySummary, HealthFindingItem, HealthReport, LargestFileItem, LinkedPathPair,
    ScanProgress, TreemapItem,
};

/// Exports the `disk-tree` native module to TSX.
#[native_module("disk-tree")]
fn native(registry: &mut Registry) {
    registry.module::<DiskTree>();
}

/// High-speed multi-threaded disk space analyzer.
#[module]
pub struct DiskTree;

#[module]
impl DiskTree {
    /// Returns the host machine's logical CPU thread count.
    pub fn cpu_count() -> u32 {
        scanner::cpu_count()
    }

    /// Starts an asynchronous scan rooted at `root_path` and returns its `scan_id`.
    pub fn start_scan(
        root_path: String,
        include_hidden: bool,
        apparent_size: bool,
        workers: u32,
    ) -> Result<u32, String> {
        scanner::start_scan(root_path, include_hidden, apparent_size, workers)
    }

    /// Cancels an active scan job and frees any cached arena.
    pub fn cancel_scan(scan_id: u32) {
        scanner::cancel_scan(scan_id)
    }

    /// Releases and frees a scan job completely from memory.
    pub fn release_scan(scan_id: u32) {
        scanner::release_scan(scan_id)
    }

    /// Cancels and releases all scan jobs.
    pub fn cancel_all() {
        scanner::cancel_all()
    }

    /// Evicts finished scan arenas that have remained idle for at least `max_idle_secs` seconds.
    pub fn prune_idle_scans(max_idle_secs: u64) -> u32 {
        scanner::prune_idle_scans(max_idle_secs)
    }

    /// Returns live or final scan progress and totals for `scan_id`.
    pub fn poll_status(scan_id: u32) -> ScanProgress {
        scanner::poll_status(scan_id)
    }

    /// Returns breadcrumbs, ranked direct children, `<Treemap>` nodes, category stats,
    /// and largest individual files for `node_path` within `scan_id`.
    pub fn inspect_node(
        scan_id: u32,
        node_path: String,
        max_children: u32,
        treemap_depth: u32,
        treemap_limit: u32,
        metric: String,
        sort_by: String,
    ) -> Result<DiskNodeView, String> {
        scanner::inspect_node(
            scan_id,
            node_path,
            max_children,
            treemap_depth,
            treemap_limit,
            metric,
            sort_by,
        )
    }

    /// Searches matching files under `node_path` within `scan_id` filtered by `query` and/or `category`.
    pub fn search_files(
        scan_id: u32,
        node_path: String,
        query: String,
        category: String,
        limit: u32,
    ) -> Result<DiskSearchResult, String> {
        scanner::search_files(scan_id, node_path, query, category, limit)
    }

    /// Removes `target_path` from the in-memory tree after deletion and updates ancestor totals.
    pub fn remove_path(scan_id: u32, target_path: String) -> bool {
        scanner::remove_path(scan_id, target_path)
    }

    /// Starts an asynchronous 4-stage funnel duplicate-file scan over `node_path` within `scan_id`.
    pub fn start_dedupe_scan(
        scan_id: u32,
        node_path: String,
        min_size_bytes: f64,
        workers: u32,
        cloud_roots: Vec<String>,
    ) -> Result<u32, String> {
        dedupe::start_dedupe_scan(scan_id, node_path, min_size_bytes, workers, cloud_roots)
    }

    /// Polls live stage progress and totals for an active or completed deduplication job.
    pub fn poll_dedupe_status(job_id: u32) -> DedupeProgress {
        dedupe::poll_dedupe_status(job_id)
    }

    /// Returns a paginated slice of duplicate groups from a completed deduplication job.
    pub fn get_dedupe_result(
        job_id: u32,
        offset: u32,
        limit: u32,
    ) -> Result<DedupeResult, String> {
        dedupe::get_dedupe_result(job_id, offset, limit)
    }

    /// Updates cached duplicate groups in-place after files are deleted or hardlink-merged.
    pub fn apply_dedupe_mutations(
        job_id: u32,
        deleted_paths: Vec<String>,
        linked_pairs: Vec<LinkedPathPair>,
    ) -> Option<DedupeProgress> {
        dedupe::apply_dedupe_mutations(job_id, deleted_paths, linked_pairs)
    }

    /// Requests cancellation of an active deduplication scan job.
    pub fn cancel_dedupe_scan(job_id: u32) {
        dedupe::cancel_dedupe_scan(job_id)
    }

    /// Cancels and frees all memory held by a deduplication scan job.
    pub fn release_dedupe_scan(job_id: u32) {
        dedupe::release_dedupe_scan(job_id)
    }

    /// Runs instantaneous in-memory Smart Space Health analysis over `node_path` within `scan_id`.
    pub fn analyze_health(
        scan_id: u32,
        node_path: String,
        min_age_days: u32,
        min_size_bytes: f64,
    ) -> Result<HealthReport, String> {
        scanner::analyze_health(scan_id, node_path, min_age_days, min_size_bytes)
    }

    /// Starts a lightweight recursive directory watcher on `root_path` for `scan_id`.
    pub fn start_watch(scan_id: u32, root_path: String) -> bool {
        watch::start_watch(scan_id, root_path)
    }

    /// Returns the count of external file changes observed under `scan_id` since scan completion.
    pub fn poll_changes(scan_id: u32) -> u32 {
        watch::poll_changes(scan_id)
    }

    /// Resets external change count to 0 and ignores incoming events for `duration_ms` during self-mutations.
    pub fn suppress_watch(scan_id: u32, duration_ms: u32) {
        watch::suppress_watch(scan_id, duration_ms)
    }

    /// Stops and releases the recursive directory watcher for `scan_id`.
    pub fn stop_watch(scan_id: u32) {
        watch::stop_watch(scan_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tree::DiskArena;
    use crate::types::TreemapItem;
    use std::fs;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn assert_valid_treemap_hierarchy(items: &[TreemapItem]) {
        let mut ids = std::collections::HashSet::with_capacity(items.len());
        for item in items {
            assert!(!item.id.is_empty(), "treemap item id must not be empty");
            assert!(
                ids.insert(item.id.as_str()),
                "duplicate treemap item id: {}",
                item.id
            );
        }
        for (idx, item) in items.iter().enumerate() {
            if !item.parent.is_empty() {
                assert_ne!(
                    item.parent, item.id,
                    "treemap row {idx} cannot be its own parent"
                );
                assert!(
                    ids.contains(item.parent.as_str()),
                    "treemap row {idx} parent {:?} is not any row's id",
                    item.parent
                );
            }
        }
    }

    fn make_temp_tree() -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("velofiles_disktree_test_{nanos}"));
        let media = root.join("media");
        let src = root.join("src");
        let sub = src.join("sub");
        let empty_dir = root.join("empty_dir");
        fs::create_dir_all(&media).unwrap();
        fs::create_dir_all(&sub).unwrap();
        fs::create_dir_all(&empty_dir).unwrap();

        fs::write(media.join("clip.mp4"), vec![b'x'; 2048]).unwrap();
        fs::write(src.join("main.rs"), vec![b'a'; 600]).unwrap();
        fs::write(sub.join("deep.txt"), vec![b'b'; 300]).unwrap();
        root
    }

    #[test]
    fn scans_aggregates_drills_and_updates_on_delete() {
        let root = make_temp_tree();
        let root_str = root.to_string_lossy().into_owned();
        let scan_id = DiskTree::start_scan(root_str.clone(), true, true, 2).unwrap();

        let mut done = false;
        for _ in 0..80 {
            let p = DiskTree::poll_status(scan_id);
            if p.state == "done" {
                done = true;
                break;
            }
            assert_ne!(p.state, "error", "unexpected scan error: {:?}", p.error);
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(done, "expected scan to complete");

        let view = DiskTree::inspect_node(
            scan_id,
            root_str.clone(),
            100,
            2,
            120,
            "size".to_owned(),
            "metric".to_owned(),
        )
        .unwrap();
        assert_eq!(view.total_bytes, 2948.0);
        assert_eq!(view.file_count, 3.0);
        assert_eq!(view.dir_count, 4.0);
        assert_eq!(view.children.len(), 3);
        assert_eq!(view.children[0].name, "media");
        assert_eq!(view.children[0].size, 2048.0);
        assert_eq!(view.children[1].name, "src");
        assert_eq!(view.children[1].size, 900.0);
        assert_eq!(view.children[2].name, "empty_dir");
        assert_eq!(view.children[2].size, 0.0);

        // Largest file & categories
        assert_eq!(view.largest_files[0].name, "clip.mp4");
        assert_eq!(view.largest_files[0].size, 2048.0);
        let cat_sum: f64 = view.categories.iter().map(|c| c.bytes).sum();
        assert_eq!(cat_sum, 2948.0);

        // Treemap non-leaf-group leaf sum matches non-zero root total bytes
        let group_ids: std::collections::HashSet<&str> = view
            .treemap_nodes
            .iter()
            .filter(|t| !t.parent.is_empty())
            .map(|t| t.parent.as_str())
            .collect();
        let leaf_sum: f64 = view
            .treemap_nodes
            .iter()
            .filter(|t| !group_ids.contains(t.id.as_str()))
            .map(|t| t.value)
            .sum();
        assert_eq!(leaf_sum, 2948.0);

        // Drill into `src` subfolder -> verify breadcrumbs
        let src_path = root.join("src").to_string_lossy().into_owned();
        let src_view = DiskTree::inspect_node(
            scan_id,
            src_path,
            100,
            2,
            120,
            "size".to_owned(),
            "metric".to_owned(),
        )
        .unwrap();
        assert_eq!(src_view.breadcrumbs.len(), 2);
        assert_eq!(src_view.total_bytes, 900.0);

        // Remove `media/clip.mp4` incrementally and re-check totals
        let clip_path = root.join("media").join("clip.mp4").to_string_lossy().into_owned();
        assert!(DiskTree::remove_path(scan_id, clip_path));
        let updated = DiskTree::inspect_node(
            scan_id,
            root_str,
            100,
            2,
            120,
            "size".to_owned(),
            "metric".to_owned(),
        )
        .unwrap();
        assert_eq!(updated.total_bytes, 900.0);
        assert_eq!(updated.file_count, 2.0);
        assert!(updated.crowded_folders.iter().all(|f| f.name != "media"));

        DiskTree::release_scan(scan_id);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn large_tree_inspect_and_delete_stay_exact_and_fast() {
        let mut arena = DiskArena::new("Z:\\large_root");
        let mut top_dir = 0usize;
        let mut other_dir = 0usize;
        for d in 0..500usize {
            let dir_name = format!("dir_{d:03}");
            let dir_id = arena.add_node(0, &dir_name, true, 0, "folder", 1_700_000_000);
            if d == 10 {
                top_dir = dir_id;
            } else if d == 20 {
                other_dir = dir_id;
            }
            let sub_id = arena.add_node(
                dir_id,
                "nested",
                true,
                0,
                "folder",
                1_700_000_000,
            );
            for f in 0..50u64 {
                let file_name = format!("f_{f:02}.ts");
                let size = 100 + f;
                arena.add_node(sub_id, &file_name, false, size, "code", 1_700_000_000 + f);
            }
        }
        // Add prominent large files inside two separate subtrees and reorder test.
        let huge_path = "Z:\\large_root\\dir_010\\huge.mp4".to_owned();
        arena.add_node(top_dir, "huge.mp4", false, 1_000_000, "media", 1_700_001_000);
        arena.add_node(
            other_dir,
            "second.zip",
            false,
            500_000,
            "archive",
            1_700_000_500,
        );
        arena.finalize();

        let started = std::time::Instant::now();
        let root_view = arena
            .inspect_node(1, "Z:\\large_root", 150, 2, 120, "size", "metric")
            .unwrap();
        let drill_view = arena
            .inspect_node(1, "Z:\\large_root\\dir_010", 150, 2, 120, "size", "metric")
            .unwrap();
        let inspect_elapsed = started.elapsed();

        assert!(
            inspect_elapsed < Duration::from_millis(50),
            "expected large-tree inspection to finish under 50ms, took {inspect_elapsed:?}"
        );
        assert_eq!(root_view.total_children_count, 500);
        assert_eq!(root_view.children.len(), 150);
        assert_eq!(root_view.children[0].name, "dir_010");
        assert_eq!(root_view.children[1].name, "dir_020");
        assert_eq!(root_view.largest_files.len(), 25);
        assert_eq!(root_view.largest_files[0].name, "huge.mp4");
        assert_eq!(root_view.largest_files[1].name, "second.zip");
        assert_eq!(drill_view.largest_files[0].name, "huge.mp4");
        assert!(root_view.categories.iter().any(|c| c.category == "media" && c.bytes == 1_000_000.0));

        // Only significant folders (>= 6%) expand as parent groups; tiny siblings stay flat leaves.
        assert_valid_treemap_hierarchy(&root_view.treemap_nodes);
        assert_valid_treemap_hierarchy(&drill_view.treemap_nodes);
        let group_ids: std::collections::HashSet<&str> = root_view
            .treemap_nodes
            .iter()
            .filter(|t| !t.parent.is_empty())
            .map(|t| t.parent.as_str())
            .collect();
        let expected_groups: std::collections::HashSet<&str> = [
            "Z:\\large_root\\dir_010",
            "Z:\\large_root\\dir_020",
        ]
        .into_iter()
        .collect();
        assert_eq!(group_ids, expected_groups);
        let treemap_leaf_sum: f64 = root_view
            .treemap_nodes
            .iter()
            .filter(|t| !group_ids.contains(t.id.as_str()))
            .map(|t| t.value)
            .sum();
        assert_eq!(treemap_leaf_sum, root_view.total_bytes);

        assert!(arena.remove_path(&huge_path));
        let after_delete = arena
            .inspect_node(1, "Z:\\large_root", 150, 2, 120, "size", "metric")
            .unwrap();
        assert_eq!(after_delete.children[0].name, "dir_020");
        assert_eq!(after_delete.largest_files[0].name, "second.zip");
        assert!(!after_delete.categories.iter().any(|c| c.category == "media"));

        // Verify age sorting ("oldest" puts non-zero oldest first & 0 timestamps last; "newest" reverses).
        let mut sort_arena = DiskArena::new("Z:\\sort_root");
        let unknown_dir = sort_arena.add_node(0, "dir_unknown", true, 0, "folder", 0);
        let oldest_dir = sort_arena.add_node(0, "dir_oldest", true, 0, "folder", 0);
        let newest_dir = sort_arena.add_node(0, "dir_newest", true, 0, "folder", 0);
        let _ = unknown_dir;
        sort_arena.add_node(oldest_dir, "old.bin", false, 64, "other", 1_400_000_000);
        sort_arena.add_node(newest_dir, "new.bin", false, 128, "other", 1_800_000_000);
        sort_arena.finalize();

        let oldest_view = sort_arena
            .inspect_node(2, "Z:\\sort_root", 50, 2, 120, "size", "oldest")
            .unwrap();
        let oldest_names: Vec<&str> = oldest_view.children.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(oldest_names, vec!["dir_oldest", "dir_newest", "dir_unknown"]);

        let newest_view = sort_arena
            .inspect_node(2, "Z:\\sort_root", 50, 2, 120, "size", "newest")
            .unwrap();
        let newest_names: Vec<&str> = newest_view.children.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(newest_names, vec!["dir_newest", "dir_oldest", "dir_unknown"]);
    }

    #[test]
    fn respects_hidden_apparent_size_files_metric_and_depth_3() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("velofiles_dt_opts_{nanos}"));
        let many_dir = root.join("many_small").join("sub").join("deep");
        let big_dir = root.join("single_big");
        let hidden_dir = root.join(".hidden_cfg");
        fs::create_dir_all(&many_dir).unwrap();
        fs::create_dir_all(&big_dir).unwrap();
        fs::create_dir_all(&hidden_dir).unwrap();

        for i in 0..8 {
            fs::write(many_dir.join(format!("s{i}.txt")), vec![b'a'; 100]).unwrap();
        }
        fs::write(big_dir.join("huge.bin"), vec![b'b'; 20_000]).unwrap();
        fs::write(hidden_dir.join("secret.dat"), vec![b'c'; 300]).unwrap();

        let root_str = root.to_string_lossy().into_owned();
        let wait_scan = |id: u32| {
            for _ in 0..100 {
                let p = DiskTree::poll_status(id);
                if p.state == "done" {
                    return;
                }
                assert_ne!(p.state, "error", "unexpected scan error: {:?}", p.error);
                std::thread::sleep(Duration::from_millis(20));
            }
            panic!("scan timed out");
        };

        // 1) Hidden excluded + allocated (cluster) size + Size metric
        let scan_alloc = DiskTree::start_scan(root_str.clone(), false, false, 2).unwrap();
        wait_scan(scan_alloc);
        let alloc_view = DiskTree::inspect_node(
            scan_alloc,
            root_str.clone(),
            100,
            3,
            120,
            "size".to_owned(),
            "metric".to_owned(),
        )
        .unwrap();
        assert_eq!(alloc_view.children.len(), 2);
        assert_eq!(alloc_view.children[0].name, "many_small"); // 8 * 4096 = 32768 > 20480 (5 * 4096)
        assert!(alloc_view.children[0].modified_secs > 0.0);

        // Depth 3 leaf sum preserves exact total bytes
        assert_valid_treemap_hierarchy(&alloc_view.treemap_nodes);
        let groups_d3: std::collections::HashSet<&str> = alloc_view
            .treemap_nodes
            .iter()
            .filter(|t| !t.parent.is_empty())
            .map(|t| t.parent.as_str())
            .collect();
        let sum_d3: f64 = alloc_view
            .treemap_nodes
            .iter()
            .filter(|t| !groups_d3.contains(t.id.as_str()))
            .map(|t| t.value)
            .sum();
        assert_eq!(sum_d3, alloc_view.total_bytes);

        // 2) Hidden included + apparent size + Files metric
        let scan_app = DiskTree::start_scan(root_str.clone(), true, true, 2).unwrap();
        wait_scan(scan_app);
        let app_size = DiskTree::inspect_node(
            scan_app,
            root_str.clone(),
            100,
            2,
            120,
            "size".to_owned(),
            "metric".to_owned(),
        )
        .unwrap();
        assert_eq!(app_size.total_bytes, 20_000.0 + 800.0 + 300.0);
        assert_eq!(app_size.children.len(), 3);
        assert_eq!(app_size.children[0].name, "single_big");
        assert_eq!(app_size.children[2].name, ".hidden_cfg");
        assert_eq!(app_size.children[2].size, 300.0);

        let files_view = DiskTree::inspect_node(
            scan_app,
            root_str,
            100,
            3,
            120,
            "files".to_owned(),
            "metric".to_owned(),
        )
        .unwrap();
        assert_eq!(files_view.children[0].name, "many_small");
        assert_eq!(files_view.children[0].file_count, 8.0);
        assert_eq!(files_view.crowded_folders[0].name, "deep");
        assert_eq!(files_view.crowded_folders[0].direct_files, 8.0);
        assert_valid_treemap_hierarchy(&files_view.treemap_nodes);
        let groups_files: std::collections::HashSet<&str> = files_view
            .treemap_nodes
            .iter()
            .filter(|t| !t.parent.is_empty())
            .map(|t| t.parent.as_str())
            .collect();
        let leaf_file_sum: f64 = files_view
            .treemap_nodes
            .iter()
            .filter(|t| !groups_files.contains(t.id.as_str()))
            .map(|t| t.value)
            .sum();
        assert_eq!(leaf_file_sum, files_view.file_count);

        DiskTree::release_scan(scan_alloc);
        DiskTree::release_scan(scan_app);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn release_scan_and_drive_root_paths_work_cleanly() {
        let mut arena = DiskArena::new("Z:\\");
        let repos = arena.add_node(0, "repos", true, 0, "folder", 1_700_000_000);
        let file = arena.add_node(repos, "app.rs", false, 512, "code", 1_700_000_100);
        arena.finalize();

        assert_eq!(arena.node_path(0), "Z:\\");
        assert_eq!(arena.node_path(repos), "Z:\\repos");
        assert_eq!(arena.node_path(file), "Z:\\repos\\app.rs");
        assert_eq!(arena.find_node("Z:\\"), Some(0));
        assert_eq!(arena.find_node("z:/repos/app.rs/"), Some(file));

        let root = make_temp_tree();
        let root_str = root.to_string_lossy().into_owned();
        let id = DiskTree::start_scan(root_str.clone(), true, true, 2).unwrap();
        for _ in 0..80 {
            if DiskTree::poll_status(id).state == "done" {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(DiskTree::inspect_node(id, root_str.clone(), 50, 2, 120, "size".into(), "metric".into()).is_ok());

        DiskTree::release_scan(id);
        let _ = scanner::active_scan_count();
        assert!(DiskTree::inspect_node(id, root_str, 50, 2, 120, "size".into(), "metric".into()).is_err());

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn searches_files_by_category_extension_and_ancestor_folder() {
        let mut arena = DiskArena::new("Z:\\search_root");
        let dir_a = arena.add_node(0, "dir_010", true, 0, "folder", 1_700_000_000);
        let dir_b = arena.add_node(0, "assets", true, 0, "folder", 1_700_000_000);
        arena.add_node(dir_a, "main.ts", false, 400, "code", 1_700_000_010);
        arena.add_node(dir_a, "lib.ts", false, 200, "code", 1_700_000_020);
        arena.add_node(dir_a, "bundle.zip", false, 800, "archive", 1_700_000_030);
        arena.add_node(dir_b, "hero.mp4", false, 1500, "media", 1_700_000_040);
        arena.add_node(dir_b, "notes.txt", false, 100, "document", 1_700_000_050);
        arena.finalize();

        let media = arena
            .search_files("Z:\\search_root", "", "media", 20)
            .unwrap();
        assert_eq!(media.total_matches, 1.0);
        assert_eq!(media.total_bytes, 1500.0);
        assert_eq!(media.items[0].name, "hero.mp4");

        let ts_files = arena
            .search_files("Z:\\search_root", "*.ts", "", 20)
            .unwrap();
        assert_eq!(ts_files.total_matches, 2.0);
        assert_eq!(ts_files.total_bytes, 600.0);
        assert_eq!(ts_files.items[0].name, "main.ts");
        assert_eq!(ts_files.items[1].name, "lib.ts");

        let dir_match = arena
            .search_files("Z:\\search_root", "dir_010", "", 20)
            .unwrap();
        assert_eq!(dir_match.total_matches, 3.0);
        assert_eq!(dir_match.total_bytes, 1400.0);
        assert_eq!(dir_match.items[0].name, "bundle.zip");

        let combo = arena
            .search_files("Z:\\search_root", "dir_010", "code", 20)
            .unwrap();
        assert_eq!(combo.total_matches, 2.0);
        assert_eq!(combo.total_bytes, 600.0);

        assert!(arena.remove_path("Z:\\search_root\\dir_010\\main.ts"));
        let after_del = arena
            .search_files("Z:\\search_root", "", "code", 20)
            .unwrap();
        assert_eq!(after_del.total_matches, 1.0);
        assert_eq!(after_del.total_bytes, 200.0);
        assert_eq!(after_del.items[0].name, "lib.ts");
    }

    #[test]
    fn prunes_idle_finished_scans_when_ttl_elapsed() {
        let root = make_temp_tree();
        let root_str = root.to_string_lossy().into_owned();
        let id = DiskTree::start_scan(root_str.clone(), true, true, 1).unwrap();
        for _ in 0..100 {
            if DiskTree::poll_status(id).state == "done" {
                break;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        assert_eq!(DiskTree::poll_status(id).state, "done");
        // High TTL keeps freshly finished scan intact.
        assert_eq!(DiskTree::prune_idle_scans(3600), 0);
        assert!(DiskTree::inspect_node(id, root_str.clone(), 50, 2, 120, "size".into(), "metric".into()).is_ok());

        // Backdate ONLY this test's scan so concurrent Rust unit tests' fresh scans stay untouched.
        scanner::backdate_scan_access_for_test(id, 4_000_000);
        assert!(DiskTree::prune_idle_scans(3600) >= 1);
        assert!(DiskTree::inspect_node(id, root_str, 50, 2, 120, "size".into(), "metric".into()).is_err());

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn funnel_dedupe_detects_exact_duplicates_ignores_partial_collisions_and_tracks_hardlinks() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("velofiles_dedupe_test_{nanos}"));
        let dir_a = root.join("a");
        let dir_b = root.join("b");
        let git_dir = root.join(".git");
        let cloud_dir = root.join("OneDriveSync");
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();
        fs::create_dir_all(&git_dir).unwrap();
        fs::create_dir_all(&cloud_dir).unwrap();

        // Group 1: 32 KB true duplicates (3 paths: a/dup1.bin, b/dup2.bin, and already-hardlinked b/dup2_hl.bin)
        let mut payload_1 = vec![0x42u8; 32 * 1024];
        payload_1[16 * 1024] = 0x77;
        let dup1 = dir_a.join("dup1.bin");
        let dup2 = dir_b.join("dup2.bin");
        let dup2_hl = dir_b.join("dup2_hl.bin");
        fs::write(&dup1, &payload_1).unwrap();
        fs::write(&dup2, &payload_1).unwrap();
        fs::hard_link(&dup2, &dup2_hl).unwrap();

        // False collision: exact same size (32 KB), identical head & tail 4 KB, different middle byte
        let mut false_mid = payload_1.clone();
        false_mid[16 * 1024] = 0x99;
        fs::write(dir_a.join("diff_mid.bin"), &false_mid).unwrap();

        // False collision: exact same size (32 KB), identical head/mid/tail 4 KB, different byte at offset 6000
        let mut false_inner = payload_1.clone();
        false_inner[6000] = 0xEE;
        fs::write(dir_b.join("diff_inner.bin"), &false_inner).unwrap();

        // Already-hardlinked pair ONLY (0 wasted bytes -> must NOT appear as a duplicate group)
        let solo_orig = dir_a.join("already_linked_a.bin");
        let solo_hl = dir_b.join("already_linked_b.bin");
        fs::write(&solo_orig, vec![0x11u8; 24 * 1024]).unwrap();
        fs::hard_link(&solo_orig, &solo_hl).unwrap();

        // Group 2: 20 KB duplicate inside .git and cloud_dir to verify hardlink eligibility flags
        let payload_2 = vec![0x55u8; 20 * 1024];
        let git_copy = git_dir.join("blob.dat");
        let cloud_copy = cloud_dir.join("blob.dat");
        fs::write(&git_copy, &payload_2).unwrap();
        fs::write(&cloud_copy, &payload_2).unwrap();

        let root_str = root.to_string_lossy().into_owned();
        let cloud_str = cloud_dir.to_string_lossy().into_owned();
        let scan_id = DiskTree::start_scan(root_str.clone(), true, false, 2).unwrap();
        for _ in 0..100 {
            if DiskTree::poll_status(scan_id).state == "done" {
                break;
            }
            std::thread::sleep(Duration::from_millis(15));
        }

        let job_id = DiskTree::start_dedupe_scan(
            scan_id,
            root_str.clone(),
            1024.0,
            2,
            vec![cloud_str],
        )
        .unwrap();

        let mut done = false;
        for _ in 0..150 {
            let p = DiskTree::poll_dedupe_status(job_id);
            if p.stage == "done" {
                done = true;
                break;
            }
            assert_ne!(p.stage, "error", "unexpected dedupe error: {:?}", p.error);
            std::thread::sleep(Duration::from_millis(15));
        }
        assert!(done, "expected dedupe job to finish");

        let res = DiskTree::get_dedupe_result(job_id, 0, 50).unwrap();
        assert_eq!(res.total_groups, 2, "expected exactly 2 true duplicate groups");
        assert_eq!(res.total_reclaimable_bytes, (32 * 1024 + 20 * 1024) as f64);

        // Largest reclaimable group first: 32 KB (2 physical copies across 3 paths)
        let g0 = &res.groups[0];
        assert_eq!(g0.file_size, (32 * 1024) as f64);
        assert_eq!(g0.physical_copies, 2);
        assert_eq!(g0.total_paths, 3);
        assert_eq!(g0.reclaimable_bytes, (32 * 1024) as f64);
        assert!(g0.files.iter().all(|f| f.hardlink_eligible));

        // Second group: .git & OneDriveSync must both be flagged ineligible with exact reason codes
        let g1 = &res.groups[1];
        assert_eq!(g1.file_size, (20 * 1024) as f64);
        let git_item = g1.files.iter().find(|f| f.path.contains(".git")).unwrap();
        assert!(!git_item.hardlink_eligible);
        assert_eq!(git_item.hardlink_ineligible_reason, "vcs_internal");
        let cloud_item = g1
            .files
            .iter()
            .find(|f| f.path.contains("OneDriveSync"))
            .unwrap();
        assert!(!cloud_item.hardlink_eligible);
        assert_eq!(cloud_item.hardlink_ineligible_reason, "cloud_sync");

        // In-place mutation update after hardlinking dup2 -> dup1 drops g0 reclaimable to 0
        let updated = DiskTree::apply_dedupe_mutations(
            job_id,
            vec![],
            vec![LinkedPathPair {
                master_path: dup1.to_string_lossy().into_owned(),
                target_path: dup2.to_string_lossy().into_owned(),
            }],
        )
        .unwrap();
        assert_eq!(updated.group_count, 2); // dup2_hl was still on old inode unless also updated
        let updated2 = DiskTree::apply_dedupe_mutations(
            job_id,
            vec![],
            vec![LinkedPathPair {
                master_path: dup1.to_string_lossy().into_owned(),
                target_path: dup2_hl.to_string_lossy().into_owned(),
            }],
        )
        .unwrap();
        assert_eq!(updated2.group_count, 1);
        assert_eq!(updated2.total_reclaimable_bytes, (20 * 1024) as f64);

        DiskTree::release_scan(scan_id);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn smart_health_detects_dev_caches_old_installers_and_extracted_archives_without_false_positives() {
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let old_ts = now_secs.saturating_sub(60 * 86_400);
        let fresh_ts = now_secs.saturating_sub(2 * 86_400);

        let mut arena = DiskArena::new("Z:\\workspace");

        // 1) Valid Rust target + nested node_modules inside JS project (must not double-count nested)
        let rust_proj = arena.add_node(0, "my_rust_app", true, 0, "folder", fresh_ts);
        arena.add_node(rust_proj, "Cargo.toml", false, 512, "code", fresh_ts);
        let rust_target = arena.add_node(rust_proj, "target", true, 0, "folder", old_ts);
        arena.add_node(rust_target, "app.exe", false, 20_000_000, "app", old_ts);

        let js_proj = arena.add_node(0, "web_app", true, 0, "folder", fresh_ts);
        arena.add_node(js_proj, "package.json", false, 400, "code", fresh_ts);
        let js_build = arena.add_node(js_proj, "build", true, 0, "folder", old_ts);
        arena.add_node(js_build, "installer.nsh", false, 8_000_000, "code", old_ts);
        let nm = arena.add_node(js_proj, "node_modules", true, 0, "folder", old_ts);
        let nested_nm = arena.add_node(nm, "node_modules", true, 0, "folder", old_ts);
        arena.add_node(nested_nm, "pkg.js", false, 15_000_000, "code", old_ts);

        // False positive guard: random `build` folder WITHOUT any project marker must NOT be flagged
        let photos = arena.add_node(0, "photos", true, 0, "folder", old_ts);
        let photo_build = arena.add_node(photos, "build", true, 0, "folder", old_ts);
        arena.add_node(photo_build, "house.jpg", false, 30_000_000, "media", old_ts);

        // 2) Old installer in Downloads + ignored Program Files exe
        let dl = arena.add_node(0, "Downloads", true, 0, "folder", fresh_ts);
        arena.add_node(dl, "ToolSetup-x64.msi", false, 12_000_000, "app", old_ts);
        arena.add_node(dl, "FreshSetup.msi", false, 12_000_000, "app", fresh_ts);

        let pf = arena.add_node(0, "Program Files", true, 0, "folder", old_ts);
        arena.add_node(pf, "RealAppSetup.exe", false, 25_000_000, "app", old_ts);

        // 3) Extracted archive with non-empty matching folder vs archive with empty matching folder
        arena.add_node(dl, "release-v2.tar.gz", false, 10_000_000, "archive", old_ts);
        let extracted = arena.add_node(dl, "release-v2", true, 0, "folder", old_ts);
        arena.add_node(extracted, "bin.dat", false, 14_000_000, "other", old_ts);

        arena.add_node(dl, "empty-extract.zip", false, 10_000_000, "archive", old_ts);
        let _empty_dir = arena.add_node(dl, "empty-extract", true, 0, "folder", old_ts);

        // 4) Large crash dump
        arena.add_node(dl, "crash.dmp", false, 25_000_000, "other", fresh_ts);

        arena.finalize();

        let report = health::analyze_health(&arena, 1, "Z:\\workspace", 30, 5 * 1024 * 1024).unwrap();
        let names: Vec<&str> = report.items.iter().map(|i| i.name.as_str()).collect();

        assert!(names.contains(&"target"), "expected Rust target to be flagged");
        assert!(
            report.items.iter().filter(|i| i.name == "node_modules").count() == 1,
            "nested node_modules must not be double-counted"
        );
        assert!(
            !report
                .items
                .iter()
                .any(|i| i.path.eq_ignore_ascii_case("Z:\\workspace\\photos\\build")),
            "non-project photos/build must not be flagged"
        );
        let web_build = report
            .items
            .iter()
            .find(|i| i.path.eq_ignore_ascii_case("Z:\\workspace\\web_app\\build"))
            .expect("project build folder should be listed for review");
        assert_eq!(
            web_build.risk, "review",
            "project build/ folder must require review rather than auto-safe"
        );

        // Explicit larger min_size_bytes must also apply to dev_cache instead of clamping to 1 MB
        let large_only =
            health::analyze_health(&arena, 1, "Z:\\workspace", 30, 25 * 1024 * 1024).unwrap();
        assert!(
            !large_only.items.iter().any(|i| i.name == "target"),
            "20 MB target/ must be filtered out when caller sets 25 MB min_size_bytes"
        );
        assert!(names.contains(&"ToolSetup-x64.msi"));
        assert!(!names.contains(&"FreshSetup.msi"));
        assert!(!names.contains(&"RealAppSetup.exe"));
        assert!(names.contains(&"release-v2.tar.gz"));
        assert!(!names.contains(&"empty-extract.zip"));
        assert!(names.contains(&"crash.dmp"));

        let arch_item = report
            .items
            .iter()
            .find(|i| i.name == "release-v2.tar.gz")
            .unwrap();
        assert_eq!(
            arch_item.related_path.as_deref(),
            Some("Z:\\workspace\\Downloads\\release-v2")
        );
        assert_eq!(arch_item.related_size, 14_000_000.0);

        // Removing target updates health report immediately
        assert!(arena.remove_path("Z:\\workspace\\my_rust_app\\target"));
        let report_after =
            health::analyze_health(&arena, 1, "Z:\\workspace", 30, 5 * 1024 * 1024).unwrap();
        assert!(!report_after.items.iter().any(|i| i.name == "target"));
    }

    #[test]
    fn subtree_watcher_detects_external_changes_and_honors_self_suppression() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("velofiles_disktree_watch_{nanos}"));
        let sub = root.join("nested");
        std::fs::create_dir_all(&sub).unwrap();

        let scan_id = 99_421u32;
        assert!(DiskTree::start_watch(
            scan_id,
            root.to_string_lossy().into_owned()
        ));
        assert_eq!(DiskTree::poll_changes(scan_id), 0);

        // Suppress window ignores self-initiated writes.
        DiskTree::suppress_watch(scan_id, 500);
        std::fs::write(sub.join("self_write.txt"), b"ignored").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(80));
        assert_eq!(DiskTree::poll_changes(scan_id), 0);

        // Wait for suppression window to expire, then perform an external write in a nested subfolder.
        std::thread::sleep(std::time::Duration::from_millis(520));
        std::fs::write(sub.join("external_write.txt"), b"external change").unwrap();

        let mut observed = 0u32;
        for _ in 0..40 {
            observed = DiskTree::poll_changes(scan_id);
            if observed > 0 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        assert!(
            observed > 0,
            "expected recursive watcher to observe external nested file write"
        );

        DiskTree::stop_watch(scan_id);
        assert_eq!(DiskTree::poll_changes(scan_id), 0);
        let _ = std::fs::remove_dir_all(&root);
    }
}
