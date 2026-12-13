// Stateless helpers, types, and global shared signals for Explorer tabs.
import { signal } from "nsh";
import {
  FileSystem,
  type DirListing,
  type FileEntry,
  type PathSegment,
  type QuickAccessItem,
} from "explorer-fs";
import {
  OsShell,
  type CloudDriveItem,
  type DriveInfo,
  type WslDistroItem,
} from "os-shell";
import { localizedTagLabel, t } from "../i18n";
import { folderTitleFromPath, groupEntries, sortEntries } from "../format";
import {
  ARCHIVE_VIEW_PREFIX,
  archiveViewPath,
  buildArchiveBreadcrumbs,
  is3mfPath,
  isArchiveView,
  isBrowsableArchivePath,
  parentArchiveViewPath,
  parseArchiveViewPath,
} from "../archivePath";
import { getArchivePassword } from "./archivePasswords";
import { folderSizeFor, folderSizesVersion } from "./folderSizes";
import {
  defaultOpenLocation,
  groupByForPath,
  sortDirForPath,
  sortKeyForPath,
  type DefaultOpenLocation,
} from "./prefs";
import {
  clearTagsOnPaths,
  isTagView,
  tagColorFromPath,
  tagDef,
  taggedPathsForColor,
} from "./tags";

export type PaneId = "left" | "right";
export type KeyboardZone = "files" | "sidebar-grid" | "sidebar-favorites" | "sidebar-tree";

/** Virtual path representing the Home overview page. */
export const HOME_VIEW_PATH = "home://";
/** Virtual path representing the full-page Settings tab. */
export const SETTINGS_VIEW_PATH = "settings://";
/** Virtual path representing the in-app Recycle Bin / Trash view. */
export const TRASH_VIEW_PATH = "trash://";
/** Virtual path representing the top-level Linux (WSL) distributions overview. */
export const LINUX_VIEW_PATH = "linux://";
/** Virtual path prefix representing a DiskTree space analyzer tab. */
export const DISK_TREE_PREFIX = "disktree://";
export const diskTreeViewPath = (rootPath: string) => `${DISK_TREE_PREFIX}${rootPath}`;
export const isDiskTreeView = (path: string) => path.startsWith(DISK_TREE_PREFIX);
export const diskTreeTargetFromPath = (path: string): string | null =>
  isDiskTreeView(path) ? path.slice(DISK_TREE_PREFIX.length) : null;

export const isHomeView = (path: string) => path === HOME_VIEW_PATH;
export const isSettingsView = (path: string) => path === SETTINGS_VIEW_PATH;
export const isTrashView = (path: string) => path === TRASH_VIEW_PATH;
export const isLinuxView = (path: string) => path === LINUX_VIEW_PATH;
export const isVirtualView = (path: string) =>
  isHomeView(path) || isSettingsView(path) || isTrashView(path) || isDiskTreeView(path);
export const isNonDirectoryPath = (path: string) =>
  isVirtualView(path) || isTagView(path) || isArchiveView(path) || isLinuxView(path);

/** Normalizes a filesystem path for case-insensitive, slash-tolerant comparison on Windows. */
export function normalizePathKey(path: string): string {
  return path.trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

/** Returns true when two paths refer to the same item regardless of slash style or Windows casing. */
export function pathsEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return normalizePathKey(a) === normalizePathKey(b);
}

export {
  ARCHIVE_VIEW_PREFIX,
  archiveViewPath,
  is3mfPath,
  isArchiveView,
  isBrowsableArchivePath,
  parentArchiveViewPath,
  parseArchiveViewPath,
};

export type DiskTreeViewMode = "analyzer" | "duplicates" | "health";

export interface DiskTreeTabSession {
  scanId: number;
  rootPath: string;
  includeHidden: boolean;
  apparentSize: boolean;
  focusedPath: string;
  listTab: "items" | "largest";
  filterQuery: string;
  selectedCategory: string | null;
  viewMode?: DiskTreeViewMode;
  dedupeJobId?: number | null;
  dedupeScopePath?: string | null;
  dedupeMinSizeBytes?: number;
}

export type PaneSearchScope = "folder" | "global";

export interface GlobalSearchMeta {
  loading: boolean;
  query: string;
  elapsedMs: number;
  totalIndexed: number;
  hitCount: number;
}

export interface PaneState {
  path: string;
  history: string[];
  historyIndex: number;
  selectedPaths: string[];
  selectionAnchor: string | null;
  selectionFocus: string | null;
  searchQuery: string;
  searchScope: PaneSearchScope;
}

export interface ExplorerTab {
  id: string;
  pinned: boolean;
  dualPane: boolean;
  activePane: PaneId;
  left: PaneState;
  right: PaneState;
}

export interface SavedTabSnapshot {
  pinned: boolean;
  dualPane: boolean;
  activePane: PaneId;
  leftPath: string;
  rightPath: string;
}

export interface SavedTabSession {
  activeIndex: number;
  tabs: SavedTabSnapshot[];
}

export interface ClosedTabEntry extends SavedTabSnapshot {
  index: number;
}

export const TAB_SESSION_KEY = "explorer.session.v1";
export const MAX_CLOSED_TABS = 20;

let nextTabNumber = 1;

export function nextTabId(): string {
  return `tab-${nextTabNumber++}`;
}

export function makePane(initialPath: string, selectPath?: string): PaneState {
  return {
    path: initialPath,
    history: [initialPath],
    historyIndex: 0,
    selectedPaths: selectPath ? [selectPath] : [],
    selectionAnchor: selectPath ?? null,
    selectionFocus: selectPath ?? null,
    searchQuery: "",
    searchScope: "folder",
  };
}

export function makeTab(initialPath: string, selectPath?: string): ExplorerTab {
  return {
    id: nextTabId(),
    pinned: false,
    dualPane: false,
    activePane: "left",
    left: makePane(initialPath, selectPath),
    right: makePane(FileSystem.homeDir()),
  };
}

export function snapshotTab(tab: ExplorerTab): SavedTabSnapshot {
  return {
    pinned: tab.pinned,
    dualPane: tab.dualPane,
    activePane: tab.activePane,
    leftPath: tab.left.path,
    rightPath: tab.right.path,
  };
}

export function isTransientPath(path: string): boolean {
  return isSettingsView(path) || isDiskTreeView(path) || isArchiveView(path);
}

export function wslDistroForPath(path: string): WslDistroItem | null {
  const norm = normalizePathKey(path);
  if (!norm) return null;
  for (const distro of _wslDistros()) {
    const root = normalizePathKey(distro.path);
    if (norm === root || norm.startsWith(`${root}\\`)) {
      return distro;
    }
  }
  return null;
}

export function isWslDistroRoot(path: string): boolean {
  const norm = normalizePathKey(path);
  if (!norm) return false;
  return _wslDistros().some((d) => normalizePathKey(d.path) === norm);
}

export function pathSegmentsForPath(cur: string): PathSegment[] {
  const archive = parseArchiveViewPath(cur);
  if (archive) {
    const parent = FileSystem.parentDir(archive.archivePath);
    const hostSegs = parent ? FileSystem.pathSegments(parent) : [];
    return buildArchiveBreadcrumbs(archive.archivePath, archive.innerPath, hostSegs);
  }
  if (isNonDirectoryPath(cur)) return [];
  const segs = FileSystem.pathSegments(cur);
  const distro = wslDistroForPath(cur);
  if (distro) {
    const rootKey = normalizePathKey(distro.path);
    const rootIdx = segs.findIndex((s) => normalizePathKey(s.path) === rootKey);
    const tail = rootIdx >= 0 ? segs.slice(rootIdx + 1) : [];
    return [
      { label: t("sidebar.wsl"), path: LINUX_VIEW_PATH },
      { label: distro.name, path: distro.path },
      ...tail,
    ];
  }
  return segs;
}

export async function loadPaneListing(path: string, hidden: boolean): Promise<DirListing> {
  if (isLinuxView(path)) {
    const entries: FileEntry[] = wslDistros().map((d) => ({
      name: d.name,
      path: d.path,
      isDir: true,
      isHidden: false,
      size: 0,
      modifiedMs: 0,
      extension: "",
      kind: "folder",
    }));
    return { path, entries };
  }
  const archive = parseArchiveViewPath(path);
  if (archive) {
    return FileSystem.listArchiveDir(
      archive.archivePath,
      archive.innerPath,
      getArchivePassword(archive.archivePath),
    );
  }
  const tagColor = tagColorFromPath(path);
  if (tagColor) {
    const requested = taggedPathsForColor(tagColor);
    const entries = await FileSystem.statEntries(requested);
    if (requested.length > entries.length) {
      const existingKeys = new Set(entries.map((e) => normalizePathKey(e.path)));
      const mountedDrives = new Set(
        drives()
          .map((d) => normalizePathKey(d.path))
          .filter((k) => /^[a-z]:$/.test(k)),
      );
      const missing = requested.filter((raw) => {
        const key = normalizePathKey(raw);
        if (existingKeys.has(key)) return false;
        // Preserve tags on offline UNC/network/WSL paths or unmounted removable drives.
        if (key.startsWith("\\\\")) return false;
        const driveMatch = /^([a-z]:)(?:\\|$)/.exec(key);
        if (driveMatch && mountedDrives.size > 0 && !mountedDrives.has(driveMatch[1])) {
          return false;
        }
        return true;
      });
      if (missing.length > 0) {
        clearTagsOnPaths(missing);
      }
    }
    return { path, entries };
  }
  return FileSystem.listDir(path, hidden);
}

export function orderPaneEntries(
  path: string,
  list: FileEntry[],
  searchQuery: string,
): FileEntry[] {
  const q = searchQuery.trim().toLowerCase();
  const filtered = q ? list.filter((e) => e.name.toLowerCase().includes(q)) : list;
  const key = sortKeyForPath(path);
  const dir = sortDirForPath(path);
  const group = groupByForPath(path);
  const needsFolderSizes = key === "size" || group === "size";
  let sizeLookup: ((entry: FileEntry) => number | null) | undefined;
  if (needsFolderSizes) {
    void folderSizesVersion();
    sizeLookup = (e) => folderSizeFor(e.path, e.modifiedMs)?.bytes ?? null;
  }
  const sorted = sortEntries(filtered, key, dir, sizeLookup);
  if (group === "none") return sorted;
  return groupEntries(sorted, group, sizeLookup).flatMap((g) => g.items);
}

/** True when a path can live inside a Dual Pane split (excludes full-page virtual views). */
export function isSplitEligiblePath(path: string): boolean {
  return !isSettingsView(path) && !isTrashView(path) && !isDiskTreeView(path);
}

/** True when a tab can be dragged/merged into another tab as a Dual Pane side. */
export function canTabMergeIntoDualPane(tab: ExplorerTab): boolean {
  return !tab.dualPane && isSplitEligiblePath(tab.left.path);
}

/** True when a tab can accept another tab merged into it as a Dual Pane side. */
export function canTabAcceptSplit(tab: ExplorerTab): boolean {
  const curPath = tab.dualPane ? tab[tab.activePane].path : tab.left.path;
  return isSplitEligiblePath(curPath);
}

export function resolveDefaultOpenPath(
  loc: DefaultOpenLocation = defaultOpenLocation(),
): string {
  if (loc === "home") return HOME_VIEW_PATH;
  if (loc === "user") return FileSystem.homeDir();
  const match = FileSystem.quickAccess().find((item) => item.id === loc);
  return match?.path || HOME_VIEW_PATH;
}

function paneTitle(path: string): string {
  if (isSettingsView(path)) return t("common.settings");
  if (isTrashView(path)) return t("common.recycleBin");
  if (isLinuxView(path)) return t("sidebar.wsl");
  const dtTarget = diskTreeTargetFromPath(path);
  if (dtTarget !== null) return t("tabs.diskTreePrefix", { name: folderTitleFromPath(dtTarget) });
  const archive = parseArchiveViewPath(path);
  if (archive) {
    return archive.innerPath
      ? folderTitleFromPath(archive.innerPath)
      : folderTitleFromPath(archive.archivePath);
  }
  const tagColor = tagColorFromPath(path);
  if (tagColor) return t("tags.tagTitle", { label: localizedTagLabel(tagDef(tagColor).id) });
  return isHomeView(path) ? t("common.home") : folderTitleFromPath(path);
}

export function tabTitle(tab: ExplorerTab): string {
  if (tab.dualPane) {
    const leftTitle = paneTitle(tab.left.path);
    const rightTitle = paneTitle(tab.right.path);
    return leftTitle === rightTitle ? leftTitle : `${leftTitle} | ${rightTitle}`;
  }
  return paneTitle(tab.left.path);
}

// Global OS-level signals shared across all open Explorer windows.
const _quickAccess = signal<QuickAccessItem[]>(FileSystem.quickAccess());
let _drivesCache: DriveInfo[] | null = null;
const _drives = signal<DriveInfo[] | null>(null);
let _cloudDrivesCache: CloudDriveItem[] = [];
const _cloudDrives = signal<CloudDriveItem[]>([]);
let _wslDistrosCache: WslDistroItem[] = [];
const _wslDistros = signal<WslDistroItem[]>([]);
const _wslVersion = signal(0);
const _trashVersion = signal(0);
let _drivesRefreshInFlight: Promise<DriveInfo[]> | null = null;
let _drivesRefreshQueued = false;
let _lastDrivesRefreshAt = 0;
let _cloudWslRefreshInFlight: Promise<void> | null = null;
let _lastCloudWslRefreshAt = 0;

function cloudDrivesEqual(a: CloudDriveItem[], b: CloudDriveItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].path !== b[i].path || a[i].label !== b[i].label || a[i].provider !== b[i].provider) {
      return false;
    }
  }
  return true;
}

function wslDistrosEqual(a: WslDistroItem[], b: WslDistroItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].name !== b[i].name ||
      a[i].path !== b[i].path ||
      a[i].version !== b[i].version ||
      a[i].isDefault !== b[i].isDefault
    ) {
      return false;
    }
  }
  return true;
}

function drivesEqual(a: DriveInfo[] | null, b: DriveInfo[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].path !== b[i].path ||
      a[i].label !== b[i].label ||
      a[i].totalBytes !== b[i].totalBytes ||
      a[i].freeBytes !== b[i].freeBytes
    ) {
      return false;
    }
  }
  return true;
}

export const quickAccessItems = () => _quickAccess();
export const trashVersion = () => _trashVersion();

export function refreshGlobalCloudAndWsl(minIntervalMs = 0): Promise<void> {
  if (_cloudWslRefreshInFlight) return _cloudWslRefreshInFlight;
  if (minIntervalMs > 0 && _lastCloudWslRefreshAt > 0 && Date.now() - _lastCloudWslRefreshAt < minIntervalMs) {
    return Promise.resolve();
  }
  const p = Promise.all([
    OsShell.cloudDrivesAsync().catch(() => _cloudDrivesCache),
    OsShell.wslDistrosAsync().catch(() => _wslDistrosCache),
  ])
    .then(([clouds, distros]) => {
      _lastCloudWslRefreshAt = Date.now();
      if (!cloudDrivesEqual(_cloudDrivesCache, clouds)) {
        _cloudDrivesCache = clouds;
        _cloudDrives.set(clouds);
      }
      if (!wslDistrosEqual(_wslDistrosCache, distros)) {
        _wslDistrosCache = distros;
        _wslDistros.set(distros);
        _wslVersion.update((n) => n + 1);
      }
    })
    .finally(() => {
      if (_cloudWslRefreshInFlight === p) {
        _cloudWslRefreshInFlight = null;
      }
    });
  _cloudWslRefreshInFlight = p;
  return p;
}

export function refreshGlobalDrives(minIntervalMs = 0): Promise<DriveInfo[]> {
  void refreshGlobalCloudAndWsl(minIntervalMs);
  if (_drivesRefreshInFlight) {
    if (minIntervalMs === 0) {
      _drivesRefreshQueued = true;
    }
    return _drivesRefreshInFlight;
  }
  if (minIntervalMs > 0 && _drivesCache && Date.now() - _lastDrivesRefreshAt < minIntervalMs) {
    return Promise.resolve(_drivesCache);
  }
  const p = OsShell.drivesAsync()
    .then((list) => {
      _lastDrivesRefreshAt = Date.now();
      if (!drivesEqual(_drivesCache, list) || _drives() === null) {
        _drivesCache = list;
        _drives.set(list);
      }
      return list;
    })
    .catch(() => _drivesCache ?? [])
    .finally(() => {
      if (_drivesRefreshInFlight === p) {
        _drivesRefreshInFlight = null;
        if (_drivesRefreshQueued) {
          _drivesRefreshQueued = false;
          void refreshGlobalDrives(0);
        }
      }
    });
  _drivesRefreshInFlight = p;
  return p;
}

// Kick off non-blocking drive enumeration immediately on startup.
void refreshGlobalDrives();

export function drives(): DriveInfo[] {
  const cur = _drives();
  if (cur !== null) return cur;
  if (_drivesCache !== null) return _drivesCache;
  const syncList = OsShell.drives();
  _drivesCache = syncList;
  return syncList;
}

export const cloudDrives = (): CloudDriveItem[] => _cloudDrives();
export const wslDistros = (): WslDistroItem[] => _wslDistros();
export const wslVersion = (): number => _wslVersion();

export function bumpTrashVersion() {
  _trashVersion.update((n) => n + 1);
}
