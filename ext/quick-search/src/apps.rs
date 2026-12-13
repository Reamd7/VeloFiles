//! Installed application and system-utility scanner for the Launcher.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::pinyin_util::{pinyin_full, pinyin_initials};

/// Compact indexed application entry ready for fast fuzzy + pinyin search.
#[derive(Debug, Clone)]
pub struct AppRecord {
    pub name: Box<str>,
    pub keywords_lower: Box<str>,
    pub pinyin_init: Option<Box<str>>,
    pub pinyin_all: Option<Box<str>>,
    pub path: Box<str>,
    pub subtitle: Box<str>,
    pub extension: Box<str>,
    pub priority: i32,
}

/// Scans Start Menu programs, Desktop shortcuts, and curated Windows system tools.
pub fn scan_applications() -> Vec<AppRecord> {
    let mut apps = Vec::with_capacity(256);
    let mut seen_names: HashSet<String> = HashSet::new();

    // 1. Start Menu shortcuts (highest signal, official app titles)
    for (root, subtitle, priority) in start_menu_roots() {
        if root.exists() {
            collect_shortcuts(&root, subtitle, priority, 0, &mut seen_names, &mut apps);
        }
    }

    // 2. Curated Windows system utilities (always available & searchable by EN + CN aliases)
    for (name, target, keywords, subtitle) in builtin_system_tools() {
        let key = name.to_ascii_lowercase();
        if seen_names.insert(key) {
            apps.push(make_app_record(
                name,
                target,
                subtitle,
                keywords,
                if target.ends_with(".exe") { "exe" } else { "" },
                18,
            ));
        }
    }

    apps
}

/// Returns `true` when `s` starts with a multi-character URI scheme such as `ms-settings:` or
/// `https:` (excluding single-letter Windows drive prefixes like `C:\`).
#[allow(dead_code)]
fn has_uri_scheme(s: &str) -> bool {
    let Some((scheme, _)) = s.split_once(':') else {
        return false;
    };
    scheme.len() >= 2
        && scheme.as_bytes()[0].is_ascii_alphabetic()
        && scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
}

/// Validates and normalizes an app/shortcut/URI launch target and resolves its working directory
/// (`lpDirectory`) to the parent folder for local executables/shortcuts.
#[allow(dead_code)]
pub(crate) fn prepare_app_launch(raw: &str) -> Result<(String, Option<PathBuf>), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Cannot launch an empty target.".to_owned());
    }
    if has_uri_scheme(trimmed) {
        return Ok((trimmed.to_owned(), None));
    }
    let norm = trimmed.replace('/', "\\");
    let p = Path::new(&norm);
    if !norm.starts_with("::")
        && (p.is_absolute() || norm.contains('\\') || norm.starts_with('.'))
        && !p.exists()
    {
        return Err(format!("“{raw}” does not exist."));
    }
    let working_dir = if p.is_dir() {
        Some(p.to_path_buf())
    } else {
        p.parent()
            .filter(|parent| !parent.as_os_str().is_empty() && parent.is_dir())
            .map(Path::to_path_buf)
    };
    Ok((norm, working_dir))
}

#[cfg(windows)]
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Launches an application, `.lnk` shortcut, `.url`, or shell URI (`ms-settings:`) without flashing a console.
pub fn launch_app(target: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::System::Com::{
            COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx, CoUninitialize,
        };
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, SW_SHOWNORMAL};
        use windows::core::PCWSTR;

        let (resolved_target, working_dir) = prepare_app_launch(target)?;
        let owner_raw = unsafe { GetForegroundWindow() }.0 as isize;
        let display = target.to_owned();
        let (tx, rx) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);

        std::thread::Builder::new()
            .name("quick-search-launch".to_owned())
            .spawn(move || {
                struct ComGuard(bool);
                impl Drop for ComGuard {
                    fn drop(&mut self) {
                        if self.0 {
                            unsafe { CoUninitialize() };
                        }
                    }
                }

                let hr = unsafe {
                    CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE)
                };
                let _com = ComGuard(hr.is_ok());

                let file_w = wide(&resolved_target);
                let dir_w = working_dir.as_ref().map(|d| wide(&d.to_string_lossy()));
                let res = unsafe {
                    ShellExecuteW(
                        HWND(owner_raw as *mut _),
                        PCWSTR::null(),
                        PCWSTR(file_w.as_ptr()),
                        PCWSTR::null(),
                        dir_w
                            .as_ref()
                            .map_or(PCWSTR::null(), |d| PCWSTR(d.as_ptr())),
                        SW_SHOWNORMAL,
                    )
                };

                let code = res.0 as isize;
                let out = if code > 32 {
                    Ok(())
                } else {
                    Err(format!(
                        "Failed to launch “{display}” (ShellExecuteW error code {code})"
                    ))
                };
                let _ = tx.send(out);
            })
            .map_err(|e| format!("Failed to launch “{target}”: {e}"))?;

        match rx.recv_timeout(std::time::Duration::from_millis(500)) {
            Ok(res) => res,
            Err(_) => Ok(()),
        }
    }
    #[cfg(not(windows))]
    {
        Err(format!("App launching is not configured on this OS for “{target}”"))
    }
}

fn make_app_record(
    name: &str,
    path: &str,
    subtitle: &str,
    keywords: &str,
    extension: &str,
    priority: i32,
) -> AppRecord {
    let combined_for_pinyin = if keywords.is_empty() {
        name.to_owned()
    } else {
        format!("{name} {keywords}")
    };
    AppRecord {
        name: name.into(),
        keywords_lower: keywords.to_lowercase().into_boxed_str(),
        pinyin_init: pinyin_initials(&combined_for_pinyin),
        pinyin_all: pinyin_full(&combined_for_pinyin),
        path: path.into(),
        subtitle: subtitle.into(),
        extension: extension.into(),
        priority,
    }
}

#[cfg(windows)]
fn resolve_known_folder(folder_id: &windows::core::GUID) -> Option<PathBuf> {
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::{KF_FLAG_DEFAULT, SHGetKnownFolderPath};

    let pwstr = unsafe { SHGetKnownFolderPath(folder_id, KF_FLAG_DEFAULT, None) }.ok()?;
    let path_str = unsafe { pwstr.to_string() }.ok();
    unsafe { CoTaskMemFree(Some(pwstr.0.cast())) };
    let trimmed = path_str?.trim().to_owned();
    if trimmed.is_empty() {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

fn start_menu_roots() -> Vec<(PathBuf, &'static str, i32)> {
    let mut roots = Vec::new();
    if let Ok(program_data) = std::env::var("ProgramData") {
        roots.push((
            PathBuf::from(program_data).join(r"Microsoft\Windows\Start Menu\Programs"),
            "Start Menu",
            30,
        ));
    }
    if let Ok(app_data) = std::env::var("APPDATA") {
        roots.push((
            PathBuf::from(app_data).join(r"Microsoft\Windows\Start Menu\Programs"),
            "Start Menu",
            32,
        ));
    }
    let user_desktop = {
        #[cfg(windows)]
        {
            resolve_known_folder(&windows::Win32::UI::Shell::FOLDERID_Desktop)
                .filter(|p| p.is_dir())
                .or_else(|| std::env::var("USERPROFILE").ok().map(|p| PathBuf::from(p).join("Desktop")))
        }
        #[cfg(not(windows))]
        {
            std::env::var("USERPROFILE").ok().map(|p| PathBuf::from(p).join("Desktop"))
        }
    };
    if let Some(desktop) = user_desktop {
        roots.push((desktop, "Desktop App", 22));
    }
    let public_desktop = {
        #[cfg(windows)]
        {
            resolve_known_folder(&windows::Win32::UI::Shell::FOLDERID_PublicDesktop)
                .filter(|p| p.is_dir())
                .or_else(|| std::env::var("PUBLIC").ok().map(|p| PathBuf::from(p).join("Desktop")))
        }
        #[cfg(not(windows))]
        {
            std::env::var("PUBLIC").ok().map(|p| PathBuf::from(p).join("Desktop"))
        }
    };
    if let Some(desktop) = public_desktop {
        roots.push((desktop, "Desktop App", 20));
    }
    roots
}

fn is_noise_shortcut(name_lower: &str) -> bool {
    name_lower.starts_with("uninstall")
        || name_lower.contains("uninstall ")
        || name_lower.starts_with("卸载")
        || name_lower.contains("readme")
        || name_lower.contains("license")
        || name_lower.contains("release notes")
        || name_lower.contains("help")
        || name_lower.contains("documentation")
        || name_lower.contains("website")
        || name_lower.contains("manual")
}

fn is_obscure_windows_applet(parent_hint: &str, depth: u32) -> bool {
    let p = parent_hint.to_ascii_lowercase();
    depth >= 2
        || p.contains("accessibility")
        || p.contains("administrative tools")
        || p.contains("maintenance")
        || p.contains("windows ease of access")
        || p.contains("system tools")
        || p.contains("windows accessories")
        || p.ends_with(" tools")
        || p == "vc"
}

const LNK_CLSID: [u8; 16] = [
    0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46,
];
const LNK_FLAG_HAS_ID_LIST: u32 = 1 << 0;
const LNK_FLAG_HAS_LINK_INFO: u32 = 1 << 1;
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;

/// Inspects raw `.lnk` bytes (MS-SHLLINK format) and returns `false` when the shortcut points to
/// a directory or a non-executable document (e.g. `.pdf`, `.txt`, `.html`, `.3mf`), while keeping
/// executable targets and UWP/AppUserModelID shortcuts that have no local `LinkInfo`.
pub(crate) fn is_app_lnk_bytes(bytes: &[u8]) -> bool {
    if bytes.len() < 76 {
        return true;
    }
    let header_size = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    if header_size != 0x4C || bytes[4..20] != LNK_CLSID {
        return true;
    }
    let file_attrs = u32::from_le_bytes([bytes[24], bytes[25], bytes[26], bytes[27]]);
    if (file_attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 {
        return false;
    }

    let link_flags = u32::from_le_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    let mut pos = 76usize;
    if (link_flags & LNK_FLAG_HAS_ID_LIST) != 0 {
        if pos + 2 > bytes.len() {
            return true;
        }
        let id_list_size = u16::from_le_bytes([bytes[pos], bytes[pos + 1]]) as usize;
        pos = pos.saturating_add(2).saturating_add(id_list_size);
    }

    if (link_flags & LNK_FLAG_HAS_LINK_INFO) == 0 || pos + 28 > bytes.len() {
        return true;
    }

    let info_size = u32::from_le_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]]) as usize;
    let info_header_size =
        u32::from_le_bytes([bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]]) as usize;
    let info_flags =
        u32::from_le_bytes([bytes[pos + 8], bytes[pos + 9], bytes[pos + 10], bytes[pos + 11]]);
    if info_size < 28 || pos + info_size > bytes.len() || (info_flags & 1) == 0 {
        return true;
    }

    let info_slice = &bytes[pos..pos + info_size];
    let target_path = if info_header_size >= 0x24 && info_slice.len() >= 32 {
        let u_off = u32::from_le_bytes([
            info_slice[28],
            info_slice[29],
            info_slice[30],
            info_slice[31],
        ]) as usize;
        read_utf16_z(info_slice, u_off)
    } else {
        None
    }
    .or_else(|| {
        let a_off = u32::from_le_bytes([
            info_slice[16],
            info_slice[17],
            info_slice[18],
            info_slice[19],
        ]) as usize;
        read_ansi_z(info_slice, a_off)
    });

    let Some(target) = target_path else {
        return true;
    };
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return true;
    }
    if trimmed.ends_with('\\') || trimmed.ends_with('/') {
        return false;
    }
    let target_p = Path::new(trimmed);
    if target_p.is_dir() {
        return false;
    }
    match target_p
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
    {
        Some(ext) => matches!(
            ext.as_str(),
            "exe" | "com" | "bat" | "cmd" | "msc" | "cpl" | "ps1" | "vbs" | "wsf" | "msi" | "jar" | "appref-ms" | "lnk"
        ),
        // No extension and not a known directory (could be a non-existent folder path).
        None => false,
    }
}

fn read_ansi_z(buf: &[u8], offset: usize) -> Option<String> {
    if offset == 0 || offset >= buf.len() {
        return None;
    }
    let slice = &buf[offset..];
    let end = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
    if end == 0 {
        return None;
    }
    Some(String::from_utf8_lossy(&slice[..end]).into_owned())
}

fn read_utf16_z(buf: &[u8], offset: usize) -> Option<String> {
    if offset == 0 || offset + 2 > buf.len() {
        return None;
    }
    let mut units = Vec::new();
    let mut i = offset;
    while i + 1 < buf.len() {
        let u = u16::from_le_bytes([buf[i], buf[i + 1]]);
        if u == 0 {
            break;
        }
        units.push(u);
        i += 2;
    }
    if units.is_empty() {
        return None;
    }
    Some(String::from_utf16_lossy(&units))
}

fn is_app_lnk_file(path: &Path) -> bool {
    let Ok(bytes) = fs::read(path) else {
        return true;
    };
    is_app_lnk_bytes(&bytes)
}

fn collect_shortcuts(
    dir: &Path,
    subtitle: &str,
    priority: i32,
    depth: u32,
    seen: &mut HashSet<String>,
    out: &mut Vec<AppRecord>,
) {
    if depth > 4 {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            collect_shortcuts(&path, subtitle, priority, depth + 1, seen, out);
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if !matches!(ext.as_str(), "lnk" | "url" | "appref-ms" | "exe") {
            continue;
        }
        if ext == "lnk" && !is_app_lnk_file(&path) {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let trimmed = stem.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_lowercase();
        let parent_hint = path
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
            .filter(|n| !n.eq_ignore_ascii_case("Programs") && !n.eq_ignore_ascii_case("Desktop"))
            .unwrap_or("");
        let adj_priority = if is_noise_shortcut(&lower) {
            priority - 50
        } else if is_obscure_windows_applet(parent_hint, depth) {
            priority - 22
        } else {
            priority + 15
        };
        if !seen.insert(lower) {
            continue;
        }
        let full_path = path.to_string_lossy().into_owned();
        let display_sub = if parent_hint.is_empty() {
            subtitle.to_owned()
        } else {
            format!("{subtitle} · {parent_hint}")
        };
        out.push(make_app_record(
            trimmed,
            &full_path,
            &display_sub,
            parent_hint,
            &ext,
            adj_priority,
        ));
    }
}

fn builtin_system_tools() -> &'static [(&'static str, &'static str, &'static str, &'static str)] {
    &[
        ("Windows Terminal", "wt.exe", "wt terminal shell console 终端", "System Tool"),
        ("Command Prompt", "cmd.exe", "cmd dos console 命令行", "System Tool"),
        ("PowerShell", "powershell.exe", "ps pwsh shell 终端", "System Tool"),
        ("Notepad", "notepad.exe", "txt editor 记事本", "System Tool"),
        ("Calculator", "calc.exe", "calc math 计算器", "System Tool"),
        ("Task Manager", "taskmgr.exe", "taskmgr process cpu 任务管理器", "System Tool"),
        ("Control Panel", "control.exe", "control settings 控制面板", "System Tool"),
        ("Windows Settings", "ms-settings:", "settings system 系统设置", "System Tool"),
        ("Registry Editor", "regedit.exe", "regedit registry 注册表", "System Tool"),
        ("Paint", "mspaint.exe", "mspaint draw 画图", "System Tool"),
        ("Snipping Tool", "snippingtool.exe", "screenshot snip 截图", "System Tool"),
        ("Device Manager", "devmgmt.msc", "devmgmt hardware 设备管理器", "System Tool"),
        ("Services", "services.msc", "services daemon 服务", "System Tool"),
        ("Resource Monitor", "resmon.exe", "resmon perf 资源监视器", "System Tool"),
        ("Disk Management", "diskmgmt.msc", "diskmgmt partition 磁盘管理", "System Tool"),
        ("File Explorer (Windows)", "explorer.exe", "explorer 资源管理器", "System Tool"),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepare_app_launch_handles_uris_bare_tools_and_local_files() {
        let (uri, uri_dir) = prepare_app_launch("ms-settings:").unwrap();
        assert_eq!(uri, "ms-settings:");
        assert_eq!(uri_dir, None);

        for tool in ["wt.exe", "devmgmt.msc"] {
            let (target, dir) = prepare_app_launch(tool).unwrap();
            assert_eq!(target, tool);
            assert_eq!(dir, None);
        }

        assert!(prepare_app_launch("   ").is_err());
        assert!(prepare_app_launch(r"Z:\definitely_missing_velofiles_app\tool.exe").is_err());

        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("velofiles_launch_app_{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("portable.exe");
        std::fs::write(&exe, b"stub").unwrap();

        let (resolved, working_dir) = prepare_app_launch(&exe.to_string_lossy()).unwrap();
        assert_eq!(resolved, exe.to_string_lossy());
        assert_eq!(working_dir.as_deref(), Some(dir.as_path()));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
