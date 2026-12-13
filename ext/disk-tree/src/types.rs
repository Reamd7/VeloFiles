use nsh_core::prelude::*;

/// Live or completed progress snapshot for a directory space scan.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct ScanProgress {
    /// Handle identifying the scan job.
    pub scan_id: u32,
    /// Lifecycle state: `"scanning"`, `"done"`, `"cancelled"`, or `"error"`.
    pub state: String,
    /// Root path passed when starting the scan.
    pub root_path: String,
    /// Number of files visited so far.
    pub scanned_files: f64,
    /// Number of directories visited so far.
    pub scanned_dirs: f64,
    /// Cumulative bytes discovered so far.
    pub scanned_bytes: f64,
    /// Number of entries skipped due to permissions/junctions/I/O errors.
    pub skipped_errors: f64,
    /// Elapsed wall-clock time in milliseconds.
    pub elapsed_ms: f64,
    /// Error message when `state == "error"`.
    pub error: Option<String>,
}

/// One segment in the DiskTree drill-down breadcrumb bar.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct DiskBreadcrumb {
    /// Full path of this ancestor directory.
    pub path: String,
    /// Short display label.
    pub name: String,
    /// Total bytes aggregated under this directory.
    pub total_bytes: f64,
}

/// Direct child row of the currently focused directory.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct DiskChildItem {
    /// Full filesystem path.
    pub path: String,
    /// File or directory name.
    pub name: String,
    /// Whether this entry is a directory.
    pub is_dir: bool,
    /// Aggregated bytes (self size for files, subtree total for directories).
    pub size: f64,
    /// Total descendant file count (`1` for files).
    pub file_count: f64,
    /// Total descendant directory count (`0` for files).
    pub dir_count: f64,
    /// Fraction of the focused directory's total bytes (`0.0..=1.0`).
    pub share_of_parent: f64,
    /// Fraction of the scan root's total bytes (`0.0..=1.0`).
    pub share_of_root: f64,
    /// File/folder category (`"folder"`, `"media"`, `"code"`, `"archive"`, `"document"`, `"app"`, `"other"`).
    pub category: String,
    /// Last modification timestamp in Unix epoch seconds (`0` if unavailable).
    pub modified_secs: f64,
}

/// Flattened hierarchical node shaped for `nsh/base/plot`'s `<Treemap>`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct TreemapItem {
    /// Unique stratified node ID.
    pub id: String,
    /// Parent node ID (`""` for top-level tiles under the focused root).
    pub parent: String,
    /// Display label.
    pub name: String,
    /// Real filesystem path represented by this tile (or parent folder for synthetic buckets).
    pub path: String,
    /// Target directory path to drill into on click (`""` for non-drillable tiles).
    pub drill_path: String,
    /// Leaf area weight used by `<Treemap>` (0 on group containers since groups sum leaves).
    pub value: f64,
    /// Actual byte size for labels and tooltips.
    pub total_bytes: f64,
    /// Whether this tile represents a directory.
    pub is_dir: bool,
    /// Category used for ordinal coloring.
    pub category: String,
    /// Number of descendant files represented.
    pub file_count: f64,
    /// True for synthetic `"Other (N items)"` aggregation buckets.
    pub is_other: bool,
    /// Last modification timestamp in Unix epoch seconds (`0` if unavailable).
    pub modified_secs: f64,
}

/// File-type storage breakdown within the focused directory subtree.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct CategoryBreakdown {
    /// Category key.
    pub category: String,
    /// Human-readable label (e.g. `"Media"`, `"Code"`).
    pub label: String,
    /// Total bytes across matching files.
    pub bytes: f64,
    /// Count of matching files.
    pub file_count: f64,
    /// Share of the focused directory's total bytes (`0.0..=1.0`).
    pub share: f64,
}

/// Top largest individual file inside the focused directory subtree.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct LargestFileItem {
    /// Full file path.
    pub path: String,
    /// File name.
    pub name: String,
    /// Direct parent directory path.
    pub parent_path: String,
    /// File size in bytes.
    pub size: f64,
    /// File category.
    pub category: String,
    /// Last modification timestamp in Unix epoch seconds (`0` if unavailable).
    pub modified_secs: f64,
}

/// Top subfolder containing the highest number of direct files inside the focused subtree.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct CrowdedFolderItem {
    /// Full directory path.
    pub path: String,
    /// Folder name.
    pub name: String,
    /// Direct parent directory path.
    pub parent_path: String,
    /// Count of files directly inside this directory.
    pub direct_files: f64,
    /// Total recursive files inside this directory subtree.
    pub total_files: f64,
    /// Total recursive bytes inside this directory subtree.
    pub size: f64,
    /// Last modification timestamp in Unix epoch seconds (`0` if unavailable).
    pub modified_secs: f64,
}

/// Full drill-down inspection snapshot for a scanned directory node.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct DiskNodeView {
    /// Scan handle ID.
    pub scan_id: u32,
    /// Focused directory path.
    pub path: String,
    /// Display name of the focused directory.
    pub name: String,
    /// Total bytes in the focused subtree.
    pub total_bytes: f64,
    /// Total files in the focused subtree.
    pub file_count: f64,
    /// Total directories in the focused subtree.
    pub dir_count: f64,
    /// Share relative to the scan root (`0.0..=1.0`).
    pub share_of_root: f64,
    /// Path breadcrumbs from scan root down to this directory.
    pub breadcrumbs: Vec<DiskBreadcrumb>,
    /// Ranked direct children sorted largest-first.
    pub children: Vec<DiskChildItem>,
    /// Total number of direct non-removed children before truncation.
    pub total_children_count: u32,
    /// Hierarchical rows formatted for `<Treemap>`.
    pub treemap_nodes: Vec<TreemapItem>,
    /// File-type category summary for the focused subtree.
    pub categories: Vec<CategoryBreakdown>,
    /// Largest individual files under the focused subtree.
    pub largest_files: Vec<LargestFileItem>,
    /// Large subfolders with the highest direct file count under the focused subtree.
    pub crowded_folders: Vec<CrowdedFolderItem>,
}

/// Result of filtering and searching files inside a scanned subtree.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct DiskSearchResult {
    /// Matching top files sorted largest-first up to the requested limit.
    pub items: Vec<LargestFileItem>,
    /// Total count of all matching files under the focused subtree before limit truncation.
    pub total_matches: f64,
    /// Cumulative bytes across all matching files under the focused subtree.
    pub total_bytes: f64,
}

/// One file path inside a duplicate file group.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct DedupeFileItem {
    /// Full filesystem path.
    pub path: String,
    /// Display file name.
    pub name: String,
    /// Direct parent directory path.
    pub parent_path: String,
    /// Last modification timestamp in Unix epoch seconds (`0` if unavailable).
    pub modified_secs: f64,
    /// File category (`"media"`, `"code"`, `"archive"`, `"document"`, `"app"`, `"other"`).
    pub category: String,
    /// Stable physical file identity key (`"{vol_serial:08x}:{file_index:016x}"`) used to detect existing hardlinks.
    pub inode_key: String,
    /// Number of NTFS/POSIX hardlinks currently pointing to this physical file.
    pub link_count: u32,
    /// Volume serial number (or POSIX device ID truncated to `u32`) for same-volume checks.
    pub volume_serial: u32,
    /// Whether this file passes hardlink safety checks (same volume, NTFS/hardlink support, non-protected path).
    pub hardlink_eligible: bool,
    /// Empty when eligible; otherwise a machine-readable reason code (`"already_linked"`, `"cross_volume"`,
    /// `"non_ntfs"`, `"cloud_sync"`, `"protected_path"`, `"vcs_internal"`, `"encrypted_or_system"`, `"link_limit"`).
    pub hardlink_ineligible_reason: String,
}

/// One group of byte-identical files sharing the same exact logical size and full BLAKE3 digest.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct DuplicateGroup {
    /// Stable group identifier (`"{size}:{hash_prefix}"`).
    pub group_id: String,
    /// Full 64-char lowercase hex BLAKE3 digest used for TOCTOU verification before hardlinking.
    pub content_hash: String,
    /// Exact logical byte length of each file in this group.
    pub file_size: f64,
    /// Number of distinct physical file instances (`inode_key`s) currently occupying disk space.
    pub physical_copies: u32,
    /// Total number of file paths in this group (including already-hardlinked paths).
    pub total_paths: u32,
    /// Reclaimable bytes (`file_size * (physical_copies - 1)`).
    pub reclaimable_bytes: f64,
    /// Representative file category.
    pub category: String,
    /// Member file paths sorted deterministically (oldest / shortest path first).
    pub files: Vec<DedupeFileItem>,
}

/// Live or final progress snapshot for an asynchronous duplicate-file funnel job.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct DedupeProgress {
    /// Handle identifying this deduplication scan job.
    pub job_id: u32,
    /// Current funnel stage: `"bucketing"`, `"metadata"`, `"partial_hash"`, `"full_hash"`,
    /// `"done"`, `"cancelled"`, or `"error"`.
    pub stage: String,
    /// Candidate files entering metadata/hash filtering after Stage 0 size bucketing.
    pub candidate_files: f64,
    /// Number of physical files hashed so far in the current hashing stage.
    pub hashed_files: f64,
    /// Total physical files queued for the current hashing stage.
    pub total_to_hash: f64,
    /// Bytes hashed so far in Stage 3 full-file hashing.
    pub hashed_bytes: f64,
    /// Total bytes queued for Stage 3 full-file hashing.
    pub total_bytes_to_hash: f64,
    /// Number of duplicate groups with reclaimable bytes (`physical_copies >= 2`).
    pub group_count: u32,
    /// Sum of reclaimable bytes across all duplicate groups.
    pub total_reclaimable_bytes: f64,
    /// Elapsed wall-clock time in milliseconds.
    pub elapsed_ms: f64,
    /// Error message when `stage == "error"`.
    pub error: Option<String>,
}

/// Paginated duplicate groups returned once a deduplication scan job finishes.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct DedupeResult {
    /// Handle identifying the deduplication job.
    pub job_id: u32,
    /// Total number of groups retained in this job (including recently hardlinked groups).
    pub total_groups: u32,
    /// Total reclaimable bytes across groups with `physical_copies >= 2`.
    pub total_reclaimable_bytes: f64,
    /// Slice of duplicate groups for the requested `(offset, limit)` window.
    pub groups: Vec<DuplicateGroup>,
}

/// One completed hardlink replacement `(master_path -> target_path)` used to update in-memory dedupe state.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct LinkedPathPair {
    /// Kept master file path.
    pub master_path: String,
    /// Duplicate file path that was replaced with a hardlink to `master_path`.
    pub target_path: String,
}

/// Category-level summary inside a Smart Space Health report.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct HealthCategorySummary {
    /// Category key: `"dev_cache"`, `"old_installer"`, `"extracted_archive"`, or `"temp_logs"`.
    pub category: String,
    /// Number of findings in this category.
    pub item_count: u32,
    /// Total bytes across all findings in this category.
    pub total_bytes: f64,
    /// Bytes across `"safe"`-risk findings in this category.
    pub safe_bytes: f64,
}

/// One cleanup recommendation detected purely from the scanned `DiskArena`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct HealthFindingItem {
    /// Full filesystem path of the recommended file or directory.
    pub path: String,
    /// File or directory name.
    pub name: String,
    /// Direct parent directory path.
    pub parent_path: String,
    /// Whether this finding is a directory.
    pub is_dir: bool,
    /// Health category key (`"dev_cache"`, `"old_installer"`, `"extracted_archive"`, `"temp_logs"`).
    pub category: String,
    /// Specific rule identifier (e.g. `"rust_target"`, `"node_modules"`, `"extracted_archive"`, `"old_msi"`).
    pub rule_id: String,
    /// Risk tier: `"safe"` (regenerable/disposable) or `"review"` (user should verify first).
    pub risk: String,
    /// Total bytes occupied by this finding.
    pub size: f64,
    /// Number of files contained (`1` for files, recursive total for directories).
    pub file_count: f64,
    /// Last modification timestamp in Unix epoch seconds (`0` if unavailable).
    pub modified_secs: f64,
    /// Days elapsed since last modification (`0` when unknown or modified today).
    pub idle_days: u32,
    /// Optional sibling path explaining why this item was flagged (e.g. extracted sibling folder).
    pub related_path: Option<String>,
    /// Byte size of `related_path` when present (`0` otherwise).
    pub related_size: f64,
}

/// Full Smart Space Health analysis result computed instantaneously from `DiskArena`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct HealthReport {
    /// Scan handle ID.
    pub scan_id: u32,
    /// Focused directory path analyzed.
    pub node_path: String,
    /// Total bytes across all findings.
    pub total_reclaimable_bytes: f64,
    /// Total bytes across `"safe"`-risk findings.
    pub safe_reclaimable_bytes: f64,
    /// Per-category breakdown.
    pub categories: Vec<HealthCategorySummary>,
    /// Ranked findings sorted largest-first.
    pub items: Vec<HealthFindingItem>,
    /// Analysis wall-clock duration in milliseconds.
    pub elapsed_ms: f64,
}
