use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use nsh_core::prelude::*;

use crate::inspect::path_to_file_url;

/// Maximum SVG file size we attempt to parse and rasterize (16 MB).
pub const MAX_SVG_BYTES: usize = 16 * 1024 * 1024;
const MAX_MEM_CACHE_ENTRIES: usize = 1024;

static EMPTY_FONT_DB: OnceLock<Arc<resvg::usvg::fontdb::Database>> = OnceLock::new();
static SYSTEM_FONT_DB: OnceLock<Arc<resvg::usvg::fontdb::Database>> = OnceLock::new();
static MEM_CACHE: OnceLock<Mutex<HashMap<u64, SvgRenderResult>>> = OnceLock::new();
static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// Rendered SVG preview payload returned by `FilePreview.renderSvg`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct SvgRenderResult {
    /// `file:///` URL pointing to the cached rendered PNG image.
    pub image_url: String,
    /// Intrinsic SVG canvas width (rounded to nearest integer, >= 1).
    pub width: u32,
    /// Intrinsic SVG canvas height (rounded to nearest integer, >= 1).
    pub height: u32,
}

fn empty_fontdb() -> Arc<resvg::usvg::fontdb::Database> {
    EMPTY_FONT_DB
        .get_or_init(|| Arc::new(resvg::usvg::fontdb::Database::new()))
        .clone()
}

fn system_fontdb() -> Arc<resvg::usvg::fontdb::Database> {
    SYSTEM_FONT_DB
        .get_or_init(|| {
            let mut db = resvg::usvg::fontdb::Database::new();
            db.load_system_fonts();
            Arc::new(db)
        })
        .clone()
}

/// Fast ASCII case-insensitive check for `<text` or `<tspan` elements so pure path/icon SVGs
/// skip scanning `C:\Windows\Fonts` altogether.
fn svg_contains_text(bytes: &[u8]) -> bool {
    let contains_ascii_ci = |haystack: &[u8], needle: &[u8]| {
        haystack
            .windows(needle.len())
            .any(|w| w.eq_ignore_ascii_case(needle))
    };
    contains_ascii_ci(bytes, b"<text") || contains_ascii_ci(bytes, b"<tspan")
}

fn mem_cache() -> &'static Mutex<HashMap<u64, SvgRenderResult>> {
    MEM_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn svg_cache_dir() -> PathBuf {
    std::env::temp_dir().join("nsh-file-preview-svg")
}

fn hash_cache_key(parts: &[&[u8]], max_edge: u32) -> u64 {
    let mut hasher = DefaultHasher::new();
    "svg-v1".hash(&mut hasher);
    for p in parts {
        p.hash(&mut hasher);
        0xffu8.hash(&mut hasher);
    }
    max_edge.hash(&mut hasher);
    hasher.finish()
}

fn parse_meta_dims(raw: &str) -> Option<(u32, u32)> {
    let mut parts = raw.trim().split('x');
    let w = parts.next()?.parse::<u32>().ok()?;
    let h = parts.next()?.parse::<u32>().ok()?;
    if w > 0 && h > 0 { Some((w, h)) } else { None }
}

fn lookup_cached(key: u64, out_png: &Path, out_meta: &Path) -> Option<SvgRenderResult> {
    if let Ok(guard) = mem_cache().lock() {
        if let Some(hit) = guard.get(&key) {
            if out_png.is_file() {
                return Some(hit.clone());
            }
        }
    }
    if out_png.is_file() {
        if let Ok(meta_text) = fs::read_to_string(out_meta) {
            if let Some((width, height)) = parse_meta_dims(&meta_text) {
                let res = SvgRenderResult {
                    image_url: path_to_file_url(&out_png.to_string_lossy()),
                    width,
                    height,
                };
                store_mem_cache(key, res.clone());
                return Some(res);
            }
        }
    }
    None
}

fn store_mem_cache(key: u64, res: SvgRenderResult) {
    if let Ok(mut guard) = mem_cache().lock() {
        if guard.len() >= MAX_MEM_CACHE_ENTRIES {
            guard.clear();
        }
        guard.insert(key, res);
    }
}

fn compute_render_dimensions(raw_w: f32, raw_h: f32, max_edge_px: u32) -> Option<(u32, u32)> {
    if !raw_w.is_finite() || !raw_h.is_finite() || raw_w <= 0.0 || raw_h <= 0.0 {
        return None;
    }
    let max_edge = max_edge_px.clamp(64, 2048) as f32;
    let longest = raw_w.max(raw_h);
    let scale = max_edge / longest;
    let target_w = (raw_w * scale).round().clamp(1.0, max_edge) as u32;
    let target_h = (raw_h * scale).round().clamp(1.0, max_edge) as u32;
    Some((target_w, target_h))
}

fn render_svg_bytes_inner(
    cache_hash: u64,
    bytes: &[u8],
    max_edge_px: u32,
    resources_dir: Option<&Path>,
) -> Result<SvgRenderResult, String> {
    if bytes.is_empty() {
        return Err("SVG file is empty.".to_owned());
    }
    if bytes.len() > MAX_SVG_BYTES {
        return Err(format!(
            "SVG exceeds maximum preview size ({} MB).",
            MAX_SVG_BYTES / (1024 * 1024)
        ));
    }

    let clamped_edge = max_edge_px.clamp(64, 2048);
    let cache_dir = svg_cache_dir();
    let out_png = cache_dir.join(format!("{cache_hash:016x}_{clamped_edge}.png"));
    let out_meta = cache_dir.join(format!("{cache_hash:016x}_{clamped_edge}.meta"));

    if let Some(hit) = lookup_cached(cache_hash, &out_png, &out_meta) {
        return Ok(hit);
    }

    let mut opt = resvg::usvg::Options {
        fontdb: if svg_contains_text(bytes) {
            system_fontdb()
        } else {
            empty_fontdb()
        },
        ..Default::default()
    };
    if let Some(dir) = resources_dir {
        opt.resources_dir = Some(dir.to_path_buf());
    }

    let tree = resvg::usvg::Tree::from_data(bytes, &opt)
        .map_err(|e| format!("Failed to parse SVG: {e}"))?;
    let raw_size = tree.size();
    let raw_w = raw_size.width();
    let raw_h = raw_size.height();
    let (target_w, target_h) = compute_render_dimensions(raw_w, raw_h, clamped_edge)
        .ok_or_else(|| "SVG has invalid dimensions.".to_owned())?;

    let mut pixmap = resvg::tiny_skia::Pixmap::new(target_w, target_h)
        .ok_or_else(|| "Failed to allocate SVG render buffer.".to_owned())?;
    let transform = resvg::tiny_skia::Transform::from_scale(
        target_w as f32 / raw_w,
        target_h as f32 / raw_h,
    );
    resvg::render(&tree, transform, &mut pixmap.as_mut());

    let _ = fs::create_dir_all(&cache_dir);
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_png = cache_dir.join(format!("{cache_hash:016x}_{clamped_edge}.{seq}.tmp.png"));
    pixmap
        .save_png(&tmp_png)
        .map_err(|e| format!("Failed to encode SVG preview PNG: {e}"))?;

    if fs::rename(&tmp_png, &out_png).is_err() {
        if out_png.is_file() {
            let _ = fs::remove_file(&tmp_png);
        } else {
            fs::copy(&tmp_png, &out_png)
                .map_err(|e| format!("Failed to write SVG preview cache: {e}"))?;
            let _ = fs::remove_file(&tmp_png);
        }
    }

    let svg_width = raw_w.round().max(1.0) as u32;
    let svg_height = raw_h.round().max(1.0) as u32;
    let _ = fs::write(&out_meta, format!("{svg_width}x{svg_height}"));

    let res = SvgRenderResult {
        image_url: path_to_file_url(&out_png.to_string_lossy()),
        width: svg_width,
        height: svg_height,
    };
    store_mem_cache(cache_hash, res.clone());
    Ok(res)
}

/// Renders a local `.svg` file to a cached PNG and returns its `file:///` URL and intrinsic size.
pub fn render_svg_file(path: &Path, max_edge_px: u32) -> Result<SvgRenderResult, String> {
    let meta = fs::metadata(path).map_err(|e| format!("Cannot read SVG file: {e}"))?;
    if meta.is_dir() {
        return Err("Path is a directory.".to_owned());
    }
    let file_len = meta.len();
    if file_len as usize > MAX_SVG_BYTES {
        return Err(format!(
            "SVG exceeds maximum preview size ({} MB).",
            MAX_SVG_BYTES / (1024 * 1024)
        ));
    }

    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let path_str = canonical.to_string_lossy();
    let mtime_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let len_bytes = file_len.to_le_bytes();
    let mtime_bytes = mtime_nanos.to_le_bytes();
    let clamped_edge = max_edge_px.clamp(64, 2048);
    let cache_hash = hash_cache_key(&[path_str.as_bytes(), &len_bytes, &mtime_bytes], clamped_edge);

    let cache_dir = svg_cache_dir();
    let out_png = cache_dir.join(format!("{cache_hash:016x}_{clamped_edge}.png"));
    let out_meta = cache_dir.join(format!("{cache_hash:016x}_{clamped_edge}.meta"));
    if let Some(hit) = lookup_cached(cache_hash, &out_png, &out_meta) {
        return Ok(hit);
    }

    let bytes = fs::read(path).map_err(|e| format!("Cannot read SVG file: {e}"))?;
    render_svg_bytes_inner(cache_hash, &bytes, clamped_edge, path.parent())
}

/// Renders raw SVG bytes (e.g. from an archive entry) to a cached PNG.
pub fn render_svg_bytes(
    cache_key: &str,
    bytes: &[u8],
    max_edge_px: u32,
) -> Result<SvgRenderResult, String> {
    let clamped_edge = max_edge_px.clamp(64, 2048);
    let len_bytes = (bytes.len() as u64).to_le_bytes();
    let cache_hash = hash_cache_key(&[cache_key.as_bytes(), &len_bytes], clamped_edge);
    render_svg_bytes_inner(cache_hash, bytes, clamped_edge, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_valid_svg_and_caches_result() {
        let dir = std::env::temp_dir().join(format!(
            "nsh-svg-test-{}",
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::create_dir_all(&dir);
        let svg_path = dir.join("sample.svg");
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60">
          <rect width="120" height="60" rx="8" fill="#3b82f6"/>
          <circle cx="60" cy="30" r="18" fill="#ffffff"/>
        </svg>"##;
        fs::write(&svg_path, svg).unwrap();

        let first = render_svg_file(&svg_path, 512).expect("SVG should render");
        assert!(first.image_url.starts_with("file:///"));
        assert!(first.image_url.ends_with(".png"));
        assert_eq!(first.width, 120);
        assert_eq!(first.height, 60);

        let second = render_svg_file(&svg_path, 512).expect("Cached SVG should hit");
        assert_eq!(first, second);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_malformed_svg_gracefully() {
        let err = render_svg_bytes("broken-svg-test", b"<svg><unclosed>", 256);
        assert!(err.is_err());
    }

    #[test]
    fn renders_svg_bytes_from_memory() {
        let svg = br##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">
          <path d="M12 2L2 22h20L12 2z" fill="currentColor"/>
        </svg>"##;
        let res = render_svg_bytes("archive:test.zip#icon.svg", svg, 256).expect("Should render");
        assert_eq!(res.width, 24);
        assert_eq!(res.height, 24);
        assert!(res.image_url.ends_with(".png"));
    }

    #[test]
    fn detects_text_elements_case_insensitively() {
        assert!(!svg_contains_text(b"<svg><path d=\"M0 0h10\"/></svg>"));
        assert!(svg_contains_text(b"<svg><text x=\"0\" y=\"10\">Hi</text></svg>"));
        assert!(svg_contains_text(b"<svg><TEXT>Hi</TEXT></svg>"));
        assert!(svg_contains_text(b"<svg><tspan>Hi</tspan></svg>"));
    }
}
