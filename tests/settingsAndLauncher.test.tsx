// E2E tests for Settings, Quick Launcher, i18n locale switching, and typography customization.
import { expect, open, test } from "nsh/test";
import { FileSystem } from "explorer-fs";
import { OsShell } from "os-shell";
import { folderTitleFromPath } from "../src/format";
import { formatError } from "../src/logger";
import { getBundledReleaseNotes, parseReleaseNotesMarkdown } from "../src/releaseNotes";
import {
  describeTrayUpdateState,
  isReservedKeystroke,
  normalizeKeystroke,
  parseKeyEventToShortcut,
  resetAllShortcuts,
  setShortcutKey,
  shortcutKey,
  shortcutLabel,
} from "../src/store";
import { APP_ENTRY, DESKTOP } from "./testHelpers";

test("opens Settings tab, searches settings, and switches file icon style, theme, and accent color", async () => {
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");

  await app.press("label:Settings");
  await app.waitFor("id:settings-view");
  // General opens by default with startup/tray controls
  await app.waitFor("id:startup-settings-group");
  await app.waitFor("Restore tabs on startup");
  await app.waitFor("Keep running in background after closing window");
  await app.waitFor("id:default-open-location-trigger");

  // Switch to Appearance for language, theme, accent, window material, and file icons
  await app.press("id:settings-nav-appearance");
  await app.waitFor("id:language-selector");
  await app.waitFor("File icons");
  await app.press("label:Lucide");
  await app.press("label:Windows System (Default)");

  // Switch appearance preset, accent color, & window material
  await app.press("label:Dark Gray theme");
  await app.press("label:Purple accent");
  await app.press("label:Solid window material");
  await app.press("label:Mica Alt window material");
  await app.press("label:Mica window material");
  await app.press("label:Light theme");
  await app.press("label:Blue accent");

  // Open dedicated About section and verify software metadata & copy action
  await app.press("id:settings-nav-about");
  await app.waitFor("id:about-hero-card");
  await app.waitFor("io.github.shixiaozhong.velofiles");
  await app.waitFor("Application & environment");
  expect(app.shows("explorer-fs")).toBe(false);
  await app.press("id:about-copy-info-btn");
  await app.waitFor("Copied");

  // Search across categories via "Find a setting"
  await app.type("id:settings-search-input", "hidden");
  await app.waitFor("Show hidden items");
  await app.press("label:Clear setting search");

  // Close the Settings tab cleanly
  await app.press("label:Close Settings tab");
  await app.waitFor("id:settings-view", { state: "gone" });
});

test("opens Quick Launcher in a floating popup window, searches apps, evaluates math, and closes", async () => {
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");

  // External Quick Launcher is summoned via its hotkey (Alt+Space), not an AddressBar button
  expect(app.shows("label:Quick Launcher")).toBe(false);
  await app.keyboard.press("alt+space");
  await app.waitFor("id:quick-launcher-modal");
  expect(app.windowIds()).toContain("launcher");

  // Switch to Apps scope and search built-in Windows app
  await app.press("label:Search scope Apps");
  await app.type("id:launcher-search-input", "calc");
  await app.waitFor("Calculator");

  // Inline calculator expression
  await app.press("label:Clear launcher query");
  await app.type("id:launcher-search-input", "= 12 * 8");
  await app.waitFor("= 96");

  await app.keyboard.press("escape");
  await app.waitFor("id:quick-launcher-modal", { state: "gone" });
  expect(app.windowIds()).not.toContain("launcher");
});

test("toggles Quick Launcher add-on, floating window, and tray settings in Settings tab", async () => {
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");
  await app.waitFor("id:search-scope-toggle");

  await app.press("label:Settings");
  await app.waitFor("id:settings-view");
  // Background & tray settings live under General (default section)
  await app.waitFor("Keep running in background after closing window");
  await app.press("label:Keep running in background after closing window");
  await app.press("label:Keep running in background after closing window");

  await app.press("id:settings-nav-launcher");
  await app.waitFor("Quick Launcher & Search");
  await app.waitFor("Floating launcher window");

  // Toggle floating window switch cleanly
  await app.press("label:Use floating launcher window");
  await app.press("label:Use floating launcher window");

  await app.press("label:Enable Quick Launcher and Search");
  await app.press("label:Close Settings tab");
  await app.waitFor("id:settings-view", { state: "gone" });
  expect(app.shows("id:search-scope-toggle")).toBe(false);

  await app.press("label:Settings");
  await app.waitFor("id:settings-view");
  await app.press("id:settings-nav-launcher");
  await app.press("label:Enable Quick Launcher and Search");
  await app.press("label:Close Settings tab");
  await app.waitFor("id:settings-view", { state: "gone" });
  await app.waitFor("id:search-scope-toggle");
});

test("auto-detects Simplified Chinese system locale (zh-Hans-CN and zh-CN)", async () => {
  const app = await open(APP_ENTRY, { ...DESKTOP, locale: "zh-Hans-CN" });
  await app.waitFor("App.tsx");
  expect(app.texts()).toContain("主页");
  expect(app.texts()).toContain("此电脑");
  expect(app.texts()).toContain("回收站");
  expect(app.texts()).toContain("设置");
  expect(app.texts()).toContain("修改日期");
  expect(app.texts()).toContain("类型");
  expect(app.texts()).toContain("大小");

  await app.press("nsh.json");
  await app.keyboard.press("alt+Enter");
  await app.waitFor("id:properties-dialog");
  expect(app.texts()).toContain("属性");
  expect(app.texts()).toContain("系统属性");
  expect(app.texts()).toContain("关闭");
  await app.keyboard.press("Escape");
});

test("hot-switches display language live in Settings between English and Simplified Chinese", async () => {
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");
  expect(app.texts()).toContain("This PC");
  expect(app.texts()).toContain("Recycle Bin");

  // Open Settings -> Appearance and switch to Simplified Chinese
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-view");
  await app.press("id:settings-nav-appearance");
  await app.waitFor("id:language-selector");
  expect(app.texts()).toContain("Language");

  await app.press("id:lang-option-zh-CN");
  await app.waitFor("此电脑");
  expect(app.texts()).toContain("语言");
  expect(app.texts()).toContain("外观");
  expect(app.texts()).toContain("文件与文件夹");
  expect(app.texts()).toContain("回收站");
  expect(app.texts()).toContain("跟随系统");

  // Switch back to English live
  await app.press("id:lang-option-en");
  await app.waitFor("This PC");
  expect(app.texts()).toContain("Language");
  expect(app.texts()).toContain("Appearance");
  expect(app.texts()).toContain("Recycle Bin");

  // Switch to System (which resolves to en-US in this headless test)
  await app.press("id:lang-option-system");
  await app.waitFor("This PC");
});

test("uses bundled Noto Sans SC by default, enumerates system fonts, and scales font size live", async () => {
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");

  // Default frame 0 uses bundled Noto Sans SC Variable font and unified 13px sidebar nav size
  const initialStyle = app.spanStyle("text:Home");
  expect(initialStyle.fontFamily ?? "").toContain("Noto Sans SC");
  expect(initialStyle.fontSize).toBe(13);

  // Open Settings -> Appearance -> Font & size card
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-view");
  await app.press("id:settings-nav-appearance");
  await app.waitFor("id:font-family-selector");
  await app.waitFor("id:font-size-selector");

  // Open installed system fonts picker and verify real Windows fonts are enumerated & searchable
  await app.press("id:font-picker-toggle");
  await app.waitFor("id:system-fonts-panel");
  await app.waitFor("id:system-font-search");
  const installed = await OsShell.systemFonts();
  expect(installed.length).toBeGreaterThan(0);
  const pickFont =
    installed.find((f) => f.toLowerCase() === "consolas") ??
    installed.find((f) => f.toLowerCase() === "segoe ui") ??
    installed[0];

  await app.type("id:system-font-search", pickFont);
  await app.waitFor(`label:${pickFont}`);
  await app.press(`label:${pickFont}`);
  expect(app.spanStyle("text:Home").fontFamily ?? "").toContain(pickFont);
  // Bundled Noto Sans SC remains as CJK fallback behind the selected system font
  expect(app.spanStyle("text:Home").fontFamily ?? "").toContain("Noto Sans SC");

  // Switch font size via preset pill and fine + stepper and verify live global scaling (+2 -> 15px, +3 -> 16px)
  await app.press("id:font-size-option-16");
  expect(app.spanStyle("text:Home").fontSize).toBe(15);

  await app.press("id:font-size-inc");
  expect(app.spanStyle("text:Home").fontSize).toBe(16);

  // Reset restores bundled Noto Sans SC + 13px default sidebar nav size
  await app.press("id:typography-reset-btn");
  expect(app.spanStyle("text:Home").fontFamily ?? "").toContain("Noto Sans SC");
  expect(app.spanStyle("text:Home").fontSize).toBe(13);
});

test("Settings About exposes auto-download toggle, manual update check, Sidebar update button, and Release Notes modal", async () => {
  // 1) Verify structured Keep-a-Changelog parser produces categorized sections
  const parsed = parseReleaseNotesMarkdown(`Intro summary paragraph.

### Breaking Changes
- **Protocol v2**: Service IPC upgraded cleanly.

### Added
- **Git Badges**: TortoiseGit-style folder icons.
- **Release Notes**: Post-update changelog modal.`);
  expect(parsed.hasStructuredSections).toBe(true);
  expect(parsed.introParagraphs).toEqual(["Intro summary paragraph."]);
  expect(parsed.sections.map((s) => s.tone)).toEqual(["breaking", "added"]);
  expect(parsed.sections[1].items.length).toBe(2);

  // 2) Dev/non-packaged runtime: auto-download toggle present, auto-check switch removed, changelog modal opens
  const devApp = await open(APP_ENTRY, DESKTOP);
  await devApp.waitFor("App.tsx");
  expect(devApp.shows("id:sidebar-update-btn")).toBe(false);

  await devApp.keyboard.press("mod+,");
  await devApp.waitFor("id:settings-view");
  await devApp.type("id:settings-search-input", "update");
  await devApp.waitFor("id:settings-about-section");
  await devApp.waitFor("id:about-check-updates-btn");
  await devApp.waitFor("id:about-auto-download-switch");
  expect(devApp.shows("id:about-auto-update-switch")).toBe(false);

  // Toggle auto-download switch off and back on
  await devApp.press("id:about-auto-download-switch");
  await devApp.press("id:about-auto-download-switch");

  // Open current version changelog modal from hero button
  await devApp.press("id:about-changelog-btn");
  await devApp.waitFor("id:release-notes-modal");
  await devApp.waitFor("id:release-notes-github-btn");
  await devApp.press("id:release-notes-close-btn");
  await devApp.waitFor("id:release-notes-modal", { state: "gone" });

  // Manual check in dev runtime shows friendly non-packaged notice
  await devApp.press("id:about-check-updates-btn");
  await devApp.waitFor("id:about-update-status");
  await devApp.waitFor("Automatic updates are only available in packaged release builds.");

  // 3) Packaged runtime with auto-download disabled -> check finds update -> Sidebar Update button -> downloads to ready
  const updApp = await open(APP_ENTRY, {
    ...DESKTOP,
    storage: {
      "explorer.prefs.v1": JSON.stringify({ autoDownloadUpdates: false }),
    },
    modules: {
      "nsh/updater": {
        shellInfo: { version: "0.1.0", build: 1, nshVersion: "0.9.0", packages: false },
        checkForUpdate: {
          version: "0.2.0",
          notes: "### Added\n- **Sidebar Updater**: Inline download spinner and one-click restart.",
          url: "https://github.com/shixiaozhong/VeloFiles/releases/tag/v0.2.0",
          canInstall: true,
          shell: false,
        },
        downloadUpdate: null,
        installOnQuit: null,
        installAndRestart: null,
      },
    },
  });
  await updApp.waitFor("App.tsx");
  await updApp.keyboard.press("mod+,");
  await updApp.waitFor("id:settings-view");
  await updApp.press("id:settings-nav-about");
  await updApp.waitFor("id:about-check-updates-btn");

  // Trigger check -> stays in `available` because autoDownloadUpdates is false, showing Sidebar button
  await updApp.press("id:about-check-updates-btn");
  await updApp.waitFor("id:sidebar-update-btn");
  await updApp.waitFor("id:about-view-release-notes-btn");

  // Open incoming update's What's New modal
  await updApp.press("id:about-view-release-notes-btn");
  await updApp.waitFor("id:release-notes-modal");
  await updApp.waitFor("What's New in VeloFiles 0.2.0");
  await updApp.waitFor("Sidebar Updater");
  await updApp.press("id:release-notes-close-btn");
  await updApp.waitFor("id:release-notes-modal", { state: "gone" });

  // Clicking Sidebar Update button downloads and transitions to ready (install-now button visible)
  await updApp.press("id:sidebar-update-btn");
  await updApp.waitFor("id:about-install-now-btn");
});

test("automatically opens What's New release notes modal once after upgrading from a previous version", async () => {
  const app = await open(APP_ENTRY, {
    ...DESKTOP,
    modules: {
      "nsh/updater": {
        shellInfo: { version: "0.4.3", build: 7, nshVersion: "0.9.0", packages: false },
        checkForUpdate: null,
        downloadUpdate: null,
        installOnQuit: null,
        installAndRestart: null,
      },
    },
    storage: {
      "explorer.updater.lastSeenVersion.v1": "0.4.2",
      "explorer.updater.pendingReleaseNotes.v1": JSON.stringify({
        version: "0.4.3",
        date: "2026-12-13",
        notes: "### Added\n- **Post-Update Notes**: Automatically shown once after upgrading.",
        url: "https://github.com/shixiaozhong/VeloFiles/releases/tag/v0.4.3",
        source: "post-update",
      }),
    },
  });
  await app.waitFor("id:release-notes-modal");
  await app.waitFor("What's New in VeloFiles 0.4.3");
  await app.waitFor("Post-Update Notes");
  await app.press("id:release-notes-close-btn");
  await app.waitFor("id:release-notes-modal", { state: "gone" });
});

test("renders localized Simplified Chinese release notes aligned with CHANGELOG and keeps body text upright", async () => {
  const enBundled = getBundledReleaseNotes("0.4.3", "en");
  const zhBundled = getBundledReleaseNotes("0.4.3", "zh-CN");
  expect(enBundled).toBeDefined();
  expect(zhBundled).toBeDefined();

  const enParsed = parseReleaseNotesMarkdown(enBundled!.notes);
  const zhParsed = parseReleaseNotesMarkdown(zhBundled!.notes);
  expect(enParsed.sections.map((s) => [s.tone, s.items.length])).toEqual([
    ["added", 5],
    ["changed", 3],
    ["fixed", 4],
  ]);
  expect(zhParsed.sections.map((s) => [s.tone, s.items.length])).toEqual([
    ["added", 5],
    ["changed", 3],
    ["fixed", 4],
  ]);

  const app = await open(APP_ENTRY, {
    ...DESKTOP,
    locale: "zh-CN",
  });
  await app.waitFor("App.tsx");

  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-view");
  await app.press("id:settings-nav-about");
  await app.waitFor("id:about-changelog-btn");
  await app.press("id:about-changelog-btn");

  await app.waitFor("id:release-notes-modal");
  await app.waitFor("VeloFiles 0.4.3 的更新内容");
  await app.waitFor("DiskTree 重复文件查找与安全 NTFS 硬链接去重");
  await app.waitFor("优化与变更");
  await app.waitFor("问题修复");
  expect(app.spanStyle("text:DiskTree 重复文件查找与安全 NTFS 硬链接去重").italic).toBe(false);
  expect(app.spanStyle("text:DiskTree 智能空间体检").italic).toBe(false);

  await app.press("id:release-notes-close-btn");
  await app.waitFor("id:release-notes-modal", { state: "gone" });
});

test("exposes local logs folder in Settings About and formats structured errors cleanly", async () => {
  expect(formatError(new TypeError("Invalid path"))).toContain("TypeError: Invalid path");
  expect(formatError("disk full")).toBe("disk full");

  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");

  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-view");
  await app.press("id:settings-nav-about");
  await app.waitFor("id:about-open-logs-btn");

  const logDir = OsShell.logDirPath();
  expect(logDir.length).toBeGreaterThan(0);

  await app.press("id:about-open-logs-btn");
  await app.waitFor("id:settings-view", { state: "gone" });
});

test("derives system tray badge, tooltip, and menu action for each updater state", async () => {
  const idle = describeTrayUpdateState("idle", "", null);
  expect(idle.showBadgeIcon).toBe(false);
  expect(idle.tooltip).toBe("VeloFiles");
  expect(idle.action).toBe("check");

  const available = describeTrayUpdateState("available", "0.3.0", null);
  expect(available.showBadgeIcon).toBe(true);
  expect(available.tooltip).toContain("0.3.0");
  expect(available.menuLabel).toContain("0.3.0");
  expect(available.action).toBe("openAbout");

  const downloadingPct = describeTrayUpdateState("downloading", "0.3.0", 42);
  expect(downloadingPct.showBadgeIcon).toBe(false);
  expect(downloadingPct.tooltip).toContain("42%");
  expect(downloadingPct.menuLabel).toContain("42%");
  expect(downloadingPct.action).toBe("openAbout");

  const ready = describeTrayUpdateState("ready", "0.3.0", 100);
  expect(ready.showBadgeIcon).toBe(true);
  expect(ready.tooltip).toContain("0.3.0");
  expect(ready.menuLabel).toContain("0.3.0");
  expect(ready.action).toBe("install");
});

test("keeps Launch at Windows login switch hydrated across Settings re-entries and syncs external changes", async () => {
  let enabled = true;
  let queryCalls = 0;

  const app = await open(APP_ENTRY, {
    ...DESKTOP,
    modules: {
      "nsh/desktop": {
        "Application.launchAtLogin": () => {
          queryCalls += 1;
          return enabled;
        },
        "Application.setLaunchAtLogin": (next: boolean) => {
          enabled = next;
        },
      },
    },
  });
  await app.waitFor("App.tsx");
  // Startup pre-hydration already queried OS login state before Settings was ever opened
  expect(queryCalls).toBe(1);

  // First open: switch renders checked immediately and refreshes in background
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-view");
  await app.waitFor("id:launch-at-login-switch");
  expect(app.accessibility("id:launch-at-login-switch")?.checked).toBe("true");
  expect(queryCalls).toBe(2);

  // Close and re-open Settings: switch stays checked and refreshes cleanly
  await app.press("label:Close Settings tab");
  await app.waitFor("id:settings-view", { state: "gone" });

  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-view");
  await app.waitFor("id:launch-at-login-switch");
  expect(app.accessibility("id:launch-at-login-switch")?.checked).toBe("true");
  expect(queryCalls).toBe(3);

  // Toggling updates both the switch and the underlying OS setting
  await app.press("id:launch-at-login-switch");
  expect(app.accessibility("id:launch-at-login-switch")?.checked).toBe("false");
  expect(enabled).toBe(false);

  await app.press("id:launch-at-login-switch");
  expect(app.accessibility("id:launch-at-login-switch")?.checked).toBe("true");
  expect(enabled).toBe(true);

  // External change in Windows Settings while Settings tab is closed is picked up on re-entry
  await app.press("label:Close Settings tab");
  await app.waitFor("id:settings-view", { state: "gone" });
  enabled = false;

  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-view");
  await app.waitFor("id:launch-at-login-switch");
  expect(app.accessibility("id:launch-at-login-switch")?.checked).toBe("false");
});

test("passes AbortSignal to downloadUpdate, handles AbortError cleanly without error banner, and retries", async () => {
  let attempt = 0;
  let receivedOptions: unknown = null;

  const app = await open(APP_ENTRY, {
    ...DESKTOP,
    storage: {
      "explorer.prefs.v1": JSON.stringify({ autoDownloadUpdates: false }),
    },
    modules: {
      "nsh/updater": {
        shellInfo: { version: "0.4.3", build: 7, nshVersion: "0.9.0", packages: false },
        checkForUpdate: {
          version: "0.4.4",
          notes: "### Added\n- Cancelable updates",
          url: "https://github.com/shixiaozhong/VeloFiles/releases/tag/v0.4.4",
          canInstall: true,
          shell: false,
        },
        downloadUpdate: (_onProgress?: unknown, options?: unknown) => {
          attempt += 1;
          receivedOptions = options ?? null;
          if (attempt === 1) {
            const err = new Error("The operation was aborted");
            err.name = "AbortError";
            (err as Error & { code?: string }).code = "ABORT_ERR";
            return Promise.reject(err);
          }
          return Promise.resolve();
        },
        installOnQuit: null,
        installAndRestart: null,
      },
    },
  });

  await app.waitFor("App.tsx");
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-view");
  await app.press("id:settings-nav-about");
  await app.waitFor("id:about-check-updates-btn");

  // 1. Check for update -> lands in available state
  await app.press("id:about-check-updates-btn");
  await app.waitFor("id:about-download-update-btn");

  // 2. First download aborts -> passes { signal } and returns cleanly to available (no error banner)
  await app.press("id:about-download-update-btn");
  await app.waitFor("id:about-download-update-btn");
  expect(attempt).toBe(1);
  expect(receivedOptions).not.toBeNull();
  expect(typeof (receivedOptions as { signal?: unknown }).signal).toBe("object");
  expect(app.texts().some((txt) => txt.includes("Update check failed"))).toBe(false);

  // 3. Retry download -> completes cleanly and offers Install & Restart
  await app.press("id:about-download-update-btn");
  await app.waitFor("id:about-install-now-btn");
  expect(attempt).toBe(2);
});

test("File Preview Settings controls Space Quick Look, media defaults, Markdown mode, and Details pane inline preview", async () => {
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");

  // Open Settings -> File Preview section
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-view");
  await app.press("id:settings-nav-preview");
  await app.waitFor("id:preview-general-group");
  await app.waitFor("id:preview-media-group");
  await app.waitFor("id:preview-code-group");

  // Toggle media defaults, code wrap, Markdown source mode, text limit, and disable Space Quick Look
  await app.press("label:Auto-play media");
  await app.press("label:Mute by default");
  await app.press("label:Loop playback");
  await app.press("label:Soft wrap lines");
  await app.press("label:Source");
  await app.press("label:1 MB");
  await app.press("label:Spacebar Quick Look");
  await app.press("label:Close Settings tab");
  await app.waitFor("id:settings-view", { state: "gone" });

  // With Spacebar Quick Look disabled, pressing Space on README.md must NOT open Quick Look
  await app.press("label:README.md");
  await app.waitUntil(() => app.texts().some((s) => s.startsWith("1 selected")));
  await app.keyboard.press("space");
  await app.wait(150);
  expect(app.shows("id:quick-look-modal")).toBe(false);

  // Re-enable Spacebar Quick Look via Settings search and verify Markdown opens in Source mode with Wrap button
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-view");
  await app.type("id:settings-search-input", "spacebar");
  await app.waitFor("Spacebar Quick Look");
  await app.press("label:Spacebar Quick Look");
  await app.press("label:Close Settings tab");
  await app.waitFor("id:settings-view", { state: "gone" });

  await app.press("label:README.md");
  await app.keyboard.press("space");
  await app.waitFor("id:quick-look-modal");
  await app.waitFor("id:quick-look-md-mode-btn");
  await app.waitFor("label:Wrap");

  // Toggle back to Rendered mode right inside Quick Look
  await app.press("id:quick-look-md-mode-btn");
  await app.waitFor("label:Source");
  await app.keyboard.press("escape");
  await app.waitFor("id:quick-look-modal", { state: "gone" });

  // Switching away from Settings tab and back preserves the selected Settings section (e.g. Git)
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-view");
  await app.press("id:settings-nav-git");
  await app.waitFor("Show Git status badges");

  const workspaceTabTitle = folderTitleFromPath(FileSystem.currentDir());
  await app.press(`role:tab[${workspaceTabTitle}]`);
  await app.waitFor("id:settings-view", { state: "gone" });
  await app.press("role:tab[Settings]");
  await app.waitFor("id:settings-view");
  await app.waitFor("Show Git status badges");
});

test("shortcut registry normalizes keys, validates reserved/standalone keys, and resolves conflicts", () => {
  resetAllShortcuts();
  expect(normalizeKeystroke("Ctrl+Shift+C")).toBe("mod+shift+c");
  expect(normalizeKeystroke("Alt+Left")).toBe("alt+left");
  expect(normalizeKeystroke("F2")).toBe("f2");
  expect(isReservedKeystroke("alt+f4")).toBe(true);
  expect(isReservedKeystroke("f11")).toBe(true);
  expect(isReservedKeystroke("mod+k")).toBe(false);

  const baseModifiers = {
    control: false,
    alt: false,
    shift: false,
    platform: false,
    altGraph: false,
  };
  const makeKeyEvent = (
    key: string,
    code: string,
    mods: Partial<typeof baseModifiers> = {},
  ) => ({
    key,
    code,
    modifiers: { ...baseModifiers, ...mods },
    repeat: false,
    defaultPrevented: false,
    timestamp: 0,
    cancelled: false,
  });

  expect(parseKeyEventToShortcut(makeKeyEvent("Escape", "Escape"))).toEqual({ kind: "cancel" });
  expect(parseKeyEventToShortcut(makeKeyEvent("Control", "ControlLeft", { control: true }))).toEqual({
    kind: "modifier-only",
    preview: "Ctrl",
  });
  expect(parseKeyEventToShortcut(makeKeyEvent("a", "KeyA")).kind).toBe("needs-modifier");
  expect(parseKeyEventToShortcut(makeKeyEvent("F4", "F4", { alt: true })).kind).toBe("reserved");
  expect(parseKeyEventToShortcut(makeKeyEvent("d", "KeyD", { alt: true, shift: true }))).toMatchObject({
    kind: "ok",
    keystroke: "alt+shift+d",
  });

  // Conflict detection and replacement
  expect(setShortcutKey("dualPane", "mod+t")).toEqual({ ok: false, conflictId: "newTab" });
  expect(shortcutKey("dualPane")).toBe("alt+shift+p");
  expect(setShortcutKey("dualPane", "mod+t", { replaceConflict: true })).toEqual({ ok: true });
  expect(shortcutKey("dualPane")).toBe("mod+t");
  expect(shortcutKey("newTab")).toBe(null);
  expect(shortcutLabel("newTab")).toBe(undefined);

  resetAllShortcuts();
  expect(shortcutKey("dualPane")).toBe("alt+shift+p");
  expect(shortcutKey("newTab")).toBe("mod+t");
});

test("Settings Shortcuts section records custom keybindings, resolves conflicts, rebinds live keys, and resets", async () => {
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");

  // Open Settings -> Shortcuts section
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-view");
  await app.press("id:settings-nav-shortcuts");
  await app.waitFor("id:settings-shortcuts-section");
  await app.waitFor("id:shortcuts-group-navigation");
  await app.waitFor("id:shortcuts-group-files");
  await app.waitFor("id:shortcuts-group-workspace");
  await app.waitFor("id:shortcut-row-fullDiskSearch");
  expect(app.shows("id:shortcut-row-quickLauncher")).toBe(false);
  await app.waitFor("id:shortcuts-builtin-group");

  // Inline filter narrows to Dual Pane
  await app.type("id:shortcuts-filter-input", "Dual Pane");
  await app.waitFor("id:shortcut-row-dualPane");
  expect(app.shows("id:shortcut-row-newTab")).toBe(false);
  await app.press("label:Clear shortcut filter");
  await app.waitFor("id:shortcut-row-newTab");

  // Start recording Dual Pane shortcut and cancel with Escape
  await app.press("id:shortcut-edit-dualPane");
  await app.waitFor("id:shortcuts-recording-banner");
  await app.waitFor("id:shortcut-capture-dualPane");
  await app.wait(40);
  await app.keyboard.press("escape");
  await app.waitFor("id:shortcuts-recording-banner", { state: "gone" });

  // Record a conflicting shortcut (Ctrl+T, owned by New Tab) -> inline conflict bar appears -> Replace
  await app.press("id:shortcut-edit-dualPane");
  await app.waitFor("id:shortcut-capture-dualPane");
  await app.wait(40);
  await app.keyboard.press("mod+t");
  await app.waitFor("id:shortcut-conflict-dualPane");
  await app.press("id:shortcut-conflict-replace-dualPane");
  await app.waitFor("id:shortcut-conflict-dualPane", { state: "gone" });
  await app.waitFor("Unbound");

  // Rebind Dual Pane to a fresh keybinding (Alt+Shift+D)
  await app.press("id:shortcut-edit-dualPane");
  await app.waitFor("id:shortcut-capture-dualPane");
  await app.wait(40);
  await app.keyboard.press("alt+shift+d");
  await app.waitFor("id:shortcuts-recording-banner", { state: "gone" });
  await app.waitFor("Alt+Shift+D");

  // Close Settings and verify the new live shortcut Alt+Shift+D toggles Dual Pane while old Alt+Shift+P does not
  await app.press("label:Close Settings tab");
  await app.waitFor("id:settings-view", { state: "gone" });
  await app.keyboard.press("alt+shift+p");
  await app.wait(120);
  expect(app.shows("id:pane-right")).toBe(false);
  await app.keyboard.press("alt+shift+d");
  await app.waitFor("id:pane-right");
  await app.keyboard.press("alt+shift+d");
  await app.waitFor("id:pane-right", { state: "gone" });

  // Reopen Settings -> Shortcuts and Reset All Defaults
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-view");
  await app.press("id:settings-nav-shortcuts");
  await app.waitFor("id:shortcuts-reset-all-btn");
  await app.press("id:shortcuts-reset-all-btn");
  await app.waitFor("Alt+Shift+P");
});
