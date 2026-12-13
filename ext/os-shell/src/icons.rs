use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use nsh_core::prelude::JsObject;

#[derive(Debug, Clone, JsObject)]
pub struct SystemIconRequest {
    pub key: String,
    pub path: String,
    pub is_dir: bool,
    pub extension: String,
}

#[derive(Debug, Clone, JsObject)]
pub struct SystemIconResult {
    pub key: String,
    pub uri: Option<String>,
}

const MAX_PER_FILE_ICON_CACHE: usize = 384;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum IconSizeTier {
    /// `SHIL_SMALL` (16dp * DPI: 16/20/24/32 px) — 1:1 pixel-aligned for 16dp rows & sidebar.
    Small,
    /// `SHIL_LARGE` (32dp * DPI: 32/40/48/64 px) — 1:1 pixel-aligned for 32dp icons.
    Large,
    /// `SHIL_EXTRALARGE` (48dp * DPI: 48/60/72/96 px) — 1:1 pixel-aligned for 48dp icons.
    ExtraLarge,
    /// `SHIL_JUMBO` (256x256 px) — crisp high-res for large/extra-large grid icons.
    Jumbo,
}

impl IconSizeTier {
    fn prefix(self) -> &'static str {
        match self {
            Self::Small => "sm",
            Self::Large => "md",
            Self::ExtraLarge => "lg",
            Self::Jumbo => "xl",
        }
    }
}

fn parse_tier_and_base(key: &str) -> (IconSizeTier, &str) {
    if let Some(rest) = key.strip_prefix("sm:") {
        (IconSizeTier::Small, rest)
    } else if let Some(rest) = key.strip_prefix("md:") {
        (IconSizeTier::Large, rest)
    } else if let Some(rest) = key.strip_prefix("lg:") {
        (IconSizeTier::ExtraLarge, rest)
    } else if let Some(rest) = key.strip_prefix("xl:") {
        (IconSizeTier::Jumbo, rest)
    } else if key.starts_with("dir-sm:") {
        (IconSizeTier::Small, key)
    } else {
        (IconSizeTier::Large, key)
    }
}

fn icon_cache() -> &'static Mutex<HashMap<String, Option<String>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Option<String>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn is_per_entry_cache_key(key: &str) -> bool {
    let (_, base) = parse_tier_and_base(key);
    base.starts_with("file:") || base.starts_with("dir:") || base.starts_with("dir-sm:")
}

/// Releases cached per-file and per-folder icons (`file:*`, `dir:*`, `dir-sm:*`) while preserving
/// generic folder & extension icons, and shrinks the underlying map allocation.
pub fn trim_icon_cache() {
    if let Ok(mut cache) = icon_cache().lock() {
        cache.retain(|k, _| !is_per_entry_cache_key(k));
        cache.shrink_to_fit();
    }
}

pub fn encode_rgba_to_png_data_uri(width: u32, height: u32, rgba: &[u8]) -> String {
    fn crc32(data: &[u8]) -> u32 {
        let mut crc = 0xFFFF_FFFFu32;
        for &b in data {
            crc ^= b as u32;
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            }
        }
        !crc
    }

    fn adler32(data: &[u8]) -> u32 {
        let mut a = 1u32;
        let mut b = 0u32;
        for &byte in data {
            a = (a + byte as u32) % 65521;
            b = (b + a) % 65521;
        }
        (b << 16) | a
    }

    fn push_chunk(out: &mut Vec<u8>, tag: &[u8; 4], payload: &[u8]) {
        out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        let start = out.len();
        out.extend_from_slice(tag);
        out.extend_from_slice(payload);
        let crc = crc32(&out[start..]);
        out.extend_from_slice(&crc.to_be_bytes());
    }

    let stride = (width as usize) * 4;
    let mut raw = Vec::with_capacity((stride + 1) * (height as usize));
    for y in 0..(height as usize) {
        raw.push(0u8);
        raw.extend_from_slice(&rgba[y * stride..(y + 1) * stride]);
    }

    let mut zlib = Vec::with_capacity(raw.len() + 64);
    zlib.push(0x78);
    zlib.push(0x01);
    let mut offset = 0;
    while offset < raw.len() {
        let chunk_len = (raw.len() - offset).min(65535);
        let is_last = offset + chunk_len >= raw.len();
        zlib.push(if is_last { 0x01 } else { 0x00 });
        let len16 = chunk_len as u16;
        zlib.extend_from_slice(&len16.to_le_bytes());
        zlib.extend_from_slice(&(!len16).to_le_bytes());
        zlib.extend_from_slice(&raw[offset..offset + chunk_len]);
        offset += chunk_len;
    }
    zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

    let mut png = Vec::with_capacity(zlib.len() + 64);
    png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);

    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.push(8);
    ihdr.push(6);
    ihdr.push(0);
    ihdr.push(0);
    ihdr.push(0);
    push_chunk(&mut png, b"IHDR", &ihdr);
    push_chunk(&mut png, b"IDAT", &zlib);
    push_chunk(&mut png, b"IEND", &[]);

    format!("data:image/png;base64,{}", base64_encode(&png))
}

pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0;
    while i < input.len() {
        let b0 = input[i] as u32;
        let b1 = if i + 1 < input.len() { input[i + 1] as u32 } else { 0 };
        let b2 = if i + 2 < input.len() { input[i + 2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        out.push(if i + 1 < input.len() { TABLE[((triple >> 6) & 0x3F) as usize] as char } else { '=' });
        out.push(if i + 2 < input.len() { TABLE[(triple & 0x3F) as usize] as char } else { '=' });
        i += 3;
    }
    out
}

#[cfg(windows)]
pub fn extract_system_icon(path: &str, is_dir: bool, extension: &str) -> Option<String> {
    extract_system_icon_inner(path, is_dir, extension, false, IconSizeTier::Large)
}

#[cfg(windows)]
fn extract_system_icon_inner(
    path: &str,
    is_dir: bool,
    extension: &str,
    custom_dir: bool,
    tier: IconSizeTier,
) -> Option<String> {
    let ext = extension.to_ascii_lowercase();
    let per_file = !is_dir
        && matches!(
            ext.as_str(),
            "exe" | "ico" | "lnk" | "url" | "cur" | "scr" | "appref-ms"
        );
    let per_dir = is_dir && custom_dir && !path.is_empty();
    let base_key = if per_dir {
        format!("dir:{}", path.to_ascii_lowercase())
    } else if is_dir {
        "__dir__".to_owned()
    } else if per_file {
        format!("file:{}", path.to_ascii_lowercase())
    } else if ext.is_empty() {
        "__file__".to_owned()
    } else {
        format!("ext:{ext}")
    };
    let cache_key = format!("{}:{base_key}", tier.prefix());

    if let Ok(cache) = icon_cache().lock() {
        if let Some(hit) = cache.get(&cache_key) {
            return hit.clone();
        }
    }

    let result = query_win32_icon(path, is_dir, &ext, per_file || per_dir, tier);
    if let Ok(mut cache) = icon_cache().lock() {
        if per_file || per_dir {
            let per_entry_count = cache.keys().filter(|k| is_per_entry_cache_key(k)).count();
            if per_entry_count >= MAX_PER_FILE_ICON_CACHE {
                cache.retain(|k, _| !is_per_entry_cache_key(k));
            }
        }
        cache.insert(cache_key, result.clone());
    }
    result
}

#[cfg(windows)]
pub fn extract_system_icons_batch(requests: Vec<SystemIconRequest>) -> Vec<SystemIconResult> {
    let mut seen: HashMap<String, Option<String>> = HashMap::with_capacity(requests.len());
    let mut results = Vec::with_capacity(requests.len());
    for req in requests {
        if let Some(uri) = seen.get(&req.key) {
            results.push(SystemIconResult {
                key: req.key,
                uri: uri.clone(),
            });
            continue;
        }
        let (tier, base) = parse_tier_and_base(&req.key);
        let custom_dir =
            req.is_dir && (base.starts_with("dir:") || base.starts_with("dir-sm:"));
        let uri = extract_system_icon_inner(&req.path, req.is_dir, &req.extension, custom_dir, tier);
        seen.insert(req.key.clone(), uri.clone());
        results.push(SystemIconResult { key: req.key, uri });
    }
    results
}

#[cfg(not(windows))]
pub fn extract_system_icons_batch(requests: Vec<SystemIconRequest>) -> Vec<SystemIconResult> {
    requests
        .into_iter()
        .map(|req| SystemIconResult {
            key: req.key,
            uri: None,
        })
        .collect()
}

/// Detects Windows `SHIL_JUMBO` (256x256) bitmaps where a legacy 32/48px icon was drawn
/// into the top-left corner of an otherwise transparent 256x256 canvas.
pub(crate) fn is_top_left_tucked_legacy_icon(width: u32, height: u32, rgba: &[u8]) -> bool {
    if width < 128 || height < 128 || rgba.len() < (width as usize) * (height as usize) * 4 {
        return false;
    }
    let mut max_x: u32 = 0;
    let mut max_y: u32 = 0;
    let mut has_opaque = false;
    for y in 0..height {
        let row = (y as usize) * (width as usize) * 4;
        for x in 0..width {
            let alpha = rgba[row + (x as usize) * 4 + 3];
            if alpha > 8 {
                has_opaque = true;
                if x > max_x {
                    max_x = x;
                }
                if y > max_y {
                    max_y = y;
                }
            }
        }
    }
    has_opaque && max_x < width / 2 && max_y < height / 2
}

#[cfg(windows)]
fn extract_from_system_image_list(i_icon: i32, shil: u32) -> Option<(u32, u32, Vec<u8>)> {
    use windows::Win32::UI::Controls::{IImageList, ILD_TRANSPARENT};
    use windows::Win32::UI::Shell::SHGetImageList;
    use windows::Win32::UI::WindowsAndMessaging::DestroyIcon;

    let image_list: IImageList = unsafe { SHGetImageList(shil as i32) }.ok()?;
    let h_icon = unsafe { image_list.GetIcon(i_icon, ILD_TRANSPARENT.0) }.ok()?;
    if h_icon.is_invalid() {
        return None;
    }
    let extracted = extract_hicon_rgba(h_icon.0);
    let _ = unsafe { DestroyIcon(h_icon) };
    extracted
}

#[cfg(windows)]
fn query_win32_icon(
    path: &str,
    is_dir: bool,
    ext: &str,
    per_file: bool,
    tier: IconSizeTier,
) -> Option<String> {
    use windows::Win32::UI::Shell::{SHIL_EXTRALARGE, SHIL_JUMBO, SHIL_LARGE, SHIL_SMALL};

    const SHGFI_ICON: u32 = 0x0000_0100;
    const SHGFI_LARGEICON: u32 = 0x0000_0000;
    const SHGFI_SMALLICON: u32 = 0x0000_0001;
    const SHGFI_USEFILEATTRIBUTES: u32 = 0x0000_0010;
    const SHGFI_SYSICONINDEX: u32 = 0x0000_4000;
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
    const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;

    #[repr(C)]
    struct ShFileInfoW {
        h_icon: *mut std::ffi::c_void,
        i_icon: i32,
        dw_attributes: u32,
        sz_display_name: [u16; 260],
        sz_type_name: [u16; 80],
    }

    #[link(name = "ole32")]
    unsafe extern "system" {
        fn CoInitializeEx(pv_reserved: *mut std::ffi::c_void, dw_co_init: u32) -> i32;
        fn CoUninitialize();
    }

    struct ComInitGuard {
        should_uninit: bool,
    }

    impl Drop for ComInitGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                unsafe { CoUninitialize() };
            }
        }
    }

    #[link(name = "shell32")]
    unsafe extern "system" {
        fn SHGetFileInfoW(
            psz_path: *const u16,
            dw_file_attributes: u32,
            psfi: *mut ShFileInfoW,
            cb_file_info: u32,
            u_flags: u32,
        ) -> usize;
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn DestroyIcon(h_icon: *mut std::ffi::c_void) -> i32;
    }

    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    const COINIT_DISABLE_OLE1DDE: u32 = 0x4;
    // Match S_OK (0) / S_FALSE (1) with CoUninitialize on drop so Tokio blocking threads
    // never accumulate leaked un-pumped STA COM apartments.
    let hr = unsafe {
        CoInitializeEx(
            std::ptr::null_mut(),
            COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE,
        )
    };
    let _com_guard = ComInitGuard {
        should_uninit: hr == 0 || hr == 1,
    };

    // Only per-file executable/shortcut types (.exe, .lnk, .ico, ...) and custom-icon folders on
    // local paths need to touch the filesystem. UNC/WSL paths and regular extensions use
    // SHGFI_USEFILEATTRIBUTES for instant registry-only lookup.
    let is_unc_or_wsl = path.starts_with(r"\\") || path.starts_with("//");
    let (query_path, attrs, base_flags) = if per_file && !is_unc_or_wsl && Path::new(path).exists()
    {
        (path.replace('/', "\\"), 0, 0)
    } else if is_dir {
        (
            "folder".to_owned(),
            FILE_ATTRIBUTE_DIRECTORY,
            SHGFI_USEFILEATTRIBUTES,
        )
    } else if !ext.is_empty() {
        (
            format!("file.{ext}"),
            FILE_ATTRIBUTE_NORMAL,
            SHGFI_USEFILEATTRIBUTES,
        )
    } else {
        (
            "file".to_owned(),
            FILE_ATTRIBUTE_NORMAL,
            SHGFI_USEFILEATTRIBUTES,
        )
    };

    let wide: Vec<u16> = query_path.encode_utf16().chain(std::iter::once(0)).collect();
    let mut sfi: ShFileInfoW = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        SHGetFileInfoW(
            wide.as_ptr(),
            attrs,
            &mut sfi,
            std::mem::size_of::<ShFileInfoW>() as u32,
            base_flags | SHGFI_SYSICONINDEX,
        )
    };
    if ok != 0 {
        let extracted = match tier {
            IconSizeTier::Small => extract_from_system_image_list(sfi.i_icon, SHIL_SMALL),
            IconSizeTier::Large => extract_from_system_image_list(sfi.i_icon, SHIL_LARGE),
            IconSizeTier::ExtraLarge => extract_from_system_image_list(sfi.i_icon, SHIL_EXTRALARGE)
                .or_else(|| extract_from_system_image_list(sfi.i_icon, SHIL_LARGE)),
            IconSizeTier::Jumbo => extract_from_system_image_list(sfi.i_icon, SHIL_JUMBO)
                .filter(|(w, h, rgba)| !is_top_left_tucked_legacy_icon(*w, *h, rgba))
                .or_else(|| extract_from_system_image_list(sfi.i_icon, SHIL_EXTRALARGE))
                .or_else(|| extract_from_system_image_list(sfi.i_icon, SHIL_LARGE)),
        };
        if let Some((w, h, rgba)) = extracted {
            return Some(encode_rgba_to_png_data_uri(w, h, &rgba));
        }
    }

    // Defensive fallback if SHGetImageList fails: request HICON directly via SHGetFileInfoW.
    let size_flag = if matches!(tier, IconSizeTier::Small) {
        SHGFI_SMALLICON
    } else {
        SHGFI_LARGEICON
    };
    let mut fallback_sfi: ShFileInfoW = unsafe { std::mem::zeroed() };
    let fallback_ok = unsafe {
        SHGetFileInfoW(
            wide.as_ptr(),
            attrs,
            &mut fallback_sfi,
            std::mem::size_of::<ShFileInfoW>() as u32,
            base_flags | SHGFI_ICON | size_flag,
        )
    };
    if fallback_ok == 0 || fallback_sfi.h_icon.is_null() {
        return None;
    }

    let uri = hicon_to_png_data_uri(fallback_sfi.h_icon);
    unsafe { DestroyIcon(fallback_sfi.h_icon) };
    uri
}

/// Converts a Win32 `HICON` handle to a `data:image/png;base64,...` URI without destroying `h_icon`.
#[cfg(windows)]
pub fn hicon_to_png_data_uri(h_icon: *mut std::ffi::c_void) -> Option<String> {
    let (width, height, rgba) = extract_hicon_rgba(h_icon)?;
    Some(encode_rgba_to_png_data_uri(width, height, &rgba))
}

#[cfg(windows)]
fn extract_hicon_rgba(h_icon: *mut std::ffi::c_void) -> Option<(u32, u32, Vec<u8>)> {
    if h_icon.is_null() {
        return None;
    }
    const DIB_RGB_COLORS: u32 = 0;
    const BI_RGB: u32 = 0;

    #[repr(C)]
    struct IconInfo {
        f_icon: i32,
        x_hotspot: u32,
        y_hotspot: u32,
        hbm_mask: *mut std::ffi::c_void,
        hbm_color: *mut std::ffi::c_void,
    }

    #[repr(C)]
    struct Bitmap {
        bm_type: i32,
        bm_width: i32,
        bm_height: i32,
        bm_width_bytes: i32,
        bm_planes: u16,
        bm_bits_pixel: u16,
        bm_bits: *mut std::ffi::c_void,
    }

    #[repr(C)]
    struct BitmapInfoHeader {
        bi_size: u32,
        bi_width: i32,
        bi_height: i32,
        bi_planes: u16,
        bi_bit_count: u16,
        bi_compression: u32,
        bi_size_image: u32,
        bi_x_pels_per_meter: i32,
        bi_y_pels_per_meter: i32,
        bi_clr_used: u32,
        bi_clr_important: u32,
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetIconInfo(h_icon: *mut std::ffi::c_void, p_icon_info: *mut IconInfo) -> i32;
        fn GetDC(h_wnd: *mut std::ffi::c_void) -> *mut std::ffi::c_void;
        fn ReleaseDC(h_wnd: *mut std::ffi::c_void, h_dc: *mut std::ffi::c_void) -> i32;
    }

    #[link(name = "gdi32")]
    unsafe extern "system" {
        fn GetObjectW(h: *mut std::ffi::c_void, c: i32, pv: *mut std::ffi::c_void) -> i32;
        fn GetDIBits(
            hdc: *mut std::ffi::c_void,
            hbm: *mut std::ffi::c_void,
            start: u32,
            c_lines: u32,
            lpv_bits: *mut u8,
            lpbmi: *mut BitmapInfoHeader,
            usage: u32,
        ) -> i32;
        fn DeleteObject(ho: *mut std::ffi::c_void) -> i32;
    }

    let mut info: IconInfo = unsafe { std::mem::zeroed() };
    let got_info = unsafe { GetIconInfo(h_icon, &mut info) };
    if got_info == 0 || info.hbm_color.is_null() {
        if !info.hbm_color.is_null() {
            unsafe { DeleteObject(info.hbm_color) };
        }
        if !info.hbm_mask.is_null() {
            unsafe { DeleteObject(info.hbm_mask) };
        }
        return None;
    }

    let mut bm: Bitmap = unsafe { std::mem::zeroed() };
    let got_bm = unsafe {
        GetObjectW(
            info.hbm_color,
            std::mem::size_of::<Bitmap>() as i32,
            (&mut bm as *mut Bitmap).cast(),
        )
    };
    let width = bm.bm_width.max(0) as u32;
    let height = bm.bm_height.max(0) as u32;
    if got_bm == 0 || width == 0 || height == 0 || width > 256 || height > 256 {
        unsafe {
            DeleteObject(info.hbm_color);
            if !info.hbm_mask.is_null() {
                DeleteObject(info.hbm_mask);
            }
        }
        return None;
    }

    let mut header = BitmapInfoHeader {
        bi_size: std::mem::size_of::<BitmapInfoHeader>() as u32,
        bi_width: width as i32,
        bi_height: -(height as i32),
        bi_planes: 1,
        bi_bit_count: 32,
        bi_compression: BI_RGB,
        bi_size_image: 0,
        bi_x_pels_per_meter: 0,
        bi_y_pels_per_meter: 0,
        bi_clr_used: 0,
        bi_clr_important: 0,
    };

    let pixel_bytes = (width as usize) * (height as usize) * 4;
    let mut bgra = vec![0u8; pixel_bytes];
    let hdc = unsafe { GetDC(std::ptr::null_mut()) };
    let lines = unsafe {
        GetDIBits(
            hdc,
            info.hbm_color,
            0,
            height,
            bgra.as_mut_ptr(),
            &mut header,
            DIB_RGB_COLORS,
        )
    };

    let has_alpha = bgra.chunks_exact(4).any(|px| px[3] != 0);
    if lines > 0 && !has_alpha && !info.hbm_mask.is_null() {
        let mut mask = vec![0u8; pixel_bytes];
        let mut mask_hdr = BitmapInfoHeader {
            bi_size: std::mem::size_of::<BitmapInfoHeader>() as u32,
            bi_width: width as i32,
            bi_height: -(height as i32),
            bi_planes: 1,
            bi_bit_count: 32,
            bi_compression: BI_RGB,
            bi_size_image: 0,
            bi_x_pels_per_meter: 0,
            bi_y_pels_per_meter: 0,
            bi_clr_used: 0,
            bi_clr_important: 0,
        };
        let mask_lines = unsafe {
            GetDIBits(
                hdc,
                info.hbm_mask,
                0,
                height,
                mask.as_mut_ptr(),
                &mut mask_hdr,
                DIB_RGB_COLORS,
            )
        };
        if mask_lines > 0 {
            for (px, m) in bgra.chunks_exact_mut(4).zip(mask.chunks_exact(4)) {
                px[3] = if m[0] == 0 { 255 } else { 0 };
            }
        }
    }

    unsafe {
        ReleaseDC(std::ptr::null_mut(), hdc);
        DeleteObject(info.hbm_color);
        if !info.hbm_mask.is_null() {
            DeleteObject(info.hbm_mask);
        }
    }

    if lines <= 0 {
        return None;
    }

    for px in bgra.chunks_exact_mut(4) {
        px.swap(0, 2);
    }

    Some((width, height, bgra))
}

#[cfg(not(windows))]
pub fn extract_system_icon(_path: &str, _is_dir: bool, _extension: &str) -> Option<String> {
    None
}
