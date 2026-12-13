use std::borrow::Cow;
use std::cmp::Reverse;
use std::collections::BinaryHeap;
use std::path::Path;

use crate::types::{
    CategoryBreakdown, CrowdedFolderItem, DiskBreadcrumb, DiskChildItem, DiskNodeView,
    DiskSearchResult, LargestFileItem, TreemapItem,
};

#[derive(Copy, Clone, PartialEq, Eq)]
pub enum InspectMetric {
    Size,
    Files,
}

impl InspectMetric {
    pub fn parse(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "files" => Self::Files,
            _ => Self::Size,
        }
    }
}

#[derive(Copy, Clone, PartialEq, Eq)]
pub enum InspectSort {
    Metric,
    Oldest,
    Newest,
}

impl InspectSort {
    pub fn parse(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "oldest" => Self::Oldest,
            "newest" => Self::Newest,
            _ => Self::Metric,
        }
    }
}

const CATEGORY_COUNT: usize = 6;
const FOLDER_CAT_IDX: u8 = 6;
const CATEGORY_KEYS: [&str; CATEGORY_COUNT] =
    ["media", "code", "archive", "document", "app", "other"];

fn category_index(category: &str) -> u8 {
    match category {
        "media" => 0,
        "code" => 1,
        "archive" => 2,
        "document" => 3,
        "app" => 4,
        _ => 5,
    }
}

fn parse_category_filter(category: &str) -> Option<u8> {
    match category.trim().to_ascii_lowercase().as_str() {
        "media" => Some(0),
        "code" => Some(1),
        "archive" => Some(2),
        "document" => Some(3),
        "app" => Some(4),
        "other" => Some(5),
        _ => None,
    }
}

#[inline]
fn name_contains_ci(haystack: &str, needle_lower: &str) -> bool {
    if needle_lower.is_empty() {
        return true;
    }
    if haystack.is_ascii() && needle_lower.is_ascii() {
        let nb = needle_lower.as_bytes();
        let hb = haystack.as_bytes();
        return hb.len() >= nb.len() && hb.windows(nb.len()).any(|w| w.eq_ignore_ascii_case(nb));
    }
    haystack.to_lowercase().contains(needle_lower)
}

pub fn classify_category(ext: &str) -> &'static str {
    match ext {
        "mp4" | "mkv" | "mov" | "avi" | "webm" | "wmv" | "m4v" | "flv" | "mp3" | "wav"
        | "flac" | "aac" | "m4a" | "ogg" | "opus" | "wma" | "png" | "jpg" | "jpeg" | "gif"
        | "webp" | "bmp" | "svg" | "ico" | "heic" | "avif" | "tif" | "tiff" | "raw" | "psd" => {
            "media"
        }
        "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "go" | "c" | "cc" | "cpp"
        | "h" | "hpp" | "java" | "cs" | "swift" | "kt" | "rb" | "php" | "json" | "toml"
        | "yaml" | "yml" | "xml" | "html" | "css" | "scss" | "sql" | "sh" | "ps1" | "bat"
        | "cmd" | "lock" | "wasm" => "code",
        "zip" | "7z" | "rar" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "zst" | "iso" | "cab"
        | "vhd" | "vhdx" | "vmdk" | "3mf" => "archive",
        "pdf" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "md" | "txt" | "rtf"
        | "csv" | "tsv" | "epub" | "log" | "odt" => "document",
        "exe" | "msi" | "dll" | "sys" | "so" | "dylib" | "app" | "pdb" | "lib" | "rlib"
        | "bin" => "app",
        _ => "other",
    }
}

pub fn category_label(category: &str) -> &'static str {
    match category {
        "folder" => "Folders",
        "media" => "Media",
        "code" => "Code",
        "archive" => "Archives",
        "document" => "Documents",
        "app" => "Apps & Binaries",
        _ => "Other",
    }
}

fn clean_root_path(root: &str) -> String {
    let mut s = root.trim().to_owned();
    if s.is_empty() {
        return s;
    }
    #[cfg(windows)]
    {
        s = s.replace('/', "\\");
        while s.len() > 3 && s.ends_with('\\') {
            s.pop();
        }
        if s.len() == 2 && s.as_bytes()[1] == b':' {
            s.push('\\');
        }
    }
    #[cfg(not(windows))]
    {
        while s.len() > 1 && s.ends_with('/') {
            s.pop();
        }
    }
    s
}

pub fn display_name(path: &str) -> String {
    let p = Path::new(path);
    if let Some(name) = p.file_name().and_then(|n| n.to_str())
        && !name.is_empty()
    {
        return name.to_owned();
    }
    let clean = path.trim_end_matches(['\\', '/']);
    if clean.is_empty() {
        path.to_owned()
    } else {
        clean.to_owned()
    }
}

fn segment_matches(a: &str, b: &str) -> bool {
    #[cfg(windows)]
    {
        if a.is_ascii() && b.is_ascii() {
            a.eq_ignore_ascii_case(b)
        } else {
            a.to_lowercase() == b.to_lowercase()
        }
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

/// Zero-overhead per-node metadata flags packed into `ArenaNode`'s alignment padding.
pub const NODE_FLAG_CLOUD_PLACEHOLDER: u8 = 1 << 0;
pub const NODE_FLAG_COMPRESSED_OR_SPARSE: u8 = 1 << 1;

#[derive(Clone)]
pub struct ArenaNode {
    pub parent: u32,
    name_off: u32,
    name_len: u32,
    dir_idx: u32,
    pub size: u64,
    pub modified_secs: u64,
    pub cat_idx: u8,
    pub flags: u8,
    pub removed: bool,
}

const _: () = assert!(std::mem::size_of::<ArenaNode>() == 40);

#[derive(Clone)]
struct DirMeta {
    file_count: u64,
    dir_count: u64,
    direct_files: u32,
    max_direct_files: u32,
    max_file_size: u64,
    cat_bytes: [u64; CATEGORY_COUNT],
    cat_counts: [u64; CATEGORY_COUNT],
    children_start: u32,
    children_len: u32,
}

impl DirMeta {
    fn empty() -> Self {
        Self {
            file_count: 0,
            dir_count: 0,
            direct_files: 0,
            max_direct_files: 0,
            max_file_size: 0,
            cat_bytes: [0; CATEGORY_COUNT],
            cat_counts: [0; CATEGORY_COUNT],
            children_start: 0,
            children_len: 0,
        }
    }
}

fn rank_top_ids(
    children: &[u32],
    limit: usize,
    cmp: impl Fn(&u32, &u32) -> std::cmp::Ordering,
) -> Vec<u32> {
    let mut indices = children.to_vec();
    if indices.len() > limit && limit > 0 {
        indices.select_nth_unstable_by(limit, &cmp);
        indices.truncate(limit);
    }
    indices.sort_by(cmp);
    indices
}

/// Compact 4-allocation CSR directory space arena (flat nodes, dirs, names string pool, children).
pub struct DiskArena {
    root_path: String,
    names: String,
    nodes: Vec<ArenaNode>,
    dirs: Vec<DirMeta>,
    children: Vec<u32>,
}

impl DiskArena {
    pub fn new(root_path: &str) -> Self {
        let clean_root = clean_root_path(root_path);
        let root_label = display_name(&clean_root);
        let mut names = String::new();
        let name_off = 0u32;
        let name_len = u32::try_from(root_label.len()).unwrap_or(u32::MAX);
        names.push_str(&root_label[..name_len as usize]);

        let root = ArenaNode {
            parent: u32::MAX,
            name_off,
            name_len,
            dir_idx: 0,
            size: 0,
            modified_secs: 0,
            cat_idx: FOLDER_CAT_IDX,
            flags: 0,
            removed: false,
        };
        Self {
            root_path: clean_root,
            names,
            nodes: vec![root],
            dirs: vec![DirMeta::empty()],
            children: Vec::new(),
        }
    }

    #[inline]
    pub(crate) fn node(&self, id: usize) -> &ArenaNode {
        &self.nodes[id]
    }

    #[inline]
    pub(crate) fn node_name(&self, id: usize) -> &str {
        let n = &self.nodes[id];
        let start = n.name_off as usize;
        let end = start + n.name_len as usize;
        &self.names[start..end]
    }

    #[inline]
    pub(crate) fn node_is_dir(&self, id: usize) -> bool {
        self.nodes[id].dir_idx != u32::MAX
    }

    #[inline]
    pub(crate) fn node_category(&self, id: usize) -> &'static str {
        let idx = self.nodes[id].cat_idx;
        if idx == FOLDER_CAT_IDX {
            "folder"
        } else {
            CATEGORY_KEYS.get(idx as usize).copied().unwrap_or("other")
        }
    }

    #[inline]
    pub(crate) fn node_file_count(&self, id: usize) -> u64 {
        let d = self.nodes[id].dir_idx;
        if d == u32::MAX {
            if self.nodes[id].removed { 0 } else { 1 }
        } else {
            self.dirs[d as usize].file_count
        }
    }

    #[inline]
    pub(crate) fn node_children(&self, id: usize) -> &[u32] {
        let d = self.nodes[id].dir_idx;
        if d == u32::MAX {
            &[]
        } else {
            self.dir_children(d as usize)
        }
    }

    #[inline]
    fn node_dir_count(&self, id: usize) -> u64 {
        let d = self.nodes[id].dir_idx;
        if d == u32::MAX {
            0
        } else {
            self.dirs[d as usize].dir_count
        }
    }

    #[inline]
    fn node_max_file_size(&self, id: usize) -> u64 {
        let n = &self.nodes[id];
        if n.dir_idx == u32::MAX {
            n.size
        } else {
            self.dirs[n.dir_idx as usize].max_file_size
        }
    }

    #[inline]
    fn node_weight(&self, id: usize, metric: InspectMetric) -> u64 {
        match metric {
            InspectMetric::Files => self.node_file_count(id),
            InspectMetric::Size => self.nodes[id].size,
        }
    }

    #[inline]
    fn dir_children(&self, dir_idx: usize) -> &[u32] {
        let meta = &self.dirs[dir_idx];
        let start = meta.children_start as usize;
        let end = start + meta.children_len as usize;
        if end <= self.children.len() {
            &self.children[start..end]
        } else {
            &[]
        }
    }

    pub fn node_path(&self, id: usize) -> String {
        if id == 0 {
            return self.root_path.clone();
        }
        let mut chain = Vec::new();
        let mut cur = id;
        while cur != 0 && cur < self.nodes.len() {
            chain.push(cur);
            let p = self.nodes[cur].parent;
            if p == u32::MAX {
                break;
            }
            cur = p as usize;
        }
        chain.reverse();

        let mut out = String::with_capacity(self.root_path.len() + chain.len() * 16);
        out.push_str(&self.root_path);
        for node_id in chain {
            if !out.is_empty() && !out.ends_with(['\\', '/']) {
                out.push(std::path::MAIN_SEPARATOR);
            }
            out.push_str(self.node_name(node_id));
        }
        out
    }

    pub fn find_node(&self, target_path: &str) -> Option<usize> {
        let cleaned = clean_root_path(target_path);
        if cleaned.is_empty() || self.root_path.is_empty() {
            return Some(0);
        }
        if segment_matches(&cleaned, &self.root_path) {
            return Some(0);
        }
        let root_len = self.root_path.len();
        if cleaned.len() <= root_len {
            return None;
        }
        let prefix = cleaned.get(..root_len)?;
        if !segment_matches(prefix, &self.root_path) {
            return None;
        }
        let rest = if self.root_path.ends_with(['\\', '/']) {
            &cleaned[root_len..]
        } else {
            let sep = cleaned.as_bytes().get(root_len).copied()?;
            if sep != b'\\' && sep != b'/' {
                return None;
            }
            &cleaned[root_len + 1..]
        };

        let mut cur = 0usize;
        for seg in rest.split(['\\', '/']).filter(|s| !s.is_empty()) {
            let d_idx = self.nodes[cur].dir_idx;
            if d_idx == u32::MAX {
                return None;
            }
            let next = self
                .dir_children(d_idx as usize)
                .iter()
                .copied()
                .find(|&cid| {
                    let c = cid as usize;
                    !self.nodes[c].removed && segment_matches(self.node_name(c), seg)
                })?;
            cur = next as usize;
        }
        Some(cur)
    }

    #[cfg(test)]
    pub fn add_node(
        &mut self,
        parent_id: usize,
        name: &str,
        is_dir: bool,
        own_size: u64,
        category: &'static str,
        modified_secs: u64,
    ) -> usize {
        self.add_node_with_flags(parent_id, name, is_dir, own_size, category, modified_secs, 0)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn add_node_with_flags(
        &mut self,
        parent_id: usize,
        name: &str,
        is_dir: bool,
        own_size: u64,
        category: &'static str,
        modified_secs: u64,
        flags: u8,
    ) -> usize {
        let id = self.nodes.len();
        let name_off = u32::try_from(self.names.len()).unwrap_or(u32::MAX);
        let name_len = u32::try_from(name.len()).unwrap_or(0);
        self.names.push_str(&name[..name_len as usize]);

        let (dir_idx, cat_idx, size) = if is_dir {
            let d = u32::try_from(self.dirs.len()).unwrap_or(u32::MAX);
            self.dirs.push(DirMeta::empty());
            (d, FOLDER_CAT_IDX, 0)
        } else {
            (u32::MAX, category_index(category), own_size)
        };

        self.nodes.push(ArenaNode {
            parent: u32::try_from(parent_id).unwrap_or(u32::MAX),
            name_off,
            name_len,
            dir_idx,
            size,
            modified_secs,
            cat_idx,
            flags,
            removed: false,
        });

        let parent_dir = self.nodes[parent_id].dir_idx;
        if parent_dir != u32::MAX {
            self.dirs[parent_dir as usize].children_len =
                self.dirs[parent_dir as usize].children_len.saturating_add(1);
        }
        id
    }

    /// Builds flat CSR child slices, aggregates bottom-up, sorts children descending, and shrinks buffers.
    pub fn finalize(&mut self) {
        if self.nodes.is_empty() {
            return;
        }

        // Prefix-sum children_len to lay out CSR slices in one contiguous allocation.
        let mut cursor = 0u32;
        for dir in &mut self.dirs {
            dir.children_start = cursor;
            cursor = cursor.saturating_add(dir.children_len);
        }
        self.children = vec![0u32; cursor as usize];
        let mut fill_cursors: Vec<u32> = self.dirs.iter().map(|d| d.children_start).collect();
        for node_id in 1..self.nodes.len() {
            let p_id = self.nodes[node_id].parent as usize;
            let p_dir = self.nodes[p_id].dir_idx;
            if p_dir != u32::MAX {
                let slot = fill_cursors[p_dir as usize] as usize;
                fill_cursors[p_dir as usize] += 1;
                self.children[slot] = node_id as u32;
            }
        }
        drop(fill_cursors);

        // BFS directory order for bottom-up aggregation.
        let mut dir_order: Vec<usize> = Vec::with_capacity(self.dirs.len());
        dir_order.push(0);
        let mut head = 0usize;
        while head < dir_order.len() {
            let id = dir_order[head];
            head += 1;
            let d_idx = self.nodes[id].dir_idx;
            if d_idx == u32::MAX {
                continue;
            }
            let meta = &self.dirs[d_idx as usize];
            let start = meta.children_start as usize;
            let end = start + meta.children_len as usize;
            for &cid in &self.children[start..end] {
                if self.node_is_dir(cid as usize) {
                    dir_order.push(cid as usize);
                }
            }
        }

        for &id in dir_order.iter().rev() {
            if self.nodes[id].removed {
                continue;
            }
            let d_idx = self.nodes[id].dir_idx as usize;
            let start = self.dirs[d_idx].children_start as usize;
            let len = self.dirs[d_idx].children_len as usize;

            let mut sum_bytes = 0u64;
            let mut sum_files = 0u64;
            let mut direct_files = 0u32;
            let mut max_child_direct = 0u32;
            let mut sum_dirs = 0u64;
            let mut max_file = 0u64;
            let mut max_mtime = self.nodes[id].modified_secs;
            let mut cat_bytes = [0u64; CATEGORY_COUNT];
            let mut cat_counts = [0u64; CATEGORY_COUNT];

            for k in 0..len {
                let cid = self.children[start + k] as usize;
                let child = &self.nodes[cid];
                if child.removed {
                    continue;
                }
                sum_bytes = sum_bytes.saturating_add(child.size);
                max_mtime = max_mtime.max(child.modified_secs);
                if child.dir_idx != u32::MAX {
                    let cd = &self.dirs[child.dir_idx as usize];
                    sum_files = sum_files.saturating_add(cd.file_count);
                    sum_dirs = sum_dirs.saturating_add(cd.dir_count + 1);
                    max_child_direct = max_child_direct.max(cd.max_direct_files);
                    max_file = max_file.max(cd.max_file_size);
                    for c in 0..CATEGORY_COUNT {
                        cat_bytes[c] = cat_bytes[c].saturating_add(cd.cat_bytes[c]);
                        cat_counts[c] = cat_counts[c].saturating_add(cd.cat_counts[c]);
                    }
                } else {
                    sum_files = sum_files.saturating_add(1);
                    direct_files = direct_files.saturating_add(1);
                    max_file = max_file.max(child.size);
                    let slot = child.cat_idx as usize;
                    if slot < CATEGORY_COUNT {
                        cat_bytes[slot] = cat_bytes[slot].saturating_add(child.size);
                        cat_counts[slot] = cat_counts[slot].saturating_add(1);
                    }
                }
            }

            self.nodes[id].size = sum_bytes;
            self.nodes[id].modified_secs = max_mtime;
            let meta = &mut self.dirs[d_idx];
            meta.file_count = sum_files;
            meta.dir_count = sum_dirs;
            meta.direct_files = direct_files;
            meta.max_direct_files = direct_files.max(max_child_direct);
            meta.max_file_size = max_file;
            meta.cat_bytes = cat_bytes;
            meta.cat_counts = cat_counts;
        }

        // Sort every directory's CSR slice largest-first using split borrows.
        let nodes = &self.nodes;
        let names = &self.names;
        for dir in &self.dirs {
            if dir.children_len <= 1 {
                continue;
            }
            let start = dir.children_start as usize;
            let end = start + dir.children_len as usize;
            self.children[start..end].sort_by(|&a, &b| {
                let na = &nodes[a as usize];
                let nb = &nodes[b as usize];
                let name_a = &names[na.name_off as usize..na.name_off as usize + na.name_len as usize];
                let name_b = &names[nb.name_off as usize..nb.name_off as usize + nb.name_len as usize];
                nb.size.cmp(&na.size).then_with(|| name_a.cmp(name_b))
            });
        }

        self.nodes.shrink_to_fit();
        self.names.shrink_to_fit();
        self.dirs.shrink_to_fit();
        self.children.shrink_to_fit();
    }

    /// Marks `target_path` and its subtree as removed and subtracts its weight from ancestors.
    pub fn remove_path(&mut self, target_path: &str) -> bool {
        let Some(idx) = self.find_node(target_path) else {
            return false;
        };
        if idx == 0 || self.nodes[idx].removed {
            return false;
        }

        let delta_bytes = self.nodes[idx].size;
        let delta_files = self.node_file_count(idx);
        let removed_is_dir = self.node_is_dir(idx);
        let delta_dirs = self.node_dir_count(idx) + u64::from(removed_is_dir);
        let (delta_cat_bytes, delta_cat_counts, mut removed_max, removed_dir_max_direct) =
            if removed_is_dir {
                let cd = &self.dirs[self.nodes[idx].dir_idx as usize];
                (cd.cat_bytes, cd.cat_counts, cd.max_file_size, cd.max_direct_files)
            } else {
                let mut cb = [0u64; CATEGORY_COUNT];
                let mut cc = [0u64; CATEGORY_COUNT];
                let slot = self.nodes[idx].cat_idx as usize;
                if slot < CATEGORY_COUNT {
                    cb[slot] = delta_bytes;
                    cc[slot] = 1;
                }
                (cb, cc, delta_bytes, 0)
            };

        let parent_u32 = self.nodes[idx].parent;
        let parent_opt = (parent_u32 != u32::MAX).then_some(parent_u32 as usize);
        let mut removed_max_direct = if removed_is_dir {
            removed_dir_max_direct
        } else {
            parent_opt
                .map(|p| self.dirs[self.nodes[p].dir_idx as usize].direct_files)
                .unwrap_or(0)
        };

        // Mark subtree removed iteratively.
        let mut stack = vec![idx];
        while let Some(cur) = stack.pop() {
            if self.nodes[cur].removed {
                continue;
            }
            self.nodes[cur].removed = true;
            let d_idx = self.nodes[cur].dir_idx;
            if d_idx != u32::MAX {
                let meta = &self.dirs[d_idx as usize];
                let start = meta.children_start as usize;
                let end = start + meta.children_len as usize;
                for &cid in &self.children[start..end] {
                    stack.push(cid as usize);
                }
            }
        }

        // Compact immediate parent's CSR child slice cleanly.
        if let Some(pid) = parent_opt {
            let p_dir = self.nodes[pid].dir_idx as usize;
            let start = self.dirs[p_dir].children_start as usize;
            let len = self.dirs[p_dir].children_len as usize;
            let target_u32 = idx as u32;
            if let Some(pos) = self.children[start..start + len]
                .iter()
                .position(|&c| c == target_u32)
            {
                self.children.copy_within(start + pos + 1..start + len, start + pos);
                self.dirs[p_dir].children_len = (len - 1) as u32;
            }
            if !removed_is_dir {
                self.dirs[p_dir].direct_files = self.dirs[p_dir].direct_files.saturating_sub(1);
            }
        }

        let mut maybe_recompute_max = removed_max > 0;
        let mut maybe_recompute_direct = removed_max_direct > 0;
        let mut reposition_child: Option<u32> = None;
        let mut anc = parent_opt;
        while let Some(a) = anc {
            self.nodes[a].size = self.nodes[a].size.saturating_sub(delta_bytes);
            let a_dir = self.nodes[a].dir_idx as usize;
            {
                let meta = &mut self.dirs[a_dir];
                meta.file_count = meta.file_count.saturating_sub(delta_files);
                meta.dir_count = meta.dir_count.saturating_sub(delta_dirs);
                for c in 0..CATEGORY_COUNT {
                    meta.cat_bytes[c] = meta.cat_bytes[c].saturating_sub(delta_cat_bytes[c]);
                    meta.cat_counts[c] = meta.cat_counts[c].saturating_sub(delta_cat_counts[c]);
                }
            }

            let start = self.dirs[a_dir].children_start as usize;
            let len = self.dirs[a_dir].children_len as usize;

            if maybe_recompute_max && self.dirs[a_dir].max_file_size == removed_max {
                let mut new_max = 0u64;
                for &cid in &self.children[start..start + len] {
                    let c = cid as usize;
                    if !self.nodes[c].removed {
                        new_max = new_max.max(self.node_max_file_size(c));
                    }
                }
                if new_max == self.dirs[a_dir].max_file_size {
                    maybe_recompute_max = false;
                } else {
                    removed_max = self.dirs[a_dir].max_file_size;
                    self.dirs[a_dir].max_file_size = new_max;
                }
            } else {
                maybe_recompute_max = false;
            }

            if maybe_recompute_direct && self.dirs[a_dir].max_direct_files == removed_max_direct {
                let mut child_max = 0u32;
                for &cid in &self.children[start..start + len] {
                    let c = cid as usize;
                    if !self.nodes[c].removed && self.nodes[c].dir_idx != u32::MAX {
                        child_max = child_max
                            .max(self.dirs[self.nodes[c].dir_idx as usize].max_direct_files);
                    }
                }
                let new_max = self.dirs[a_dir].direct_files.max(child_max);
                if new_max == self.dirs[a_dir].max_direct_files {
                    maybe_recompute_direct = false;
                } else {
                    removed_max_direct = self.dirs[a_dir].max_direct_files;
                    self.dirs[a_dir].max_direct_files = new_max;
                }
            } else {
                maybe_recompute_direct = false;
            }

            if delta_bytes > 0
                && let Some(ch_id) = reposition_child
                && let Some(mut pos) = self.children[start..start + len]
                    .iter()
                    .position(|&c| c == ch_id)
            {
                while pos + 1 < len {
                    let cur_id = self.children[start + pos] as usize;
                    let next_id = self.children[start + pos + 1] as usize;
                    let cur_size = self.nodes[cur_id].size;
                    let next_size = self.nodes[next_id].size;
                    let should_swap = next_size > cur_size
                        || (next_size == cur_size
                            && self.node_name(next_id) < self.node_name(cur_id));
                    if !should_swap {
                        break;
                    }
                    self.children.swap(start + pos, start + pos + 1);
                    pos += 1;
                }
            }

            reposition_child = Some(a as u32);
            let next_p = self.nodes[a].parent;
            anc = (next_p != u32::MAX).then_some(next_p as usize);
        }

        true
    }

    pub fn inspect_node(
        &self,
        scan_id: u32,
        node_path: &str,
        max_children: u32,
        treemap_depth: u32,
        treemap_limit: u32,
        metric: &str,
        sort_by: &str,
    ) -> Result<DiskNodeView, String> {
        let metric_kind = InspectMetric::parse(metric);
        let sort_kind = InspectSort::parse(sort_by);
        let node_id = if node_path.trim().is_empty() {
            0
        } else {
            let Some(id) = self.find_node(node_path) else {
                return Err(format!("Path “{node_path}” is not in this scan."));
            };
            if self.nodes[id].removed { 0 } else { id }
        };

        let root_total = self.nodes[0].size;
        let root_weight = self.node_weight(0, metric_kind);
        let node = &self.nodes[node_id];
        let node_weight_val = self.node_weight(node_id, metric_kind);

        // Build breadcrumbs from root down to `node_id`.
        let mut chain = Vec::new();
        let mut cur = Some(node_id);
        while let Some(id) = cur {
            chain.push(id);
            let p = self.nodes[id].parent;
            cur = (p != u32::MAX).then_some(p as usize);
        }
        chain.reverse();
        let breadcrumbs = chain
            .into_iter()
            .map(|id| DiskBreadcrumb {
                path: self.node_path(id),
                name: self.node_name(id).to_owned(),
                total_bytes: self.nodes[id].size as f64,
            })
            .collect();

        // Build ranked direct children ordered by the requested sort and metric.
        let child_slice = if node.dir_idx != u32::MAX {
            self.dir_children(node.dir_idx as usize)
        } else {
            &[]
        };
        let total_children_count = u32::try_from(child_slice.len()).unwrap_or(u32::MAX);
        let limit = (max_children.clamp(1, 500) as usize).min(child_slice.len());
        let top_child_ids: Cow<'_, [u32]> = match (sort_kind, metric_kind) {
            (InspectSort::Metric, InspectMetric::Size) => Cow::Borrowed(&child_slice[..limit]),
            (InspectSort::Metric, InspectMetric::Files) => {
                Cow::Owned(rank_top_ids(child_slice, limit, |&a, &b| {
                    let (ia, ib) = (a as usize, b as usize);
                    self.node_file_count(ib)
                        .cmp(&self.node_file_count(ia))
                        .then_with(|| self.nodes[ib].size.cmp(&self.nodes[ia].size))
                        .then_with(|| self.node_name(ia).cmp(self.node_name(ib)))
                }))
            }
            (InspectSort::Oldest, _) => Cow::Owned(rank_top_ids(child_slice, limit, |&a, &b| {
                let (ia, ib) = (a as usize, b as usize);
                let na = &self.nodes[ia];
                let nb = &self.nodes[ib];
                (na.modified_secs == 0)
                    .cmp(&(nb.modified_secs == 0))
                    .then_with(|| na.modified_secs.cmp(&nb.modified_secs))
                    .then_with(|| nb.size.cmp(&na.size))
                    .then_with(|| self.node_name(ia).cmp(self.node_name(ib)))
            })),
            (InspectSort::Newest, _) => Cow::Owned(rank_top_ids(child_slice, limit, |&a, &b| {
                let (ia, ib) = (a as usize, b as usize);
                let na = &self.nodes[ia];
                let nb = &self.nodes[ib];
                nb.modified_secs
                    .cmp(&na.modified_secs)
                    .then_with(|| nb.size.cmp(&na.size))
                    .then_with(|| self.node_name(ia).cmp(self.node_name(ib)))
            })),
        };

        let children = top_child_ids
            .iter()
            .map(|&cid| {
                let c_id = cid as usize;
                let c = &self.nodes[c_id];
                let w = self.node_weight(c_id, metric_kind);
                DiskChildItem {
                    path: self.node_path(c_id),
                    name: self.node_name(c_id).to_owned(),
                    is_dir: self.node_is_dir(c_id),
                    size: c.size as f64,
                    file_count: self.node_file_count(c_id) as f64,
                    dir_count: self.node_dir_count(c_id) as f64,
                    share_of_parent: if node_weight_val > 0 {
                        w as f64 / node_weight_val as f64
                    } else {
                        0.0
                    },
                    share_of_root: if root_weight > 0 {
                        w as f64 / root_weight as f64
                    } else {
                        0.0
                    },
                    category: self.node_category(c_id).to_owned(),
                    modified_secs: c.modified_secs as f64,
                }
            })
            .collect();

        let treemap_nodes = self.build_treemap_nodes(
            node_id,
            treemap_depth.clamp(1, 3),
            treemap_limit.clamp(10, 300) as usize,
            metric_kind,
        );

        let categories = self.build_categories(node_id);
        let largest_files = self.collect_largest_files(node_id, 25);
        let crowded_folders = self.collect_crowded_folders(node_id, 25);

        Ok(DiskNodeView {
            scan_id,
            path: self.node_path(node_id),
            name: self.node_name(node_id).to_owned(),
            total_bytes: node.size as f64,
            file_count: self.node_file_count(node_id) as f64,
            dir_count: self.node_dir_count(node_id) as f64,
            share_of_root: if root_total > 0 {
                node.size as f64 / root_total as f64
            } else {
                0.0
            },
            breadcrumbs,
            children,
            total_children_count,
            treemap_nodes,
            categories,
            largest_files,
            crowded_folders,
        })
    }

    fn ordered_nonzero_children(&self, parent_id: usize, metric: InspectMetric) -> Cow<'_, [u32]> {
        let d_idx = self.nodes[parent_id].dir_idx;
        if d_idx == u32::MAX {
            return Cow::Borrowed(&[]);
        }
        let ch = self.dir_children(d_idx as usize);
        if metric != InspectMetric::Files {
            let len = ch.partition_point(|&cid| self.nodes[cid as usize].size > 0);
            return Cow::Borrowed(&ch[..len]);
        }
        let mut items: Vec<u32> = ch
            .iter()
            .copied()
            .filter(|&cid| {
                let c = cid as usize;
                !self.nodes[c].removed && self.node_file_count(c) > 0
            })
            .collect();
        items.sort_by(|&a, &b| {
            let (ia, ib) = (a as usize, b as usize);
            self.node_file_count(ib)
                .cmp(&self.node_file_count(ia))
                .then_with(|| self.nodes[ib].size.cmp(&self.nodes[ia].size))
                .then_with(|| self.node_name(ia).cmp(self.node_name(ib)))
        });
        Cow::Owned(items)
    }

    fn build_treemap_nodes(
        &self,
        focused_id: usize,
        depth: u32,
        max_rows: usize,
        metric: InspectMetric,
    ) -> Vec<TreemapItem> {
        const MAX_TREEMAP_GROUPS: usize = 6;
        const MAX_SUB_GROUPS: usize = 3;

        let focused = &self.nodes[focused_id];
        let focused_weight = self.node_weight(focused_id, metric);
        let top_children = self.ordered_nonzero_children(focused_id, metric);
        if top_children.is_empty() || focused_weight == 0 {
            return Vec::new();
        }

        let focused_path = self.node_path(focused_id);
        let focused_files = self.node_file_count(focused_id);
        let min_group_weight = ((focused_weight as u128 * 6).div_ceil(100)) as u64;
        let min_sub_group_weight = ((focused_weight as u128 * 10).div_ceil(100)) as u64;
        let top_cap = 18usize.min(top_children.len());
        let mut out = Vec::with_capacity(max_rows.min(128));
        let mut expanded_groups = 0usize;
        let mut emitted_top_count = 0usize;
        let mut emitted_top_bytes = 0u64;
        let mut emitted_top_files = 0u64;

        for &cid in &top_children[..top_cap] {
            if out.len() >= max_rows.saturating_sub(2) {
                break;
            }
            let c_id = cid as usize;
            let child = &self.nodes[c_id];
            let child_weight = self.node_weight(c_id, metric);
            if child.removed || child_weight == 0 {
                continue;
            }
            let child_is_dir = self.node_is_dir(c_id);
            let child_files = self.node_file_count(c_id);
            let allow_group = child_is_dir
                && depth >= 2
                && expanded_groups < MAX_TREEMAP_GROUPS
                && child_weight >= min_group_weight;
            let sub_children = if allow_group {
                self.ordered_nonzero_children(c_id, metric)
            } else {
                Cow::Borrowed(&[][..])
            };

            emitted_top_count += 1;
            emitted_top_bytes = emitted_top_bytes.saturating_add(child.size);
            emitted_top_files = emitted_top_files.saturating_add(child_files);

            let child_path = self.node_path(c_id);
            let child_name = self.node_name(c_id).to_owned();

            if !sub_children.is_empty() && out.len() + 2 <= max_rows {
                expanded_groups += 1;
                out.push(TreemapItem {
                    id: child_path.clone(),
                    parent: String::new(),
                    name: child_name,
                    path: child_path.clone(),
                    drill_path: child_path.clone(),
                    value: child_weight as f64,
                    total_bytes: child.size as f64,
                    is_dir: true,
                    category: "folder".to_owned(),
                    file_count: child_files as f64,
                    is_other: false,
                    modified_secs: child.modified_secs as f64,
                });

                let max_sub = 8usize.min(sub_children.len());
                let remaining_budget = max_rows.saturating_sub(out.len()).saturating_sub(1);
                let sub_take = max_sub.min(remaining_budget.max(1));
                let mut sub_bytes_sum = 0u64;
                let mut sub_files_sum = 0u64;
                let mut sub_taken = 0usize;
                let mut expanded_sub_groups = 0usize;

                for &gid in &sub_children[..sub_take] {
                    if out.len() >= max_rows.saturating_sub(2) {
                        break;
                    }
                    let g_id = gid as usize;
                    let grand = &self.nodes[g_id];
                    let grand_weight = self.node_weight(g_id, metric);
                    if grand.removed || grand_weight == 0 {
                        continue;
                    }
                    let grand_is_dir = self.node_is_dir(g_id);
                    let grand_files = self.node_file_count(g_id);
                    let allow_sub_group = grand_is_dir
                        && depth >= 3
                        && expanded_sub_groups < MAX_SUB_GROUPS
                        && grand_weight >= min_sub_group_weight;
                    let great_children = if allow_sub_group {
                        self.ordered_nonzero_children(g_id, metric)
                    } else {
                        Cow::Borrowed(&[][..])
                    };

                    sub_bytes_sum = sub_bytes_sum.saturating_add(grand.size);
                    sub_files_sum = sub_files_sum.saturating_add(grand_files);
                    sub_taken += 1;

                    let grand_path = self.node_path(g_id);
                    let grand_name = self.node_name(g_id).to_owned();
                    let rem_for_grand = max_rows.saturating_sub(out.len()).saturating_sub(2);
                    if !great_children.is_empty() && rem_for_grand >= 2 {
                        expanded_sub_groups += 1;
                        out.push(TreemapItem {
                            id: grand_path.clone(),
                            parent: child_path.clone(),
                            name: grand_name,
                            path: grand_path.clone(),
                            drill_path: grand_path.clone(),
                            value: grand_weight as f64,
                            total_bytes: grand.size as f64,
                            is_dir: true,
                            category: "folder".to_owned(),
                            file_count: grand_files as f64,
                            is_other: false,
                            modified_secs: grand.modified_secs as f64,
                        });

                        let great_take = 6usize
                            .min(great_children.len())
                            .min(max_rows.saturating_sub(out.len()).saturating_sub(2).max(1));
                        let mut great_bytes_sum = 0u64;
                        let mut great_files_sum = 0u64;
                        let mut great_taken = 0usize;

                        for &ggid in &great_children[..great_take] {
                            let gg_id = ggid as usize;
                            let great = &self.nodes[gg_id];
                            let great_weight = self.node_weight(gg_id, metric);
                            if great.removed || great_weight == 0 {
                                continue;
                            }
                            let great_files = self.node_file_count(gg_id);
                            let great_is_dir = self.node_is_dir(gg_id);
                            let great_path = self.node_path(gg_id);
                            great_bytes_sum = great_bytes_sum.saturating_add(great.size);
                            great_files_sum = great_files_sum.saturating_add(great_files);
                            great_taken += 1;
                            out.push(TreemapItem {
                                id: great_path.clone(),
                                parent: grand_path.clone(),
                                name: self.node_name(gg_id).to_owned(),
                                path: great_path.clone(),
                                drill_path: if great_is_dir {
                                    great_path
                                } else {
                                    grand_path.clone()
                                },
                                value: great_weight as f64,
                                total_bytes: great.size as f64,
                                is_dir: great_is_dir,
                                category: self.node_category(gg_id).to_owned(),
                                file_count: great_files as f64,
                                is_other: false,
                                modified_secs: great.modified_secs as f64,
                            });
                        }

                        let great_rem_bytes = grand.size.saturating_sub(great_bytes_sum);
                        let great_rem_files = grand_files.saturating_sub(great_files_sum);
                        let great_rem_weight = match metric {
                            InspectMetric::Files => great_rem_files,
                            InspectMetric::Size => great_rem_bytes,
                        };
                        let great_rem_count = great_children.len().saturating_sub(great_taken);
                        if great_rem_weight > 0 && great_rem_count > 0 {
                            out.push(TreemapItem {
                                id: format!("{grand_path}::__other"),
                                parent: grand_path.clone(),
                                name: format!("Other ({great_rem_count} items)"),
                                path: grand_path.clone(),
                                drill_path: grand_path,
                                value: great_rem_weight as f64,
                                total_bytes: great_rem_bytes as f64,
                                is_dir: true,
                                category: "other".to_owned(),
                                file_count: great_rem_files as f64,
                                is_other: true,
                                modified_secs: grand.modified_secs as f64,
                            });
                        }
                    } else {
                        out.push(TreemapItem {
                            id: grand_path.clone(),
                            parent: child_path.clone(),
                            name: grand_name,
                            path: grand_path.clone(),
                            drill_path: if grand_is_dir {
                                grand_path
                            } else {
                                child_path.clone()
                            },
                            value: grand_weight as f64,
                            total_bytes: grand.size as f64,
                            is_dir: grand_is_dir,
                            category: self.node_category(g_id).to_owned(),
                            file_count: grand_files as f64,
                            is_other: false,
                            modified_secs: grand.modified_secs as f64,
                        });
                    }
                }

                let rem_bytes = child.size.saturating_sub(sub_bytes_sum);
                let rem_files = child_files.saturating_sub(sub_files_sum);
                let rem_weight = match metric {
                    InspectMetric::Files => rem_files,
                    InspectMetric::Size => rem_bytes,
                };
                let rem_count = sub_children.len().saturating_sub(sub_taken);
                if rem_weight > 0 && rem_count > 0 {
                    out.push(TreemapItem {
                        id: format!("{child_path}::__other"),
                        parent: child_path.clone(),
                        name: format!("Other ({rem_count} items)"),
                        path: child_path.clone(),
                        drill_path: child_path,
                        value: rem_weight as f64,
                        total_bytes: rem_bytes as f64,
                        is_dir: true,
                        category: "other".to_owned(),
                        file_count: rem_files as f64,
                        is_other: true,
                        modified_secs: child.modified_secs as f64,
                    });
                }
            } else {
                out.push(TreemapItem {
                    id: child_path.clone(),
                    parent: String::new(),
                    name: child_name,
                    path: child_path.clone(),
                    drill_path: if child_is_dir {
                        child_path
                    } else {
                        String::new()
                    },
                    value: child_weight as f64,
                    total_bytes: child.size as f64,
                    is_dir: child_is_dir,
                    category: self.node_category(c_id).to_owned(),
                    file_count: child_files as f64,
                    is_other: false,
                    modified_secs: child.modified_secs as f64,
                });
            }
        }

        // Summarize any omitted top-level siblings in O(1) using pre-aggregated node totals.
        let omitted_bytes = focused.size.saturating_sub(emitted_top_bytes);
        let omitted_files = focused_files.saturating_sub(emitted_top_files);
        let omitted_weight = match metric {
            InspectMetric::Files => omitted_files,
            InspectMetric::Size => omitted_bytes,
        };
        let omitted_count = top_children.len().saturating_sub(emitted_top_count);
        if omitted_weight > 0 && omitted_count > 0 {
            out.push(TreemapItem {
                id: format!("{focused_path}::__other_root"),
                parent: String::new(),
                name: format!("Other ({omitted_count} items)"),
                path: focused_path,
                drill_path: String::new(),
                value: omitted_weight as f64,
                total_bytes: omitted_bytes as f64,
                is_dir: false,
                category: "other".to_owned(),
                file_count: omitted_files as f64,
                is_other: true,
                modified_secs: focused.modified_secs as f64,
            });
        }

        out
    }

    fn build_categories(&self, node_id: usize) -> Vec<CategoryBreakdown> {
        let node = &self.nodes[node_id];
        if node.dir_idx == u32::MAX {
            return Vec::new();
        }
        let meta = &self.dirs[node.dir_idx as usize];
        let total_bytes = node.size;
        let mut categories: Vec<CategoryBreakdown> = CATEGORY_KEYS
            .iter()
            .enumerate()
            .filter_map(|(i, &cat)| {
                let bytes = meta.cat_bytes[i];
                let count = meta.cat_counts[i];
                if bytes == 0 {
                    return None;
                }
                Some(CategoryBreakdown {
                    category: cat.to_owned(),
                    label: category_label(cat).to_owned(),
                    bytes: bytes as f64,
                    file_count: count as f64,
                    share: if total_bytes > 0 {
                        bytes as f64 / total_bytes as f64
                    } else {
                        0.0
                    },
                })
            })
            .collect();
        categories.sort_by(|a, b| {
            b.bytes
                .total_cmp(&a.bytes)
                .then_with(|| a.category.cmp(&b.category))
        });
        categories
    }

    fn collect_largest_files(&self, root_id: usize, limit: usize) -> Vec<LargestFileItem> {
        let root = &self.nodes[root_id];
        if root.removed || self.node_file_count(root_id) == 0 || limit == 0 {
            return Vec::new();
        }

        let mut heap: BinaryHeap<(u64, bool, usize)> = BinaryHeap::with_capacity(64);
        let mut top_ids: Vec<usize> = Vec::with_capacity(limit);
        heap.push((self.node_max_file_size(root_id), !self.node_is_dir(root_id), root_id));

        while top_ids.len() < limit
            && let Some((_, is_file, id)) = heap.pop()
        {
            if is_file {
                top_ids.push(id);
                continue;
            }
            let d_idx = self.nodes[id].dir_idx;
            if d_idx == u32::MAX {
                continue;
            }
            let remaining = limit - top_ids.len();
            let mut direct_files_pushed = 0usize;
            for &cid in self.dir_children(d_idx as usize) {
                let c_id = cid as usize;
                let c = &self.nodes[c_id];
                if c.removed || self.node_file_count(c_id) == 0 {
                    continue;
                }
                if self.node_is_dir(c_id) {
                    let max_sz = self.node_max_file_size(c_id);
                    if max_sz > 0 {
                        heap.push((max_sz, false, c_id));
                    }
                } else {
                    heap.push((c.size, true, c_id));
                    direct_files_pushed += 1;
                    if direct_files_pushed >= remaining {
                        break;
                    }
                }
            }
        }

        top_ids.sort_by(|&a, &b| {
            self.nodes[b]
                .size
                .cmp(&self.nodes[a].size)
                .then_with(|| self.node_name(a).cmp(self.node_name(b)))
        });

        top_ids
            .into_iter()
            .map(|id| {
                let f = &self.nodes[id];
                let parent_path = if f.parent != u32::MAX {
                    self.node_path(f.parent as usize)
                } else {
                    String::new()
                };
                LargestFileItem {
                    path: self.node_path(id),
                    name: self.node_name(id).to_owned(),
                    parent_path,
                    size: f.size as f64,
                    category: self.node_category(id).to_owned(),
                    modified_secs: f.modified_secs as f64,
                }
            })
            .collect()
    }

    fn collect_crowded_folders(&self, root_id: usize, limit: usize) -> Vec<CrowdedFolderItem> {
        let root = &self.nodes[root_id];
        if root.removed || root.dir_idx == u32::MAX || limit == 0 {
            return Vec::new();
        }
        let root_dir = &self.dirs[root.dir_idx as usize];
        if root_dir.max_direct_files == 0 {
            return Vec::new();
        }

        let mut heap: BinaryHeap<(u32, bool, usize)> = BinaryHeap::with_capacity(64);
        for &cid in self.dir_children(root.dir_idx as usize) {
            let c_id = cid as usize;
            let c = &self.nodes[c_id];
            if c.dir_idx != u32::MAX && !c.removed {
                let max_d = self.dirs[c.dir_idx as usize].max_direct_files;
                if max_d > 0 {
                    heap.push((max_d, false, c_id));
                }
            }
        }

        let mut top_ids: Vec<usize> = Vec::with_capacity(limit);
        while top_ids.len() < limit
            && let Some((_, is_emit, id)) = heap.pop()
        {
            if is_emit {
                top_ids.push(id);
                continue;
            }
            let node = &self.nodes[id];
            if node.removed || node.dir_idx == u32::MAX {
                continue;
            }
            let d_idx = node.dir_idx as usize;
            let direct = self.dirs[d_idx].direct_files;
            if direct > 0 {
                heap.push((direct, true, id));
            }
            for &cid in self.dir_children(d_idx) {
                let c_id = cid as usize;
                let c = &self.nodes[c_id];
                if c.dir_idx != u32::MAX && !c.removed {
                    let max_d = self.dirs[c.dir_idx as usize].max_direct_files;
                    if max_d > 0 {
                        heap.push((max_d, false, c_id));
                    }
                }
            }
        }

        top_ids.sort_by(|&a, &b| {
            let da = &self.dirs[self.nodes[a].dir_idx as usize];
            let db = &self.dirs[self.nodes[b].dir_idx as usize];
            db.direct_files
                .cmp(&da.direct_files)
                .then_with(|| self.nodes[b].size.cmp(&self.nodes[a].size))
                .then_with(|| self.node_name(a).cmp(self.node_name(b)))
        });

        top_ids
            .into_iter()
            .map(|id| {
                let d = &self.nodes[id];
                let meta = &self.dirs[d.dir_idx as usize];
                let parent_path = if d.parent != u32::MAX {
                    self.node_path(d.parent as usize)
                } else {
                    String::new()
                };
                CrowdedFolderItem {
                    path: self.node_path(id),
                    name: self.node_name(id).to_owned(),
                    parent_path,
                    direct_files: meta.direct_files as f64,
                    total_files: meta.file_count as f64,
                    size: d.size as f64,
                    modified_secs: d.modified_secs as f64,
                }
            })
            .collect()
    }

    /// Searches files under `node_path` filtered by optional `query` and/or `category`.
    pub fn search_files(
        &self,
        node_path: &str,
        query: &str,
        category: &str,
        limit: usize,
    ) -> Result<DiskSearchResult, String> {
        let root_id = self
            .find_node(node_path)
            .ok_or_else(|| format!("Scanned path not found: {node_path}"))?;
        if self.nodes[root_id].removed {
            return Err(format!("Scanned path not found: {node_path}"));
        }

        let clean_query = query.trim().trim_start_matches('*').trim();
        let needle = clean_query.to_lowercase();
        let cat_slot = parse_category_filter(category);
        let cap = limit.clamp(1, 200);

        let mut total_matches = 0u64;
        let mut total_bytes = 0u64;
        let mut heap: BinaryHeap<Reverse<(u64, usize)>> = BinaryHeap::with_capacity(cap.min(64) + 1);
        let mut stack: Vec<(usize, bool)> = Vec::with_capacity(64);
        stack.push((root_id, false));

        while let Some((id, ancestor_matched)) = stack.pop() {
            let node = &self.nodes[id];
            if node.removed {
                continue;
            }
            if node.dir_idx != u32::MAX {
                let d_idx = node.dir_idx as usize;
                if let Some(slot) = cat_slot
                    && self.dirs[d_idx].cat_counts[slot as usize] == 0
                {
                    continue;
                }
                let dir_matched = ancestor_matched
                    || (!needle.is_empty()
                        && id != root_id
                        && name_contains_ci(self.node_name(id), &needle));
                for &cid in self.dir_children(d_idx) {
                    stack.push((cid as usize, dir_matched));
                }
            } else {
                if let Some(slot) = cat_slot
                    && node.cat_idx != slot
                {
                    continue;
                }
                if !needle.is_empty()
                    && !ancestor_matched
                    && !name_contains_ci(self.node_name(id), &needle)
                {
                    continue;
                }
                total_matches = total_matches.saturating_add(1);
                total_bytes = total_bytes.saturating_add(node.size);
                if heap.len() < cap {
                    heap.push(Reverse((node.size, id)));
                } else if let Some(&Reverse((min_sz, min_id))) = heap.peek()
                    && (node.size > min_sz || (node.size == min_sz && id < min_id))
                {
                    heap.pop();
                    heap.push(Reverse((node.size, id)));
                }
            }
        }

        let mut winners: Vec<usize> = heap.into_iter().map(|Reverse((_, id))| id).collect();
        winners.sort_by(|&a, &b| {
            self.nodes[b]
                .size
                .cmp(&self.nodes[a].size)
                .then_with(|| self.node_name(a).cmp(self.node_name(b)))
        });

        let items = winners
            .into_iter()
            .map(|id| {
                let f = &self.nodes[id];
                let parent_path = if f.parent != u32::MAX {
                    self.node_path(f.parent as usize)
                } else {
                    String::new()
                };
                LargestFileItem {
                    path: self.node_path(id),
                    name: self.node_name(id).to_owned(),
                    parent_path,
                    size: f.size as f64,
                    category: self.node_category(id).to_owned(),
                    modified_secs: f.modified_secs as f64,
                }
            })
            .collect();

        Ok(DiskSearchResult {
            items,
            total_matches: total_matches as f64,
            total_bytes: total_bytes as f64,
        })
    }
}
