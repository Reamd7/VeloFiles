// Persistent user preferences & UI layout toggles backed by NSH Storage.
import { batch, setColorScheme, setTheme, signal, Storage } from "nsh";
import { Application, isAvailable as desktopAvailable } from "nsh/desktop";
import { FileSystem } from "explorer-fs";
import { OsShell } from "os-shell";
import { folderTitleFromPath, type GroupByKey, type SortDir, type SortKey } from "../format";
import {
  applyLanguagePreference,
  isLanguagePreference,
  t,
  type LanguagePreference,
} from "../i18n";
import { logWarn } from "../logger";
import {
  applyUiFontFamily,
  applyUiFontSize,
  buildExplorerTheme,
  BUNDLED_FONT_FAMILY,
  clampFontSize,
  DEFAULT_FONT_SIZE,
  FONT_SIZE_PRESETS,
  isAccentColor,
  isThemePreference,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  type AccentColor,
  type FontFamilyPreference,
  type ThemePreference,
} from "../ui";

export type ViewMode = "details" | "list" | "grid" | "columns";
export type GridIconSize = "xl" | "lg" | "md" | "sm";
export type { GroupByKey };
export type IconStyle = "lucide" | "system";
export type GlobalHotkeyCombo = "alt+space" | "ctrl+shift+space" | "ctrl+alt+space" | "alt+q";
export type DefaultOpenLocation = "home" | "desktop" | "downloads" | "documents" | "user";
export type WindowBackdropPreference = "none" | "window" | "sidebar";
export type DiskTreeMetric = "size" | "files";
export type DiskTreeSort = "metric" | "oldest" | "newest";
export type DiskTreeWorkerPreset = "miser" | "balanced" | "aggressive" | "max";
export type PreviewMarkdownMode = "rendered" | "source";
export type PreviewTextLimitKb = 256 | 512 | 1024 | 2048;
export const PREVIEW_TEXT_LIMIT_PRESETS: readonly PreviewTextLimitKb[] = [256, 512, 1024, 2048];
export type { AccentColor, FontFamilyPreference, LanguagePreference, ThemePreference };
export { BUNDLED_FONT_FAMILY, DEFAULT_FONT_SIZE, FONT_SIZE_PRESETS, MAX_FONT_SIZE, MIN_FONT_SIZE };

const DISK_TREE_PRESET_ORDER: readonly DiskTreeWorkerPreset[] = [
  "miser",
  "balanced",
  "aggressive",
  "max",
];

const DISK_TREE_PRESET_PRIORITY: Record<DiskTreeWorkerPreset, number> = {
  balanced: 4,
  max: 3,
  miser: 2,
  aggressive: 1,
};

export function resolveDiskTreeWorkers(preset: DiskTreeWorkerPreset, cpus: number): number {
  const c = Math.max(1, Math.floor(cpus));
  switch (preset) {
    case "miser":
      return c >= 12 ? Math.min(4, Math.max(2, Math.floor(c / 8))) : 1;
    case "balanced":
      if (c <= 2) return 1;
      if (c <= 8) return 2;
      return Math.min(c, Math.floor(c / 4));
    case "aggressive":
      if (c <= 1) return 1;
      if (c === 4) return 3;
      return Math.min(c, Math.max(2, Math.floor(c / 2)));
    case "max":
      return c;
  }
}

/**
 * Returns only the distinct, strictly ascending worker presets meaningful for the host CPU count
 * (e.g. 1 core -> [balanced]; 2 cores -> [balanced, max]; 3 cores -> [miser, balanced, max];
 * 4+ cores -> [miser, balanced, aggressive, max]).
 */
export function getAvailableDiskTreeWorkerPresets(cpus: number): DiskTreeWorkerPreset[] {
  const byWorkers = new Map<number, DiskTreeWorkerPreset>();
  for (const preset of DISK_TREE_PRESET_ORDER) {
    const count = resolveDiskTreeWorkers(preset, cpus);
    const prev = byWorkers.get(count);
    if (!prev || DISK_TREE_PRESET_PRIORITY[preset] > DISK_TREE_PRESET_PRIORITY[prev]) {
      byWorkers.set(count, preset);
    }
  }
  return DISK_TREE_PRESET_ORDER.filter((p) => byWorkers.get(resolveDiskTreeWorkers(p, cpus)) === p);
}

/**
 * Maps any persisted preset onto a visible preset for the current host CPU count
 * (preserving the exact resolved thread count when a preset was collapsed on low-core machines).
 */
export function resolveEffectiveDiskTreeWorkerPreset(
  preset: DiskTreeWorkerPreset,
  cpus: number,
): DiskTreeWorkerPreset {
  const available = getAvailableDiskTreeWorkerPresets(cpus);
  if (available.includes(preset)) return preset;
  const targetWorkers = resolveDiskTreeWorkers(preset, cpus);
  return (
    available.find((p) => resolveDiskTreeWorkers(p, cpus) === targetWorkers) ??
    available[0] ??
    "balanced"
  );
}

export interface FavoriteFolder {
  id?: string;
  path: string;
  label: string;
}

export type ShellMenuContextKind = "file" | "dir" | "background";

export interface PinnedShellVerb {
  key: string;
  label: string;
  iconUri?: string;
  shortcut?: string;
  hasSubmenu?: boolean;
  /** Contexts where Windows did NOT return this verb, so Frame-0 skips optimistic display there. */
  absentContexts?: ShellMenuContextKind[];
}

export interface DetailsColumnWidths {
  name: number;
  modified: number;
  kind: number;
  size: number;
}

export type DetailsColumnKey = keyof DetailsColumnWidths;

export const DEFAULT_DETAILS_COLUMN_WIDTHS: DetailsColumnWidths = {
  name: 280,
  modified: 128,
  kind: 112,
  size: 96,
};

const DETAILS_COLUMN_BOUNDS: Record<DetailsColumnKey, { min: number; max: number }> = {
  name: { min: 140, max: 800 },
  modified: { min: 88, max: 280 },
  kind: { min: 64, max: 260 },
  size: { min: 64, max: 220 },
};

function clampColumnWidth(col: DetailsColumnKey, width: number): number {
  const { min, max } = DETAILS_COLUMN_BOUNDS[col];
  return Math.max(min, Math.min(max, Math.round(width)));
}

export type ShortcutZone = "grid" | "favorites";

export interface FolderLayoutPref {
  viewMode?: ViewMode;
  gridSize?: GridIconSize;
  sortKey?: SortKey;
  sortDir?: SortDir;
  groupBy?: GroupByKey;
}

const PREFS_KEY = "explorer.prefs.v1";
const FOLDER_LAYOUTS_KEY = "explorer.folderLayouts.v1";
const MAX_FOLDER_LAYOUTS = 500;

interface SavedPrefs {
  viewMode?: ViewMode;
  globalViewMode?: ViewMode;
  globalGridSize?: GridIconSize;
  rememberFolderView?: boolean;
  sortKey?: SortKey;
  sortDir?: SortDir;
  showHidden?: boolean;
  showFileExtensions?: boolean;
  compactView?: boolean;
  iconStyle?: IconStyle;
  sidebarOpen?: boolean;
  sidebarWidth?: number;
  detailsWidth?: number;
  theme?: ThemePreference;
  accentColor?: AccentColor;
  language?: LanguagePreference;
  fontFamily?: FontFamilyPreference;
  fontSize?: number;
  windowBackdrop?: WindowBackdropPreference;
  quickGrid?: FavoriteFolder[];
  quickGridCustomized?: boolean;
  knownFoldersMigrated?: boolean;
  favorites?: FavoriteFolder[];
  quickSearchEnabled?: boolean;
  globalHotkeyEnabled?: boolean;
  globalHotkeyCombo?: GlobalHotkeyCombo;
  floatingLauncher?: boolean;
  minimizeToTray?: boolean;
  singleWindowMode?: boolean;
  defaultOpenLocation?: DefaultOpenLocation;
  restoreTabsOnStartup?: boolean;
  autoDownloadUpdates?: boolean;
  fileTagsEnabled?: boolean;
  autoCalculateFolderSizes?: boolean;
  previewSpaceQuickLook?: boolean;
  previewMediaAutoPlay?: boolean;
  previewMediaMuted?: boolean;
  previewMediaLoop?: boolean;
  previewCodeWrap?: boolean;
  previewMarkdownMode?: PreviewMarkdownMode;
  previewTextMaxKb?: PreviewTextLimitKb;
  previewDetailsPane3d?: boolean;
  previewDetailsPaneText?: boolean;
  diskTreeEnabled?: boolean;
  diskTreeMetric?: DiskTreeMetric | "age";
  diskTreeSort?: DiskTreeSort;
  diskTreeShowHidden?: boolean;
  diskTreeApparentSize?: boolean;
  diskTreeDepth?: number;
  diskTreeWorkerPreset?: DiskTreeWorkerPreset;
  gitStatusEnabled?: boolean;
  gitLiveWatchEnabled?: boolean;
  gitExecutablePath?: string;
  gitShowCleanBadge?: boolean;
  gitShowIgnoredBadge?: boolean;
  gitShowStatusBarBranch?: boolean;
  gitScanChildRepos?: boolean;
  gitLocalDrivesOnly?: boolean;
  gitTimeoutSecs?: number;
  gitMaxChildRepos?: number;
  gitMaxConcurrency?: number;
  pinnedShellVerbs?: PinnedShellVerb[];
  detailsColumns?: Partial<DetailsColumnWidths>;
}

const KNOWN_USER_FOLDER_IDS = new Set([
  "desktop",
  "downloads",
  "documents",
  "pictures",
  "music",
  "videos",
]);

function defaultQuickGrid(): FavoriteFolder[] {
  return FileSystem.quickAccess()
    .filter((i) => i.id !== "home")
    .slice(0, 6)
    .map((i) => ({ id: i.id, label: i.label, path: i.path }));
}

/**
 * Keeps persisted sidebar known-folder shortcuts (`desktop`, `downloads`, `documents`,
 * `pictures`, `music`, `videos`) aligned with Windows' current Known Folder locations
 * (e.g. after relocating folders to D:\ or OneDrive). Also performs a one-time backfill
 * for legacy un-customized configs that missed relocated folders before Known Folder support.
 */
export function reconcileKnownFolderShortcuts(
  grid: readonly FavoriteFolder[],
  favorites: readonly FavoriteFolder[],
  quickAccess: readonly { id: string; label: string; path: string }[],
  options: { quickGridCustomized: boolean; knownFoldersMigrated: boolean },
): {
  grid: FavoriteFolder[];
  favorites: FavoriteFolder[];
  changed: boolean;
  knownFoldersMigrated: boolean;
} {
  const knownById = new Map<string, { id: string; label: string; path: string }>();
  const orderedKnown: { id: string; label: string; path: string }[] = [];
  for (const item of quickAccess) {
    if (KNOWN_USER_FOLDER_IDS.has(item.id) && item.path) {
      knownById.set(item.id, item);
      orderedKnown.push(item);
    }
  }

  let changed = false;
  const syncList = (items: readonly FavoriteFolder[]): FavoriteFolder[] =>
    items.map((item) => {
      if (!item.id) return item;
      const latest = knownById.get(item.id);
      if (!latest) return item;
      if (normalizeFavPath(item.path) !== normalizeFavPath(latest.path)) {
        changed = true;
        return { ...item, path: latest.path };
      }
      return item;
    });

  const nextGrid = syncList(grid);
  const nextFavorites = syncList(favorites);
  let migrated = options.knownFoldersMigrated;

  if (!options.quickGridCustomized && !migrated && orderedKnown.length > 0) {
    migrated = true;
    changed = true;
    const existingIds = new Set<string>();
    const existingPaths = new Set<string>();
    for (const item of [...nextGrid, ...nextFavorites]) {
      if (item.id) existingIds.add(item.id);
      existingPaths.add(normalizeFavPath(item.path));
    }
    const missing = orderedKnown.filter(
      (item) => !existingIds.has(item.id) && !existingPaths.has(normalizeFavPath(item.path)),
    );
    for (const item of missing) {
      if (nextGrid.length >= 6) break;
      nextGrid.push({ id: item.id, label: item.label, path: item.path });
    }
  }

  return {
    grid: nextGrid,
    favorites: nextFavorites,
    changed,
    knownFoldersMigrated: migrated,
  };
}

const DEFAULT_VIEW_MODE: "details" = "details";
const DEFAULT_GRID_SIZE: GridIconSize = "md";
const DEFAULT_SORT_KEY: SortKey = "name";
const DEFAULT_SORT_DIR: SortDir = "asc";
const DEFAULT_GROUP_BY: GroupByKey = "none";
const _folderLayouts = signal<Record<string, FolderLayoutPref>>({});
const _rememberFolderView = signal(true);
const _globalViewMode = signal<ViewMode>(DEFAULT_VIEW_MODE);
const _globalGridSize = signal<GridIconSize>(DEFAULT_GRID_SIZE);
const _showHidden = signal(false);
const _showFileExtensions = signal(true);
const _compactView = signal(false);
const _iconStyle = signal<IconStyle>("system");
const _sidebarOpen = signal(true);
const _detailsOpen = signal(false);
const _sidebarWidth = signal(224);
const _detailsWidth = signal(268);
const _themePref = signal<ThemePreference>("system");
const _accentColor = signal<AccentColor>("blue");
const _languagePref = signal<LanguagePreference>("system");
const _fontFamilyPref = signal<FontFamilyPreference>("bundled");
const _fontSizePref = signal<number>(DEFAULT_FONT_SIZE);
const _systemFonts = signal<string[]>([]);
const _systemFontsLoading = signal(false);
const _systemFontsLoaded = signal(false);
const _windowBackdrop = signal<WindowBackdropPreference>("window");
const _quickGridItems = signal<FavoriteFolder[]>(defaultQuickGrid());
const _quickGridCustomized = signal(false);
const _knownFoldersMigrated = signal(true);
const _customFavorites = signal<FavoriteFolder[]>([]);
const _quickAccessSyncStatus = signal<string>("");
const _quickAccessSyncing = signal(false);
const _quickSearchEnabled = signal(true);
const _globalHotkeyEnabled = signal(false);
const _globalHotkeyCombo = signal<GlobalHotkeyCombo>("alt+space");
const _floatingLauncher = signal(true);
const _minimizeToTray = signal(false);
const _singleWindowMode = signal(false);
const _defaultOpenLocation = signal<DefaultOpenLocation>("home");
const _restoreTabsOnStartup = signal(true);
const _launchAtLogin = signal<boolean | null>(null);
const _launchAtLoginBusy = signal(false);
let _launchAtLoginGen = 0;
let _launchAtLoginRefreshPromise: Promise<boolean> | null = null;
const _autoDownloadUpdates = signal(true);
const _fileTagsEnabled = signal(true);
const _autoCalculateFolderSizes = signal(false);
const _previewSpaceQuickLook = signal(true);
const _previewMediaAutoPlay = signal(true);
const _previewMediaMuted = signal(true);
const _previewMediaLoop = signal(true);
const _previewCodeWrap = signal(false);
const _previewMarkdownMode = signal<PreviewMarkdownMode>("rendered");
const _previewTextMaxKb = signal<PreviewTextLimitKb>(512);
const _previewDetailsPane3d = signal(false);
const _previewDetailsPaneText = signal(false);
const _diskTreeEnabled = signal(false);
const _diskTreeMetric = signal<DiskTreeMetric>("size");
const _diskTreeSort = signal<DiskTreeSort>("metric");
const _diskTreeShowHidden = signal(true);
const _diskTreeApparentSize = signal(false);
const _diskTreeDepth = signal(2);
const _diskTreeWorkerPreset = signal<DiskTreeWorkerPreset>("balanced");
const _gitStatusEnabled = signal(true);
const _gitLiveWatchEnabled = signal(true);
const _gitExecutablePath = signal("");
const _gitShowCleanBadge = signal(true);
const _gitShowIgnoredBadge = signal(false);
const _gitShowStatusBarBranch = signal(true);
const _gitScanChildRepos = signal(true);
const _gitLocalDrivesOnly = signal(true);
const _gitTimeoutSecs = signal(5);
const _gitMaxChildRepos = signal(64);
const _gitMaxConcurrency = signal(2);
const _pinnedShellVerbs = signal<PinnedShellVerb[]>([]);
const _detailsColumnWidths = signal<DetailsColumnWidths>({ ...DEFAULT_DETAILS_COLUMN_WIDTHS });

function normalizeFavPath(path: string): string {
  return path.replace(/[\\/]+$/, "").toLowerCase();
}

/** Normalizes a folder path into a stable storage key for per-folder view/sort memory. */
export function folderLayoutKey(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (
    lower === "home://" ||
    lower === "settings://" ||
    lower === "trash://" ||
    lower.startsWith("disktree://")
  ) {
    return "";
  }
  if (lower.startsWith("tag://") || lower.startsWith("archive://")) {
    return lower.replace(/[\\/]+$/, "");
  }
  const clean = trimmed.replace(/[\\/]+$/, "");
  if (/^[a-zA-Z]:$/.test(clean)) {
    return `${clean.toLowerCase()}\\`;
  }
  return clean ? clean.toLowerCase() : trimmed.toLowerCase();
}

function isPerFolderViewMode(v: unknown): v is "details" | "list" | "grid" {
  return v === "details" || v === "list" || v === "grid";
}

/** Returns true when `path` represents a hierarchical filesystem directory supporting Columns view. */
export function supportsColumnsViewForPath(path: string): boolean {
  const trimmed = path.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower === "home://" ||
    lower === "settings://" ||
    lower === "trash://" ||
    lower === "linux://" ||
    lower.startsWith("disktree://") ||
    lower.startsWith("tag://") ||
    lower.startsWith("archive://")
  ) {
    return false;
  }
  return true;
}

function isValidViewMode(v: unknown): v is ViewMode {
  return v === "details" || v === "list" || v === "grid" || v === "columns";
}

function isValidGridSize(v: unknown): v is GridIconSize {
  return v === "xl" || v === "lg" || v === "md" || v === "sm";
}

function isValidSortKey(v: unknown): v is SortKey {
  return v === "name" || v === "modified" || v === "kind" || v === "size";
}

function isValidSortDir(v: unknown): v is SortDir {
  return v === "asc" || v === "desc";
}

function isValidGroupBy(v: unknown): v is GroupByKey {
  return v === "none" || v === "name" || v === "modified" || v === "kind" || v === "size";
}

function hasFolderLayoutOverride(pref: FolderLayoutPref | null | undefined): pref is FolderLayoutPref {
  return Boolean(
    pref && (pref.viewMode || pref.gridSize || pref.sortKey || pref.sortDir || pref.groupBy),
  );
}

function persistFolderLayouts() {
  void Storage.setItem(FOLDER_LAYOUTS_KEY, JSON.stringify(_folderLayouts())).catch(() => {});
}

function updateFolderLayoutEntry(
  path: string,
  updater: (prev: FolderLayoutPref | undefined) => FolderLayoutPref | null,
) {
  const key = folderLayoutKey(path);
  if (!key) return;
  _folderLayouts.update((prevMap) => {
    const nextMap: Record<string, FolderLayoutPref> = { ...prevMap };
    const existing = nextMap[key];
    delete nextMap[key];
    const updated = updater(existing);
    if (hasFolderLayoutOverride(updated)) {
      nextMap[key] = updated;
    }
    const keys = Object.keys(nextMap);
    if (keys.length > MAX_FOLDER_LAYOUTS) {
      for (let i = 0; i < keys.length - MAX_FOLDER_LAYOUTS; i++) {
        delete nextMap[keys[i]];
      }
    }
    return nextMap;
  });
  persistFolderLayouts();
}

/** Reads Windows Quick Access pinned folders and imports them into local Storage favorites. */
export async function syncWindowsQuickAccessNow(): Promise<number> {
  if (_quickAccessSyncing()) return 0;
  _quickAccessSyncing.set(true);
  _quickAccessSyncStatus.set(t("settings.quickAccess.syncing"));
  try {
    const items = await OsShell.windowsQuickAccess();
    const standardKeys = new Set(
      FileSystem.quickAccess().map((i) => normalizeFavPath(i.path)),
    );
    const existingKeys = new Set([
      ..._quickGridItems().map((f) => normalizeFavPath(f.path)),
      ..._customFavorites().map((f) => normalizeFavPath(f.path)),
    ]);

    const toAdd: FavoriteFolder[] = [];
    for (const item of items) {
      const key = normalizeFavPath(item.path);
      if (standardKeys.has(key) || existingKeys.has(key)) continue;
      existingKeys.add(key);
      toAdd.push({ path: item.path, label: item.label });
    }

    if (toAdd.length > 0) {
      _customFavorites.update((list) => [...list, ...toAdd]);
      persistPrefs();
      _quickAccessSyncStatus.set(
        toAdd.length === 1
          ? t("settings.quickAccess.syncedOne")
          : t("settings.quickAccess.syncedMany", { count: toAdd.length }),
      );
    } else {
      _quickAccessSyncStatus.set(t("settings.quickAccess.upToDate"));
    }
    return toAdd.length;
  } catch (err) {
    _quickAccessSyncStatus.set(t("settings.quickAccess.syncFailed", { error: String(err) }));
    return 0;
  } finally {
    _quickAccessSyncing.set(false);
  }
}

function applyAppearance(
  pref: ThemePreference,
  accent: AccentColor,
  fontFamily: FontFamilyPreference = _fontFamilyPref(),
) {
  batch(() => {
    applyUiFontFamily(fontFamily);
    setTheme(buildExplorerTheme(pref, accent, fontFamily));
    setColorScheme(pref === "dark-gray" ? "dark" : pref);
  });
}

/** Applies the currently selected theme, accent color, font family, and font size. */
export function applyCurrentAppearance() {
  applyAppearance(_themePref(), _accentColor(), _fontFamilyPref());
  applyUiFontSize(_fontSizePref());
}

function persistPrefs() {
  const payload: SavedPrefs = {
    globalViewMode: _globalViewMode(),
    globalGridSize: _globalGridSize(),
    rememberFolderView: _rememberFolderView(),
    showHidden: _showHidden(),
    showFileExtensions: _showFileExtensions(),
    compactView: _compactView(),
    iconStyle: _iconStyle(),
    sidebarOpen: _sidebarOpen(),
    sidebarWidth: _sidebarWidth(),
    detailsWidth: _detailsWidth(),
    theme: _themePref(),
    accentColor: _accentColor(),
    language: _languagePref(),
    fontFamily: _fontFamilyPref(),
    fontSize: _fontSizePref(),
    windowBackdrop: _windowBackdrop(),
    quickGrid: _quickGridItems(),
    quickGridCustomized: _quickGridCustomized(),
    knownFoldersMigrated: _knownFoldersMigrated(),
    favorites: _customFavorites(),
    quickSearchEnabled: _quickSearchEnabled(),
    globalHotkeyEnabled: _globalHotkeyEnabled(),
    globalHotkeyCombo: _globalHotkeyCombo(),
    floatingLauncher: _floatingLauncher(),
    minimizeToTray: _minimizeToTray(),
    singleWindowMode: _singleWindowMode(),
    defaultOpenLocation: _defaultOpenLocation(),
    restoreTabsOnStartup: _restoreTabsOnStartup(),
    autoDownloadUpdates: _autoDownloadUpdates(),
    fileTagsEnabled: _fileTagsEnabled(),
    autoCalculateFolderSizes: _autoCalculateFolderSizes(),
    previewSpaceQuickLook: _previewSpaceQuickLook(),
    previewMediaAutoPlay: _previewMediaAutoPlay(),
    previewMediaMuted: _previewMediaMuted(),
    previewMediaLoop: _previewMediaLoop(),
    previewCodeWrap: _previewCodeWrap(),
    previewMarkdownMode: _previewMarkdownMode(),
    previewTextMaxKb: _previewTextMaxKb(),
    previewDetailsPane3d: _previewDetailsPane3d(),
    previewDetailsPaneText: _previewDetailsPaneText(),
    diskTreeEnabled: _diskTreeEnabled(),
    diskTreeMetric: _diskTreeMetric(),
    diskTreeSort: _diskTreeSort(),
    diskTreeShowHidden: _diskTreeShowHidden(),
    diskTreeApparentSize: _diskTreeApparentSize(),
    diskTreeDepth: _diskTreeDepth(),
    diskTreeWorkerPreset: _diskTreeWorkerPreset(),
    gitStatusEnabled: _gitStatusEnabled(),
    gitLiveWatchEnabled: _gitLiveWatchEnabled(),
    gitExecutablePath: _gitExecutablePath(),
    gitShowCleanBadge: _gitShowCleanBadge(),
    gitShowIgnoredBadge: _gitShowIgnoredBadge(),
    gitShowStatusBarBranch: _gitShowStatusBarBranch(),
    gitScanChildRepos: _gitScanChildRepos(),
    gitLocalDrivesOnly: _gitLocalDrivesOnly(),
    gitTimeoutSecs: _gitTimeoutSecs(),
    gitMaxChildRepos: _gitMaxChildRepos(),
    gitMaxConcurrency: _gitMaxConcurrency(),
    pinnedShellVerbs: _pinnedShellVerbs(),
    detailsColumns: _detailsColumnWidths(),
  };
  void Storage.setItem(PREFS_KEY, JSON.stringify(payload)).catch((err) => {
    logWarn("prefs", "Failed to persist preferences", err);
  });
}

// Hydrate preferences once on startup.
export const prefsHydrated: Promise<void> = Storage.getItem(PREFS_KEY)
  .then((raw) => {
    if (!raw) return;
    const saved = JSON.parse(raw) as SavedPrefs;
    batch(() => {
      if (typeof saved.rememberFolderView === "boolean") {
        _rememberFolderView.set(saved.rememberFolderView);
      }
      if (isValidViewMode(saved.globalViewMode)) {
        _globalViewMode.set(saved.globalViewMode);
      }
      if (isValidGridSize(saved.globalGridSize)) {
        _globalGridSize.set(saved.globalGridSize);
      }
      if (typeof saved.showHidden === "boolean") _showHidden.set(saved.showHidden);
      if (typeof saved.showFileExtensions === "boolean") {
        _showFileExtensions.set(saved.showFileExtensions);
      }
      if (typeof saved.compactView === "boolean") _compactView.set(saved.compactView);
      if (saved.iconStyle === "lucide" || saved.iconStyle === "system") _iconStyle.set(saved.iconStyle);
      if (typeof saved.sidebarOpen === "boolean") _sidebarOpen.set(saved.sidebarOpen);
      if (typeof saved.sidebarWidth === "number" && saved.sidebarWidth >= 180 && saved.sidebarWidth <= 360) {
        _sidebarWidth.set(saved.sidebarWidth);
      }
      if (typeof saved.detailsWidth === "number" && saved.detailsWidth >= 200 && saved.detailsWidth <= 420) {
        _detailsWidth.set(saved.detailsWidth);
      }
      if (isThemePreference(saved.theme)) {
        _themePref.set(saved.theme);
      }
      if (isAccentColor(saved.accentColor)) {
        _accentColor.set(saved.accentColor);
      }
      if (isLanguagePreference(saved.language)) {
        _languagePref.set(saved.language);
      }
      if (typeof saved.fontFamily === "string" && saved.fontFamily.trim().length > 0) {
        _fontFamilyPref.set(saved.fontFamily.trim());
      }
      if (typeof saved.fontSize === "number" && Number.isFinite(saved.fontSize)) {
        const clamped = clampFontSize(saved.fontSize);
        _fontSizePref.set(clamped);
        applyUiFontSize(clamped);
      }
      if (
        saved.windowBackdrop === "none" ||
        saved.windowBackdrop === "window" ||
        saved.windowBackdrop === "sidebar"
      ) {
        _windowBackdrop.set(saved.windowBackdrop);
      }
      let hydratedGrid: FavoriteFolder[] | null = null;
      let hydratedFavorites: FavoriteFolder[] | null = null;
      if (typeof saved.quickGridCustomized === "boolean") {
        _quickGridCustomized.set(saved.quickGridCustomized);
      }
      if (typeof saved.knownFoldersMigrated === "boolean") {
        _knownFoldersMigrated.set(saved.knownFoldersMigrated);
      } else if (Array.isArray(saved.quickGrid)) {
        // Legacy prefs file created before Windows Known Folder resolution.
        _knownFoldersMigrated.set(false);
      }
      if (Array.isArray(saved.quickGrid)) {
        hydratedGrid = saved.quickGrid.filter(
          (f): f is FavoriteFolder =>
            typeof f?.path === "string" &&
            f.path.length > 0 &&
            typeof f?.label === "string" &&
            f.label.length > 0,
        );
      }
      if (Array.isArray(saved.favorites)) {
        hydratedFavorites = saved.favorites.filter(
          (f): f is FavoriteFolder =>
            typeof f?.path === "string" &&
            f.path.length > 0 &&
            typeof f?.label === "string" &&
            f.label.length > 0,
        );
      }
      if (hydratedGrid !== null || hydratedFavorites !== null) {
        const reconciled = reconcileKnownFolderShortcuts(
          hydratedGrid ?? _quickGridItems(),
          hydratedFavorites ?? _customFavorites(),
          FileSystem.quickAccess(),
          {
            quickGridCustomized: _quickGridCustomized(),
            knownFoldersMigrated: _knownFoldersMigrated(),
          },
        );
        if (hydratedGrid !== null || reconciled.changed) {
          _quickGridItems.set(reconciled.grid);
        }
        if (hydratedFavorites !== null || reconciled.changed) {
          _customFavorites.set(reconciled.favorites);
        }
        _knownFoldersMigrated.set(reconciled.knownFoldersMigrated);
        if (reconciled.changed) {
          persistPrefs();
        }
      }
      if (typeof saved.quickSearchEnabled === "boolean") {
        _quickSearchEnabled.set(saved.quickSearchEnabled);
      }
      if (typeof saved.globalHotkeyEnabled === "boolean") {
        _globalHotkeyEnabled.set(saved.globalHotkeyEnabled);
      }
      if (
        saved.globalHotkeyCombo === "alt+space" ||
        saved.globalHotkeyCombo === "ctrl+shift+space" ||
        saved.globalHotkeyCombo === "ctrl+alt+space" ||
        saved.globalHotkeyCombo === "alt+q"
      ) {
        _globalHotkeyCombo.set(saved.globalHotkeyCombo);
      }
      if (typeof saved.floatingLauncher === "boolean") {
        _floatingLauncher.set(saved.floatingLauncher);
      }
      if (typeof saved.minimizeToTray === "boolean") {
        _minimizeToTray.set(saved.minimizeToTray);
      }
      if (typeof saved.singleWindowMode === "boolean") {
        _singleWindowMode.set(saved.singleWindowMode);
      }
      if (
        saved.defaultOpenLocation === "home" ||
        saved.defaultOpenLocation === "desktop" ||
        saved.defaultOpenLocation === "downloads" ||
        saved.defaultOpenLocation === "documents" ||
        saved.defaultOpenLocation === "user"
      ) {
        _defaultOpenLocation.set(saved.defaultOpenLocation);
      }
      if (typeof saved.restoreTabsOnStartup === "boolean") {
        _restoreTabsOnStartup.set(saved.restoreTabsOnStartup);
      }
      if (typeof saved.autoDownloadUpdates === "boolean") {
        _autoDownloadUpdates.set(saved.autoDownloadUpdates);
      }
      if (typeof saved.fileTagsEnabled === "boolean") {
        _fileTagsEnabled.set(saved.fileTagsEnabled);
      }
      if (typeof saved.autoCalculateFolderSizes === "boolean") {
        _autoCalculateFolderSizes.set(saved.autoCalculateFolderSizes);
      }
      if (typeof saved.previewSpaceQuickLook === "boolean") {
        _previewSpaceQuickLook.set(saved.previewSpaceQuickLook);
      }
      if (typeof saved.previewMediaAutoPlay === "boolean") {
        _previewMediaAutoPlay.set(saved.previewMediaAutoPlay);
      }
      if (typeof saved.previewMediaMuted === "boolean") {
        _previewMediaMuted.set(saved.previewMediaMuted);
      }
      if (typeof saved.previewMediaLoop === "boolean") {
        _previewMediaLoop.set(saved.previewMediaLoop);
      }
      if (typeof saved.previewCodeWrap === "boolean") {
        _previewCodeWrap.set(saved.previewCodeWrap);
      }
      if (saved.previewMarkdownMode === "rendered" || saved.previewMarkdownMode === "source") {
        _previewMarkdownMode.set(saved.previewMarkdownMode);
      }
      if (
        saved.previewTextMaxKb === 256 ||
        saved.previewTextMaxKb === 512 ||
        saved.previewTextMaxKb === 1024 ||
        saved.previewTextMaxKb === 2048
      ) {
        _previewTextMaxKb.set(saved.previewTextMaxKb);
      }
      if (typeof saved.previewDetailsPane3d === "boolean") {
        _previewDetailsPane3d.set(saved.previewDetailsPane3d);
      }
      if (typeof saved.previewDetailsPaneText === "boolean") {
        _previewDetailsPaneText.set(saved.previewDetailsPaneText);
      }
      if (typeof saved.diskTreeEnabled === "boolean") {
        _diskTreeEnabled.set(saved.diskTreeEnabled);
      }
      if (saved.diskTreeMetric === "size" || saved.diskTreeMetric === "files") {
        _diskTreeMetric.set(saved.diskTreeMetric);
      } else if (saved.diskTreeMetric === "age") {
        _diskTreeMetric.set("size");
        _diskTreeSort.set("oldest");
      }
      if (
        saved.diskTreeSort === "metric" ||
        saved.diskTreeSort === "oldest" ||
        saved.diskTreeSort === "newest"
      ) {
        _diskTreeSort.set(saved.diskTreeSort);
      }
      if (typeof saved.diskTreeShowHidden === "boolean") {
        _diskTreeShowHidden.set(saved.diskTreeShowHidden);
      }
      if (typeof saved.diskTreeApparentSize === "boolean") {
        _diskTreeApparentSize.set(saved.diskTreeApparentSize);
      }
      if (typeof saved.diskTreeDepth === "number" && saved.diskTreeDepth >= 1 && saved.diskTreeDepth <= 3) {
        _diskTreeDepth.set(Math.round(saved.diskTreeDepth));
      }
      if (
        saved.diskTreeWorkerPreset === "miser" ||
        saved.diskTreeWorkerPreset === "balanced" ||
        saved.diskTreeWorkerPreset === "aggressive" ||
        saved.diskTreeWorkerPreset === "max"
      ) {
        _diskTreeWorkerPreset.set(saved.diskTreeWorkerPreset);
      }
      if (typeof saved.gitStatusEnabled === "boolean") {
        _gitStatusEnabled.set(saved.gitStatusEnabled);
      }
      if (typeof saved.gitLiveWatchEnabled === "boolean") {
        _gitLiveWatchEnabled.set(saved.gitLiveWatchEnabled);
      }
      if (typeof saved.gitExecutablePath === "string") {
        _gitExecutablePath.set(saved.gitExecutablePath.trim());
      }
      if (typeof saved.gitShowCleanBadge === "boolean") {
        _gitShowCleanBadge.set(saved.gitShowCleanBadge);
      }
      if (typeof saved.gitShowIgnoredBadge === "boolean") {
        _gitShowIgnoredBadge.set(saved.gitShowIgnoredBadge);
      }
      if (typeof saved.gitShowStatusBarBranch === "boolean") {
        _gitShowStatusBarBranch.set(saved.gitShowStatusBarBranch);
      }
      if (typeof saved.gitScanChildRepos === "boolean") {
        _gitScanChildRepos.set(saved.gitScanChildRepos);
      }
      if (typeof saved.gitLocalDrivesOnly === "boolean") {
        _gitLocalDrivesOnly.set(saved.gitLocalDrivesOnly);
      }
      if (typeof saved.gitTimeoutSecs === "number" && Number.isFinite(saved.gitTimeoutSecs)) {
        _gitTimeoutSecs.set(Math.max(1, Math.min(60, Math.round(saved.gitTimeoutSecs))));
      }
      if (typeof saved.gitMaxChildRepos === "number" && Number.isFinite(saved.gitMaxChildRepos)) {
        _gitMaxChildRepos.set(Math.max(8, Math.min(256, Math.round(saved.gitMaxChildRepos))));
      }
      if (typeof saved.gitMaxConcurrency === "number" && Number.isFinite(saved.gitMaxConcurrency)) {
        _gitMaxConcurrency.set(Math.max(1, Math.min(4, Math.round(saved.gitMaxConcurrency))));
      }
      if (Array.isArray(saved.pinnedShellVerbs)) {
        const cleanVerbs = saved.pinnedShellVerbs
          .filter(
            (v): v is PinnedShellVerb =>
              typeof v?.key === "string" &&
              v.key.length > 0 &&
              typeof v?.label === "string" &&
              v.label.length > 0,
          )
          .map((v) => ({
            key: v.key,
            label: v.label,
            iconUri: typeof v.iconUri === "string" && v.iconUri.length > 0 ? v.iconUri : undefined,
            shortcut: typeof v.shortcut === "string" && v.shortcut.length > 0 ? v.shortcut : undefined,
            hasSubmenu: typeof v.hasSubmenu === "boolean" ? v.hasSubmenu : undefined,
            absentContexts: Array.isArray(v.absentContexts)
              ? v.absentContexts.filter(
                  (c): c is ShellMenuContextKind =>
                    c === "file" || c === "dir" || c === "background",
                )
              : undefined,
          }));
        _pinnedShellVerbs.set(cleanVerbs);
      }
      if (saved.detailsColumns && typeof saved.detailsColumns === "object") {
        const next: DetailsColumnWidths = { ...DEFAULT_DETAILS_COLUMN_WIDTHS };
        for (const col of ["name", "modified", "kind", "size"] as const) {
          const val = saved.detailsColumns[col];
          if (typeof val === "number" && Number.isFinite(val)) {
            next[col] = clampColumnWidth(col, val);
          }
        }
        _detailsColumnWidths.set(next);
      }
    });
    applyAppearance(_themePref(), _accentColor(), _fontFamilyPref());
    if (isLanguagePreference(saved.language)) {
      applyLanguagePreference(saved.language);
    }
  })
  .catch((err) => {
    logWarn("prefs", "Failed to hydrate preferences", err);
  });

void Storage.getItem(FOLDER_LAYOUTS_KEY)
  .then((raw) => {
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, FolderLayoutPref>;
    if (!parsed || typeof parsed !== "object") return;
    const clean: Record<string, FolderLayoutPref> = {};
    for (const [rawKey, pref] of Object.entries(parsed)) {
      const key = folderLayoutKey(rawKey);
      if (!key || !pref || typeof pref !== "object") continue;
      const entry: FolderLayoutPref = {};
      if (isPerFolderViewMode(pref.viewMode)) entry.viewMode = pref.viewMode;
      if (isValidGridSize(pref.gridSize)) entry.gridSize = pref.gridSize;
      if (isValidSortKey(pref.sortKey)) entry.sortKey = pref.sortKey;
      if (isValidSortDir(pref.sortDir)) entry.sortDir = pref.sortDir;
      if (isValidGroupBy(pref.groupBy) && pref.groupBy !== defaultGroupByForKey(key)) {
        entry.groupBy = pref.groupBy;
      }
      if (hasFolderLayoutOverride(entry)) {
        clean[key] = entry;
      }
    }
    // Preserve any overrides modified before hydration finished.
    _folderLayouts.update((current) => ({ ...clean, ...current }));
  })
  .catch((err) => {
    logWarn("prefs", "Failed to hydrate folder layouts", err);
  });

let _cachedDownloadsKey: string | null = null;
function downloadsLayoutKey(): string {
  if (_cachedDownloadsKey !== null) return _cachedDownloadsKey;
  try {
    const qa = FileSystem.quickAccess().find((item) => item.id === "downloads");
    if (qa?.path) {
      _cachedDownloadsKey = folderLayoutKey(qa.path);
      return _cachedDownloadsKey;
    }
  } catch {
    // Fall back below when quickAccess is unavailable.
  }
  try {
    const home = FileSystem.homeDir();
    _cachedDownloadsKey = home ? folderLayoutKey(`${home}\\Downloads`) : "";
  } catch {
    _cachedDownloadsKey = "";
  }
  return _cachedDownloadsKey;
}

function isDownloadsLayoutKey(key: string): boolean {
  if (!key) return false;
  const dlKey = downloadsLayoutKey();
  return Boolean(dlKey && key === dlKey);
}

function defaultSortKeyForKey(key: string): SortKey {
  return isDownloadsLayoutKey(key) ? "modified" : DEFAULT_SORT_KEY;
}

function defaultSortDirForKey(key: string): SortDir {
  return isDownloadsLayoutKey(key) ? "desc" : DEFAULT_SORT_DIR;
}

function defaultGroupByForKey(key: string): GroupByKey {
  return isDownloadsLayoutKey(key) ? "modified" : DEFAULT_GROUP_BY;
}

/** Resolves the non-columns fallback view (`details`, `list`, or `grid`) for a folder path. */
export function fallbackViewModeForPath(path: string): "details" | "list" | "grid" {
  if (!_rememberFolderView()) {
    const globalMode = _globalViewMode();
    return isPerFolderViewMode(globalMode) ? globalMode : DEFAULT_VIEW_MODE;
  }
  const key = folderLayoutKey(path);
  const saved = key ? _folderLayouts()[key]?.viewMode : undefined;
  return isPerFolderViewMode(saved) ? saved : DEFAULT_VIEW_MODE;
}

export function viewModeForPath(path: string): ViewMode {
  const allowColumns = supportsColumnsViewForPath(path);
  if (!_rememberFolderView()) {
    const mode = _globalViewMode();
    return mode === "columns" && !allowColumns ? DEFAULT_VIEW_MODE : mode;
  }
  if (_globalViewMode() === "columns" && allowColumns) {
    return "columns";
  }
  return fallbackViewModeForPath(path);
}

export function gridSizeForPath(path: string): GridIconSize {
  if (!_rememberFolderView()) {
    return _globalGridSize();
  }
  const key = folderLayoutKey(path);
  return (key ? _folderLayouts()[key]?.gridSize : undefined) ?? DEFAULT_GRID_SIZE;
}

export const rememberFolderView = () => _rememberFolderView();
export const globalViewMode = () => _globalViewMode();
export const globalGridSize = () => _globalGridSize();

export function sortKeyForPath(path: string): SortKey {
  const key = folderLayoutKey(path);
  return (key ? _folderLayouts()[key]?.sortKey : undefined) ?? defaultSortKeyForKey(key);
}

export function sortDirForPath(path: string): SortDir {
  const key = folderLayoutKey(path);
  return (key ? _folderLayouts()[key]?.sortDir : undefined) ?? defaultSortDirForKey(key);
}

export function groupByForPath(path: string): GroupByKey {
  const key = folderLayoutKey(path);
  return (key ? _folderLayouts()[key]?.groupBy : undefined) ?? defaultGroupByForKey(key);
}
export const showHidden = () => _showHidden();
export const showFileExtensions = () => _showFileExtensions();
export const compactView = () => _compactView();
export const iconStyle = () => _iconStyle();
export const sidebarOpen = () => _sidebarOpen();
export const detailsOpen = () => _detailsOpen();
export const sidebarWidth = () => _sidebarWidth();
export const detailsWidth = () => _detailsWidth();
export const themePref = () => _themePref();
export const accentColor = () => _accentColor();
export const languagePref = () => _languagePref();
export const fontFamilyPref = () => _fontFamilyPref();
export const fontSizePref = () => _fontSizePref();
export const systemFonts = () => _systemFonts();
export const systemFontsLoading = () => _systemFontsLoading();
export const systemFontsLoaded = () => _systemFontsLoaded();
export const windowBackdrop = () => _windowBackdrop();
export const quickGridItems = () => _quickGridItems();
export const customFavorites = () => _customFavorites();
export const quickAccessSyncStatus = () => _quickAccessSyncStatus();
export const quickAccessSyncing = () => _quickAccessSyncing();
export const quickSearchEnabled = () => _quickSearchEnabled();
export const globalHotkeyEnabled = () => _globalHotkeyEnabled();
export const globalHotkeyCombo = () => _globalHotkeyCombo();
export const floatingLauncher = () => _floatingLauncher();
export const minimizeToTray = () => _minimizeToTray();
export const singleWindowMode = () => _singleWindowMode();
export const defaultOpenLocation = () => _defaultOpenLocation();
export const restoreTabsOnStartup = () => _restoreTabsOnStartup();
export const launchAtLogin = () => _launchAtLogin();
export const launchAtLoginBusy = () => _launchAtLoginBusy();

/** Refreshes the OS "launch at login" state without resetting the cached toggle or racing a write. */
export async function refreshLaunchAtLogin(): Promise<boolean> {
  if (!desktopAvailable) {
    _launchAtLogin.set(false);
    return false;
  }
  if (_launchAtLoginBusy()) {
    return _launchAtLogin() ?? false;
  }
  if (_launchAtLoginRefreshPromise) {
    return _launchAtLoginRefreshPromise;
  }
  const gen = ++_launchAtLoginGen;
  const pending = Application.launchAtLogin()
    .then((enabled) => {
      if (gen === _launchAtLoginGen && !_launchAtLoginBusy()) {
        _launchAtLogin.set(enabled);
      }
      return enabled;
    })
    .catch(() => {
      if (gen === _launchAtLoginGen && _launchAtLogin() === null) {
        _launchAtLogin.set(false);
      }
      return _launchAtLogin() ?? false;
    })
    .finally(() => {
      if (_launchAtLoginRefreshPromise === pending) {
        _launchAtLoginRefreshPromise = null;
      }
    });
  _launchAtLoginRefreshPromise = pending;
  return pending;
}

/** Updates the OS "launch at login" setting and keeps the cached store signal in sync. */
export async function setLaunchAtLogin(next: boolean): Promise<void> {
  if (!desktopAvailable || _launchAtLoginBusy()) return;
  _launchAtLoginBusy.set(true);
  _launchAtLoginRefreshPromise = null;
  const gen = ++_launchAtLoginGen;
  try {
    await Application.setLaunchAtLogin(next);
    if (gen === _launchAtLoginGen) {
      _launchAtLogin.set(next);
    }
  } finally {
    _launchAtLoginBusy.set(false);
  }
}

if (desktopAvailable) {
  void refreshLaunchAtLogin();
}
export const autoDownloadUpdates = () => _autoDownloadUpdates();
export const fileTagsEnabled = () => _fileTagsEnabled();
export const autoCalculateFolderSizes = () => _autoCalculateFolderSizes();
export const previewSpaceQuickLook = () => _previewSpaceQuickLook();
export const previewMediaAutoPlay = () => _previewMediaAutoPlay();
export const previewMediaMuted = () => _previewMediaMuted();
export const previewMediaLoop = () => _previewMediaLoop();
export const previewCodeWrap = () => _previewCodeWrap();
export const previewMarkdownMode = () => _previewMarkdownMode();
export const previewTextMaxKb = () => _previewTextMaxKb();
export const previewDetailsPane3d = () => _previewDetailsPane3d();
export const previewDetailsPaneText = () => _previewDetailsPaneText();
export const diskTreeEnabled = () => _diskTreeEnabled();
export const diskTreeMetric = () => _diskTreeMetric();
export const diskTreeSort = () => _diskTreeSort();
export const diskTreeShowHidden = () => _diskTreeShowHidden();
export const diskTreeApparentSize = () => _diskTreeApparentSize();
export const diskTreeDepth = () => _diskTreeDepth();
export const diskTreeWorkerPreset = () => _diskTreeWorkerPreset();

/**
 * Re-queries Windows Known Folders (`FileSystem.quickAccess()`) at runtime and updates any
 * relocated system folder paths in the Sidebar quick grid and Favorites without requiring restart.
 */
export function refreshKnownFolderShortcuts(): boolean {
  try {
    const latest = FileSystem.quickAccess();
    _cachedDownloadsKey = null;
    const reconciled = reconcileKnownFolderShortcuts(
      _quickGridItems(),
      _customFavorites(),
      latest,
      {
        quickGridCustomized: true,
        knownFoldersMigrated: true,
      },
    );
    if (!reconciled.changed) return false;
    batch(() => {
      _quickGridItems.set(reconciled.grid);
      _customFavorites.set(reconciled.favorites);
    });
    persistPrefs();
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the latest target path when clicking a Sidebar/Home shortcut. For Windows known user
 * folders (`desktop`, `downloads`, `documents`, `pictures`, `music`, `videos`), refreshes live
 * from the OS first so relocating or restoring defaults takes effect immediately without restart.
 */
export function resolveShortcutNavigationPath(item: FavoriteFolder): string {
  if (!item.id || !KNOWN_USER_FOLDER_IDS.has(item.id)) {
    return item.path;
  }
  refreshKnownFolderShortcuts();
  const match =
    _quickGridItems().find((f) => f.id === item.id) ??
    _customFavorites().find((f) => f.id === item.id);
  return match?.path || item.path;
}

/** Moves or reorders a shortcut within or between the top Icon Grid and the Favorites list. */
export function moveSidebarShortcut(
  sourceZone: ShortcutZone,
  sourcePath: string,
  targetZone: ShortcutZone,
  targetIndex: number,
) {
  const key = normalizeFavPath(sourcePath);
  const srcList = sourceZone === "grid" ? [..._quickGridItems()] : [..._customFavorites()];
  const srcIdx = srcList.findIndex((item) => normalizeFavPath(item.path) === key);
  if (srcIdx === -1) return;

  const [moved] = srcList.splice(srcIdx, 1);

  if (sourceZone === targetZone) {
    const clamped = Math.max(0, Math.min(targetIndex, srcList.length));
    if (clamped === srcIdx) return;
    srcList.splice(clamped, 0, moved);
    if (sourceZone === "grid") {
      _quickGridItems.set(srcList);
      _quickGridCustomized.set(true);
    } else {
      _customFavorites.set(srcList);
    }
  } else {
    const dstList = targetZone === "grid" ? [..._quickGridItems()] : [..._customFavorites()];
    const existingIdx = dstList.findIndex((item) => normalizeFavPath(item.path) === key);
    if (existingIdx !== -1) dstList.splice(existingIdx, 1);
    const clamped = Math.max(0, Math.min(targetIndex, dstList.length));
    dstList.splice(clamped, 0, moved);
    batch(() => {
      _quickGridCustomized.set(true);
      if (sourceZone === "grid") {
        _quickGridItems.set(srcList);
        _customFavorites.set(dstList);
      } else {
        _customFavorites.set(srcList);
        _quickGridItems.set(dstList);
      }
    });
  }
  persistPrefs();
}

export function isFavorite(path: string): boolean {
  const key = normalizeFavPath(path);
  return _customFavorites().some((f) => normalizeFavPath(f.path) === key);
}

export function toggleFavorite(path: string, label?: string): boolean {
  const key = normalizeFavPath(path);
  const exists = _customFavorites().some((f) => normalizeFavPath(f.path) === key);
  if (exists) {
    _customFavorites.update((list) => list.filter((f) => normalizeFavPath(f.path) !== key));
  } else {
    const title = label?.trim() || folderTitleFromPath(path);
    _customFavorites.update((list) => [...list, { path, label: title }]);
  }
  persistPrefs();
  return !exists;
}

export function removeFavorite(path: string) {
  const key = normalizeFavPath(path);
  _customFavorites.update((list) => list.filter((f) => normalizeFavPath(f.path) !== key));
  persistPrefs();
}

export function setRememberFolderView(enabled: boolean, syncFromPath?: string) {
  if (_rememberFolderView() === enabled) return;
  const syncKey = syncFromPath ? folderLayoutKey(syncFromPath) : "";
  batch(() => {
    if (!enabled) {
      if (_globalViewMode() !== "columns" && syncKey) {
        _globalViewMode.set(fallbackViewModeForPath(syncFromPath!));
        _globalGridSize.set(_folderLayouts()[syncKey]?.gridSize ?? DEFAULT_GRID_SIZE);
      }
      _rememberFolderView.set(false);
    } else {
      const curMode = _globalViewMode();
      const curSize = _globalGridSize();
      _rememberFolderView.set(true);
      if (syncKey && curMode !== "columns") {
        updateFolderLayoutEntry(syncFromPath!, (prev) => ({
          ...prev,
          viewMode: curMode,
          ...(curMode === "grid" ? { gridSize: curSize } : {}),
        }));
      }
    }
  });
  persistPrefs();
}

export function toggleRememberFolderView(syncFromPath?: string) {
  setRememberFolderView(!_rememberFolderView(), syncFromPath);
}

export function setFolderViewMode(path: string, mode: ViewMode) {
  if (mode === "columns") {
    if (!supportsColumnsViewForPath(path)) return;
    if (_globalViewMode() !== "columns") {
      _globalViewMode.set("columns");
      persistPrefs();
    }
    return;
  }
  if (!_rememberFolderView()) {
    if (_globalViewMode() !== mode) {
      _globalViewMode.set(mode);
      persistPrefs();
    }
    return;
  }
  if (_globalViewMode() === "columns") {
    _globalViewMode.set("details");
    persistPrefs();
  }
  if (!folderLayoutKey(path)) return;
  updateFolderLayoutEntry(path, (prev) => ({ ...prev, viewMode: mode }));
}

export function setFolderGridSize(path: string, size: GridIconSize) {
  if (!_rememberFolderView()) {
    const changed = _globalViewMode() !== "grid" || _globalGridSize() !== size;
    batch(() => {
      _globalViewMode.set("grid");
      _globalGridSize.set(size);
    });
    if (changed) persistPrefs();
    return;
  }
  if (_globalViewMode() === "columns") {
    _globalViewMode.set("details");
    persistPrefs();
  }
  if (!folderLayoutKey(path)) return;
  updateFolderLayoutEntry(path, (prev) => ({ ...prev, viewMode: "grid", gridSize: size }));
}

export function setFolderSort(path: string, key: SortKey) {
  if (!folderLayoutKey(path)) return;
  const curKey = sortKeyForPath(path);
  const curDir = sortDirForPath(path);
  const initialDir: SortDir = key === "modified" || key === "size" ? "desc" : "asc";
  const nextDir: SortDir = curKey === key ? (curDir === "asc" ? "desc" : "asc") : initialDir;
  updateFolderLayoutEntry(path, (prev) => ({ ...prev, sortKey: key, sortDir: nextDir }));
}

export function setFolderSortDirection(path: string, dir: SortDir) {
  if (!folderLayoutKey(path)) return;
  const curKey = sortKeyForPath(path);
  updateFolderLayoutEntry(path, (prev) => ({ ...prev, sortKey: curKey, sortDir: dir }));
}

export function setFolderGroupBy(path: string, groupBy: GroupByKey) {
  const key = folderLayoutKey(path);
  if (!key) return;
  const defaultGroup = defaultGroupByForKey(key);
  updateFolderLayoutEntry(path, (prev) => {
    const next: FolderLayoutPref = { ...prev };
    if (groupBy === defaultGroup) {
      delete next.groupBy;
    } else {
      next.groupBy = groupBy;
    }
    return next;
  });
}

export function toggleShowHidden() {
  _showHidden.update((v) => !v);
  persistPrefs();
}

export function setShowFileExtensions(enabled: boolean) {
  _showFileExtensions.set(enabled);
  persistPrefs();
}

export function toggleShowFileExtensions() {
  _showFileExtensions.update((v) => !v);
  persistPrefs();
}

export function setCompactView(enabled: boolean) {
  _compactView.set(enabled);
  persistPrefs();
}

export function toggleCompactView() {
  _compactView.update((v) => !v);
  persistPrefs();
}

export function setIconStyle(style: IconStyle) {
  _iconStyle.set(style);
  persistPrefs();
}

export function setThemePreference(pref: ThemePreference) {
  if (_themePref() === pref) return;
  batch(() => {
    _themePref.set(pref);
    applyAppearance(pref, _accentColor());
  });
  persistPrefs();
}

export function setAccentColor(accent: AccentColor) {
  if (_accentColor() === accent) return;
  batch(() => {
    _accentColor.set(accent);
    applyAppearance(_themePref(), accent);
  });
  persistPrefs();
}

export function setLanguagePreference(pref: LanguagePreference) {
  if (_languagePref() === pref) return;
  batch(() => {
    _languagePref.set(pref);
    applyLanguagePreference(pref);
  });
  persistPrefs();
}

export function setFontFamilyPreference(pref: FontFamilyPreference) {
  const normalized = pref.trim() || "bundled";
  if (_fontFamilyPref() === normalized) return;
  batch(() => {
    _fontFamilyPref.set(normalized);
    applyAppearance(_themePref(), _accentColor(), normalized);
  });
  persistPrefs();
}

export function setFontSizePreference(size: number) {
  const clamped = clampFontSize(size);
  if (_fontSizePref() === clamped) return;
  batch(() => {
    _fontSizePref.set(clamped);
    applyUiFontSize(clamped);
  });
  persistPrefs();
}

export function resetTypographyPreferences() {
  batch(() => {
    _fontFamilyPref.set("bundled");
    _fontSizePref.set(DEFAULT_FONT_SIZE);
    applyUiFontSize(DEFAULT_FONT_SIZE);
    applyAppearance(_themePref(), _accentColor(), "bundled");
  });
  persistPrefs();
}

export async function loadSystemFonts(force = false): Promise<string[]> {
  if (!force && (_systemFontsLoaded() || _systemFontsLoading())) {
    return _systemFonts();
  }
  _systemFontsLoading.set(true);
  try {
    const list = await OsShell.systemFonts();
    batch(() => {
      _systemFonts.set(list);
      _systemFontsLoaded.set(true);
    });
    return list;
  } catch {
    return _systemFonts();
  } finally {
    _systemFontsLoading.set(false);
  }
}

export function setWindowBackdrop(backdrop: WindowBackdropPreference) {
  _windowBackdrop.set(backdrop);
  persistPrefs();
}

export function toggleSidebar() {
  _sidebarOpen.update((v) => !v);
  persistPrefs();
}

export function toggleDetailsPane() {
  _detailsOpen.update((v) => !v);
}

export function setSidebarWidth(w: number) {
  _sidebarWidth.set(w);
  persistPrefs();
}

export function setDetailsWidth(w: number) {
  _detailsWidth.set(w);
  persistPrefs();
}

export function setQuickSearchEnabled(enabled: boolean) {
  _quickSearchEnabled.set(enabled);
  persistPrefs();
}

export function setGlobalHotkeyEnabled(enabled: boolean) {
  _globalHotkeyEnabled.set(enabled);
  persistPrefs();
}

export function setGlobalHotkeyCombo(combo: GlobalHotkeyCombo) {
  _globalHotkeyCombo.set(combo);
  persistPrefs();
}

export function setFloatingLauncher(enabled: boolean) {
  _floatingLauncher.set(enabled);
  persistPrefs();
}

export function setMinimizeToTray(enabled: boolean) {
  _minimizeToTray.set(enabled);
  persistPrefs();
}

export function setSingleWindowMode(enabled: boolean) {
  _singleWindowMode.set(enabled);
  persistPrefs();
}

export function setDefaultOpenLocation(location: DefaultOpenLocation) {
  _defaultOpenLocation.set(location);
  persistPrefs();
}

export function setRestoreTabsOnStartup(enabled: boolean) {
  _restoreTabsOnStartup.set(enabled);
  persistPrefs();
}

export function setAutoDownloadUpdates(enabled: boolean) {
  _autoDownloadUpdates.set(enabled);
  persistPrefs();
}

export function setFileTagsEnabled(enabled: boolean) {
  _fileTagsEnabled.set(enabled);
  persistPrefs();
}

export function setAutoCalculateFolderSizes(enabled: boolean) {
  _autoCalculateFolderSizes.set(enabled);
  persistPrefs();
}

export function toggleAutoCalculateFolderSizes() {
  setAutoCalculateFolderSizes(!_autoCalculateFolderSizes());
}

export function setDiskTreeEnabled(enabled: boolean) {
  _diskTreeEnabled.set(enabled);
  persistPrefs();
}

export function setDiskTreeMetric(metric: DiskTreeMetric) {
  _diskTreeMetric.set(metric);
  persistPrefs();
}

export function setDiskTreeSort(sort: DiskTreeSort) {
  _diskTreeSort.set(sort);
  persistPrefs();
}

export function setDiskTreeShowHidden(showHidden: boolean) {
  _diskTreeShowHidden.set(showHidden);
  persistPrefs();
}

export function setDiskTreeApparentSize(apparentSize: boolean) {
  _diskTreeApparentSize.set(apparentSize);
  persistPrefs();
}

export function setDiskTreeDepth(depth: number) {
  _diskTreeDepth.set(Math.max(1, Math.min(3, Math.round(depth))));
  persistPrefs();
}

export function setDiskTreeWorkerPreset(preset: DiskTreeWorkerPreset) {
  _diskTreeWorkerPreset.set(preset);
  persistPrefs();
}

export const gitStatusEnabled = () => _gitStatusEnabled();
export const gitLiveWatchEnabled = () => _gitLiveWatchEnabled();
export const gitExecutablePath = () => _gitExecutablePath();
export const gitShowCleanBadge = () => _gitShowCleanBadge();
export const gitShowIgnoredBadge = () => _gitShowIgnoredBadge();
export const gitShowStatusBarBranch = () => _gitShowStatusBarBranch();
export const gitScanChildRepos = () => _gitScanChildRepos();
export const gitLocalDrivesOnly = () => _gitLocalDrivesOnly();
export const gitTimeoutSecs = () => _gitTimeoutSecs();
export const gitMaxChildRepos = () => _gitMaxChildRepos();
export const gitMaxConcurrency = () => _gitMaxConcurrency();

export function setGitStatusEnabled(enabled: boolean) {
  _gitStatusEnabled.set(enabled);
  persistPrefs();
}

export function setGitLiveWatchEnabled(enabled: boolean) {
  _gitLiveWatchEnabled.set(enabled);
  persistPrefs();
}

export function setGitExecutablePathPref(path: string) {
  _gitExecutablePath.set(path.trim());
  persistPrefs();
}

export function setGitShowCleanBadge(show: boolean) {
  _gitShowCleanBadge.set(show);
  persistPrefs();
}

export function setGitShowIgnoredBadge(show: boolean) {
  _gitShowIgnoredBadge.set(show);
  persistPrefs();
}

export function setGitShowStatusBarBranch(show: boolean) {
  _gitShowStatusBarBranch.set(show);
  persistPrefs();
}

export function setGitScanChildRepos(enabled: boolean) {
  _gitScanChildRepos.set(enabled);
  persistPrefs();
}

export function setGitLocalDrivesOnly(enabled: boolean) {
  _gitLocalDrivesOnly.set(enabled);
  persistPrefs();
}

export function setGitTimeoutSecs(secs: number) {
  _gitTimeoutSecs.set(Math.max(1, Math.min(60, Math.round(secs))));
  persistPrefs();
}

export function setGitMaxChildRepos(limit: number) {
  _gitMaxChildRepos.set(Math.max(8, Math.min(256, Math.round(limit))));
  persistPrefs();
}

export function setGitMaxConcurrency(workers: number) {
  _gitMaxConcurrency.set(Math.max(1, Math.min(4, Math.round(workers))));
  persistPrefs();
}

export const pinnedShellVerbs = () => _pinnedShellVerbs();

export function isShellVerbPinned(key: string): boolean {
  if (!key) return false;
  return _pinnedShellVerbs().some((v) => v.key === key);
}

export function togglePinnedShellVerb(
  key: string,
  label: string,
  meta?: {
    iconUri?: string | null;
    shortcut?: string | null;
    hasSubmenu?: boolean;
    context?: ShellMenuContextKind;
  },
) {
  if (!key) return;
  _pinnedShellVerbs.update((list) => {
    if (list.some((v) => v.key === key)) {
      return list.filter((v) => v.key !== key);
    }
    return [
      ...list,
      {
        key,
        label,
        iconUri: meta?.iconUri || undefined,
        shortcut: meta?.shortcut || undefined,
        hasSubmenu: meta?.hasSubmenu || undefined,
      },
    ];
  });
  persistPrefs();
}

/** Updates cached icon/submenu/shortcut/presence metadata for pinned verbs so Frame-0 matches live items with zero jump. */
export function syncPinnedShellVerbMetadata(
  liveItems: {
    key: string;
    label: string;
    iconUri?: string | null;
    shortcut?: string | null;
    hasSubmenu: boolean;
  }[],
  context: ShellMenuContextKind,
) {
  const current = _pinnedShellVerbs();
  if (current.length === 0) return;
  const byKey = new Map(liveItems.map((it) => [it.key, it]));
  let changed = false;
  const next = current.map((v) => {
    const hit = byKey.get(v.key);
    const prevAbsent = v.absentContexts ?? [];
    if (!hit) {
      if (liveItems.length > 0 && !prevAbsent.includes(context)) {
        changed = true;
        return { ...v, absentContexts: [...prevAbsent, context] };
      }
      return v;
    }
    const nextIcon = hit.iconUri || v.iconUri;
    const nextShortcut = hit.shortcut || undefined;
    const nextSub = hit.hasSubmenu || undefined;
    const filteredAbsent = prevAbsent.filter((c) => c !== context);
    const nextAbsent = filteredAbsent.length > 0 ? filteredAbsent : undefined;
    if (
      v.label !== hit.label ||
      v.iconUri !== nextIcon ||
      v.shortcut !== nextShortcut ||
      v.hasSubmenu !== nextSub ||
      prevAbsent.length !== filteredAbsent.length
    ) {
      changed = true;
      return {
        key: v.key,
        label: hit.label,
        iconUri: nextIcon,
        shortcut: nextShortcut,
        hasSubmenu: nextSub,
        absentContexts: nextAbsent,
      };
    }
    return v;
  });
  if (changed) {
    _pinnedShellVerbs.set(next);
    persistPrefs();
  }
}

/** Moves a pinned shell item up or down in the custom display order and persists it. */
export function movePinnedShellVerb(
  key: string,
  direction: "up" | "down",
  visibleKeys?: string[],
) {
  if (!key) return;
  let moved = false;
  _pinnedShellVerbs.update((list) => {
    const idx = list.findIndex((v) => v.key === key);
    if (idx === -1) return list;

    let targetIdx = -1;
    if (visibleKeys && visibleKeys.length > 1) {
      const visIdx = visibleKeys.indexOf(key);
      if (visIdx === -1) return list;
      const neighborVisIdx = direction === "up" ? visIdx - 1 : visIdx + 1;
      if (neighborVisIdx < 0 || neighborVisIdx >= visibleKeys.length) return list;
      const neighborKey = visibleKeys[neighborVisIdx];
      targetIdx = list.findIndex((v) => v.key === neighborKey);
    } else {
      targetIdx = direction === "up" ? idx - 1 : idx + 1;
    }

    if (targetIdx < 0 || targetIdx >= list.length || targetIdx === idx) return list;
    const next = list.slice();
    const [item] = next.splice(idx, 1);
    next.splice(targetIdx, 0, item);
    moved = true;
    return next;
  });
  if (moved) {
    persistPrefs();
  }
}

export function clearPinnedShellVerbs() {
  if (_pinnedShellVerbs().length === 0) return;
  _pinnedShellVerbs.set([]);
  persistPrefs();
}

/** Moves a pinned shell item directly to `toIndex` (used by drag-to-reorder in Settings). */
export function reorderPinnedShellVerb(key: string, toIndex: number, persist = true) {
  if (!key) return;
  let changed = false;
  _pinnedShellVerbs.update((list) => {
    const fromIdx = list.findIndex((v) => v.key === key);
    if (fromIdx === -1) return list;
    const clamped = Math.max(0, Math.min(list.length - 1, Math.round(toIndex)));
    if (clamped === fromIdx) return list;
    const next = list.slice();
    const [item] = next.splice(fromIdx, 1);
    next.splice(clamped, 0, item);
    changed = true;
    return next;
  });
  if (persist) {
    persistPrefs();
  }
  return changed;
}

export const detailsColumnWidths = () => _detailsColumnWidths();

export function setDetailsColumnWidth(col: DetailsColumnKey, width: number, persist = true) {
  const clamped = clampColumnWidth(col, width);
  _detailsColumnWidths.update((prev) =>
    prev[col] === clamped ? prev : { ...prev, [col]: clamped },
  );
  if (persist) {
    persistPrefs();
  }
}

export function resetDetailsColumnWidth(col: DetailsColumnKey) {
  setDetailsColumnWidth(col, DEFAULT_DETAILS_COLUMN_WIDTHS[col], true);
}

export function setPreviewSpaceQuickLook(enabled: boolean) {
  if (_previewSpaceQuickLook() === enabled) return;
  _previewSpaceQuickLook.set(enabled);
  persistPrefs();
}

export function setPreviewMediaAutoPlay(enabled: boolean) {
  if (_previewMediaAutoPlay() === enabled) return;
  _previewMediaAutoPlay.set(enabled);
  persistPrefs();
}

export function setPreviewMediaMuted(enabled: boolean) {
  if (_previewMediaMuted() === enabled) return;
  _previewMediaMuted.set(enabled);
  persistPrefs();
}

export function setPreviewMediaLoop(enabled: boolean) {
  if (_previewMediaLoop() === enabled) return;
  _previewMediaLoop.set(enabled);
  persistPrefs();
}

export function setPreviewCodeWrap(enabled: boolean) {
  if (_previewCodeWrap() === enabled) return;
  _previewCodeWrap.set(enabled);
  persistPrefs();
}

export function setPreviewMarkdownMode(mode: PreviewMarkdownMode) {
  if (_previewMarkdownMode() === mode) return;
  _previewMarkdownMode.set(mode);
  persistPrefs();
}

export function setPreviewTextMaxKb(limitKb: PreviewTextLimitKb) {
  if (_previewTextMaxKb() === limitKb) return;
  _previewTextMaxKb.set(limitKb);
  persistPrefs();
}

export function setPreviewDetailsPane3d(enabled: boolean) {
  if (_previewDetailsPane3d() === enabled) return;
  _previewDetailsPane3d.set(enabled);
  persistPrefs();
}

export function setPreviewDetailsPaneText(enabled: boolean) {
  if (_previewDetailsPaneText() === enabled) return;
  _previewDetailsPaneText.set(enabled);
  persistPrefs();
}
