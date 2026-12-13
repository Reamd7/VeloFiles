// Multi-window TabsStore context, registry, and backward-compatible facade exports.
import type { Point } from "nsh";
import { batch, context, signal } from "nsh";
import { DiskTree } from "disk-tree";
import type { SortDir, SortKey } from "../format";
import type { GridIconSize, GroupByKey, ViewMode } from "./prefs";
import { createTabsStore, type CreateTabsStoreOptions, type TabsStore } from "./tabsFactory";
import {
  bumpTrashVersion,
  refreshGlobalDrives,
  type DiskTreeTabSession,
  type ExplorerTab,
  type KeyboardZone,
  type PaneId,
  type PaneSearchScope,
  type PaneState,
} from "./tabsHelpers";
import {
  currentWindowId,
  focusExplorerWindow,
  openExplorerWindow,
  removeExplorerWindow,
} from "./windows";

export * from "./tabsHelpers";
export { createTabsStore, type CreateTabsStoreOptions, type TabsStore } from "./tabsFactory";

const _tabsStores = new Map<string, TabsStore>();
const _tabsStoresVersion = signal(0);
const _tabsStoreCtx = context<TabsStore | null>(null);

export const TabsStoreProvider = _tabsStoreCtx.Provider;

let fallbackStore: TabsStore | null = null;

export function registerTabsStore(windowId: string, store: TabsStore) {
  _tabsStores.set(windowId, store);
  _tabsStoresVersion.update((n) => n + 1);
}

export function unregisterTabsStore(windowId: string, store?: TabsStore) {
  const existing = _tabsStores.get(windowId);
  if (store && existing && existing !== store) return;
  if (existing) {
    _tabsStores.delete(windowId);
    existing.dispose();
    _tabsStoresVersion.update((n) => n + 1);
  }
}

export function getTabsStore(windowId: string): TabsStore | undefined {
  return _tabsStores.get(windowId);
}

/** Reactive list of all currently mounted window stores. */
export function getAllTabsStores(): TabsStore[] {
  void _tabsStoresVersion();
  return Array.from(_tabsStores.values());
}

/** Resolves the active window's TabsStore from reactive context, or the most recently focused window. */
export function currentTabsStore(): TabsStore {
  const fromCtx = _tabsStoreCtx();
  if (fromCtx) return fromCtx;
  const focused = _tabsStores.get(currentWindowId());
  if (focused) return focused;
  const first = _tabsStores.values().next().value;
  if (first) return first;
  if (!fallbackStore) {
    fallbackStore = createTabsStore({ windowId: "main", isPrimary: true });
  }
  return fallbackStore;
}

// Per-window facade accessors & actions (zero breaking changes across UI components)
export const getDiskTreeSession = (tabId: string) => currentTabsStore().getDiskTreeSession(tabId);
export const setDiskTreeSession = (tabId: string, session: DiskTreeTabSession) =>
  currentTabsStore().setDiskTreeSession(tabId, session);
export const updateDiskTreeSession = (
  tabId: string,
  patch: Partial<
    Pick<
      DiskTreeTabSession,
      | "focusedPath"
      | "listTab"
      | "filterQuery"
      | "selectedCategory"
      | "viewMode"
      | "dedupeJobId"
      | "dedupeScopePath"
      | "dedupeMinSizeBytes"
    >
  >,
) => currentTabsStore().updateDiskTreeSession(tabId, patch);
export const releaseDiskTreeSession = (tabId: string) =>
  currentTabsStore().releaseDiskTreeSession(tabId);

export function clearAllDiskTreeSessions(): void {
  for (const store of _tabsStores.values()) {
    store.clearOwnDiskTreeSessions();
  }
  DiskTree.cancelAll();
}

export const paneGridColumnCount = (pane: PaneId) => currentTabsStore().paneGridColumnCount(pane);
export const gridColumnCount = () => currentTabsStore().gridColumnCount();
export const setPaneGridColumnCount = (pane: PaneId, cols: number) =>
  currentTabsStore().setPaneGridColumnCount(pane, cols);
export const setGridColumnCount = (cols: number) => currentTabsStore().setGridColumnCount(cols);
export const paneListRowCount = (pane: PaneId) => currentTabsStore().paneListRowCount(pane);
export const listRowCount = () => currentTabsStore().listRowCount();
export const setPaneListRowCount = (pane: PaneId, rows: number) =>
  currentTabsStore().setPaneListRowCount(pane, rows);

export const canReopenClosedTab = () => currentTabsStore().canReopenClosedTab();
export const closedTabCount = () => currentTabsStore().closedTabCount();

export function stopTabSessionTimer() {
  for (const store of _tabsStores.values()) {
    store.stopTabSessionTimer();
  }
}

export function flushTabSession() {
  for (const store of _tabsStores.values()) {
    store.flushTabSession();
  }
}

export const tabs = () => currentTabsStore().tabs();
export const activeTabId = () => currentTabsStore().activeTabId();
export const activeTab = () => currentTabsStore().activeTab();
export const dualPaneEnabled = () => currentTabsStore().dualPaneEnabled();
export const activePane = () => currentTabsStore().activePane();
export const paneState = (pane: PaneId) => currentTabsStore().paneState(pane);
export const currentPaneState = () => currentTabsStore().currentPaneState();

export const currentPath = () => currentTabsStore().currentPath();
export const searchQuery = () => currentTabsStore().searchQuery();
export const paneSearchScope = (pane: PaneId) => currentTabsStore().paneSearchScope(pane);
export const searchScope = () => currentTabsStore().searchScope();
export const paneIsGlobalSearch = (pane: PaneId) => currentTabsStore().paneIsGlobalSearch(pane);
export const selectedPaths = () => currentTabsStore().selectedPaths();
export const paneCanGoBack = (pane: PaneId) => currentTabsStore().paneCanGoBack(pane);
export const paneCanGoForward = (pane: PaneId) => currentTabsStore().paneCanGoForward(pane);
export const paneCanGoUp = (pane: PaneId) => currentTabsStore().paneCanGoUp(pane);
export const canGoBack = () => currentTabsStore().canGoBack();
export const canGoForward = () => currentTabsStore().canGoForward();
export const canGoUp = () => currentTabsStore().canGoUp();
export const settingsOpen = () => currentTabsStore().settingsOpen();

export const recentPaths = () => currentTabsStore().recentPaths();
export const editingPath = () => currentTabsStore().editingPath();
export const panePathSegments = (pane: PaneId) => currentTabsStore().panePathSegments(pane);
export const pathSegments = () => currentTabsStore().pathSegments();

export const paneGlobalSearchMeta = (pane: PaneId) => currentTabsStore().paneGlobalSearchMeta(pane);
export const paneListingState = (pane: PaneId) => currentTabsStore().paneListingState(pane);
export const paneListingLoading = (pane: PaneId) => currentTabsStore().paneListingLoading(pane);
export const paneListingPath = (pane: PaneId) => currentTabsStore().paneListingPath(pane);
export const paneListingError = (pane: PaneId) => currentTabsStore().paneListingError(pane);

export const paneViewMode = (pane: PaneId) => currentTabsStore().paneViewMode(pane);
export const paneGridSize = (pane: PaneId) => currentTabsStore().paneGridSize(pane);
export const paneSortKey = (pane: PaneId) => currentTabsStore().paneSortKey(pane);
export const paneSortDir = (pane: PaneId) => currentTabsStore().paneSortDir(pane);
export const paneGroupBy = (pane: PaneId) => currentTabsStore().paneGroupBy(pane);

export const viewMode = () => currentTabsStore().viewMode();
export const gridSize = () => currentTabsStore().gridSize();
export const sortKey = () => currentTabsStore().sortKey();
export const sortDir = () => currentTabsStore().sortDir();
export const groupBy = () => currentTabsStore().groupBy();

export const setViewMode = (mode: ViewMode, pane?: PaneId) =>
  currentTabsStore().setViewMode(mode, pane);
export const setGridSize = (size: GridIconSize, pane?: PaneId) =>
  currentTabsStore().setGridSize(size, pane);
export const setSort = (key: SortKey, pane?: PaneId) => currentTabsStore().setSort(key, pane);
export const setSortDirection = (dir: SortDir, pane?: PaneId) =>
  currentTabsStore().setSortDirection(dir, pane);
export const setGroupBy = (key: GroupByKey, pane?: PaneId) =>
  currentTabsStore().setGroupBy(key, pane);

export const paneVisibleEntries = (pane: PaneId) => currentTabsStore().paneVisibleEntries(pane);
export const listingState = () => currentTabsStore().listingState();
export const listingError = () => currentTabsStore().listingError();
export const rawEntries = () => currentTabsStore().rawEntries();
export const visibleEntries = () => currentTabsStore().visibleEntries();
export const selectedEntries = () => currentTabsStore().selectedEntries();
export const primarySelectedEntry = () => currentTabsStore().primarySelectedEntry();

export const selectionScrollSeq = () => currentTabsStore().selectionScrollSeq();
export const focusPaneSeq = () => currentTabsStore().focusPaneSeq();
export const keyboardZone = () => currentTabsStore().keyboardZone();
export const setKeyboardZone = (zone: KeyboardZone) => currentTabsStore().setKeyboardZone(zone);
export const requestPaneFocus = () => currentTabsStore().requestPaneFocus();

export const updateActiveTab = (updater: (tab: ExplorerTab) => ExplorerTab) =>
  currentTabsStore().updateActiveTab(updater);
export const updatePane = (pane: PaneId, updater: (state: PaneState) => PaneState) =>
  currentTabsStore().updatePane(pane, updater);

export function bumpRefreshTick(pane?: PaneId, options?: { invalidateFolderSizes?: boolean }) {
  currentTabsStore().bumpRefreshTick(pane, options);
}

/** Refreshes directory listings & drive capacities across all open Explorer windows (e.g. after a file mutation). */
export function bumpRefreshTickAllWindows() {
  void refreshGlobalDrives();
  batch(() => {
    for (const store of _tabsStores.values()) {
      store.bumpRefreshTick();
    }
  });
}

export const setActivePane = (pane: PaneId) => currentTabsStore().setActivePane(pane);
export const switchActivePane = () => currentTabsStore().switchActivePane();
export const swapDualPanes = () => currentTabsStore().swapDualPanes();
export const syncPaneToOther = (sourcePane: PaneId) =>
  currentTabsStore().syncPaneToOther(sourcePane);
export const mergeTabIntoDualPane = (
  sourceTabId: string,
  targetTabId: string,
  side: PaneId = "right",
) => currentTabsStore().mergeTabIntoDualPane(sourceTabId, targetTabId, side);
export const splitPaneToNewTab = (pane: PaneId = "right", targetTabId?: string) =>
  currentTabsStore().splitPaneToNewTab(pane, targetTabId);
export const toggleDualPane = () => currentTabsStore().toggleDualPane();

export const navigate = (
  nextPath: string,
  targetPane?: PaneId,
  options?: { keepZone?: boolean },
) => currentTabsStore().navigate(nextPath, targetPane, options);
export const navigateAndSelect = (parentDir: string, targetPath: string) =>
  currentTabsStore().navigateAndSelect(parentDir, targetPath);

/** Selects `targetPaths` in the tab displaying `folderPath` inside `windowId` (used for SHOpenFolderAndSelectItems). */
export function selectItemsInWindowFolder(
  windowId: string,
  folderPath: string,
  targetPaths: string[],
): boolean {
  const store = _tabsStores.get(windowId) ?? currentTabsStore();
  return store.selectItemsInFolder(folderPath, targetPaths);
}
export const goBack = (targetPane?: PaneId) => currentTabsStore().goBack(targetPane);
export const goForward = (targetPane?: PaneId) => currentTabsStore().goForward(targetPane);
export const goUp = (targetPane?: PaneId) => currentTabsStore().goUp(targetPane);

export function refresh() {
  batch(() => {
    refreshGlobalDrives();
    bumpRefreshTick(undefined, { invalidateFolderSizes: true });
    bumpTrashVersion();
  });
}

export const openTrash = () => currentTabsStore().openTrash();
export const openNewTab = (path?: string, selectPath?: string) =>
  currentTabsStore().openNewTab(path, selectPath);
export const openSettings = () => currentTabsStore().openSettings();
export const closeSettings = () => currentTabsStore().closeSettings();
export const openDiskTree = (targetPath?: string) => currentTabsStore().openDiskTree(targetPath);
export const closeDiskTree = () => currentTabsStore().closeDiskTree();

export function closeAllDiskTreeTabs() {
  for (const store of _tabsStores.values()) {
    store.closeOwnDiskTreeTabs();
  }
  DiskTree.cancelAll();
}

export const closeTab = (id: string) => currentTabsStore().closeTab(id);
export const closeOtherTabs = (id: string) => currentTabsStore().closeOtherTabs(id);
export const closeTabsToLeft = (id: string) => currentTabsStore().closeTabsToLeft(id);
export const closeTabsToRight = (id: string) => currentTabsStore().closeTabsToRight(id);
export const closeAllTabs = () => currentTabsStore().closeAllTabs();

/** Detaches `id` from `sourceWindowId` (or the active window) into a brand-new independent Explorer window. */
export function moveTabToNewWindow(
  id: string,
  position?: Point,
  sourceWindowId?: string,
): boolean {
  const store = sourceWindowId ? getTabsStore(sourceWindowId) : currentTabsStore();
  if (!store) return false;
  const detached = store.detachTab(id);
  if (!detached) return false;
  openExplorerWindow({ initialTab: detached, position });
  return true;
}

/** Moves `id` from `sourceWindowId` into an existing `targetWindowId`, closing `sourceWindowId` if it becomes empty. */
export function moveTabToWindow(
  id: string,
  sourceWindowId: string,
  targetWindowId: string,
  insertIndex?: number,
): boolean {
  if (!sourceWindowId || !targetWindowId || sourceWindowId === targetWindowId) return false;
  const sourceStore = getTabsStore(sourceWindowId);
  const targetStore = getTabsStore(targetWindowId);
  if (!sourceStore || !targetStore) return false;
  const wasSoleTab = sourceStore.tabs().length <= 1;
  const detached = sourceStore.detachTab(id, {
    allowLast: wasSoleTab,
    preservePinned: true,
  });
  if (!detached) return false;
  targetStore.adoptTab(detached, insertIndex);
  if (wasSoleTab) {
    removeExplorerWindow(sourceWindowId);
  }
  focusExplorerWindow(targetWindowId);
  return true;
}

export const reopenClosedTab = () => currentTabsStore().reopenClosedTab();
export const selectTab = (id: string) => currentTabsStore().selectTab(id);
export const togglePinTab = (id: string) => currentTabsStore().togglePinTab(id);
export const reorderTab = (id: string, insertIndex: number) =>
  currentTabsStore().reorderTab(id, insertIndex);
export const duplicateTab = (id: string) => currentTabsStore().duplicateTab(id);

export const setSearchQuery = (query: string) => currentTabsStore().setSearchQuery(query);
export const setSearchScope = (scope: PaneSearchScope, targetPane?: PaneId) =>
  currentTabsStore().setSearchScope(scope, targetPane);
export const toggleSearchScope = (targetPane?: PaneId) =>
  currentTabsStore().toggleSearchScope(targetPane);
export const clearSearch = (targetPane?: PaneId) => currentTabsStore().clearSearch(targetPane);

export const selectOnly = (path: string, targetPane?: PaneId) =>
  currentTabsStore().selectOnly(path, targetPane);
export const setSelection = (
  paths: readonly string[],
  targetPane?: PaneId,
  options?: { anchor?: string | null; focus?: string | null },
) => currentTabsStore().setSelection(paths, targetPane, options);
export const toggleSelect = (path: string, targetPane?: PaneId) =>
  currentTabsStore().toggleSelect(path, targetPane);
export const selectRange = (targetPath: string, targetPane?: PaneId, additive = false) =>
  currentTabsStore().selectRange(targetPath, targetPane, additive);
export const moveSelection = (delta: number, extend = false, targetPane?: PaneId) =>
  currentTabsStore().moveSelection(delta, extend, targetPane);
export const selectEdge = (edge: "first" | "last", extend = false, targetPane?: PaneId) =>
  currentTabsStore().selectEdge(edge, extend, targetPane);
export const removePathsFromSelection = (paths: string[]) =>
  currentTabsStore().removePathsFromSelection(paths);
export const clearSelection = (targetPane?: PaneId) => currentTabsStore().clearSelection(targetPane);
export const selectAll = () => currentTabsStore().selectAll();
export const setEditingPath = (editing: boolean) => currentTabsStore().setEditingPath(editing);
