// Listary-style Quick Launcher & ultra-fast NTFS MFT file search store.
import { batch, Clipboard, computed, signal, Storage } from "nsh";
import { GlobalShortcut, isAvailable as desktopAvailable, Window } from "nsh/desktop";
import { FileSystem } from "explorer-fs";
import { OsShell } from "os-shell";
import { QuickSearch, type IndexStatus, type MruEntry, type SearchHit } from "quick-search";
import { prewarmSystemIconPaths } from "../components/FileEntryIcon";
import { folderTitleFromPath } from "../format";
import { localizedQuickAccessLabel, localizedTagLabel, t } from "../i18n";
import { logWarn } from "../logger";
import type { IconName } from "../ui";
import { allTaggedRecords, isTagColor, tagDef, tagsVersion, tagViewPath } from "./tags";
import {
  customFavorites,
  fileTagsEnabled,
  floatingLauncher,
  globalHotkeyCombo,
  globalHotkeyEnabled,
  quickGridItems,
  quickSearchEnabled,
} from "./prefs";
import { focusExplorerWindow, currentWindowId } from "./windows";
import {
  currentPath,
  navigate,
  navigateAndSelect,
} from "./tabs";

export type LauncherScope = "all" | "apps" | "files";
export type LauncherItemKind = "calc" | "app" | "folder" | "file" | "favorite";

export interface LauncherItem {
  id: string;
  kind: LauncherItemKind;
  title: string;
  subtitle: string;
  path?: string;
  parentDir?: string;
  extension?: string;
  badge: string;
  icon: IconName;
  score: number;
  run: (reveal?: boolean) => void;
}

const MRU_STORAGE_KEY = "explorer.quicksearch.mru.v1";
const SCOPE_ORDER: LauncherScope[] = ["all", "apps", "files"];

const _launcherOpen = signal(false);
const _launcherQuery = signal("");
const _launcherScope = signal<LauncherScope>("all");
const _launcherSelectedIndex = signal(0);
const _launcherNotice = signal<string | null>(null);
type GlobalHotkeyErrorState =
  | { kind: "in-use"; combo: string }
  | { kind: "raw"; message: string };

const _globalHotkeyError = signal<GlobalHotkeyErrorState | null>(null);

function formatHotkeyLabel(combo: string): string {
  return combo
    .split("+")
    .map((part) => (part ? `${part[0].toUpperCase()}${part.slice(1)}` : part))
    .join("+");
}
const _indexStatus = signal<IndexStatus>(QuickSearch.status());
const _serviceUpdateDismissed = signal(false);
const _serviceUpdating = signal(false);
const _indexVersion = signal(0);
const _launcherFocusSeq = signal(0);
const _fileSearchPending = signal(false);
const _asyncFileSearch = signal<{
  query: string;
  scope: LauncherScope;
  items: SearchHit[];
  elapsedMs: number;
  totalIndexed: number;
} | null>(null);

let mruCounts: Record<string, number> = {};
let statusPollTimer: ReturnType<typeof setInterval> | null = null;
let activeGlobalShortcut: string | null = null;
let hotkeySyncEpoch = 0;
let noticeTimer: ReturnType<typeof setTimeout> | null = null;
let queryDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let fileSearchSeq = 0;
let appIconsPrewarmed = false;

function prewarmTopLauncherAppIcons() {
  if (appIconsPrewarmed) return;
  try {
    const res = QuickSearch.search("", "apps", "", 24);
    const paths = res.items
      .filter((h) => h.kind === "app" && (h.path.includes("\\") || h.path.includes("/")))
      .map((h) => ({ path: h.path, isDir: false, extension: h.extension }));
    if (paths.length > 0) {
      appIconsPrewarmed = true;
      prewarmSystemIconPaths(paths, 24);
    }
  } catch {
    // ignore
  }
}

function clearQueryDebounce() {
  if (queryDebounceTimer !== null) {
    clearTimeout(queryDebounceTimer);
    queryDebounceTimer = null;
  }
}

function isSingleAsciiChar(s: string): boolean {
  if (s.length !== 1) return false;
  const code = s.charCodeAt(0);
  return code >= 0x20 && code <= 0x7e;
}

function showNotice(msg: string) {
  _launcherNotice.set(msg);
  if (noticeTimer !== null) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    if (_launcherNotice() === msg) _launcherNotice.set(null);
    noticeTimer = null;
  }, 3000);
}

function stopStatusPoller() {
  if (statusPollTimer !== null) {
    clearInterval(statusPollTimer);
    statusPollTimer = null;
  }
}

function pollIndexUntilReady() {
  stopStatusPoller();
  const applyStatus = (snap: IndexStatus) => {
    _indexStatus.set(snap);
    if (snap.indexedApps > 0) {
      prewarmTopLauncherAppIcons();
    }
    if (snap.state !== "indexing") {
      _indexVersion.update((v) => v + 1);
      stopStatusPoller();
      return;
    }
    if (statusPollTimer === null) {
      let pollInFlight = false;
      statusPollTimer = setInterval(() => {
        if (pollInFlight) return;
        pollInFlight = true;
        void QuickSearch.statusAsync()
          .then((next) => {
            _indexStatus.set(next);
            if (next.indexedApps > 0) {
              prewarmTopLauncherAppIcons();
            }
            if (next.state !== "indexing") {
              _indexVersion.update((v) => v + 1);
              stopStatusPoller();
            }
          })
          .catch(() => {})
          .finally(() => {
            pollInFlight = false;
          });
      }, 300);
    }
  };

  void QuickSearch.statusAsync()
    .then(applyStatus)
    .catch(() => {});
}

function unregisterActiveGlobalShortcut() {
  if (activeGlobalShortcut !== null) {
    const combo = activeGlobalShortcut;
    activeGlobalShortcut = null;
    try {
      GlobalShortcut.unregister(combo);
    } catch {
      // ignore teardown errors
    }
  }
}

function focusMainWindow() {
  focusExplorerWindow();
}

function handleGlobalShortcutPress() {
  if (desktopAvailable && floatingLauncher()) {
    if (_launcherOpen()) {
      closeLauncher();
    } else {
      openLauncher();
    }
    return;
  }
  const activeWin = Window.get(currentWindowId());
  if (activeWin?.state()?.focused && _launcherOpen()) {
    closeLauncher();
    return;
  }
  focusExplorerWindow();
  openLauncher();
}

function persistMru() {
  const entries: MruEntry[] = Object.entries(mruCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 120)
    .map(([path, count]) => ({ path, count }));
  void Storage.setItem(MRU_STORAGE_KEY, JSON.stringify(entries)).catch(() => {});
}

function trackUsage(key: string) {
  const norm = key.trim().toLowerCase();
  if (!norm) return;
  mruCounts[norm] = (mruCounts[norm] ?? 0) + 1;
  QuickSearch.recordUsage(key);
  persistMru();
}

// Hydrate MRU frequencies on startup.
void Storage.getItem(MRU_STORAGE_KEY)
  .then((raw) => {
    if (!raw) return;
    const parsed = JSON.parse(raw) as MruEntry[];
    if (!Array.isArray(parsed)) return;
    const clean = parsed.filter(
      (e): e is MruEntry =>
        typeof e?.path === "string" && e.path.length > 0 && typeof e?.count === "number" && e.count > 0,
    );
    for (const e of clean) {
      mruCounts[e.path.toLowerCase()] = e.count;
    }
    QuickSearch.hydrateMru(clean);
  })
  .catch(() => {});

/** Synchronizes background index & optional global hotkey with current user preferences. */
export function syncQuickSearchLifecycle() {
  const enabled = quickSearchEnabled();
  const hkEnabled = globalHotkeyEnabled();
  const hkCombo = globalHotkeyCombo();

  if (!enabled) {
    stopStatusPoller();
    hotkeySyncEpoch += 1;
    unregisterActiveGlobalShortcut();
    _launcherOpen.set(false);
    _globalHotkeyError.set(null);
    QuickSearch.stopIndex();
    _indexStatus.set(QuickSearch.status());
    return;
  }

  // Start background indexing if currently idle.
  const current = QuickSearch.status();
  if (current.state === "idle") {
    QuickSearch.startIndex([]);
    pollIndexUntilReady();
  } else {
    _indexStatus.set(current);
  }

  // Sync optional desktop global shortcut via native `nsh/desktop` GlobalShortcut.
  if (hkEnabled) {
    if (activeGlobalShortcut === hkCombo) return;
    const epoch = ++hotkeySyncEpoch;
    unregisterActiveGlobalShortcut();
    _globalHotkeyError.set(null);
    if (!desktopAvailable) return;

    void GlobalShortcut.register(hkCombo, handleGlobalShortcutPress)
      .then((ok) => {
        if (epoch !== hotkeySyncEpoch) {
          if (ok) {
            try {
              GlobalShortcut.unregister(hkCombo);
            } catch {
              // ignore stale cleanup errors
            }
          }
          return;
        }
        if (ok) {
          activeGlobalShortcut = hkCombo;
          _globalHotkeyError.set(null);
        } else {
          logWarn("launcher", `Could not register global hotkey "${hkCombo}"`);
          _globalHotkeyError.set({ kind: "in-use", combo: hkCombo });
        }
      })
      .catch((err) => {
        logWarn("launcher", `Global hotkey registration error for "${hkCombo}"`, err);
        if (epoch === hotkeySyncEpoch) {
          _globalHotkeyError.set({
            kind: "raw",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      });
  } else {
    hotkeySyncEpoch += 1;
    unregisterActiveGlobalShortcut();
    _globalHotkeyError.set(null);
  }
}

/** Stops background pollers & releases global shortcuts when the root component unmounts. */
export function cleanupQuickSearchTimers() {
  stopStatusPoller();
  hotkeySyncEpoch += 1;
  unregisterActiveGlobalShortcut();
  clearQueryDebounce();
}

/** Notifies the background index service whether the UI is idle in the system tray (light sleep). */
export function setQuickSearchIdle(idle: boolean) {
  try {
    QuickSearch.setIdle(idle);
  } catch {
    // ignore on platforms without background index service
  }
}

function scoreSimpleText(haystack: string, query: string): number {
  const h = haystack.toLowerCase();
  const q = query.toLowerCase().trim();
  if (!q) return 100;
  if (h === q) return 950;
  if (h.startsWith(q)) return 820;
  const idx = h.indexOf(q);
  if (idx >= 0) return 640 - Math.min(idx * 3, 120);
  // Multi-word AND check
  const parts = q.split(/\s+/).filter(Boolean);
  if (parts.length > 1 && parts.every((p) => h.includes(p))) return 580;
  return -1;
}

function fileIconForExtension(ext: string, isDir: boolean): IconName {
  if (isDir) return "folder";
  const e = ext.toLowerCase();
  if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico"].includes(e)) return "file-image";
  if (["zip", "7z", "rar", "tar", "gz", "xz", "bz2", "zst", "3mf"].includes(e)) return "file-archive";
  if (["mp3", "wav", "flac", "ogg", "m4a", "aac"].includes(e)) return "file-audio";
  if (["mp4", "mkv", "mov", "avi", "webm"].includes(e)) return "file-video";
  if (["ts", "tsx", "js", "jsx", "rs", "py", "go", "c", "cpp", "h", "java", "cs", "html", "css"].includes(e)) {
    return "file-code";
  }
  if (["json", "toml", "yaml", "yml", "xml"].includes(e)) return "file-braces";
  if (["csv", "tsv", "xlsx", "xls"].includes(e)) return "file-spreadsheet";
  if (["md", "txt", "pdf", "doc", "docx"].includes(e)) return "file-text";
  if (["exe", "msi", "bat", "cmd", "ps1", "lnk"].includes(e)) return "file-terminal";
  return "file";
}

interface LauncherSearchBundle {
  items: LauncherItem[];
  elapsedMs: number;
  totalIndexed: number;
}

function needsAsyncFileSearch(raw: string, scope: LauncherScope): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("=")) return false;
  if (fileTagsEnabled() && trimmed.toLowerCase().startsWith("tag:")) return false;
  if (scope === "apps") return false;
  // Single ASCII letter in `all` scope shows instant Apps + Favorites without scanning 2.8M files.
  if (scope === "all" && isSingleAsciiChar(trimmed)) return false;
  return true;
}

function dispatchAsyncFileSearch(raw: string, scope: LauncherScope, debounceMs: number) {
  clearQueryDebounce();
  const reqSeq = ++fileSearchSeq;
  if (!_launcherOpen() || !needsAsyncFileSearch(raw, scope)) {
    batch(() => {
      _fileSearchPending.set(false);
      if (_asyncFileSearch() !== null) {
        _asyncFileSearch.set(null);
      }
    });
    return;
  }

  _fileSearchPending.set(true);

  const run = () => {
    const dir = currentPath();
    void QuickSearch.searchAsync(raw, scope, dir, 48)
      .then((res) => {
        if (reqSeq !== fileSearchSeq || !_launcherOpen()) return;
        batch(() => {
          _fileSearchPending.set(false);
          _asyncFileSearch.set({
            query: raw,
            scope,
            items: res.items,
            elapsedMs: res.elapsedMs,
            totalIndexed: res.totalIndexed,
          });
        });
      })
      .catch(() => {
        if (reqSeq === fileSearchSeq) {
          _fileSearchPending.set(false);
        }
      });
  };

  if (debounceMs <= 0) {
    run();
  } else {
    queryDebounceTimer = setTimeout(() => {
      queryDebounceTimer = null;
      run();
    }, debounceMs);
  }
}

function narrowCachedFileHits(hits: SearchHit[], rawQuery: string): SearchHit[] {
  const tokens = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((tok) => tok.length > 0 && !tok.startsWith("ext:") && !tok.startsWith("*."));
  if (tokens.length === 0) return hits;
  return hits.filter((h) => {
    if (h.kind === "app") return false;
    const hay = `${h.name} ${h.path}`.toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

/** Pure computed search result bundle (instant local apps/calc/tags + async off-thread file hits). */
const _launcherSearchBundle = computed<LauncherSearchBundle>(() => {
  // Depend on indexVersion so results refresh automatically when initial scan finishes.
  _indexVersion();
  if (!_launcherOpen()) {
    return { items: [], elapsedMs: 0, totalIndexed: _indexStatus().indexedFiles };
  }

  const raw = _launcherQuery();
  const trimmed = raw.trim();
  const scope = _launcherScope();
  const items: LauncherItem[] = [];

  // 1. Tag query mode: `tag:` or `tag:red` (with optional extra filter text, e.g. `tag:red report`).
  if (fileTagsEnabled() && trimmed.toLowerCase().startsWith("tag:")) {
    void tagsVersion();
    const afterPrefix = trimmed.slice(4).trim();
    const parts = afterPrefix.split(/\s+/).filter(Boolean);
    const firstTok = (parts[0] ?? "").toLowerCase();
    const exactColor = isTagColor(firstTok) ? firstTok : null;
    const filterText = exactColor ? parts.slice(1).join(" ") : afterPrefix;

    const records = allTaggedRecords();
    const tagHits: LauncherItem[] = [];

    if (exactColor) {
      const def = tagDef(exactColor);
      const label = localizedTagLabel(def.id);
      tagHits.push({
        id: `tag-view:${exactColor}`,
        kind: "folder",
        title: t("launcher.openTagView", { label }),
        subtitle: t("launcher.openTagViewSub", { label }),
        badge: t("tags.tagTitle", { label }),
        icon: "tag",
        score: 2000,
        run: () => {
          closeLauncher();
          focusMainWindow();
          navigate(tagViewPath(exactColor));
        },
      });
    }

    for (const rec of records) {
      if (exactColor && !rec.tags.includes(exactColor)) continue;
      const name = folderTitleFromPath(rec.path);
      const parentDir = FileSystem.parentDir(rec.path) ?? rec.path;
      const matched = filterText
        ? scoreSimpleText(`${name} ${rec.path} ${rec.tags.join(" ")}`, filterText)
        : 600;
      if (matched < 0) continue;

      const dotIdx = name.lastIndexOf(".");
      const ext = dotIdx > 0 ? name.slice(dotIdx + 1).toLowerCase() : "";
      const tagBadge = rec.tags.map((c) => localizedTagLabel(tagDef(c).id)).join(" · ");

      tagHits.push({
        id: `tagged:${rec.path}`,
        kind: ext ? "file" : "folder",
        title: name,
        subtitle: parentDir,
        path: rec.path,
        parentDir,
        extension: ext,
        badge: tagBadge,
        icon: ext ? fileIconForExtension(ext, false) : "folder",
        score: matched + 500,
        run: (reveal = false) => {
          trackUsage(rec.path);
          closeLauncher();
          focusMainWindow();
          if (reveal) {
            navigateAndSelect(parentDir, rec.path);
          } else {
            void FileSystem.inspectProperties(rec.path)
              .then((info) => {
                if (info.isDir) {
                  navigate(info.path);
                } else {
                  OsShell.openExternal(info.path);
                }
              })
              .catch(() => {
                navigateAndSelect(parentDir, rec.path);
              });
          }
        },
      });
    }

    tagHits.sort((a, b) => b.score - a.score);
    return { items: tagHits.slice(0, 50), elapsedMs: 0, totalIndexed: records.length };
  }

  // 2. Instant in-process tier (<0.5ms, ZERO Named Pipe IPC): calculator + installed applications.
  let elapsedMs = 0;
  let totalIndexed = _indexStatus().indexedFiles;
  const wantInstantAppsOrCalc = scope !== "files" || trimmed.startsWith("=");
  const combinedHits: SearchHit[] = [];
  if (wantInstantAppsOrCalc) {
    const appRes = QuickSearch.search(raw, "apps", "", 48);
    elapsedMs = appRes.elapsedMs;
    totalIndexed = appRes.totalIndexed || totalIndexed;
    if (appRes.calcResult) {
      const calcValue = appRes.calcResult;
      items.push({
        id: `calc:${calcValue}`,
        kind: "calc",
        title: `= ${calcValue}`,
        subtitle: t("launcher.calcSubtitle"),
        badge: t("launcher.badgeCalculator"),
        icon: "calculator",
        score: 100_000,
        run: () => {
          void Clipboard.writeText(calcValue);
          showNotice(t("launcher.copiedCalc", { value: calcValue }));
          closeLauncher();
        },
      });
    }
    if (scope !== "files") {
      combinedHits.push(...appRes.items);
    }
  }

  // Merge off-thread full-disk file/folder results. While a newer query is in-flight
  // (e.g. typing `preset.` -> `preset.c` -> `preset.cp` -> `preset.cpp`), keep & progressively
  // narrow the previous hits instead of flashing the empty state between keystrokes.
  const asyncFiles = _asyncFileSearch();
  const pendingFiles = _fileSearchPending();
  if (asyncFiles && asyncFiles.scope === scope) {
    if (asyncFiles.query === raw) {
      elapsedMs = asyncFiles.elapsedMs;
      totalIndexed = asyncFiles.totalIndexed || totalIndexed;
      for (const h of asyncFiles.items) {
        if (h.kind !== "app") {
          combinedHits.push(h);
        }
      }
    } else if (pendingFiles && needsAsyncFileSearch(raw, scope)) {
      elapsedMs = asyncFiles.elapsedMs;
      totalIndexed = asyncFiles.totalIndexed || totalIndexed;
      const narrowed = narrowCachedFileHits(asyncFiles.items, raw);
      const fallbackHits =
        narrowed.length > 0 ? narrowed : asyncFiles.items.filter((h) => h.kind !== "app");
      combinedHits.push(...fallbackHits);
    }
  }

  for (const hit of combinedHits) {
    const isApp = hit.kind === "app";
    const isFolder = hit.kind === "folder";
    items.push({
      id: hit.id,
      kind: isApp ? "app" : isFolder ? "folder" : "file",
      title: hit.name,
      subtitle: hit.parentDir,
      path: hit.path,
      parentDir: hit.parentDir,
      extension: hit.extension,
      badge: isApp
        ? t("launcher.badgeApp")
        : isFolder
          ? t("launcher.badgeFolder")
          : hit.extension
            ? hit.extension.toUpperCase()
            : t("launcher.badgeFile"),
      icon: isApp ? "app-window" : fileIconForExtension(hit.extension, isFolder),
      score: hit.score,
      run: (reveal = false) => {
        trackUsage(hit.path);
        closeLauncher();
        if (isApp) {
          if (reveal && (hit.path.includes("\\") || hit.path.includes("/"))) {
            const slash = Math.max(hit.path.lastIndexOf("\\"), hit.path.lastIndexOf("/"));
            if (slash > 0) {
              focusMainWindow();
              navigateAndSelect(hit.path.slice(0, slash), hit.path);
              return;
            }
          }
          try {
            QuickSearch.launchApp(hit.path);
          } catch (err) {
            showNotice(err instanceof Error ? err.message : String(err));
          }
        } else if (isFolder) {
          focusMainWindow();
          navigate(hit.path);
        } else if (reveal) {
          focusMainWindow();
          navigateAndSelect(hit.parentDir, hit.path);
        } else {
          try {
            OsShell.openExternal(hit.path);
          } catch (err) {
            showNotice(err instanceof Error ? err.message : String(err));
          }
        }
      },
    });
  }

  // 3. Include Favorites / Quick Folders in All scope when matching.
  if (scope === "all" && !trimmed.includes("ext:")) {
    const favs = [...quickGridItems(), ...customFavorites()];
    const seen = new Set(items.map((i) => i.path?.toLowerCase()));
    for (const fav of favs) {
      if (seen.has(fav.path.toLowerCase())) continue;
      const favLabel = localizedQuickAccessLabel(fav.id, fav.label);
      if (trimmed.length === 0) {
        items.push({
          id: `fav:${fav.path}`,
          kind: "favorite",
          title: favLabel,
          subtitle: fav.path,
          path: fav.path,
          badge: t("launcher.badgeFavorite"),
          icon: "star",
          score: 180,
          run: () => {
            trackUsage(fav.path);
            closeLauncher();
            focusMainWindow();
            navigate(fav.path);
          },
        });
      } else {
        const sc = scoreSimpleText(`${favLabel} ${fav.label} ${fav.path}`, trimmed);
        if (sc >= 0) {
          items.push({
            id: `fav:${fav.path}`,
            kind: "favorite",
            title: favLabel,
            subtitle: fav.path,
            path: fav.path,
            badge: t("launcher.badgeFavorite"),
            icon: "star",
            score: sc + 160,
            run: () => {
              trackUsage(fav.path);
              closeLauncher();
              focusMainWindow();
              navigate(fav.path);
            },
          });
        }
      }
    }
  }

  items.sort((a, b) => b.score - a.score);
  return {
    items: items.slice(0, 50),
    elapsedMs,
    totalIndexed,
  };
});

export const launcherResults = () => _launcherSearchBundle().items;
export const launcherSearchMeta = () => ({
  elapsedMs: _launcherSearchBundle().elapsedMs,
  totalIndexed: _launcherSearchBundle().totalIndexed,
});

export const launcherOpen = () => _launcherOpen();
export const launcherQuery = () => _launcherQuery();
export const launcherScope = () => _launcherScope();
export const launcherSelectedIndex = () => _launcherSelectedIndex();
export const launcherNotice = () => _launcherNotice();
export const globalHotkeyError = (): string | null => {
  const err = _globalHotkeyError();
  if (!err) return null;
  if (err.kind === "in-use") {
    return t("settings.launcher.hotkeyInUse", { combo: formatHotkeyLabel(err.combo) });
  }
  return err.message;
};
export const indexStatus = () => _indexStatus();
export const serviceUpdateDismissed = () => _serviceUpdateDismissed();
export const serviceUpdating = () => _serviceUpdating();

export function dismissServiceUpdateBanner() {
  _serviceUpdateDismissed.set(true);
}
export const launcherFocusSeq = () => _launcherFocusSeq();
export const launcherAwaitingFirstFileResult = () =>
  _fileSearchPending() && _asyncFileSearch() === null;

/** Called when the standalone Quick Launcher native window activates so the search input takes focus immediately. */
export function notifyLauncherWindowFocused() {
  if (_launcherOpen()) {
    _launcherFocusSeq.update((n) => n + 1);
  }
}

export function openLauncher(initialScope?: LauncherScope) {
  if (!quickSearchEnabled()) return;
  clearQueryDebounce();
  fileSearchSeq += 1;

  // Wake VeloFilesIndexService immediately in background (pre-drains USN journal before first query).
  setQuickSearchIdle(false);

  // Open the launcher window FIRST with zero synchronous IPC blocking.
  batch(() => {
    if (initialScope) _launcherScope.set(initialScope);
    _launcherQuery.set("");
    _fileSearchPending.set(false);
    _asyncFileSearch.set(null);
    _launcherSelectedIndex.set(0);
    _launcherOpen.set(true);
    _launcherFocusSeq.update((n) => n + 1);
  });

  if (desktopAvailable && floatingLauncher()) {
    try {
      Window.get("launcher")?.focus();
    } catch {
      // ignore if window handle is still mounting; onFocusChange will focus the input once shown
    }
  }

  // Refresh index status asynchronously off the UI thread.
  if (_indexStatus().state === "idle") {
    QuickSearch.startIndex([]);
    pollIndexUntilReady();
  } else {
    void QuickSearch.statusAsync()
      .then((st) => {
        _indexStatus.set(st);
        if (st.state === "indexing") pollIndexUntilReady();
      })
      .catch(() => {});
  }
}

export function closeLauncher() {
  clearQueryDebounce();
  fileSearchSeq += 1;
  batch(() => {
    _launcherOpen.set(false);
    _fileSearchPending.set(false);
    _asyncFileSearch.set(null);
  });
}

export function toggleLauncher() {
  if (_launcherOpen()) {
    closeLauncher();
  } else {
    openLauncher("all");
  }
}

export function setLauncherQuery(q: string) {
  const scope = _launcherScope();
  batch(() => {
    _launcherQuery.set(q);
    _launcherSelectedIndex.set(0);
  });
  dispatchAsyncFileSearch(q, scope, 15);
}

export function setLauncherScope(scope: LauncherScope) {
  const q = _launcherQuery();
  batch(() => {
    _launcherScope.set(scope);
    _launcherSelectedIndex.set(0);
  });
  dispatchAsyncFileSearch(q, scope, 0);
}

export function cycleLauncherScope() {
  const cur = _launcherScope();
  const next = SCOPE_ORDER[(SCOPE_ORDER.indexOf(cur) + 1) % SCOPE_ORDER.length];
  setLauncherScope(next);
}

export function setLauncherSelectedIndex(idx: number) {
  const len = launcherResults().length;
  if (len === 0) {
    _launcherSelectedIndex.set(0);
    return;
  }
  _launcherSelectedIndex.set(((idx % len) + len) % len);
}

export function moveLauncherSelection(delta: number) {
  setLauncherSelectedIndex(_launcherSelectedIndex() + delta);
}

export function activateLauncherItem(reveal = false) {
  const list = launcherResults();
  if (list.length === 0) return;
  const idx = Math.max(0, Math.min(_launcherSelectedIndex(), list.length - 1));
  list[idx]?.run(reveal);
}

export function rebuildSearchIndex() {
  if (!quickSearchEnabled()) return;
  QuickSearch.startIndex([]);
  pollIndexUntilReady();
}

export function relaunchAsAdminForNtfs() {
  try {
    QuickSearch.relaunchAsAdmin();
    showNotice(t("launcher.relaunchAdmin"));
  } catch (err) {
    showNotice(err instanceof Error ? err.message : String(err));
  }
}

export function installIndexService() {
  if (_serviceUpdating()) return;
  const isUpgrade = _indexStatus().serviceInstalled;
  try {
    QuickSearch.installService();
    _serviceUpdating.set(true);
    showNotice(t(isUpgrade ? "launcher.updatingService" : "launcher.installingService"));
    stopStatusPoller();
    let ticks = 0;
    statusPollTimer = setInterval(() => {
      ticks += 1;
      const next = QuickSearch.status();
      _indexStatus.set(next);
      if (next.serviceConnected && next.state === "ready" && (!isUpgrade || !next.serviceUpdateAvailable)) {
        _serviceUpdating.set(false);
        _serviceUpdateDismissed.set(false);
        _indexVersion.update((v) => v + 1);
        showNotice(
          isUpgrade
            ? t("launcher.updatedService")
            : t("launcher.connectedService", { count: next.indexedFiles.toLocaleString() }),
        );
        stopStatusPoller();
      } else if (next.serviceConnected) {
        _indexVersion.update((v) => v + 1);
      } else if (ticks >= 40) {
        _serviceUpdating.set(false);
        stopStatusPoller();
      }
    }, 400);
  } catch (err) {
    _serviceUpdating.set(false);
    showNotice(err instanceof Error ? err.message : String(err));
  }
}

export function uninstallIndexService() {
  try {
    QuickSearch.uninstallService();
    showNotice(t("launcher.uninstallingService"));
    stopStatusPoller();
    let ticks = 0;
    statusPollTimer = setInterval(() => {
      ticks += 1;
      const next = QuickSearch.status();
      _indexStatus.set(next);
      if (!next.serviceConnected && !next.serviceInstalled) {
        QuickSearch.startIndex([]);
        pollIndexUntilReady();
        showNotice(t("launcher.removedService"));
        return;
      }
      if (ticks >= 25) {
        stopStatusPoller();
      }
    }, 400);
  } catch (err) {
    showNotice(err instanceof Error ? err.message : String(err));
  }
}
