// Structured Keep-a-Changelog / GitHub Release Notes parser for the What's New modal.

export type ReleaseSectionTone = "breaking" | "added" | "changed" | "fixed" | "other";

export interface ReleaseNoteItem {
  title: string;
  body: string;
}

export interface ReleaseNoteSection {
  heading: string;
  tone: ReleaseSectionTone;
  items: ReleaseNoteItem[];
}

export interface ParsedReleaseNotes {
  introParagraphs: string[];
  sections: ReleaseNoteSection[];
  hasStructuredSections: boolean;
}

export interface ReleaseNotesEntry {
  version: string;
  date?: string;
  notes: string;
  url?: string;
  /** Optional context when previewing an update before installing. */
  source?: "current" | "available" | "post-update";
}

function classifyHeadingTone(heading: string): ReleaseSectionTone {
  const lower = heading.trim().toLowerCase();
  if (
    lower.includes("breaking") ||
    lower.includes("破坏") ||
    lower.includes("removed") ||
    lower.includes("移除") ||
    lower.includes("deprecated")
  ) {
    return "breaking";
  }
  if (
    lower.includes("added") ||
    lower.includes("feature") ||
    lower.includes("new") ||
    lower.includes("新功能") ||
    lower.includes("新增")
  ) {
    return "added";
  }
  if (
    lower.includes("fixed") ||
    lower.includes("bug") ||
    lower.includes("fix") ||
    lower.includes("修复")
  ) {
    return "fixed";
  }
  if (
    lower.includes("changed") ||
    lower.includes("improved") ||
    lower.includes("perf") ||
    lower.includes("优化") ||
    lower.includes("变更") ||
    lower.includes("改进")
  ) {
    return "changed";
  }
  return "other";
}

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
}

function capitalizeCardBody(body: string): string {
  // When `- **Title**: description` splits into a card heading + standalone paragraph,
  // capitalize a leading plain English word while keeping paths/identifiers intact.
  if (!/^[a-z]{2,}(?:[\s,.;:!?]|$)/.test(body)) return body;
  return body[0].toUpperCase() + body.slice(1);
}

function parseBulletItem(rawLine: string): ReleaseNoteItem {
  const cleaned = rawLine.replace(/^[-*•]\s+/, "").trim();
  // Match `- **Title**: description` or `- **Title**：description` or `- **Title** — description`
  const boldMatch = /^\*\*([^*]+)\*\*\s*(?:[:：—–-]\s*)?(.*)$/.exec(cleaned);
  if (boldMatch) {
    const title = stripInlineMarkdown(boldMatch[1]);
    const body = capitalizeCardBody(stripInlineMarkdown(boldMatch[2] ?? ""));
    return { title, body };
  }
  return {
    title: "",
    body: stripInlineMarkdown(cleaned),
  };
}

/**
 * Parses Keep-a-Changelog or GitHub Release Markdown into intro paragraphs and categorized sections.
 * When no structured `### ` sections with bullets are found, `hasStructuredSections` is `false` so
 * callers can render the raw Markdown cleanly via NSH's native `<TextView>`.
 */
export function parseReleaseNotesMarkdown(markdown: string): ParsedReleaseNotes {
  const lines = markdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
  const introParagraphs: string[] = [];
  const sections: ReleaseNoteSection[] = [];

  let currentSection: ReleaseNoteSection | null = null;
  let introBuf: string[] = [];

  const flushIntro = () => {
    if (introBuf.length > 0) {
      const text = stripInlineMarkdown(introBuf.join(" "));
      if (text) introParagraphs.push(text);
      introBuf = [];
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (!currentSection) flushIntro();
      continue;
    }

    // Skip top-level `# Changelog` or `## [x.y.z] - YYYY-MM-DD` headers if present
    if (/^#{1,2}\s+/.test(line)) {
      if (!currentSection) flushIntro();
      continue;
    }

    const headingMatch = /^###\s+(.+)$/.exec(line);
    if (headingMatch) {
      if (!currentSection) flushIntro();
      currentSection = {
        heading: headingMatch[1].trim(),
        tone: classifyHeadingTone(headingMatch[1]),
        items: [],
      };
      sections.push(currentSection);
      continue;
    }

    if (currentSection && /^[-*•]\s+/.test(line)) {
      const item = parseBulletItem(line);
      if (item.title || item.body) {
        currentSection.items.push(item);
      }
      continue;
    }

    if (currentSection && currentSection.items.length > 0) {
      // Continuation line of the previous bullet item
      const last = currentSection.items[currentSection.items.length - 1];
      const extra = stripInlineMarkdown(line);
      if (extra) {
        last.body = last.body ? `${last.body} ${extra}` : extra;
      }
      continue;
    }

    if (!currentSection) {
      introBuf.push(line);
    }
  }
  flushIntro();

  const nonEmptySections = sections.filter((s) => s.items.length > 0);
  return {
    introParagraphs,
    sections: nonEmptySections,
    hasStructuredSections: nonEmptySections.length > 0,
  };
}

/**
 * Extracts release date (if present in `## [x.y.z] - YYYY-MM-DD`) and section Markdown for `version`
 * from a full Keep-a-Changelog document.
 */
export function extractVersionFromChangelog(
  changelogMarkdown: string,
  version: string,
): { date?: string; notes: string } | null {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `^##\\s+\\[${escaped}\\](?:\\s*-\\s*([0-9]{4}-[0-9]{2}-[0-9]{2}))?[^\\r\\n]*\\r?\\n([\\s\\S]*?)(?=^##\\s+\\[|$)`,
    "m",
  );
  const m = re.exec(changelogMarkdown);
  if (!m) return null;
  const date = m[1]?.trim() || undefined;
  const notes = (m[2] ?? "").trim();
  if (!notes) return null;
  return { date, notes };
}

export interface LocalizedBundledReleaseNotes {
  date: string;
  en: string;
  zh: string;
}

/** Bundled fallback changelog notes (EN + ZH) aligned with CHANGELOG.md when not read from disk. */
export const BUNDLED_RELEASE_NOTES: Record<string, LocalizedBundledReleaseNotes> = {
  "0.4.3": {
    date: "2026-12-13",
    en: `### Added
- **DiskTree Duplicate Finder & Safe NTFS Hardlink Deduplication**: Added a 4-stage funnel duplicate scanner with OS inode hardlink collapsing, BLAKE3 hashing, Last-Copy Guard, crash-safe NTFS hardlink merging, and lightweight live external-change detection.
- **DiskTree Smart Space Health Analyzer**: Added in-memory cleanup suggestions for dev build caches, old installers, already-extracted archives, and large crash dumps/logs with a tri-state safe-selection checkbox.
- **Column-Major List View (#10)**: Added Windows Explorer-style column-major **List** view alongside Details, Grid, and Columns views.
- **SVG Image Previews & Thumbnails**: Added native SVG rendering in Quick Look, the Details pane, and Grid thumbnails.
- **Mouse Side-Button Navigation & \`Ctrl + Wheel\` Cycling**: Added mouse Back/Forward navigation and \`Ctrl + Wheel\` icon size / view mode cycling.

### Changed
- **Parallel Win32 Folder-Size Scanning & Sibling Cache**: Parallelized Win32 folder-size scans while preserving unaffected sibling caches on mutations.
- **Native Special Folder Icons & Hidden Item Dimming**: Rendered native Windows special folder icons, synced shortcut icon styles, dimmed hidden items, and streamlined the sidebar update button.
- **Dynamic DiskTree Worker Presets & Scan Guards**: Adapted scan worker presets dynamically to host CPU count and disabled conflicting controls while scans run.

### Fixed
- **1:1 DPI-Sharp Windows Shell Icons**: Extracted multi-tier Shell icons for crisp 1:1 DPI rendering across all icon sizes.
- **Relocated Windows User Folders**: Resolved moved user folders via the Known Folder API with live refresh.
- **Flicker-Free Quick Look Stepping**: Eliminated dialog fade flicker and toolbar shift when stepping between files.
- **Folder-Size Scan Stability**: Kept in-progress folder-size scans alive across same-folder updates.`,
    zh: `### Added
- **DiskTree 重复文件查找与安全 NTFS 硬链接去重**：新增四阶段漏斗查重、OS inode 硬链接归并、BLAKE3 校验、主副本防误删、四步崩溃安全 NTFS 硬链接合并与轻量外部变动提醒。
- **DiskTree 智能空间体检**：零额外遍历识别开发构建缓存、旧安装包、已解压原压缩包与大日志转储，支持「全选安全项」三态复选框与跳转树图核对。
- **纵向优先「列表」视图（#10）**：新增对齐 Windows 资源管理器的纵向分列列表视图。
- **全链路 SVG 图像预览与缩略图**：在 Quick Look、详细信息窗格与网格缩略图中原生渲染 SVG。
- **鼠标侧键导航与 \`Ctrl + 滚轮\` 缩放视图**：支持鼠标前进/后退侧键导航及 \`Ctrl + 滚轮\` 切换图标尺寸与视图模式。

### Changed
- **文件夹大小多线程扫描与兄弟目录缓存**：升级为多线程 Win32 并行扫描，并在变更时保留兄弟目录缓存。
- **原生特殊文件夹图标与隐藏项淡化**：渲染系统特殊文件夹原生图标、淡化隐藏文件/文件夹，并精简侧边栏更新入口为纯图标按钮。
- **DiskTree 扫描线程动态适配与扫描期防误触**：按本机核数动态展示无重复线程档位，扫描与查重期间禁用冲突控件。

### Fixed
- **多档位高 DPI 清晰系统图标**：按多档位提取 Windows Shell 图标，实现各尺寸 1:1 DPI 锐利渲染。
- **重定位用户目录解析**：通过 Windows Known Folder API 准确解析迁移后的用户目录并实时刷新。
- **Quick Look 切图去闪烁**：消除快速预览左右切换文件时的弹窗闪烁与工具栏抖动。
- **同目录文件夹大小扫描稳定性**：修复同目录刷新时误中断进行中文件夹大小扫描的问题。`,
  },
  "0.4.2": {
    date: "2026-12-12",
    en: `### Added
- **Customizable Keyboard Shortcuts**: Redesigned **Settings → Shortcuts** with grouped keybindings, live key recording, conflict detection & replacement, per-action clear/reset, instant hot rebinding, and synced hints across menus and toolbars.
- **Dedicated File Preview Settings**: Added **Settings → File Preview** for Spacebar Quick Look, default video/audio playback (auto-play, mute, loop), code soft-wrap, Markdown rendered/source mode, text preview limit, and Details pane inline previews.
- **Global Columns View & Per-Folder View Toggle (#2)**: Columns view now applies globally across all hierarchical folders while preserving per-folder Details/Grid memory, and adds a **Remember view per folder** toggle in **Settings → Files & folders**.
- **Tab Bar Quick Gestures & Pinned Tab Ordering (#1)**: Added double-click/middle-click close, wheel tab switching, window close on last unpinned tab, and left-grouped pinned tabs.

### Changed
- **Streamlined \`.3mf\` Interaction & Details Pane Layout**: Double-clicking \`.3mf\` files opens them with the system default app while \`Space\` triggers Quick Look; fixed Details pane button overflow.

### Fixed
- **RTL Arabic/Persian Shaping & Tab Path Tooltips (#3)**: Fixed broken Arabic/Persian cursive ligatures in filenames and added full-path hover tooltips to tabs.
- **Tab-Switch Scroll & View State Preservation**: Preserved list/grid scroll offsets, active Settings section & scroll position, Trash filters, and folder group collapse state across tab switches.
- **Click Flicker & List Viewport Jumps**: Eliminated redundant directory reloads on click and stopped repeated list viewport jumps after search reveal.
- **Shell Virtual Namespaces & Stale Favorites/Tags**: Forwarded Control Panel and virtual shell paths to Windows Explorer; added one-click unpin for missing favorites and pruned deleted local paths from tags.
- **Auto-Updater Startup Retries & Clean Quit**: Retried failed startup checks and aborted in-progress update downloads when quitting from the system tray.`,
    zh: `### Added
- **自定义快捷键**：重做「设置 → 快捷键」，支持分组展示、点击录键、冲突检测与一键替换、单条清除/恢复默认与全部重置，修改实时生效并同步全界面提示。
- **独立「文件预览」设置栏**：新增「设置 → 文件预览」，支持空格快速预览、音视频默认播放（自动播放/静音/循环）、代码换行、Markdown 渲染/源码模式、文本上限及详情窗格内联预览开关。
- **全局分栏视图与按文件夹记忆视图开关（#2）**：分栏视图改为跨目录全局生效且保留原有详细信息/图标记忆，并在「设置 → 文件与文件夹」新增「按文件夹记忆视图」开关。
- **标签页快捷手势与固定标签排序（#1）**：支持双击/中键关闭、滚轮切换、关闭最后未固定标签关闭窗口，以及固定标签自动靠左归组。

### Changed
- **优化 \`.3mf\` 交互与详情窗格排版**：\`.3mf\` 改为双击使用系统默认程序打开、空格键快速预览；修复详情窗格按钮排版溢出。

### Fixed
- **RTL 阿拉伯语/波斯语连写修复与标签路径提示（#3）**：修复阿拉伯语/波斯语文件名连写断裂，并为标签页补充完整路径悬浮提示。
- **切换标签页保留滚动与页面状态**：完整保留列表/网格滚动位置、设置页分类与滚动、回收站筛选排序及分组折叠状态。
- **消除点击闪烁与视口跳动**：消除点击选中时的重复刷盘闪烁与搜索跳转后的列表视口跳动。
- **系统虚拟目录转发与失效收藏夹/标签清理**：控制面板等系统虚拟目录自动转交资源管理器；失效收藏夹支持一键取消固定，失效本地标签自动清理。
- **自动更新启动重试与下载中顺畅退出**：启动检查失败自动重试，托盘退出时自动中止下载避免卡住退出。`,
  },
  "0.4.1": {
    date: "2026-12-11",
    en: `### Added
- **CommandBar "Extract All" & Custom Destination Dialog**: Selecting any supported archive reveals a contextual **Extract all** button in the CommandBar (and **Extract to…** in the context menu) opening a Windows-style **Extract Compressed Folder** dialog with native folder picker (\`Browse…\`), auto-creation of new folders, and **Show extracted files when complete**.
- **Collapsible Group Headers in Details & Grid Views**: Group headers now include expand/collapse chevrons, click-to-toggle, right-click **Collapse/Expand all groups**, per-folder session memory, and automatic expansion on search or file reveal.
- **Windows Explorer-Style Downloads Defaults**: Uncustomized **Downloads** folders default to **Group by Date modified** and **Sort by Date modified (descending)** while honoring manual overrides.

### Changed
- **Explorer-Aligned Sort & Group Ordering**: Folders precede files when sorting ascending and follow files when descending, group bucket order flips cleanly with sort direction, and first-clicking **Date modified** or **Size** columns defaults to descending.
- **Reliable Automated Release Pipeline**: Adopted cached \`native-shell/setup-nsh@v1\` pinned to NSH \`0.9.0\` and fixed PowerShell delta-archive argument binding in release packaging.`,
    zh: `### Added
- **工具栏「全部解压」与自定义解压目录弹窗**：单选压缩包后工具栏自动显示「全部解压」（右键菜单新增「解压到…」），支持原生文件夹选择器（浏览…）、自动创建新目标目录及「完成时显示提取的文件」。
- **详细信息与网格视图分组折叠/展开**：分组标题栏新增折叠箭头与右键「折叠/展开所有分组」，支持会话内按目录记忆，搜索筛选与文件定位时自动展开。
- **「下载」目录默认布局对齐系统**：未自定义的「下载」目录默认按「修改日期」分组并降序排序（最新在前），同时支持手动覆盖。

### Changed
- **升降序与分组顺序对齐系统文件管理器**：升序文件夹在前、降序最新文件在前且文件夹在底，切换升降序同步反转分组顺序，首次点击「修改日期」或「大小」列头默认降序。
- **发版与 CI 流水线加固**：CI/发版接入固定 \`0.9.0\` 的 \`native-shell/setup-nsh@v1\` 缓存并修复差分补丁打包脚本参数绑定问题。`,
  },
  "0.4.0": {
    date: "2026-12-11",
    en: `### Added
- **Native Windows OLE Outbound File Drag-and-Drop**: Drag local files and folders out of VeloFiles directly into browsers, chat apps, Desktop, or other Windows applications via \`SHDoDragDrop\` with self-drop protection.
- **Enhanced Tab Management & Drag Interactions**: Overflowing top tabs shrink and scroll smoothly with a pinned \`+\` button; context menus add Close Others / Left / Right / All (preserving pinned tabs); drag tabs across windows to merge, drag horizontally to reorder, or dwell 400ms (or hold \`Shift\`) over another tab to split into Dual Pane.
- **Encrypted Archives & Legacy GBK ZIP Support**: Browse and extract password-protected \`.zip\`, \`.7z\`, and \`.rar\` archives with password prompts, plus automatic GBK/GB18030 filename fallback for legacy Windows ZIP files.
- **Windows 11-Style WSL Linux Integration**: Collapsible top-level \`Linux\` Sidebar tree node with Tux icon, lazy distribution & subfolder expansion, \`linux://\` overview view, and \`Linux > Distro > …\` breadcrumb navigation.
- **File Shelf Drag-and-Drop Cues**: Shows a blue dashed drop bar above the Status Bar when dragging files while Shelf is collapsed, plus active highlights and an inline drop pill when Shelf is open.
- **Cancelable Update Downloads & Delta Patch Releases**: Auto-updater supports \`AbortSignal\` download cancellation and publishes binary \`.patch\` delta updates against recent releases.

### Changed
- **Large Folder Virtualization & Parallel Bulk Transfers**: Adopted NSH 0.9.0 \`ReadonlyListSource\` for large folders and parallelized cross-volume copy/move transfers.
- **Streaming \`.tar.xz\` & Faster \`.7z\` Extraction**: Switched \`.tar.xz\` extraction to streaming I/O without loading full archives into memory and improved \`.7z\` decoding throughput.
- **Unified Desktop Typography & Layout Alignment**: Standardized desktop font sizing across Sidebar, Settings, Address Bar, and compact controls, aligned the full-bleed Sidebar footer with the Status Bar, and fixed CJK vertical clipping.
- **Modular Core Refactoring**: Split \`actionsTransfer\`, \`App\`, and \`Sidebar\` into focused, maintainable modules.

### Fixed
- **Exact File Selection for "Show in Folder" (\`SHOpenFolderAndSelectItems\`)**: Added an \`IShellWindows\` COM proxy and cold-start \`/select\` handling so revealing a file from external apps opens its folder, scrolls to it, and selects it directly.
- **Launch-at-Login Switch Jump**: Cached Windows startup registration state so re-entering Settings no longer causes the toggle to jump visually.
- **Release Notes Locale Sync**: Synced the What's New dialog immediately on language switching and included localized Chinese release notes in update manifests.`,
    zh: `### Added
- **原生 Windows OLE 对外文件拖拽**：支持将 VeloFiles 内的本地文件与文件夹直接拖出到浏览器上传框、微信/QQ、桌面或其他 Windows 原生程序（基于 \`SHDoDragDrop\`，并自动防护拖回自身误触发）。
- **标签页批量操作与拖拽增强**：标签溢出时自动缩窄并支持横向滚动与固定新建按钮；右键菜单新增关闭其他/左侧/右侧/全部标签页（自动保留已固定标签）；支持跨窗口拖入合并、标签栏横拖排序，以及在目标标签上停顿 400ms（或按住 \`Shift\`）触发双栏分屏。
- **加密压缩包与 GBK 中文 ZIP 支持**：支持带密码 \`.zip\`、\`.7z\`、\`.rar\` 的浏览与解压密码弹窗，并为老版本 Windows 工具打包的 GBK/GB18030 中文 ZIP 自动回退解码。
- **对齐 Windows 11 的 WSL Linux 体验**：侧边栏新增默认折叠的顶级 \`Linux\` 树节点、发行版与子目录懒加载展开、\`linux://\` 总览视图以及 \`Linux > 发行版 > …\` 面包屑导航。
- **文件暂存架拖拽投放提示**：暂存架收起时拖动文件会在状态栏上方自动浮现蓝色虚线投放条，展开态同步蓝色高亮并在已有项目末尾显示投放胶囊。
- **更新下载取消与差分补丁发布**：自动更新下载接入 \`AbortSignal\` 支持随时取消，并在发布流水线自动生成相对近期版本的 \`.patch\` 差分更新包。

### Changed
- **超大目录渲染与批量传输并发提速**：接入 NSH 0.9.0 \`ReadonlyListSource\` 优化超大目录列表性能，并实现跨盘大批量复制/移动并发传输。
- **流式 \`.tar.xz\` 与 \`.7z\` 解压提速**：\`.tar.xz\` 改为流式边读边解、不再整包缓存在内存中，同时优化 \`.7z\` 解压性能。
- **桌面字体层级统一与底栏对齐**：统一侧边栏、设置页、地址栏与紧凑控件的字号规范并消除中文裁切，侧边栏底部设置按钮铺满并与状态栏等高对齐。
- **核心模块拆分重构**：将 \`actionsTransfer\`、\`App\` 与 \`Sidebar\` 拆分为职责清晰的子模块，提升后续可维护性。

### Fixed
- **“在文件夹中显示”精准定位选中文件**：通过 \`IShellWindows\` COM 代理捕获 \`SHOpenFolderAndSelectItems\` 调用并完善冷启动 \`/select\` 参数处理，从其他软件唤起时自动定位、滚动并高亮选中目标文件。
- **登录自启开关进入设置跳动修复**：缓存“登录 Windows 时启动”注册表状态，修复每次打开设置页时开关闪动的问题。
- **更新说明弹窗语言同步**：切换应用语言时即时刷新更新说明内容，并在更新清单 \`latest.json\` 中同步发布中文更新说明。`,
  },
  "0.3.0": {
    date: "2026-12-10",
    en: `### Added
- **Marquee Drag-Selection in Details & Grid Views**: Drag across empty space in Details or Grid view to select multiple files with \`Ctrl\` toggle, \`Shift\` additive mode, and edge auto-scroll without interfering with file drag-and-drop.
- **Floating Toast Notification Stack & Localized Errors**: Floating bottom-right toast notifications with hover-pause, one-click error copy, Windows filename validation, and localized native error messages.
- **Rolling Local Logging & UI Error Boundary**: 2 MiB rolling local log file with Rust panic hooks, quick "Open logs folder" button in Settings → About, and resilient UI recovery fallbacks.
- **Extract-Here Conflict Confirmation**: Inspects collisions across \`.zip\`, \`.7z\`, \`.tar.*\`, \`.gz\`, and \`.rar\` before extracting into the current folder, prompting with Skip / Keep both / Overwrite / Apply to all.
- **System Tray Update Badge & Actions**: Badged tray icon, dynamic version/progress tooltip, and tray menu actions to view updates or restart to install.
- **Address Bar Overflow & Navigation Polish**: Caps long breadcrumb names with tooltips, collapses overflowing ancestors into a \`···\` dropdown, opens Home when clicking "This PC", and displays target folder names in extract context menus.

### Changed
- **Faster Archive Extraction (\`zlib-rs\` SIMD + Parallel ZIP)**: Enabled \`zlib-rs\` SIMD decoding, directory creation caching, and multi-threaded parallel ZIP extraction.
- **Faster Permanent Delete & Recycle Bin Preflight**: Single-pass multi-threaded permanent deletion with Windows long-path support, plus \`FindNextFileW\` metadata reuse and 120ms budgeted Recycle Bin preflight checks.
- **Streamlined Delete & System Tray Settings**: Moving items to the Recycle Bin runs immediately without an extra confirmation dialog (keeping confirmation for \`Shift+Delete\`), and the tray icon automatically follows background-resident mode.
- **Upgraded to NSH 0.9.0**: Updated all native extensions and modules to NSH 0.9.0 for faster list/layout rendering, hidden-window memory reclamation, and embedded Windows executable version metadata.

### Fixed
- **Folder Size Calculation Infinite Loop**: Fixed a reactive effect read-write loop when auto-calculating folder sizes.
- **Global Hotkey & Native Error Localization**: Localized global hotkey conflict messages and native filesystem error notices across English and Simplified Chinese.
- **Marquee Blank-Press Timing**: Cleared post-marquee blank-click suppression immediately on the next pointer press so rapid deselection clicks never drop.`,
    zh: `### Added
- **详细信息与网格视图鼠标框选**：在空白区域按住左键拖动即可拉出选框多选文件，支持 \`Ctrl\` 反选、\`Shift\` 增选与边缘自动滚动，不干扰原有文件拖拽。
- **悬浮 Toast 通知栈与中文化报错**：右下角多条悬浮通知支持悬停暂停与错误一键复制，补齐 Windows 非法文件名校验与原生文件系统报错中文化。
- **本地滚动日志与 UI 错误边界**：在本地生成 2 MiB 自动轮转日志并接入 Rust panic 钩子，在“设置 → 关于”提供一键打开日志目录，并为关键界面接入容错恢复卡片。
- **“解压到当前位置”同名冲突确认**：支持 \`.zip\`、\`.7z\`、\`.tar.*\`、\`.gz\`、\`.rar\` 预检冲突，弹出统一冲突对话框选择跳过、保留两者、覆盖或应用到全部。
- **系统托盘更新角标与快捷操作**：发现新版本或待重启安装时托盘自动显示红点角标、版本/进度悬停提示，并在托盘菜单提供一键查看或重启安装入口。
- **地址栏超长折叠与导航体验打磨**：限制超长面包屑宽度并把溢出父级收进 \`···\` 下拉菜单，支持点击“此电脑”进入主页、箭头折叠展开，并在解压右键菜单直接显示目标文件夹名。

### Changed
- **解压性能大幅提速（\`zlib-rs\` SIMD + 多线程并行 ZIP）**：切换 \`zlib-rs\` SIMD 编解码后端、缓存已建目录，并实现自适应多线程并行 ZIP 解压。
- **永久删除与移至回收站提速**：永久删除升级为单遍扫描多线程并行删除并兼容 Windows 超长路径；回收站预检复用 \`FindNextFileW\` 元数据并引入 120ms 限时放行机制。
- **精简删除与系统托盘交互**：移至回收站直接执行不再弹窗（\`Shift+Delete\` 永久删除与超配额回退仍确认），托盘图标直接跟随后台驻留开关。
- **升级至 NSH 0.9.0**：全量原生扩展与官方模块升级到 NSH 0.9.0，获得更快的列表渲染、隐藏到托盘内存回收及 Windows 可执行文件版本号写入。

### Fixed
- **文件夹大小计算死循环修复**：修复开启自动计算文件夹大小时触发响应式读写无限循环的问题。
- **全局快捷键与错误提示本地化**：修复全局快捷键被占用时的英文硬编码提示，统一中英文报错体验。
- **框选后快速取消选中响应修复**：在下一次按下指针时立即清除上次框选的空白点击抑制标记，避免快速点空白取消选中失效。`,
  },
  "0.2.0": {
    date: "2026-12-08",
    en: `### Added
- **TortoiseGit-Style Git Status Overlays**: standalone \`ext/git\` native module with bottom-left Fluent status badges, ancestor folder bubbling, multi-repo parent scanning, status bar branch/ahead-behind pill, debounced live repository watching with \`.gitignore\` filtering, and dedicated Git Settings.
- **File Shelf, Transfer Pause/Resume & Tab Drag-to-Detach**: cross-folder File Shelf staging dock (\`Alt+Shift+S\`), pause/resume controls for active copy/move transfers, and dragging any tab outside the window to detach it into a new VeloFiles window.
- **Cloud Drives & WSL Discovery**: automatic Sidebar detection for OneDrive, iCloud, Dropbox, Google Drive, Nutstore, and other cloud providers plus registry-based WSL distribution browsing without waking stopped VMs.
- **Enhanced Sidebar & Tab Bar Drag-and-Drop**: drag folders directly onto Favorites to pin, drag items onto colored Tags (with 320ms spring-load tab switching), drag folders onto the Top Tab Bar to open new tabs, and drag Sidebar shortcuts out like regular folders.
- **Non-Blocking Delete/Recycle Bin Progress & Nuke Guard**: live progress banner with cancellation for permanent delete and Recycle Bin jobs, plus automatic confirmation before permanently deleting items that exceed Recycle Bin limits.
- **Sidebar Update Controls & Release Notes Modal**: unobtrusive Sidebar footer update actions, optional auto-download with live progress spinner, and a built-in What's New dialog.

### Fixed
- **Directory/Git Watcher & Shutdown Hang Prevention**: fixed Win32 stop-event starvation under write floods, offloaded directory & Git watcher open/stop joins off the UI thread, balanced COM icon extraction (skipping UNC/WSL disk queries), added overlapped Named Pipe timeouts for \`VeloFilesIndexService\`, and released shell menu sessions on quit.
- **Drag Measurement & Slow Directory Feedback**: eliminated per-mouse-move \`.measure()\` IPC storms during drags, added measurement timeout guards, and added non-flickering slow directory switching indicators.
- **Drive Capacities & Multi-Window Reliability**: live-refresh drive free space aligned with Windows Explorer, localized default disk labels, accurate Windows 11 version detection, semver-based index service update checks, and hardened multi-window edge cases.`,
    zh: `### Added
- **TortoiseGit 风格 Git 状态角标**：独立原生 Git 模块，支持左下角 Fluent 状态徽标、父目录状态冒泡、多仓库父级扫描、状态栏分支与领先/落后胶囊、带防抖与 \`.gitignore\` 过滤的实时仓库监听，以及专属 Git 设置页。
- **文件暂存架、传输暂停/恢复与标签拖出拆窗**：跨目录文件暂存架（\`Alt+Shift+S\`）、复制/移动任务暂停与恢复控制，以及将任意标签页拖出窗口独立成新窗口。
- **云盘与 WSL 发行版自动发现**：侧边栏自动识别 OneDrive、iCloud、Dropbox、Google Drive、坚果云等云盘目录，并通过注册表浏览 WSL 发行版（不唤醒已停止的虚拟机）。
- **侧边栏与顶部标签栏拖放增强**：支持将文件夹直接拖入收藏夹固定、拖入彩色标签自动打标（含 320ms 悬停切换）、拖至顶部标签栏新建标签，以及将侧边栏快捷项作为常规文件夹拖出。
- **非阻塞删除/回收站进度与大文件保护**：永久删除与移至回收站均提供可取消的实时进度条，并在项目超出回收站容量限制时自动弹窗确认。
- **侧边栏更新控制与更新说明弹窗**：侧边栏底部提供轻量化更新入口、支持可选自动静默下载与实时进度显示，并内置应用内更新说明弹窗。

### Fixed
- **目录/Git 监听与退出卡死修复**：修复高并发写入下的监听停止饥饿与主线程退出阻塞，补齐图标提取 COM 生命周期（跳过 UNC/WSL 磁盘图标查询），为索引服务 Named Pipe 增加超时控制，并在退出时释放 Shell 菜单会话。
- **拖拽测量风暴与慢速目录切换反馈**：消除拖拽过程中逐帧触发的测量 IPC 风暴并加入超时保护，同时在文件列表中为慢速目录切换提供无闪烁加载提示。
- **磁盘容量、系统识别与多窗口稳定性**：实时刷新磁盘可用空间并与资源管理器口径对齐、本地化默认磁盘名称、修复 Windows 11 版本识别与索引服务语义化版本比对，并加固多窗口边界场景。`,
  },
  "0.1.0": {
    date: "2026-12-08",
    en: `### Added
- **Arke-inspired Tabbed Windows Explorer Shell**: custom integrated TitleBar tabs with pinning, duplication, \`Ctrl+Shift+T\` reopen, tab drag-to-detach into new windows, optional startup session restore, Home overview, and independent multi-window support.
- **Dual Pane, File Shelf & Transfer Controls**: side-by-side Dual Pane (\`Alt+Shift+P\`, tab drag-to-split & detach, Swap/Sync), cross-folder File Shelf staging dock (\`Alt+Shift+S\`), transfer Pause/Resume, non-blocking delete/Recycle Bin progress banners with silent-permanent-delete guard, and live drive capacity refresh.
- **TortoiseGit-Style Git Status Overlays**: standalone \`ext/git\` native module showing bottom-left Fluent status badges, ancestor folder bubbling, multi-repo parent scanning, status bar branch pill, and debounced live repository watching.
- **Cloud Drives & WSL Discovery**: automatic Sidebar detection for OneDrive, Dropbox, Google Drive, iCloud, Nutstore, and other cloud providers plus registry-based WSL distribution browsing without booting VMs.
- **Spacebar Quick Look & 3D Preview**: native video/audio players, syntax-highlighted code & Markdown, CSV/TSV tables, WinRT PDF preview, and interactive WebGL2 3D model viewer (\`.stl\`, \`.obj\`, \`.glb\`, \`.gltf\`).
- **Multi-Format Archives & Disk Space Analyzer**: browse \`.zip\`, \`.7z\`, \`.3mf\`, \`.tar.*\`, and \`.rar\` as virtual folders, plus a multi-threaded DiskTree treemap storage analyzer.
- **Quick Launcher & Zero-UAC Full-Disk Search**: standalone \`VeloFilesIndexService.exe\` Windows service for NTFS MFT/USN & ReFS real-time indexing, stale-service update prompt, Chinese pinyin & acronym app search, colored file tags, and inline calculator.
- **Built-In Auto-Updater**: quiet background update checks, optional auto-download with live Sidebar progress spinner, install-on-quit staging, and post-update release notes dialog.`,
    zh: `### Added
- **一体化标签页 Windows 文件管理器**：自定义标题栏标签页，支持固定、复制、\`Ctrl+Shift+T\` 恢复关闭标签、拖出拆分为独立窗口、启动恢复会话、主页概览与多窗口协同。
- **双栏视图、暂存架与传输队列**：左右双栏对比（\`Alt+Shift+P\`，支持拖拽分屏、交换与同步）、跨目录文件暂存架（\`Alt+Shift+S\`）、传输暂停/恢复、非阻塞删除进度与磁盘容量实时刷新。
- **TortoiseGit 风格 Git 状态角标**：内置原生 Git 模块，提供左下角状态徽标、父目录冒泡、多仓库扫描、状态栏分支胶囊与实时防抖监听。
- **云盘与 WSL 发行版发现**：侧边栏自动发现 OneDrive、Dropbox、Google Drive、iCloud、坚果云等云盘，并支持免唤醒浏览 WSL 发行版目录。
- **空格键快速预览与 3D 查看器**：内置音视频播放、代码与 Markdown 高亮、CSV/TSV 表格、WinRT PDF 预览以及 WebGL2 交互式 3D 模型预览（\`.stl\`、\`.obj\`、\`.glb\`、\`.gltf\`）。
- **多格式压缩包虚拟浏览与磁盘空间分析**：支持将 \`.zip\`、\`.7z\`、\`.3mf\`、\`.tar.*\`、\`.rar\` 当作普通文件夹浏览，并内置多线程 DiskTree 矩形树图空间分析器。
- **快速启动器与免 UAC 全盘秒搜**：独立 Windows 索引服务实现 NTFS MFT/USN 与 ReFS 实时索引，支持拼音与首字母应用搜索、彩色文件标签与行内计算器。
- **内置应用自动更新**：后台静默检测更新、可选自动下载与侧边栏进度提示、退出时自动安装，以及升级后更新说明弹窗。`,
  },
};

/** True when `notes` matches the script expected by `lang` (CJK for `zh*`, non-CJK otherwise). */
export function notesMatchLocale(notes: string, lang?: string): boolean {
  const trimmed = notes.trim();
  if (!trimmed) return false;
  const isZh = (lang ?? "").trim().toLowerCase().startsWith("zh");
  const hasCjk = /[\u3400-\u9fff]/.test(trimmed);
  return isZh ? hasCjk : !hasCjk;
}

/** Returns localized bundled release notes for `version` matching `lang` (`zh*` -> Simplified Chinese, else English). */
export function getBundledReleaseNotes(
  version: string,
  lang?: string,
): { date: string; notes: string } | undefined {
  const entry = BUNDLED_RELEASE_NOTES[version];
  if (!entry) return undefined;
  const isZh = (lang ?? "").trim().toLowerCase().startsWith("zh");
  return {
    date: entry.date,
    notes: isZh ? entry.zh : entry.en,
  };
}
