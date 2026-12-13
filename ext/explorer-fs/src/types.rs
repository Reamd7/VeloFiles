use nsh_core::prelude::*;

/// High-level category of a file system entry, used for icons and type labels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum FileKind {
    /// A directory.
    Folder,
    /// An image file (png, jpg, svg, webp, ...).
    Image,
    /// A source code or config file (rs, ts, tsx, json, toml, ...).
    Code,
    /// A document or text file (md, txt, pdf, docx, ...).
    Document,
    /// A compressed archive (zip, tar, gz, 7z, rar, ...).
    Archive,
    /// An audio file (mp3, wav, flac, ...).
    Audio,
    /// A video file (mp4, mkv, mov, ...).
    Video,
    /// An executable or binary (exe, msi, dll, sh, ...).
    Executable,
    /// Any other file.
    File,
}

/// A single entry (file or folder) inside a directory.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct FileEntry {
    /// Display file name.
    pub name: String,
    /// Full canonical or normalized path.
    pub path: String,
    /// Whether this entry is a directory.
    pub is_dir: bool,
    /// Whether this entry is hidden (dotfile or Windows hidden attribute).
    pub is_hidden: bool,
    /// File size in bytes (0 for directories).
    pub size: f64,
    /// Last modified time in Unix epoch milliseconds (0 if unavailable).
    pub modified_ms: f64,
    /// Lowercase file extension without leading dot, empty for folders or extensionless files.
    pub extension: String,
    /// Semantic category for icon and type display.
    pub kind: FileKind,
    /// `Some(true)` on Windows when a directory carries `READONLY` or `SYSTEM` attributes
    /// (indicating Windows Shell / `desktop.ini` / cloud provider custom folder icons).
    pub has_custom_icon: Option<bool>,
}

/// Result of listing a directory.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct DirListing {
    /// Normalized path of the listed directory.
    pub path: String,
    /// Entries inside the directory.
    pub entries: Vec<FileEntry>,
}

/// A clickable segment of a breadcrumb path.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct PathSegment {
    /// Label displayed in the breadcrumb bar.
    pub label: String,
    /// Full path navigated to when this segment is clicked.
    pub path: String,
}

/// A pinned quick-access location shown in the sidebar.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct QuickAccessItem {
    /// Stable identifier (e.g. `"home"`, `"desktop"`, `"documents"`).
    pub id: String,
    /// Display name.
    pub label: String,
    /// Absolute directory path.
    pub path: String,
}

/// Source and created/moved destination path for one copied or moved entry.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct TransferPair {
    /// Original path before the operation.
    pub from: String,
    /// Resulting destination path after the operation.
    pub to: String,
}

/// Operation to apply to the selected entries.
#[derive(Clone, Copy, PropEnum)]
pub enum TransferKind {
    /// Create copies in the destination.
    Copy,
    /// Relocate the original entries.
    Move,
}

/// How to resolve a destination name collision during copy or move.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum ConflictPolicy {
    /// Automatically pick a unique name (`name - Copy`) when the destination exists.
    KeepBoth,
    /// Replace the existing destination entry with the incoming entry.
    Overwrite,
    /// Skip transferring this entry when the destination already exists.
    Skip,
}

/// Outcome up to and including the first failed source.
#[derive(JsObject)]
pub struct TransferResult {
    /// Successfully transferred entries, in input order, with resolved destination names.
    pub completed: Vec<TransferPair>,
    /// First failure, including its source path, if the batch stopped early.
    pub error: Option<String>,
}

/// One source entry and its resolved conflict policy for a background transfer job.
#[derive(Debug, Clone, JsObject)]
pub struct TransferPlanItem {
    /// Absolute source path of the file or folder to transfer.
    pub source: String,
    /// Conflict handling policy to apply if the destination path already exists.
    pub policy: ConflictPolicy,
}

/// Lifecycle state of an asynchronous background transfer job.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum TransferJobState {
    /// Transfer is actively running in a background worker thread.
    Running,
    /// Transfer is paused by user request and waiting to resume or cancel.
    Paused,
    /// Transfer finished transferring all planned items cleanly.
    Done,
    /// Transfer was stopped by a cancellation request.
    Cancelled,
    /// Transfer stopped early due to an I/O or validation error.
    Error,
}

/// Live progress and outcome snapshot for an asynchronous transfer job.
#[derive(Debug, Clone, JsObject)]
pub struct TransferJobProgress {
    /// Unique numeric identifier for the transfer job.
    pub job_id: u32,
    /// Current lifecycle state of the job.
    pub state: TransferJobState,
    /// Total planned bytes across all non-skipped items.
    pub total_bytes: f64,
    /// Bytes copied or moved so far.
    pub transferred_bytes: f64,
    /// Total number of plan items queued in this job.
    pub total_items: u32,
    /// Number of items finished, skipped, or already processed so far.
    pub processed_items: u32,
    /// Display filename of the item currently being transferred.
    pub current_name: String,
    /// Successfully transferred `(from, to)` pairs so far.
    pub completed: Vec<TransferPair>,
    /// Destination paths that replaced an existing item via `Overwrite`.
    pub overwritten_destinations: Vec<String>,
    /// Number of items skipped by policy or same-folder move no-op.
    pub skipped_count: u32,
    /// Error message when `state` is `Error`.
    pub error: Option<String>,
}

/// Live progress and outcome snapshot for an asynchronous permanent delete job.
#[derive(Debug, Clone, JsObject)]
pub struct DeleteJobProgress {
    /// Unique numeric identifier for the delete job.
    pub job_id: u32,
    /// Current lifecycle state of the job.
    pub state: TransferJobState,
    /// Total files/folders discovered for deletion (0 while initial scan is starting).
    pub total_items: u32,
    /// Number of files/folders deleted so far.
    pub processed_items: u32,
    /// Total planned bytes across all files to delete.
    pub total_bytes: f64,
    /// Bytes deleted so far.
    pub deleted_bytes: f64,
    /// Display filename of the item currently being deleted.
    pub current_name: String,
    /// Top-level input paths that have been completely removed so far.
    pub removed_top_level: Vec<String>,
    /// Error message when `state` is `Error`.
    pub error: Option<String>,
}

/// Kind of asynchronous archive job.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum ArchiveJobKind {
    /// Creating an archive from source paths.
    Compress,
    /// Extracting an archive into a target directory.
    Extract,
}

/// Live progress and outcome snapshot for an asynchronous archive job.
#[derive(Debug, Clone, JsObject)]
pub struct ArchiveJobProgress {
    /// Unique numeric identifier for the archive job.
    pub job_id: u32,
    /// Whether the job compresses or extracts.
    pub kind: ArchiveJobKind,
    /// Current lifecycle state of the job.
    pub state: TransferJobState,
    /// Total planned bytes (`0` when size is indeterminate).
    pub total_bytes: f64,
    /// Bytes processed so far.
    pub processed_bytes: f64,
    /// Total number of items (`0` when item count is unknown beforehand).
    pub total_items: u32,
    /// Number of items completed so far.
    pub processed_items: u32,
    /// Display name of the item currently being processed.
    pub current_name: String,
    /// Created archive path or extraction output folder once finished.
    pub output_path: Option<String>,
    /// Error message when `state` is `Error`.
    pub error: Option<String>,
}

/// Completed recursive size measurement for a single directory.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct FolderSizeEntry {
    /// Original directory path requested by the UI.
    pub path: String,
    /// Recursive total size of files inside the directory, in bytes.
    pub bytes: f64,
    /// Recursive count of regular files inside the directory.
    pub file_count: u32,
}

/// Live progress and newly finished entries for a background folder-size calculation job.
#[derive(Debug, Clone, JsObject)]
pub struct FolderSizeJobProgress {
    /// Unique numeric identifier for the folder-size job.
    pub job_id: u32,
    /// Whether all requested directories have finished computing (or the job was cancelled).
    pub done: bool,
    /// Whether the job stopped early due to cancellation.
    pub cancelled: bool,
    /// Total number of directories queued in this job.
    pub total_folders: u32,
    /// Number of directories completed so far.
    pub completed_folders: u32,
    /// Directories finished since the previous poll call.
    pub newly_completed: Vec<FolderSizeEntry>,
}

/// A destination collision discovered before extracting an archive into an existing folder.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct ExtractConflictItem {
    /// Normalized relative path inside the archive (`/`-separated).
    pub relative_path: String,
    /// Incoming entry metadata from the archive.
    pub source: FileEntry,
    /// Existing entry metadata currently on disk at the destination.
    pub existing: FileEntry,
}

/// Resolved conflict policy for one relative entry path during archive extraction.
#[derive(Debug, Clone, JsObject)]
pub struct ExtractConflictRule {
    /// Normalized relative path inside the archive (`/`-separated).
    pub relative_path: String,
    /// Conflict handling policy to apply when the destination path already exists.
    pub policy: ConflictPolicy,
}

/// One duplicate-to-master replacement entry for safe NTFS hardlink deduplication.
#[derive(Debug, Clone, JsObject)]
pub struct HardlinkTaskItem {
    /// Kept master file path whose physical data blocks will be shared.
    pub master_path: String,
    /// Duplicate file path to replace with a hardlink pointing to `master_path`.
    pub target_path: String,
    /// Exact logical file size verified during scanning (used for TOCTOU validation).
    pub expected_size: f64,
    /// Full lowercase hex BLAKE3 digest verified during scanning (used for TOCTOU validation).
    pub expected_hash: String,
}

/// Failure record for a single file skipped during hardlink deduplication.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct HardlinkFailure {
    /// Duplicate file path that could not be replaced.
    pub target_path: String,
    /// Human-readable reason explaining why replacement was refused or failed.
    pub reason: String,
}

/// Live progress and outcome snapshot for an asynchronous NTFS hardlink deduplication job.
#[derive(Debug, Clone, JsObject)]
pub struct HardlinkJobProgress {
    /// Unique numeric identifier for the hardlink job.
    pub job_id: u32,
    /// Current lifecycle state (`running`, `done`, `cancelled`, or `error`).
    pub state: TransferJobState,
    /// Total number of planned target replacements.
    pub total_items: u32,
    /// Number of target items processed so far (linked + skipped + failed).
    pub processed_items: u32,
    /// Number of files newly replaced with NTFS hardlinks.
    pub linked_count: u32,
    /// Number of files skipped because they were already hardlinked to the master inode.
    pub skipped_already_linked: u32,
    /// Total physical bytes reclaimed by newly created hardlinks.
    pub reclaimed_bytes: f64,
    /// Display filename of the item currently being verified or replaced.
    pub current_name: String,
    /// Target paths that were successfully replaced with hardlinks.
    pub succeeded_targets: Vec<String>,
    /// Per-file failures or safety rejections (non-fatal to remaining items).
    pub failures: Vec<HardlinkFailure>,
    /// Fatal job-level error message, if any.
    pub error: Option<String>,
}
