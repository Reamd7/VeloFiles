// Per-window Explorer tabs, dual-pane state, directory listings, selection, and navigation store.
import { batch, computed, LayoutAnimation, reduceMotion, resource, signal, Storage } from "nsh";
import { FileSystem, type FileEntry, type PathSegment } from "explorer-fs";
import { archivePasswordsVersion } from "./archivePasswords";
import { invalidateFolderSizesForDir } from "./folderSizes";
import { invalidateGitStatusForDir } from "./gitStatus";
import {
  diskTreeEnabled,
  fallbackViewModeForPath,
  gridSizeForPath,
  groupByForPath,
  quickSearchEnabled,
  restoreTabsOnStartup,
  setFolderGridSize,
  setFolderGroupBy,
  setFolderSort,
  setFolderSortDirection,
  setFolderViewMode,
  showHidden,
  sortDirForPath,
  sortKeyForPath,
  viewModeForPath,
  type GridIconSize,
  type GroupByKey,
  type ViewMode,
} from "./prefs";
import type { SortDir, SortKey } from "../format";
import { isTagView, tagsVersion } from "./tags";
import {
  createDiskTreeSessionRegistry,
  executeGlobalSearchQuery,
  type GlobalSearchResultPayload,
} from "./tabsDiskTree";
import {
  bumpTrashVersion,
  canTabAcceptSplit,
  canTabMergeIntoDualPane,
  diskTreeTargetFromPath,
  diskTreeViewPath,
  HOME_VIEW_PATH,
  isArchiveView,
  isDiskTreeView,
  isLinuxView,
  isNonDirectoryPath,
  isSettingsView,
  isVirtualView,
  isWslDistroRoot,
  LINUX_VIEW_PATH,
  loadPaneListing,
  makePane,
  makeTab,
  MAX_CLOSED_TABS,
  nextTabId,
  normalizePathKey,
  pathsEqual,
  orderPaneEntries,
  parentArchiveViewPath,
  parseArchiveViewPath,
  pathSegmentsForPath,
  refreshGlobalDrives,
  resolveDefaultOpenPath,
  SETTINGS_VIEW_PATH,
  snapshotTab,
  TAB_SESSION_KEY,
  TRASH_VIEW_PATH,
  wslVersion,
  type ClosedTabEntry,
  type ExplorerTab,
  type GlobalSearchMeta,
  type KeyboardZone,
  type PaneId,
  type PaneSearchScope,
  type PaneState,
} from "./tabsHelpers";
import { buildSavedSessionPayload, loadValidatedSavedTabs } from "./tabsSession";

export interface CreateTabsStoreOptions {
  windowId: string;
  initialPath?: string;
  selectPath?: string;
  initialTab?: ExplorerTab;
  isPrimary?: boolean;
  skipSessionRestore?: boolean;
}

export function createTabsStore(options: CreateTabsStoreOptions) {
  const windowId = options.windowId;
  const isPrimary = Boolean(options.isPrimary);

  const {
    pruneDiskTreeSessions,
    getDiskTreeSession,
    setDiskTreeSession,
    updateDiskTreeSession,
    releaseDiskTreeSession,
    clearOwnDiskTreeSessions,
  } = createDiskTreeSessionRegistry();

  const _leftGridColumnCount = signal(6);
  const _rightGridColumnCount = signal(6);
  const _leftListRowCount = signal(20);
  const _rightListRowCount = signal(20);

  const initialDir =
    options.initialTab?.left.path ??
    options.initialPath ??
    (isPrimary ? FileSystem.currentDir() : resolveDefaultOpenPath());
  const firstTab = options.initialTab
    ? { ...options.initialTab, id: nextTabId() }
    : makeTab(initialDir, options.selectPath);

  const _tabs = signal<ExplorerTab[]>([firstTab]);
  const _activeTabId = signal<string>(firstTab.id);
  const _closedTabs = signal<ClosedTabEntry[]>([]);

  let userMutatedTabs = Boolean(
    options.initialPath || options.initialTab || options.skipSessionRestore,
  );
  let sessionPersistTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  function writeTabSessionNow() {
    if (!isPrimary) return;
    if (!restoreTabsOnStartup()) {
      void Storage.removeItem(TAB_SESSION_KEY).catch(() => {});
      return;
    }
    const payload = buildSavedSessionPayload(_tabs(), _activeTabId());
    if (!payload) return;
    void Storage.setItem(TAB_SESSION_KEY, JSON.stringify(payload)).catch(() => {});
  }

  function schedulePersistTabSession() {
    userMutatedTabs = true;
    if (!isPrimary || disposed) return;
    if (sessionPersistTimer !== null) {
      clearTimeout(sessionPersistTimer);
      sessionPersistTimer = null;
    }
    if (!restoreTabsOnStartup()) {
      void Storage.removeItem(TAB_SESSION_KEY).catch(() => {});
      return;
    }
    sessionPersistTimer = setTimeout(() => {
      sessionPersistTimer = null;
      if (!disposed) writeTabSessionNow();
    }, 150);
  }

  function stopTabSessionTimer() {
    if (sessionPersistTimer !== null) {
      clearTimeout(sessionPersistTimer);
      sessionPersistTimer = null;
    }
  }

  function flushTabSession() {
    stopTabSessionTimer();
    if (!isPrimary) return;
    if (userMutatedTabs || !restoreTabsOnStartup()) {
      writeTabSessionNow();
    }
  }

  async function hydrateTabSession(): Promise<void> {
    if (!isPrimary || options.initialPath || options.initialTab || options.skipSessionRestore) return;
    const restored = await loadValidatedSavedTabs(() => !disposed && !userMutatedTabs);
    if (!restored) return;
    batch(() => {
      _tabs.set(restored.tabs);
      _activeTabId.set(restored.tabs[restored.activeIndex].id);
      _editingPath.set(false);
    });
  }

  void hydrateTabSession();

  const _selectionScrollSeq = signal(options.selectPath ? 1 : 0);
  const _focusPaneSeq = signal(0);
  const _keyboardZone = signal<KeyboardZone>("files");
  const _recentPaths = signal<string[]>(isNonDirectoryPath(initialDir) ? [] : [initialDir]);
  const _editingPath = signal(false);
  const _leftRefreshTick = signal(0);
  const _rightRefreshTick = signal(0);

  const tabs = () => _tabs();
  const activeTabId = () => _activeTabId();
  const activeTab = computed<ExplorerTab>(() => {
    const id = _activeTabId();
    const list = _tabs();
    return list.find((t) => t.id === id) ?? list[0];
  });

  const canReopenClosedTab = () => _closedTabs().length > 0;
  const closedTabCount = () => _closedTabs().length;
  const dualPaneEnabled = () => activeTab().dualPane;
  const activePane = (): PaneId => (activeTab().dualPane ? activeTab().activePane : "left");
  const paneState = (pane: PaneId): PaneState => activeTab()[pane];
  const currentPaneState = (): PaneState => activeTab()[activePane()];

  const paneGridColumnCount = (pane: PaneId) =>
    pane === "left" ? _leftGridColumnCount() : _rightGridColumnCount();
  const gridColumnCount = () => paneGridColumnCount(activePane());
  function setPaneGridColumnCount(pane: PaneId, cols: number) {
    const clamped = Math.max(2, Math.min(14, Math.floor(cols)));
    if (pane === "left") _leftGridColumnCount.set(clamped);
    else _rightGridColumnCount.set(clamped);
  }
  function setGridColumnCount(cols: number) {
    setPaneGridColumnCount(activePane(), cols);
  }

  const paneListRowCount = (pane: PaneId) =>
    pane === "left" ? _leftListRowCount() : _rightListRowCount();
  const listRowCount = () => paneListRowCount(activePane());
  function setPaneListRowCount(pane: PaneId, rows: number) {
    const clamped = Math.max(1, Math.min(200, Math.floor(rows)));
    if (pane === "left") _leftListRowCount.set(clamped);
    else _rightListRowCount.set(clamped);
  }

  const currentPath = () => currentPaneState().path;
  const searchQuery = () => currentPaneState().searchQuery;
  const paneSearchScope = (pane: PaneId): PaneSearchScope =>
    quickSearchEnabled() ? paneState(pane).searchScope : "folder";
  const searchScope = (): PaneSearchScope => paneSearchScope(activePane());
  const paneIsGlobalSearch = (pane: PaneId): boolean =>
    paneSearchScope(pane) === "global" && paneState(pane).searchQuery.trim().length > 0;
  const selectedPaths = () => currentPaneState().selectedPaths;
  const paneCanGoBack = (pane: PaneId) => paneState(pane).historyIndex > 0;
  const paneCanGoForward = (pane: PaneId) =>
    paneState(pane).historyIndex < paneState(pane).history.length - 1;
  const paneCanGoUp = (pane: PaneId) => {
    const cur = paneState(pane).path;
    if (isArchiveView(cur)) return true;
    if (isWslDistroRoot(cur)) return true;
    return !isNonDirectoryPath(cur) && FileSystem.parentDir(cur) !== null;
  };
  const canGoBack = () => paneCanGoBack(activePane());
  const canGoForward = () => paneCanGoForward(activePane());
  const canGoUp = () => paneCanGoUp(activePane());
  const settingsOpen = () => isSettingsView(currentPath());

  const recentPaths = () => _recentPaths();
  const editingPath = () => _editingPath();
  const panePathSegments = (pane: PaneId): PathSegment[] =>
    pathSegmentsForPath(paneState(pane).path);
  const pathSegments = computed<PathSegment[]>(() => pathSegmentsForPath(currentPath()));

  const _leftListingKey = computed<string | undefined>(() => {
    const path = activeTab().left.path;
    if (isVirtualView(path)) return undefined;
    const hidden = showHidden() ? 1 : 0;
    const tick = _leftRefreshTick();
    const tagVer = isTagView(path) ? tagsVersion() : 0;
    const pwVer = isArchiveView(path) ? archivePasswordsVersion() : 0;
    const wslVer = isLinuxView(path) ? wslVersion() : 0;
    return `${path}\0${hidden}\0${tick}\0${tagVer}\0${pwVer}\0${wslVer}`;
  });

  const _leftListing = resource(
    () => _leftListingKey(),
    async (key) => {
      const [path, hiddenFlag] = key.split("\0");
      return loadPaneListing(path, hiddenFlag === "1");
    },
  );

  const _rightListingKey = computed<string | undefined>(() => {
    const tab = activeTab();
    if (!tab.dualPane) return undefined;
    const path = tab.right.path;
    if (isVirtualView(path)) return undefined;
    const hidden = showHidden() ? 1 : 0;
    const tick = _rightRefreshTick();
    const tagVer = isTagView(path) ? tagsVersion() : 0;
    const pwVer = isArchiveView(path) ? archivePasswordsVersion() : 0;
    const wslVer = isLinuxView(path) ? wslVersion() : 0;
    return `${path}\0${hidden}\0${tick}\0${tagVer}\0${pwVer}\0${wslVer}`;
  });

  const _rightListing = resource(
    () => _rightListingKey(),
    async (key) => {
      const [path, hiddenFlag] = key.split("\0");
      return loadPaneListing(path, hiddenFlag === "1");
    },
  );

  const _leftGlobalRetryTick = signal(0);
  const _rightGlobalRetryTick = signal(0);
  let leftGlobalRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let rightGlobalRetryTimer: ReturnType<typeof setTimeout> | null = null;

  async function runPaneGlobalSearch(
    pane: PaneId,
    rawQuery: string,
    dirHint: string,
  ): Promise<GlobalSearchResultPayload> {
    return executeGlobalSearchQuery({
      rawQuery,
      dirHint,
      isDisposed: () => disposed,
      onScheduleRetry: () => {
        if (pane === "left") {
          if (leftGlobalRetryTimer) clearTimeout(leftGlobalRetryTimer);
          leftGlobalRetryTimer = setTimeout(() => {
            leftGlobalRetryTimer = null;
            if (!disposed) _leftGlobalRetryTick.update((n) => n + 1);
          }, 450);
        } else {
          if (rightGlobalRetryTimer) clearTimeout(rightGlobalRetryTimer);
          rightGlobalRetryTimer = setTimeout(() => {
            rightGlobalRetryTimer = null;
            if (!disposed) _rightGlobalRetryTick.update((n) => n + 1);
          }, 450);
        }
      },
    });
  }

  const _leftGlobalSearchKey = computed<string | undefined>(() => {
    const left = activeTab().left;
    const q = left.searchQuery.trim();
    if (!quickSearchEnabled() || left.searchScope !== "global" || !q) return undefined;
    return `${q}\0${left.path}\0${_leftRefreshTick()}\0${_leftGlobalRetryTick()}`;
  });

  const _leftGlobalSearch = resource(
    () => _leftGlobalSearchKey(),
    async (key) => {
      const [query, dir] = key.split("\0");
      return runPaneGlobalSearch("left", query, dir);
    },
  );

  const _rightGlobalSearchKey = computed<string | undefined>(() => {
    const tab = activeTab();
    const right = tab.right;
    const q = right.searchQuery.trim();
    if (!tab.dualPane || !quickSearchEnabled() || right.searchScope !== "global" || !q) {
      return undefined;
    }
    return `${q}\0${right.path}\0${_rightRefreshTick()}\0${_rightGlobalRetryTick()}`;
  });

  const _rightGlobalSearch = resource(
    () => _rightGlobalSearchKey(),
    async (key) => {
      const [query, dir] = key.split("\0");
      return runPaneGlobalSearch("right", query, dir);
    },
  );

  function paneGlobalSearchMeta(pane: PaneId): GlobalSearchMeta {
    const res = pane === "left" ? _leftGlobalSearch : _rightGlobalSearch;
    const val = res();
    return {
      loading: res.state() === "pending",
      query: paneState(pane).searchQuery.trim(),
      elapsedMs: val?.elapsedMs ?? 0,
      totalIndexed: val?.totalIndexed ?? 0,
      hitCount: val?.entries.length ?? 0,
    };
  }

  function paneListingState(pane: PaneId) {
    if (paneIsGlobalSearch(pane)) {
      return pane === "left" ? _leftGlobalSearch.state() : _rightGlobalSearch.state();
    }
    return pane === "left" ? _leftListing.state() : _rightListing.state();
  }

  function paneListingLoading(pane: PaneId): boolean {
    const st = paneListingState(pane);
    return st === "pending" || st === "refreshing";
  }

  function paneListingPath(pane: PaneId): string | null {
    const listing = pane === "left" ? _leftListing() : _rightListing();
    return listing?.path ?? null;
  }

  function paneListingError(pane: PaneId): string | null {
    const err = pane === "left" ? _leftListing.error() : _rightListing.error();
    if (!err) return null;
    return err instanceof Error ? err.message : String(err);
  }

  const _leftRawEntries = computed<FileEntry[]>(() => _leftListing()?.entries ?? []);
  const _rightRawEntries = computed<FileEntry[]>(() => _rightListing()?.entries ?? []);

  const paneViewMode = (pane: PaneId): ViewMode => {
    if (paneIsGlobalSearch(pane)) return "details";
    const path = paneState(pane).path;
    const mode = viewModeForPath(path);
    if (mode === "columns" && dualPaneEnabled()) {
      return fallbackViewModeForPath(path);
    }
    return mode;
  };
  const paneGridSize = (pane: PaneId): GridIconSize => gridSizeForPath(paneState(pane).path);
  const paneSortKey = (pane: PaneId): SortKey => sortKeyForPath(paneState(pane).path);
  const paneSortDir = (pane: PaneId): SortDir => sortDirForPath(paneState(pane).path);
  const paneGroupBy = (pane: PaneId): GroupByKey => groupByForPath(paneState(pane).path);

  const viewMode = (): ViewMode => paneViewMode(activePane());
  const gridSize = (): GridIconSize => gridSizeForPath(currentPath());
  const sortKey = (): SortKey => sortKeyForPath(currentPath());
  const sortDir = (): SortDir => sortDirForPath(currentPath());
  const groupBy = (): GroupByKey => groupByForPath(currentPath());

  function setViewMode(mode: ViewMode, pane?: PaneId) {
    setFolderViewMode(pane ? paneState(pane).path : currentPath(), mode);
  }
  function setGridSize(size: GridIconSize, pane?: PaneId) {
    setFolderGridSize(pane ? paneState(pane).path : currentPath(), size);
  }
  function setSort(key: SortKey, pane?: PaneId) {
    setFolderSort(pane ? paneState(pane).path : currentPath(), key);
  }
  function setSortDirection(dir: SortDir, pane?: PaneId) {
    setFolderSortDirection(pane ? paneState(pane).path : currentPath(), dir);
  }
  function setGroupBy(key: GroupByKey, pane?: PaneId) {
    setFolderGroupBy(pane ? paneState(pane).path : currentPath(), key);
  }

  const _leftVisibleEntries = computed<FileEntry[]>(() => {
    if (paneIsGlobalSearch("left")) {
      return _leftGlobalSearch()?.entries ?? [];
    }
    const left = activeTab().left;
    return orderPaneEntries(left.path, _leftRawEntries(), left.searchQuery);
  });

  const _rightVisibleEntries = computed<FileEntry[]>(() => {
    if (paneIsGlobalSearch("right")) {
      return _rightGlobalSearch()?.entries ?? [];
    }
    const right = activeTab().right;
    return orderPaneEntries(right.path, _rightRawEntries(), right.searchQuery);
  });

  function paneVisibleEntries(pane: PaneId): FileEntry[] {
    return pane === "left" ? _leftVisibleEntries() : _rightVisibleEntries();
  }

  const listingState = () => paneListingState(activePane());
  const listingError = () => paneListingError(activePane());
  const rawEntries = () => (activePane() === "left" ? _leftRawEntries() : _rightRawEntries());
  const visibleEntries = () => paneVisibleEntries(activePane());

  const selectedEntries = computed<FileEntry[]>(() => {
    const paths = selectedPaths();
    if (paths.length === 0) return [];
    const set = new Set(paths.map((p) => normalizePathKey(p)));
    return visibleEntries().filter((e) => set.has(normalizePathKey(e.path)));
  });

  const primarySelectedEntry = computed<FileEntry | null>(() => {
    const sel = selectedEntries();
    if (sel.length === 0) return null;
    const focus = paneState(activePane()).selectionFocus;
    if (focus) {
      const focused = sel.find((e) => pathsEqual(e.path, focus));
      if (focused) return focused;
    }
    return sel[0];
  });

  const selectionScrollSeq = () => _selectionScrollSeq();
  const focusPaneSeq = () => _focusPaneSeq();
  const keyboardZone = () => _keyboardZone();
  function setKeyboardZone(zone: KeyboardZone) {
    _keyboardZone.set(zone);
  }
  function requestPaneFocus() {
    _keyboardZone.set("files");
    _focusPaneSeq.update((n) => n + 1);
  }

  function updateActiveTab(updater: (tab: ExplorerTab) => ExplorerTab) {
    const cur = activeTab();
    const next = updater(cur);
    if (next === cur) return;
    const id = cur.id;
    _tabs.update((list) => list.map((t) => (t.id === id ? next : t)));
    pruneDiskTreeSessions(_tabs());
  }

  function updatePane(pane: PaneId, updater: (state: PaneState) => PaneState) {
    updateActiveTab((tab) => {
      const prevPane = tab[pane];
      const nextPane = updater(prevPane);
      return nextPane === prevPane ? tab : { ...tab, [pane]: nextPane };
    });
  }

  function bumpRefreshTick(pane?: PaneId, options?: { invalidateFolderSizes?: boolean }) {
    const tab = activeTab();
    const wipeSizes = options?.invalidateFolderSizes === true;
    batch(() => {
      if (pane !== "right") {
        if (!isNonDirectoryPath(tab.left.path)) {
          if (wipeSizes) invalidateFolderSizesForDir(tab.left.path);
          invalidateGitStatusForDir(tab.left.path);
        }
        _leftRefreshTick.update((n) => n + 1);
      }
      if (pane !== "left") {
        if (!isNonDirectoryPath(tab.right.path)) {
          if (wipeSizes) invalidateFolderSizesForDir(tab.right.path);
          invalidateGitStatusForDir(tab.right.path);
        }
        _rightRefreshTick.update((n) => n + 1);
      }
    });
  }

  function setActivePane(pane: PaneId) {
    _keyboardZone.set("files");
    if (!activeTab().dualPane || activeTab().activePane === pane) return;
    batch(() => {
      _editingPath.set(false);
      updateActiveTab((tab) => ({ ...tab, activePane: pane }));
    });
    schedulePersistTabSession();
  }

  function switchActivePane() {
    if (!activeTab().dualPane) return;
    const next: PaneId = activeTab().activePane === "left" ? "right" : "left";
    batch(() => {
      setActivePane(next);
      _focusPaneSeq.update((n) => n + 1);
    });
  }

  function swapDualPanes() {
    if (!activeTab().dualPane) return;
    batch(() => {
      _editingPath.set(false);
      updateActiveTab((tab) => ({
        ...tab,
        left: tab.right,
        right: tab.left,
      }));
    });
    schedulePersistTabSession();
  }

  function syncPaneToOther(sourcePane: PaneId) {
    if (!activeTab().dualPane) return;
    const targetPane: PaneId = sourcePane === "left" ? "right" : "left";
    const srcPath = paneState(sourcePane).path;
    if (!srcPath) return;
    navigate(srcPath, targetPane);
  }

  function mergeTabIntoDualPane(
    sourceTabId: string,
    targetTabId: string,
    side: PaneId = "right",
  ): boolean {
    if (sourceTabId === targetTabId) return false;
    const list = _tabs();
    const sourceTab = list.find((t) => t.id === sourceTabId);
    const targetTab = list.find((t) => t.id === targetTabId);
    if (!sourceTab || !targetTab) return false;
    if (!canTabMergeIntoDualPane(sourceTab) || !canTabAcceptSplit(targetTab)) return false;

    if (!reduceMotion()) {
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    }

    const incomingPane: PaneState = {
      ...sourceTab.left,
      history: [...sourceTab.left.history],
      selectedPaths: [],
      selectionAnchor: null,
      selectionFocus: null,
    };

    batch(() => {
      _editingPath.set(false);
      _tabs.update((curList) =>
        curList
          .filter((t) => t.id !== sourceTabId)
          .map((t) => {
            if (t.id !== targetTabId) return t;
            if (t.dualPane) {
              return { ...t, activePane: side, [side]: incomingPane };
            }
            return side === "left"
              ? { ...t, dualPane: true, activePane: "left", left: incomingPane, right: t.left }
              : { ...t, dualPane: true, activePane: "right", left: t.left, right: incomingPane };
          }),
      );
      _activeTabId.set(targetTabId);
      pruneDiskTreeSessions(_tabs());
      _keyboardZone.set("files");
      _focusPaneSeq.update((n) => n + 1);
    });
    schedulePersistTabSession();
    return true;
  }

  function splitPaneToNewTab(pane: PaneId = "right", targetTabId?: string): boolean {
    const id = targetTabId ?? activeTab().id;
    const list = _tabs();
    const idx = list.findIndex((t) => t.id === id);
    if (idx === -1) return false;
    const tab = list[idx];
    if (!tab.dualPane) return false;

    const detachedPane: PaneState = {
      ...tab[pane],
      history: [...tab[pane].history],
      selectedPaths: [],
      selectionAnchor: null,
      selectionFocus: null,
    };
    const remainingPane: PaneState = tab[pane === "right" ? "left" : "right"];
    const newTab: ExplorerTab = {
      id: nextTabId(),
      pinned: false,
      dualPane: false,
      activePane: "left",
      left: detachedPane,
      right: makePane(FileSystem.homeDir()),
    };

    if (!reduceMotion()) {
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    }

    batch(() => {
      _editingPath.set(false);
      _tabs.update((curList) => {
        const nextList: ExplorerTab[] = [];
        for (const t of curList) {
          if (t.id === id) {
            nextList.push({ ...t, dualPane: false, activePane: "left", left: remainingPane });
            nextList.push(newTab);
          } else {
            nextList.push(t);
          }
        }
        return nextList;
      });
      _activeTabId.set(newTab.id);
      pruneDiskTreeSessions(_tabs());
      _keyboardZone.set("files");
      _focusPaneSeq.update((n) => n + 1);
    });
    schedulePersistTabSession();
    return true;
  }

  function toggleDualPane() {
    if (!reduceMotion()) {
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    }
    updateActiveTab((tab) => {
      const nextDual = !tab.dualPane;
      return {
        ...tab,
        dualPane: nextDual,
        activePane: nextDual ? tab.activePane : "left",
        right: nextDual ? makePane(tab.left.path) : tab.right,
      };
    });
    schedulePersistTabSession();
  }

  function navigate(
    nextPath: string,
    targetPane?: PaneId,
    navOptions?: { keepZone?: boolean },
  ) {
    const target = nextPath.trim();
    if (!target) return;
    const pane = targetPane ?? activePane();
    batch(() => {
      _editingPath.set(false);
      if (!isNonDirectoryPath(target)) {
        _recentPaths.update((list) => [target, ...list.filter((p) => p !== target)].slice(0, 8));
      }
      updateActiveTab((tab) => {
        const p = tab[pane];
        if (p.path === target) {
          const clearingSearch = p.searchQuery.length > 0 || p.searchScope !== "folder";
          if (!clearingSearch && !tab.dualPane) return tab;
          return {
            ...tab,
            activePane: tab.dualPane ? pane : "left",
            [pane]: clearingSearch ? { ...p, searchQuery: "", searchScope: "folder" as const } : p,
          };
        }
        const truncated = p.history.slice(0, p.historyIndex + 1);
        truncated.push(target);
        return {
          ...tab,
          activePane: tab.dualPane ? pane : "left",
          [pane]: {
            ...p,
            path: target,
            history: truncated,
            historyIndex: truncated.length - 1,
            selectedPaths: [],
            selectionAnchor: null,
            selectionFocus: null,
            searchQuery: "",
            searchScope: "folder",
          },
        };
      });
      if (!navOptions?.keepZone) {
        _keyboardZone.set("files");
        if (!isVirtualView(target)) {
          _focusPaneSeq.update((n) => n + 1);
        }
      }
    });
    schedulePersistTabSession();
  }

  function navigateAndSelect(parentDir: string, targetPath: string) {
    const dir = parentDir.trim();
    if (!dir) return;
    const pane = activePane();
    batch(() => {
      _editingPath.set(false);
      if (!isVirtualView(dir)) {
        _recentPaths.update((list) => [dir, ...list.filter((p) => p !== dir)].slice(0, 8));
      }
      updateActiveTab((tab) => {
        const p = tab[pane];
        const sameDir = p.path.toLowerCase() === dir.toLowerCase();
        const history = sameDir ? p.history : [...p.history.slice(0, p.historyIndex + 1), dir];
        return {
          ...tab,
          activePane: tab.dualPane ? pane : "left",
          [pane]: {
            ...p,
            path: dir,
            history,
            historyIndex: sameDir ? p.historyIndex : history.length - 1,
            selectedPaths: [targetPath],
            selectionAnchor: targetPath,
            selectionFocus: targetPath,
            searchQuery: "",
            searchScope: "folder",
          },
        };
      });
      _selectionScrollSeq.update((n) => n + 1);
      if (!isVirtualView(dir)) {
        _focusPaneSeq.update((n) => n + 1);
      }
    });
    schedulePersistTabSession();
  }

  function selectItemsInFolder(folderPath: string, targetPaths: string[]) {
    const clean = targetPaths.map((p) => p.trim()).filter(Boolean);
    if (!folderPath.trim() || clean.length === 0) return false;
    const list = _tabs();
    const cur = activeTab();
    const matchTab =
      (pathsEqual(cur[cur.dualPane ? cur.activePane : "left"].path, folderPath)
        ? cur
        : list.find((t) => pathsEqual(t[t.dualPane ? t.activePane : "left"].path, folderPath))) ??
      null;
    if (!matchTab) return false;
    const targetPane: PaneId = matchTab.dualPane ? matchTab.activePane : "left";
    batch(() => {
      _activeTabId.set(matchTab.id);
      _tabs.update((tabsList) =>
        tabsList.map((tab) =>
          tab.id !== matchTab.id
            ? tab
            : {
                ...tab,
                activePane: tab.dualPane ? targetPane : "left",
                [targetPane]: {
                  ...tab[targetPane],
                  selectedPaths: clean,
                  selectionAnchor: clean[0],
                  selectionFocus: clean[0],
                },
              },
        ),
      );
      _selectionScrollSeq.update((n) => n + 1);
      if (!isVirtualView(folderPath)) {
        _focusPaneSeq.update((n) => n + 1);
      }
    });
    return true;
  }

  function goBack(targetPane?: PaneId) {
    const pane = targetPane ?? activePane();
    if (!paneCanGoBack(pane)) return;
    batch(() => {
      _editingPath.set(false);
      let nextPath = "";
      updateActiveTab((tab) => {
        const p = tab[pane];
        const idx = p.historyIndex - 1;
        nextPath = p.history[idx];
        return {
          ...tab,
          activePane: tab.dualPane ? pane : "left",
          [pane]: {
            ...p,
            path: nextPath,
            historyIndex: idx,
            selectedPaths: [],
            selectionAnchor: null,
            selectionFocus: null,
            searchQuery: "",
            searchScope: "folder",
          },
        };
      });
      _keyboardZone.set("files");
      if (!isVirtualView(nextPath)) {
        _focusPaneSeq.update((n) => n + 1);
      }
    });
    schedulePersistTabSession();
  }

  function goForward(targetPane?: PaneId) {
    const pane = targetPane ?? activePane();
    if (!paneCanGoForward(pane)) return;
    batch(() => {
      _editingPath.set(false);
      let nextPath = "";
      updateActiveTab((tab) => {
        const p = tab[pane];
        const idx = p.historyIndex + 1;
        nextPath = p.history[idx];
        return {
          ...tab,
          activePane: tab.dualPane ? pane : "left",
          [pane]: {
            ...p,
            path: nextPath,
            historyIndex: idx,
            selectedPaths: [],
            selectionAnchor: null,
            selectionFocus: null,
            searchQuery: "",
            searchScope: "folder",
          },
        };
      });
      _keyboardZone.set("files");
      if (!isVirtualView(nextPath)) {
        _focusPaneSeq.update((n) => n + 1);
      }
    });
    schedulePersistTabSession();
  }

  function goUp(targetPane?: PaneId) {
    const pane = targetPane ?? activePane();
    const cur = paneState(pane).path;
    const archive = parseArchiveViewPath(cur);
    if (archive) {
      const target = parentArchiveViewPath(cur, FileSystem.parentDir(archive.archivePath));
      if (target) navigate(target, pane);
      return;
    }
    if (isWslDistroRoot(cur)) {
      navigate(LINUX_VIEW_PATH, pane);
      return;
    }
    const parent = FileSystem.parentDir(cur);
    if (parent) navigate(parent, pane);
  }

  function refresh() {
    batch(() => {
      refreshGlobalDrives();
      bumpRefreshTick(undefined, { invalidateFolderSizes: true });
      bumpTrashVersion();
    });
  }

  function openTrash() {
    navigate(TRASH_VIEW_PATH);
  }

  function openNewTab(path?: string, selectPath?: string) {
    const tab = makeTab(path ?? resolveDefaultOpenPath(), selectPath);
    batch(() => {
      _tabs.update((list) => [...list, tab]);
      _activeTabId.set(tab.id);
      _editingPath.set(false);
      _keyboardZone.set("files");
      if (selectPath) {
        _selectionScrollSeq.update((n) => n + 1);
        if (!isVirtualView(tab.left.path)) {
          _focusPaneSeq.update((n) => n + 1);
        }
      }
    });
    schedulePersistTabSession();
  }

  function openSettings() {
    const existing = _tabs().find((t) =>
      isSettingsView(t.dualPane ? t[t.activePane].path : t.left.path),
    );
    if (existing) {
      selectTab(existing.id);
      return;
    }
    openNewTab(SETTINGS_VIEW_PATH);
  }

  function closeSettings() {
    const cur = activeTab();
    const active = cur.dualPane ? cur[cur.activePane] : cur.left;
    if (!isSettingsView(active.path)) return;
    if (_tabs().length > 1) {
      closeTab(cur.id);
    } else if (canGoBack()) {
      goBack();
    } else {
      navigate(HOME_VIEW_PATH);
    }
  }

  function openDiskTree(targetPath?: string) {
    if (!diskTreeEnabled()) return;
    const candidate = (targetPath ?? currentPath()).trim();
    const root =
      candidate && !isNonDirectoryPath(candidate) ? candidate : FileSystem.currentDir();
    const viewPath = diskTreeViewPath(root);
    const existing = _tabs().find((t) => {
      const active = t.dualPane ? t[t.activePane] : t.left;
      return active.path.toLowerCase() === viewPath.toLowerCase();
    });
    if (existing) {
      selectTab(existing.id);
      return;
    }
    openNewTab(viewPath);
  }

  function closeDiskTree() {
    const cur = activeTab();
    const active = cur.dualPane ? cur[cur.activePane] : cur.left;
    if (!isDiskTreeView(active.path)) return;
    if (_tabs().length > 1) {
      closeTab(cur.id);
    } else if (canGoBack()) {
      goBack();
    } else {
      navigate(HOME_VIEW_PATH);
    }
  }

  function closeOwnDiskTreeTabs() {
    clearOwnDiskTreeSessions();
    const list = _tabs();
    const hasAny = list.some((t) => {
      const active = t.dualPane ? t[t.activePane] : t.left;
      return isDiskTreeView(active.path);
    });
    if (!hasAny) return;
    const remaining = list.filter((t) => {
      const active = t.dualPane ? t[t.activePane] : t.left;
      return !isDiskTreeView(active.path);
    });
    batch(() => {
      if (remaining.length === 0) {
        const first = list[0];
        const resetTab: ExplorerTab = {
          ...first,
          [first.activePane]: makePane(HOME_VIEW_PATH),
        };
        _tabs.set([resetTab]);
        _activeTabId.set(resetTab.id);
      } else {
        _tabs.set(remaining);
        if (!remaining.some((t) => t.id === _activeTabId())) {
          _activeTabId.set(remaining[0].id);
        }
      }
    });
    schedulePersistTabSession();
  }

  function closeTab(id: string) {
    const list = _tabs();
    if (list.length <= 1) return;
    const idx = list.findIndex((t) => t.id === id);
    if (idx === -1) return;
    const closed = list[idx];
    const nextList = list.filter((t) => t.id !== id);
    batch(() => {
      if (closed.dualPane || !isSettingsView(closed.left.path)) {
        _closedTabs.update((stack) =>
          [...stack, { ...snapshotTab(closed), index: idx }].slice(-MAX_CLOSED_TABS),
        );
      }
      _tabs.set(nextList);
      if (_activeTabId() === id) {
        const fallback = nextList[Math.min(idx, nextList.length - 1)];
        _activeTabId.set(fallback.id);
      }
    });
    pruneDiskTreeSessions(nextList);
    schedulePersistTabSession();
  }

  function closeTabsByPredicate(
    shouldClose: (tab: ExplorerTab, idx: number) => boolean,
    preferredActiveId?: string,
  ) {
    const list = _tabs();
    const closedEntries: ClosedTabEntry[] = [];
    const remaining: ExplorerTab[] = [];
    for (let i = 0; i < list.length; i++) {
      const tab = list[i];
      if (shouldClose(tab, i)) {
        if (tab.dualPane || !isSettingsView(tab.left.path)) {
          closedEntries.push({ ...snapshotTab(tab), index: i });
        }
      } else {
        remaining.push(tab);
      }
    }
    if (closedEntries.length === 0 && remaining.length === list.length) return;
    const nextList = remaining.length > 0 ? remaining : [makeTab(resolveDefaultOpenPath())];
    const curActive = _activeTabId();
    const nextActiveId = nextList.some((t) => t.id === curActive)
      ? curActive
      : preferredActiveId && nextList.some((t) => t.id === preferredActiveId)
        ? preferredActiveId
        : nextList[0].id;
    batch(() => {
      if (closedEntries.length > 0) {
        _closedTabs.update((stack) => [...stack, ...closedEntries].slice(-MAX_CLOSED_TABS));
      }
      _tabs.set(nextList);
      _activeTabId.set(nextActiveId);
      _editingPath.set(false);
    });
    pruneDiskTreeSessions(nextList);
    schedulePersistTabSession();
  }

  function closeOtherTabs(id: string) {
    if (!_tabs().some((t) => t.id === id)) return;
    closeTabsByPredicate((t) => t.id !== id && !t.pinned, id);
  }

  function closeTabsToRight(id: string) {
    const idx = _tabs().findIndex((t) => t.id === id);
    if (idx === -1) return;
    closeTabsByPredicate((t, i) => i > idx && !t.pinned, id);
  }

  function closeTabsToLeft(id: string) {
    const idx = _tabs().findIndex((t) => t.id === id);
    if (idx <= 0) return;
    closeTabsByPredicate((t, i) => i < idx && !t.pinned, id);
  }

  function closeAllTabs() {
    closeTabsByPredicate((t) => !t.pinned);
  }

  /** Removes `id` from this window and returns a detached copy for another/new window. */
  function detachTab(
    id: string,
    options?: { allowLast?: boolean; preservePinned?: boolean },
  ): ExplorerTab | null {
    const list = _tabs();
    if (!options?.allowLast && list.length <= 1) return null;
    const idx = list.findIndex((t) => t.id === id);
    if (idx === -1) return null;
    const target = list[idx];
    const nextList = list.filter((t) => t.id !== id);
    if (nextList.length > 0) {
      batch(() => {
        _tabs.set(nextList);
        if (_activeTabId() === id) {
          const fallback = nextList[Math.min(idx, nextList.length - 1)];
          _activeTabId.set(fallback.id);
        }
      });
      pruneDiskTreeSessions(nextList);
      schedulePersistTabSession();
    }
    return {
      ...target,
      id: nextTabId(),
      pinned: options?.preservePinned ? target.pinned : false,
      left: {
        ...target.left,
        history: [...target.left.history],
        selectedPaths: [],
        selectionAnchor: null,
        selectionFocus: null,
      },
      right: {
        ...target.right,
        history: [...target.right.history],
        selectedPaths: [],
        selectionAnchor: null,
        selectionFocus: null,
      },
    };
  }

  /** Adopts a detached tab from another Explorer window into this window and activates it. */
  function adoptTab(tab: ExplorerTab, insertIndex?: number): string {
    const adopted: ExplorerTab = {
      ...tab,
      id: nextTabId(),
      left: {
        ...tab.left,
        history: [...tab.left.history],
        selectedPaths: [],
        selectionAnchor: null,
        selectionFocus: null,
      },
      right: {
        ...tab.right,
        history: [...tab.right.history],
        selectedPaths: [],
        selectionAnchor: null,
        selectionFocus: null,
      },
    };
    const currentList = _tabs();
    const pos =
      insertIndex === undefined
        ? currentList.length
        : Math.max(0, Math.min(insertIndex, currentList.length));
    const nextList = [
      ...currentList.slice(0, pos),
      adopted,
      ...currentList.slice(pos),
    ];
    batch(() => {
      _tabs.set(nextList);
      _activeTabId.set(adopted.id);
      _editingPath.set(false);
      _keyboardZone.set("files");
    });
    schedulePersistTabSession();
    return adopted.id;
  }

  function reopenClosedTab() {
    const stack = _closedTabs();
    if (stack.length === 0) return;
    const entry = stack[stack.length - 1];
    const resolvePath = (p: string): string => {
      if (isDiskTreeView(p) && !diskTreeEnabled()) {
        return diskTreeTargetFromPath(p) ?? HOME_VIEW_PATH;
      }
      return p;
    };
    const leftPath = resolvePath(entry.leftPath);
    const rightPath = resolvePath(entry.rightPath);
    const restoredTab: ExplorerTab = {
      id: nextTabId(),
      pinned: entry.pinned,
      dualPane: entry.dualPane,
      activePane: entry.activePane,
      left: makePane(leftPath),
      right: makePane(rightPath),
    };
    const currentList = _tabs();
    const pinnedCount = currentList.filter((t) => t.pinned).length;
    const minInsert = restoredTab.pinned ? 0 : pinnedCount;
    const maxInsert = restoredTab.pinned ? pinnedCount : currentList.length;
    const insertAt = Math.max(minInsert, Math.min(entry.index, maxInsert));
    const nextList = [
      ...currentList.slice(0, insertAt),
      restoredTab,
      ...currentList.slice(insertAt),
    ];
    batch(() => {
      _closedTabs.set(stack.slice(0, -1));
      _tabs.set(nextList);
      _activeTabId.set(restoredTab.id);
      _editingPath.set(false);
    });
    schedulePersistTabSession();
  }

  function selectTab(id: string) {
    batch(() => {
      _activeTabId.set(id);
      _editingPath.set(false);
      _keyboardZone.set("files");
    });
    schedulePersistTabSession();
  }

  function togglePinTab(id: string) {
    _tabs.update((list) => {
      const idx = list.findIndex((t) => t.id === id);
      if (idx === -1) return list;
      const target = list[idx];
      const updated: ExplorerTab = { ...target, pinned: !target.pinned };
      const without = list.filter((t) => t.id !== id);
      // Keep pinned tabs grouped on the left: newly pinned tabs append to the end of the
      // pinned group, and unpinned tabs move right after the pinned group.
      const pinned = without.filter((t) => t.pinned);
      const unpinned = without.filter((t) => !t.pinned);
      return [...pinned, updated, ...unpinned];
    });
    schedulePersistTabSession();
  }

  /** Moves tab `id` to insertion slot `insertIndex` (0..tabs.length) within its pinned/unpinned zone. */
  function reorderTab(id: string, insertIndex: number) {
    const list = _tabs();
    const fromIdx = list.findIndex((t) => t.id === id);
    if (fromIdx === -1) return;
    const pinnedCount = list.filter((t) => t.pinned).length;
    const clampedSlot = Math.max(0, Math.min(list.length, insertIndex));
    const rawDestIdx = clampedSlot > fromIdx ? clampedSlot - 1 : clampedSlot;
    const destIdx = list[fromIdx].pinned
      ? Math.max(0, Math.min(Math.max(0, pinnedCount - 1), rawDestIdx))
      : Math.max(pinnedCount, Math.min(list.length - 1, rawDestIdx));
    if (destIdx === fromIdx) return;
    const next = [...list];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(destIdx, 0, moved);
    _tabs.set(next);
    schedulePersistTabSession();
  }

  function duplicateTab(id: string) {
    const src = _tabs().find((t) => t.id === id);
    if (!src) return;
    const copy: ExplorerTab = {
      id: nextTabId(),
      pinned: false,
      dualPane: src.dualPane,
      activePane: src.activePane,
      left: makePane(src.left.path),
      right: makePane(src.right.path),
    };
    batch(() => {
      _tabs.update((list) => [...list, copy]);
      _activeTabId.set(copy.id);
      _editingPath.set(false);
    });
    schedulePersistTabSession();
  }

  function setSearchQuery(query: string) {
    updatePane(activePane(), (p) => ({ ...p, searchQuery: query }));
  }

  function setSearchScope(scope: PaneSearchScope, targetPane?: PaneId) {
    const pane = targetPane ?? activePane();
    const resolved: PaneSearchScope =
      scope === "global" && quickSearchEnabled() ? "global" : "folder";
    updatePane(pane, (p) => (p.searchScope === resolved ? p : { ...p, searchScope: resolved }));
  }

  function toggleSearchScope(targetPane?: PaneId) {
    const pane = targetPane ?? activePane();
    setSearchScope(paneSearchScope(pane) === "global" ? "folder" : "global", pane);
  }

  function clearSearch(targetPane?: PaneId) {
    const pane = targetPane ?? activePane();
    updatePane(pane, (p) => ({ ...p, searchQuery: "", searchScope: "folder" }));
  }

  function selectOnly(path: string, targetPane?: PaneId) {
    const pane = targetPane ?? activePane();
    batch(() => {
      _keyboardZone.set("files");
      updateActiveTab((tab) => ({
        ...tab,
        activePane: tab.dualPane ? pane : "left",
        [pane]: {
          ...tab[pane],
          selectedPaths: [path],
          selectionAnchor: path,
          selectionFocus: path,
        },
      }));
    });
  }

  function setSelection(
    paths: readonly string[],
    targetPane?: PaneId,
    options?: { anchor?: string | null; focus?: string | null },
  ) {
    const pane = targetPane ?? activePane();
    const nextPaths: string[] = [];
    const seen = new Set<string>();
    for (const p of paths) {
      if (!seen.has(p)) {
        seen.add(p);
        nextPaths.push(p);
      }
    }
    const nextAnchor =
      options?.anchor !== undefined ? options.anchor : (nextPaths[0] ?? null);
    const nextFocus =
      options?.focus !== undefined
        ? options.focus
        : (nextPaths[nextPaths.length - 1] ?? null);

    const curTab = activeTab();
    const curPane = curTab[pane];
    const targetActivePane: PaneId = curTab.dualPane ? pane : "left";
    const samePaths =
      curPane.selectedPaths.length === nextPaths.length &&
      curPane.selectedPaths.every((item, idx) => item === nextPaths[idx]);

    if (
      samePaths &&
      curPane.selectionAnchor === nextAnchor &&
      curPane.selectionFocus === nextFocus &&
      curTab.activePane === targetActivePane &&
      _keyboardZone() === "files"
    ) {
      return;
    }

    batch(() => {
      _keyboardZone.set("files");
      updateActiveTab((tab) => ({
        ...tab,
        activePane: tab.dualPane ? pane : "left",
        [pane]: {
          ...tab[pane],
          selectedPaths: nextPaths,
          selectionAnchor: nextAnchor,
          selectionFocus: nextFocus,
        },
      }));
    });
  }

  function toggleSelect(path: string, targetPane?: PaneId) {
    const pane = targetPane ?? activePane();
    batch(() => {
      _keyboardZone.set("files");
      updateActiveTab((tab) => {
        const p = tab[pane];
        const exists = p.selectedPaths.includes(path);
        const nextPaths = exists
          ? p.selectedPaths.filter((item) => item !== path)
          : [...p.selectedPaths, path];
        const nextFocus = exists ? (nextPaths[nextPaths.length - 1] ?? null) : path;
        return {
          ...tab,
          activePane: tab.dualPane ? pane : "left",
          [pane]: {
            ...p,
            selectedPaths: nextPaths,
            selectionAnchor: exists
              ? p.selectionAnchor === path
                ? nextFocus
                : p.selectionAnchor
              : path,
            selectionFocus: nextFocus,
          },
        };
      });
    });
  }

  function selectRange(targetPath: string, targetPane?: PaneId, additive = false) {
    const pane = targetPane ?? activePane();
    const list = paneVisibleEntries(pane);
    const p = paneState(pane);
    const targetIdx = list.findIndex((e) => e.path === targetPath);
    if (targetIdx === -1) {
      selectOnly(targetPath, pane);
      return;
    }

    const anchorPath = p.selectionAnchor ?? p.selectedPaths[0] ?? null;
    const anchorIdx = anchorPath ? list.findIndex((e) => e.path === anchorPath) : -1;
    if (anchorIdx === -1) {
      selectOnly(targetPath, pane);
      return;
    }

    const lo = Math.min(anchorIdx, targetIdx);
    const hi = Math.max(anchorIdx, targetIdx);
    const rangePaths = list.slice(lo, hi + 1).map((e) => e.path);

    let nextPaths = rangePaths;
    if (additive && p.selectedPaths.length > 0) {
      const merged = new Set(p.selectedPaths);
      for (const item of rangePaths) merged.add(item);
      nextPaths = Array.from(merged);
    }

    batch(() => {
      _keyboardZone.set("files");
      updateActiveTab((tab) => ({
        ...tab,
        activePane: tab.dualPane ? pane : "left",
        [pane]: {
          ...tab[pane],
          selectedPaths: nextPaths,
          selectionAnchor: anchorPath,
          selectionFocus: targetPath,
        },
      }));
    });
  }

  function moveSelection(delta: number, extend = false, targetPane?: PaneId) {
    const pane = targetPane ?? activePane();
    const list = paneVisibleEntries(pane);
    if (list.length === 0) return;

    const p = paneState(pane);
    const focusPath = p.selectionFocus ?? p.selectedPaths[p.selectedPaths.length - 1] ?? null;
    const curIdx = focusPath ? list.findIndex((e) => e.path === focusPath) : -1;

    let nextIdx: number;
    if (curIdx === -1) {
      nextIdx = delta >= 0 ? 0 : list.length - 1;
    } else {
      nextIdx = Math.max(0, Math.min(list.length - 1, curIdx + delta));
    }

    const target = list[nextIdx];
    if (!target) return;

    batch(() => {
      if (extend) selectRange(target.path, pane, false);
      else selectOnly(target.path, pane);
      _selectionScrollSeq.update((n) => n + 1);
    });
  }

  function selectEdge(edge: "first" | "last", extend = false, targetPane?: PaneId) {
    const pane = targetPane ?? activePane();
    const list = paneVisibleEntries(pane);
    if (list.length === 0) return;
    const target = edge === "first" ? list[0] : list[list.length - 1];
    batch(() => {
      if (extend) selectRange(target.path, pane, false);
      else selectOnly(target.path, pane);
      _selectionScrollSeq.update((n) => n + 1);
    });
  }

  function removePathsFromSelection(paths: string[]) {
    const moved = new Set(paths.map((path) => path.toLowerCase()));
    const retained = (path: string) => !moved.has(path.toLowerCase());
    function prune(pane: PaneState): PaneState {
      const selectedPaths = pane.selectedPaths.filter(retained);
      if (selectedPaths.length === pane.selectedPaths.length) return pane;
      const fallback = selectedPaths[0] ?? null;
      return {
        ...pane,
        selectedPaths,
        selectionFocus:
          pane.selectionFocus && retained(pane.selectionFocus) ? pane.selectionFocus : fallback,
        selectionAnchor:
          pane.selectionAnchor && retained(pane.selectionAnchor) ? pane.selectionAnchor : fallback,
      };
    }
    _tabs.update((list) =>
      list.map((tab) => {
        const left = prune(tab.left);
        const right = prune(tab.right);
        return left === tab.left && right === tab.right ? tab : { ...tab, left, right };
      }),
    );
  }

  function clearSelection(targetPane?: PaneId) {
    const pane = targetPane ?? activePane();
    updatePane(pane, (p) =>
      p.selectedPaths.length === 0 && !p.selectionAnchor && !p.selectionFocus
        ? p
        : { ...p, selectedPaths: [], selectionAnchor: null, selectionFocus: null },
    );
  }

  function selectAll() {
    const pane = activePane();
    const all = paneVisibleEntries(pane).map((e) => e.path);
    updatePane(pane, (p) => ({
      ...p,
      selectedPaths: all,
      selectionAnchor: all[0] ?? null,
      selectionFocus: all[all.length - 1] ?? null,
    }));
  }

  function setEditingPath(editing: boolean) {
    _editingPath.set(editing);
  }

  function dispose() {
    disposed = true;
    stopTabSessionTimer();
    if (leftGlobalRetryTimer !== null) {
      clearTimeout(leftGlobalRetryTimer);
      leftGlobalRetryTimer = null;
    }
    if (rightGlobalRetryTimer !== null) {
      clearTimeout(rightGlobalRetryTimer);
      rightGlobalRetryTimer = null;
    }
    clearOwnDiskTreeSessions();
  }

  return {
    windowId,
    isPrimary,
    getDiskTreeSession,
    setDiskTreeSession,
    updateDiskTreeSession,
    releaseDiskTreeSession,
    clearOwnDiskTreeSessions,
    paneGridColumnCount,
    gridColumnCount,
    setPaneGridColumnCount,
    setGridColumnCount,
    paneListRowCount,
    listRowCount,
    setPaneListRowCount,
    canReopenClosedTab,
    closedTabCount,
    stopTabSessionTimer,
    flushTabSession,
    tabs,
    activeTabId,
    activeTab,
    dualPaneEnabled,
    activePane,
    paneState,
    currentPaneState,
    currentPath,
    searchQuery,
    paneSearchScope,
    searchScope,
    paneIsGlobalSearch,
    selectedPaths,
    paneCanGoBack,
    paneCanGoForward,
    paneCanGoUp,
    canGoBack,
    canGoForward,
    canGoUp,
    settingsOpen,
    recentPaths,
    editingPath,
    panePathSegments,
    pathSegments,
    paneGlobalSearchMeta,
    paneListingState,
    paneListingLoading,
    paneListingPath,
    paneListingError,
    paneViewMode,
    paneGridSize,
    paneSortKey,
    paneSortDir,
    paneGroupBy,
    viewMode,
    gridSize,
    sortKey,
    sortDir,
    groupBy,
    setViewMode,
    setGridSize,
    setSort,
    setSortDirection,
    setGroupBy,
    paneVisibleEntries,
    listingState,
    listingError,
    rawEntries,
    visibleEntries,
    selectedEntries,
    primarySelectedEntry,
    selectionScrollSeq,
    focusPaneSeq,
    keyboardZone,
    setKeyboardZone,
    requestPaneFocus,
    updateActiveTab,
    updatePane,
    bumpRefreshTick,
    setActivePane,
    switchActivePane,
    swapDualPanes,
    syncPaneToOther,
    mergeTabIntoDualPane,
    splitPaneToNewTab,
    toggleDualPane,
    navigate,
    navigateAndSelect,
    selectItemsInFolder,
    goBack,
    goForward,
    goUp,
    refresh,
    openTrash,
    openNewTab,
    openSettings,
    closeSettings,
    openDiskTree,
    closeDiskTree,
    closeOwnDiskTreeTabs,
    closeTab,
    closeOtherTabs,
    closeTabsToLeft,
    closeTabsToRight,
    closeAllTabs,
    detachTab,
    adoptTab,
    reopenClosedTab,
    selectTab,
    togglePinTab,
    reorderTab,
    duplicateTab,
    setSearchQuery,
    setSearchScope,
    toggleSearchScope,
    clearSearch,
    selectOnly,
    setSelection,
    toggleSelect,
    selectRange,
    moveSelection,
    selectEdge,
    removePathsFromSelection,
    clearSelection,
    selectAll,
    setEditingPath,
    dispose,
  };
}

export type TabsStore = ReturnType<typeof createTabsStore>;
