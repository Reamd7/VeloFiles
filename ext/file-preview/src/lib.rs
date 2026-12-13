//! Standalone file preview nshm crate (`file-preview`).
//!
//! Exports [`FilePreview`] to TSX for inspecting files and directories:
//! - Raster images (`Image`)
//! - Markdown with automatic local relative image URL resolution (`Markdown`)
//! - Source code & plain text (`Code`, `Text`)
//! - CSV / TSV tabular preview (`Table`)
//! - Binary & directory summaries (`Binary`, `Directory`)

mod archive;
mod inspect;
mod markdown;
mod model3d;
mod pdf;
mod svg;
mod table;
mod types;

use std::path::Path;

use nsh_core::prelude::*;

pub use model3d::Model3dPreview;
pub use pdf::PdfPageResult;
pub use svg::SvgRenderResult;
pub use types::{
    FilePreviewResult, PreviewMode, TablePreview, TextPreview, ThreeMfSummary,
};

/// Exports the `file-preview` native module to TSX.
#[native_module("file-preview")]
fn native(registry: &mut Registry) {
    registry.module::<FilePreview>();
}

/// File preview & inspection operations.
#[module]
pub struct FilePreview;

#[module]
impl FilePreview {
    /// Inspects `path` and returns a unified preview payload.
    pub async fn inspect(path: String, max_bytes: u32) -> Result<FilePreviewResult, String> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            blocking(move || inspect::inspect(&path, max_bytes))
                .await
                .map_err(|e| e.to_string())?
        }
        #[cfg(target_arch = "wasm32")]
        {
            inspect::inspect(&path, max_bytes)
        }
    }

    /// Reads up to `max_bytes` of a file for inline text preview.
    pub async fn read_text(path: String, max_bytes: u32) -> Result<TextPreview, String> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            blocking(move || inspect::read_text(&path, max_bytes))
                .await
                .map_err(|e| e.to_string())?
        }
        #[cfg(target_arch = "wasm32")]
        {
            inspect::read_text(&path, max_bytes)
        }
    }

    /// Returns `true` when `extension` is a raster image directly renderable by NSH `<Image>`.
    pub fn can_preview_image(extension: String) -> bool {
        inspect::is_previewable_image_ext(&extension)
    }

    /// Renders a local `.svg` file to a cached PNG image and returns its `file:///` URL and intrinsic dimensions.
    pub async fn render_svg(path: String, max_edge: u32) -> Result<SvgRenderResult, String> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            blocking(move || svg::render_svg_file(Path::new(&path), max_edge))
                .await
                .map_err(|e| e.to_string())?
        }
        #[cfg(target_arch = "wasm32")]
        {
            svg::render_svg_file(Path::new(&path), max_edge)
        }
    }

    /// Renders a specific zero-based page of a PDF file to a cached PNG and returns its URL.
    pub async fn render_pdf_page(
        path: String,
        page_index: u32,
        max_width: u32,
    ) -> Result<PdfPageResult, String> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            blocking(move || pdf::render_pdf_page(Path::new(&path), page_index, max_width))
                .await
                .map_err(|e| e.to_string())?
        }
        #[cfg(target_arch = "wasm32")]
        {
            pdf::render_pdf_page(Path::new(&path), page_index, max_width)
        }
    }

    /// Inspects a single file inside an archive (`.3mf`, `.zip`, `.7z`, `.tar.*`, `.rar`) for inline viewing.
    pub async fn inspect_archive_entry(
        archive_path: String,
        entry_name: String,
        max_bytes: u32,
        password: Option<String>,
    ) -> Result<FilePreviewResult, String> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            blocking(move || {
                archive::inspect_archive_entry(
                    Path::new(&archive_path),
                    &entry_name,
                    max_bytes,
                    password.as_deref(),
                )
            })
            .await
            .map_err(|e| e.to_string())?
        }
        #[cfg(target_arch = "wasm32")]
        {
            archive::inspect_archive_entry(
                Path::new(&archive_path),
                &entry_name,
                max_bytes,
                password.as_deref(),
            )
        }
    }

    /// Extracts an embedded thumbnail URL (`file:///...`) from supported container files (e.g. `.3mf`).
    pub async fn thumbnail_url(path: String) -> Option<String> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            blocking(move || archive::extract_3mf_thumbnail(Path::new(&path)))
                .await
                .ok()
                .flatten()
        }
        #[cfg(target_arch = "wasm32")]
        {
            archive::extract_3mf_thumbnail(Path::new(&path))
        }
    }

    /// Extracts a single archive entry to a temporary file (preserving its filename & extension)
    /// so it can be launched with an external application.
    pub async fn extract_entry_to_temp(
        archive_path: String,
        entry_name: String,
        password: Option<String>,
    ) -> Result<String, String> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            blocking(move || {
                archive::extract_entry_to_temp(
                    Path::new(&archive_path),
                    &entry_name,
                    password.as_deref(),
                )
            })
            .await
            .map_err(|e| e.to_string())?
        }
        #[cfg(target_arch = "wasm32")]
        {
            archive::extract_entry_to_temp(
                Path::new(&archive_path),
                &entry_name,
                password.as_deref(),
            )
        }
    }

    /// Inspects a `.3mf` container for embedded thumbnail, slicer/model metadata, and structure stats.
    pub async fn inspect_3mf_summary(path: String) -> Result<ThreeMfSummary, String> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            blocking(move || archive::inspect_3mf_summary(Path::new(&path)))
                .await
                .map_err(|e| e.to_string())?
        }
        #[cfg(target_arch = "wasm32")]
        {
            archive::inspect_3mf_summary(Path::new(&path))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(tag: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("nsh_preview_test_{tag}_{stamp}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn inspects_markdown_images_csv_hex_archive_and_directory() {
        let root = make_temp_dir("inspect_rich");

        // 1. Markdown with local relative image + remote URL
        let res_dir = root.join("resources");
        fs::create_dir_all(&res_dir).unwrap();
        fs::write(res_dir.join("icon.png"), [0x89, 0x50, 0x4E, 0x47]).unwrap();
        let md = root.join("README.md");
        fs::write(
            &md,
            "# Title\n![logo](resources/icon.png)\n![remote](https://example.com/a.png)\n",
        )
        .unwrap();
        let md_res = inspect::inspect(&md.to_string_lossy(), 8192).unwrap();
        assert_eq!(md_res.mode, PreviewMode::Markdown);
        assert!(md_res.content.contains("file:///"));
        assert!(md_res.content.contains("https://example.com/a.png"));

        // 2. CSV table
        let csv = root.join("data.csv");
        fs::write(&csv, "Name,Role,Score\nAlice,\"Lead, Eng\",98\nBob,Designer,95\n").unwrap();
        let csv_res = inspect::inspect(&csv.to_string_lossy(), 8192).unwrap();
        assert_eq!(csv_res.mode, PreviewMode::Table);
        let tbl = csv_res.table.unwrap();
        assert_eq!(tbl.headers, vec!["Name", "Role", "Score"]);
        assert_eq!(tbl.rows.len(), 2);
        assert_eq!(tbl.rows[0][1], "Lead, Eng");

        // 3. Binary -> Binary summary (no hex dump)
        let bin = root.join("blob.dat");
        fs::write(&bin, [0x4D, 0x5A, 0x00, 0x01, 0x41, 0x42]).unwrap();
        let bin_res = inspect::inspect(&bin.to_string_lossy(), 8192).unwrap();
        assert_eq!(bin_res.mode, PreviewMode::Binary);
        assert!(bin_res.content.is_empty());

        // 4. ZIP archive listing
        let zip_path = root.join("bundle.zip");
        {
            let file = fs::File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("hello.txt", opts).unwrap();
            zw.write_all(b"hi zip").unwrap();
            zw.finish().unwrap();
        }
        let zip_res = inspect::inspect(&zip_path.to_string_lossy(), 8192).unwrap();
        assert_eq!(zip_res.mode, PreviewMode::Binary);
        let zip_inner =
            archive::inspect_archive_entry(&zip_path, "hello.txt", 8192, None).unwrap();
        assert_eq!(zip_inner.mode, PreviewMode::Text);
        assert_eq!(zip_inner.content, "hi zip");

        // 5. Directory summary
        let dir_res = inspect::inspect(&root.to_string_lossy(), 8192).unwrap();
        assert_eq!(dir_res.mode, PreviewMode::Directory);

        // 6. Audio & Video classification
        let audio = root.join("track.mp3");
        fs::write(&audio, [0x49, 0x44, 0x33]).unwrap();
        let audio_res = inspect::inspect(&audio.to_string_lossy(), 8192).unwrap();
        assert_eq!(audio_res.mode, PreviewMode::Audio);
        assert!(audio_res.file_url.starts_with("file:///"));

        let video = root.join("clip.mp4");
        fs::write(&video, [0x00, 0x00, 0x00, 0x18]).unwrap();
        let video_res = inspect::inspect(&video.to_string_lossy(), 8192).unwrap();
        assert_eq!(video_res.mode, PreviewMode::Video);
        assert!(video_res.file_url.starts_with("file:///"));
        assert!(dir_res.child_count >= 5);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn formats_file_urls_and_image_extensions() {
        assert!(FilePreview::can_preview_image("PNG".into()));
        assert!(FilePreview::can_preview_image(".webp".into()));
        assert!(!FilePreview::can_preview_image("rs".into()));

        let url = inspect::path_to_file_url(r"C:\Users\Demo User\pic #1.png");
        assert_eq!(url, "file:///C:/Users/Demo%20User/pic%20%231.png");
    }

    #[test]
    fn inspects_stl_obj_and_3mf_models() {
        let root = make_temp_dir("inspect_3d");

        // 1. ASCII STL
        let stl = root.join("tri.stl");
        fs::write(
            &stl,
            "solid test\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 10 0 0\nvertex 0 20 5\nendloop\nendfacet\nendsolid test\n",
        )
        .unwrap();
        let stl_res = inspect::inspect(&stl.to_string_lossy(), 8192).unwrap();
        assert_eq!(stl_res.mode, PreviewMode::Model3d);
        let m_stl = stl_res.model3d.unwrap();
        assert_eq!(m_stl.format, "STL");
        assert_eq!(m_stl.triangle_count, 1);
        assert!((m_stl.size_x - 10.0).abs() < 1e-3);
        assert!((m_stl.size_y - 20.0).abs() < 1e-3);
        assert!((m_stl.size_z - 5.0).abs() < 1e-3);
        assert!(!m_stl.mesh_base64.is_empty());

        // 2. Wavefront OBJ
        let obj = root.join("quad.obj");
        fs::write(
            &obj,
            "v 0 0 0\nv 4 0 0\nv 4 6 0\nv 0 6 0\nf 1 2 3 4\n",
        )
        .unwrap();
        let obj_res = inspect::inspect(&obj.to_string_lossy(), 8192).unwrap();
        assert_eq!(obj_res.mode, PreviewMode::Model3d);
        let m_obj = obj_res.model3d.unwrap();
        assert_eq!(m_obj.format, "OBJ");
        assert_eq!(m_obj.triangle_count, 2);

        // 3. 3MF -> Archive mode (file list + inline XML inspection + embedded thumbnail)
        let threemf = root.join("part.3mf");
        {
            let file = fs::File::create(&threemf).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("3D/3dmodel.model", opts).unwrap();
            zw.write_all(b"<?xml version=\"1.0\"?><model unit=\"millimeter\"></model>")
                .unwrap();
            zw.start_file("Metadata/thumbnail.png", opts).unwrap();
            zw.write_all(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
                .unwrap();
            zw.finish().unwrap();
        }
        let m3_res = inspect::inspect(&threemf.to_string_lossy(), 8192).unwrap();
        assert_eq!(m3_res.mode, PreviewMode::Binary);
        assert!(archive::extract_3mf_thumbnail(&threemf)
            .unwrap()
            .starts_with("file:///"));

        let entry_xml =
            archive::inspect_archive_entry(&threemf, "3D/3dmodel.model", 8192, None).unwrap();
        assert_eq!(entry_xml.mode, PreviewMode::Code);
        assert_eq!(entry_xml.language, "xml");
        assert!(entry_xml.content.contains("<model"));

        let entry_png =
            archive::inspect_archive_entry(&threemf, "Metadata/thumbnail.png", 8192, None).unwrap();
        assert_eq!(entry_png.mode, PreviewMode::Image);
        assert!(entry_png.file_url.starts_with("file:///"));

        // 4. Streaming structural summary for huge `.model` XML
        let mut big_xml = String::from("<model>\n  <resources>\n    <object id=\"1\">\n      <mesh>\n        <vertices>\n");
        for i in 0..100 {
            big_xml.push_str(&format!("          <vertex x=\"{i}\" y=\"0\" z=\"0\"/>\n"));
        }
        big_xml.push_str("        </vertices>\n        <triangles>\n");
        for i in 0..80 {
            big_xml.push_str(&format!("          <triangle v1=\"0\" v2=\"1\" v3=\"{i}\"/>\n"));
        }
        big_xml.push_str("        </triangles>\n      </mesh>\n    </object>\n  </resources>\n  <build><item objectid=\"1\"/></build>\n</model>\n");

        let (summarized, orig_lines) = archive::summarize_large_model_xml(
            std::io::Cursor::new(big_xml.as_bytes()),
            5,
            64 * 1024,
        );
        assert_eq!(orig_lines, big_xml.lines().count() as u32);
        assert!(summarized.contains("95 more <vertex> elements omitted (total 100)"));
        assert!(summarized.contains("75 more <triangle> elements omitted (total 80)"));
        assert!(summarized.contains("</vertices>"));
        assert!(summarized.contains("<triangles>"));
        assert!(summarized.contains("<build><item objectid=\"1\"/></build>"));
        assert!(summarized.contains("</model>"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn simplifies_dense_mesh_without_dropping_bounds() {
        // Build a 100x100 subdivided surface (20,000 triangles) and simplify to ~2,000 tris
        let mut tris = Vec::with_capacity(20_000);
        let n = 100;
        let col = [0.3, 0.6, 0.9];
        for y in 0..n {
            for x in 0..n {
                let p00 = [x as f32, y as f32, ((x as f32) * 0.1).sin() * 5.0];
                let p10 = [(x + 1) as f32, y as f32, (((x + 1) as f32) * 0.1).sin() * 5.0];
                let p01 = [x as f32, (y + 1) as f32, ((x as f32) * 0.1).sin() * 5.0];
                let p11 = [
                    (x + 1) as f32,
                    (y + 1) as f32,
                    (((x + 1) as f32) * 0.1).sin() * 5.0,
                ];
                tris.push(model3d::RawTriangle { a: p00, b: p10, c: p11, color: col });
                tris.push(model3d::RawTriangle { a: p00, b: p11, c: p01, color: col });
            }
        }
        let simplified = model3d::simplify_mesh(&tris, [0.0, 0.0, -5.0], [100.0, 100.0, 5.0], 2_000);
        assert!(simplified.len() < tris.len() / 2);
        assert!(simplified.len() > 500);
        let max_x = simplified
            .iter()
            .flat_map(|t| [t.a[0], t.b[0], t.c[0]])
            .fold(f32::NEG_INFINITY, f32::max);
        assert!(max_x > 90.0);
    }

    #[test]
    fn inspects_7z_entries_and_3mf_summary() {
        let root = make_temp_dir("inspect_7z_3mf");

        // 1. Create a 7z archive and test inline preview + temp extraction
        let stage = root.join("stage7z");
        fs::create_dir_all(stage.join("sub")).unwrap();
        fs::write(stage.join("sub").join("note.md"), "# Inside 7z\nHello").unwrap();

        let sz_path = root.join("bundle.7z");
        let mut writer = sevenz_rust2::ArchiveWriter::create(&sz_path).unwrap();
        let entry = sevenz_rust2::ArchiveEntry::from_path(
            stage.join("sub").join("note.md"),
            "sub/note.md".to_owned(),
        );
        let file = fs::File::open(stage.join("sub").join("note.md")).unwrap();
        writer.push_archive_entry(entry, Some(file)).unwrap();
        writer.finish().unwrap();

        let md_res = archive::inspect_archive_entry(&sz_path, "sub/note.md", 8192, None).unwrap();
        assert_eq!(md_res.mode, PreviewMode::Markdown);
        assert!(md_res.content.contains("# Inside 7z"));

        let temp_extracted = archive::extract_entry_to_temp(&sz_path, "sub/note.md", None).unwrap();
        assert!(Path::new(&temp_extracted).is_file());
        assert_eq!(fs::read_to_string(&temp_extracted).unwrap(), "# Inside 7z\nHello");

        // 2. Create a .3mf package and inspect summary metadata + thumbnail + counts
        let threemf = root.join("print.3mf");
        {
            let file = fs::File::create(&threemf).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("3D/3dmodel.model", opts).unwrap();
            zw.write_all(
                br#"<?xml version="1.0"?>
<model unit="millimeter">
  <metadata name="Title">Calibration Cube</metadata>
  <metadata name="Designer">Ada</metadata>
  <metadata name="Application">BambuStudio-01.09</metadata>
  <resources/>
</model>"#,
            )
            .unwrap();
            zw.start_file("Metadata/plate_1.png", opts).unwrap();
            zw.write_all(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]).unwrap();
            zw.start_file("Metadata/plate_1.gcode", opts).unwrap();
            zw.write_all(b"G28\nG1 X10 Y10\n").unwrap();
            zw.start_file("Metadata/slice_info.config", opts).unwrap();
            zw.write_all(b"header=1").unwrap();
            zw.finish().unwrap();
        }

        let summary = archive::inspect_3mf_summary(&threemf).unwrap();
        assert_eq!(summary.title, "Calibration Cube");
        assert_eq!(summary.designer, "Ada");
        assert_eq!(summary.application, "BambuStudio-01.09");
        assert!(summary.thumbnail_url.starts_with("file:///"));
        assert_eq!(summary.model_count, 1);
        assert_eq!(summary.gcode_count, 1);
        assert_eq!(summary.image_count, 1);
        assert_eq!(summary.total_entries, 4);
        assert!(summary.has_models_dir);
        assert!(summary.has_metadata_dir);
        assert!(summary.total_uncompressed_bytes > 0.0);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn inspects_compressed_tar_entries_including_xz_and_images() {
        let root = make_temp_dir("inspect_tar_xz");
        let mut tar_bytes = Vec::new();
        {
            let mut builder = tar::Builder::new(&mut tar_bytes);
            let md_data = b"# Tar Preview\nFrom compressed tar";
            let mut md_hdr = tar::Header::new_gnu();
            md_hdr.set_size(md_data.len() as u64);
            md_hdr.set_mode(0o644);
            md_hdr.set_cksum();
            builder.append_data(&mut md_hdr, "./docs/readme.md", &md_data[..]).unwrap();

            let png_data = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
            let mut png_hdr = tar::Header::new_gnu();
            png_hdr.set_size(png_data.len() as u64);
            png_hdr.set_mode(0o644);
            png_hdr.set_cksum();
            builder.append_data(&mut png_hdr, "img/thumb.png", &png_data[..]).unwrap();
            builder.finish().unwrap();
        }

        // Write .tar.xz
        let txz_path = root.join("bundle.tar.xz");
        {
            let out = fs::File::create(&txz_path).unwrap();
            let mut writer =
                lzma_rust2::XzWriter::new(out, lzma_rust2::XzOptions::with_preset(6)).unwrap();
            writer.write_all(&tar_bytes).unwrap();
            writer.finish().unwrap();
        }

        let md_res =
            archive::inspect_archive_entry(&txz_path, "docs/readme.md", 8192, None).unwrap();
        assert_eq!(md_res.mode, PreviewMode::Markdown);
        assert!(md_res.content.contains("From compressed tar"));

        let img_res =
            archive::inspect_archive_entry(&txz_path, "img/thumb.png", 8192, None).unwrap();
        assert_eq!(img_res.mode, PreviewMode::Image);
        assert!(img_res.file_url.starts_with("file:///"));

        let temp_md = archive::extract_entry_to_temp(&txz_path, "docs/readme.md", None).unwrap();
        assert_eq!(fs::read_to_string(&temp_md).unwrap(), "# Tar Preview\nFrom compressed tar");

        let _ = fs::remove_dir_all(&root);
    }
}
