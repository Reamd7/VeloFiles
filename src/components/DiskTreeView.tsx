// Full-tab DiskTree-style storage analyzer backed by the standalone `disk-tree` Rust nshm crate.
import {
  batch,
  cleanup,
  colorScheme,
  computed,
  effect,
  List,
  type InputRef,
  type ListRef,
  signal,
  View,
} from "nsh";
import {
  Button as BaseButton,
  Input as BaseInput,
  ResizablePanel,
  ResizablePanelGroup,
} from "nsh/base";
import {
  DiskTree,
  type DiskNodeView,
  type DiskSearchResult,
  type ScanProgress,
} from "disk-tree";
import { FileSystem } from "explorer-fs";
import { OsShell } from "os-shell";
import { formatBytes } from "../format";
import { localizedDiskCategoryLabel, t } from "../i18n";
import {
  activeDialog,
  beginBackgroundTask,
  bumpRefreshTickAllWindows,
  bumpTrashVersion,
  clearTagsUnderPaths,
  copyPathsToClipboard,
  diskTreeApparentSize,
  diskTreeDepth,
  diskTreeMetric,
  diskTreeShowHidden,
  diskTreeSort,
  diskTreeWorkerPreset,
  endBackgroundTask,
  getDiskTreeSession,
  invalidateFolderSizesForPaths,
  launcherOpen,
  openInTerminal,
  parseRecycleFallbackError,
  promptPermanentDeleteFallback,
  propertiesEntry,
  quickLookEntry,
  refreshGlobalDrives,
  releaseDiskTreeSession,
  resolveDiskTreeWorkers,
  revealPathInExplorer,
  runPermanentDeleteJob,
  runTrashJob,
  setDiskTreeSession,
  updateDiskTreeSession,
  type DiskTreeMetric,
  type DiskTreeSort,
  type DiskTreeViewMode,
} from "../store";
import {
  Button,
  getDiskTreeVizPalette,
  Icon,
  IconButton,
  MOTION_CLASSES,
  Text,
} from "../ui";
import {
  ageBucketKey,
  formatRelativeAge,
  type EnrichedTreemapItem,
} from "./disk-tree/diskTreeHelpers";
import { DiskTreeControlsBar } from "./disk-tree/DiskTreeControlsBar";
import { DiskTreeDuplicatesPanel } from "./disk-tree/DiskTreeDuplicatesPanel";
import { DiskTreeHealthPanel } from "./disk-tree/DiskTreeHealthPanel";
import {
  DiskChildRow,
  DiskCrowdedFolderRow,
  DiskLargestRow,
  DiskTreeKeymap,
} from "./disk-tree/DiskTreeRows";
import { DiskTreeTreemapPanel } from "./disk-tree/DiskTreeTreemapPanel";

const WATCH_POLL_MS = 1500;
const SELF_MUTATION_SUPPRESS_MS = 2500;

export function DiskTreeView(props: { tabId: string; rootPath: string }) {
  const cpuCount = DiskTree.cpuCount();
  let activeTabKey: string | null = null;
  let activeScanId: number | null = null;
  let scanDone = false;
  let lastInspectedPath: string | null = null;
  let liveMetric: DiskTreeMetric = diskTreeMetric();
  let liveSort: DiskTreeSort = diskTreeSort();
  let liveDepth: number = diskTreeDepth();
  let liveWorkers: number = resolveDiskTreeWorkers(diskTreeWorkerPreset(), cpuCount);
  let liveFilterQuery = "";
  let liveCategory: string | null = null;

  const progress = signal<ScanProgress | null>(null);
  const focusedPath = signal(props.rootPath);
  const nodeView = signal<DiskNodeView | null>(null);
  const viewMode = signal<DiskTreeViewMode>("analyzer");
  const listTab = signal<"items" | "largest">("items");
  const arenaVersion = signal(0);
  const filterQuery = signal("");
  const selectedCategory = signal<string | null>(null);
  const searchResult = signal<DiskSearchResult | null>(null);
  const hoveredIndex = signal<number | null>(null);
  const contextRow = signal<EnrichedTreemapItem | null>(null);
  const statusMsg = signal<string | null>(null);
  const busyTrash = signal(false);
  const dedupeBusy = signal(false);
  const externalChangeCount = signal(0);
  const externalBannerDismissed = signal(false);

  const isBusy = () => progress()?.state === "scanning" || dedupeBusy() || busyTrash();

  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let watchPollTimer: ReturnType<typeof setInterval> | null = null;
  let watchedScanId: number | null = null;
  let filterTimer: ReturnType<typeof setTimeout> | null = null;
  let filterInputRef: InputRef | undefined;
  let itemsListRef: ListRef | undefined;
  let largestListRef: ListRef | undefined;
  let crowdedListRef: ListRef | undefined;

  const stopPolling = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const stopWatchPolling = () => {
    if (watchPollTimer !== null) {
      clearInterval(watchPollTimer);
      watchPollTimer = null;
    }
  };

  const stopExternalWatch = () => {
    stopWatchPolling();
    if (watchedScanId !== null) {
      DiskTree.stopWatch(watchedScanId);
      watchedScanId = null;
    }
  };

  const suppressSelfMutation = () => {
    externalChangeCount.set(0);
    if (watchedScanId !== null) {
      DiskTree.suppressWatch(watchedScanId, SELF_MUTATION_SUPPRESS_MS);
    }
  };

  const startExternalWatch = (scanId: number, root: string) => {
    stopWatchPolling();
    if (watchedScanId !== null && watchedScanId !== scanId) {
      DiskTree.stopWatch(watchedScanId);
      watchedScanId = null;
    }
    if (!root || !DiskTree.startWatch(scanId, root)) {
      batch(() => {
        externalChangeCount.set(0);
        externalBannerDismissed.set(false);
      });
      return;
    }
    watchedScanId = scanId;
    const initialCount = DiskTree.pollChanges(scanId);
    batch(() => {
      externalChangeCount.set(initialCount);
      externalBannerDismissed.set(false);
    });
    watchPollTimer = setInterval(() => {
      if (watchedScanId !== scanId || !scanDone) return;
      const count = DiskTree.pollChanges(scanId);
      if (count > 0 && count !== externalChangeCount()) {
        externalChangeCount.set(count);
      }
    }, WATCH_POLL_MS);
  };

  const clearFilterTimer = () => {
    if (filterTimer !== null) {
      clearTimeout(filterTimer);
      filterTimer = null;
    }
  };

  const isFilterActive = () =>
    filterQuery().trim().length > 0 || selectedCategory() !== null;

  const runFilterSearch = (
    id: number,
    targetPath: string,
    query: string,
    category: string | null,
  ) => {
    if (query.trim().length === 0 && category === null) {
      searchResult.set(null);
      return;
    }
    try {
      const res = DiskTree.searchFiles(id, targetPath, query, category ?? "", 100);
      if (activeScanId === id) {
        searchResult.set(res);
      }
    } catch (err) {
      statusMsg.set(err instanceof Error ? err.message : String(err));
    }
  };

  const setFilterQueryValue = (next: string) => {
    liveFilterQuery = next;
    filterQuery.set(next);
    if (activeTabKey) {
      updateDiskTreeSession(activeTabKey, { filterQuery: next });
    }
    clearFilterTimer();
    const id = activeScanId;
    if (next.trim().length === 0 && liveCategory === null) {
      searchResult.set(null);
      return;
    }
    if (id === null || !scanDone) return;
    if (next.trim().length === 0) {
      runFilterSearch(id, lastInspectedPath ?? props.rootPath, "", liveCategory);
      return;
    }
    filterTimer = setTimeout(() => {
      filterTimer = null;
      if (activeScanId === id && scanDone) {
        runFilterSearch(id, lastInspectedPath ?? props.rootPath, liveFilterQuery, liveCategory);
      }
    }, 100);
  };

  const toggleCategoryFilter = (cat: string) => {
    const next = liveCategory === cat ? null : cat;
    liveCategory = next;
    selectedCategory.set(next);
    if (activeTabKey) {
      updateDiskTreeSession(activeTabKey, { selectedCategory: next });
    }
    clearFilterTimer();
    if (activeScanId !== null && scanDone) {
      runFilterSearch(
        activeScanId,
        lastInspectedPath ?? props.rootPath,
        liveFilterQuery,
        next,
      );
    }
  };

  const clearFilters = () => {
    clearFilterTimer();
    liveFilterQuery = "";
    liveCategory = null;
    batch(() => {
      filterQuery.set("");
      selectedCategory.set(null);
      searchResult.set(null);
    });
    if (activeTabKey) {
      updateDiskTreeSession(activeTabKey, { filterQuery: "", selectedCategory: null });
    }
  };

  const selectListTab = (next: "items" | "largest") => {
    if (activeTabKey) {
      updateDiskTreeSession(activeTabKey, { listTab: next });
    }
    listTab.set(next);
  };

  const selectViewMode = (next: DiskTreeViewMode) => {
    if (activeTabKey) {
      updateDiskTreeSession(activeTabKey, { viewMode: next });
    }
    if (next !== "duplicates") {
      dedupeBusy.set(false);
    }
    statusMsg.set(null);
    viewMode.set(next);
  };

  const handleArenaPathsRemoved = (_removedPaths: string[]) => {
    suppressSelfMutation();
    arenaVersion.update((v) => v + 1);
    if (activeScanId !== null && scanDone) {
      const curFocused = focusedPath();
      inspectCurrent(activeScanId, curFocused, liveMetric, liveSort, liveDepth);
    }
  };

  const inspectCurrent = (
    id: number,
    targetPath: string,
    metric: DiskTreeMetric,
    sort: DiskTreeSort,
    depth: number,
  ) => {
    try {
      const view = DiskTree.inspectNode(id, targetPath, 150, depth, 120, metric, sort);
      lastInspectedPath = view.path;
      if (activeTabKey) {
        updateDiskTreeSession(activeTabKey, { focusedPath: view.path });
      }
      batch(() => {
        focusedPath.set(view.path);
        nodeView.set(view);
        hoveredIndex.set(null);
        contextRow.set(null);
      });
      itemsListRef?.scrollToOffset({ offset: 0, animated: false });
      largestListRef?.scrollToOffset({ offset: 0, animated: false });
      crowdedListRef?.scrollToOffset({ offset: 0, animated: false });
      if (liveFilterQuery.trim().length > 0 || liveCategory !== null) {
        runFilterSearch(id, view.path, liveFilterQuery, liveCategory);
      } else {
        searchResult.set(null);
      }
    } catch (err) {
      statusMsg.set(err instanceof Error ? err.message : String(err));
    }
  };

  const pollOnce = (expectedScanId: number, fallbackRoot: string): ScanProgress | null => {
    if (activeScanId !== expectedScanId) {
      return null;
    }
    const snap = DiskTree.pollStatus(expectedScanId);
    if (activeScanId !== expectedScanId) {
      return null;
    }
    progress.set(snap);
    if (snap.state === "done") {
      scanDone = true;
      stopPolling();
      const target =
        (activeTabKey ? getDiskTreeSession(activeTabKey)?.focusedPath : null) ||
        snap.rootPath ||
        fallbackRoot;
      inspectCurrent(expectedScanId, target, liveMetric, liveSort, liveDepth);
      startExternalWatch(expectedScanId, snap.rootPath || fallbackRoot);
    } else if (snap.state === "cancelled" || snap.state === "error") {
      stopPolling();
    }
    return snap;
  };

  const startNewScan = (
    tabId: string,
    root: string,
    includeHidden: boolean,
    apparentSize: boolean,
    workers: number,
    initialListTab: "items" | "largest" = "items",
    initialFilterQuery = "",
    initialCategory: string | null = null,
  ) => {
    releaseDiskTreeSession(tabId);
    activeTabKey = tabId;
    activeScanId = null;
    scanDone = false;
    lastInspectedPath = null;
    liveFilterQuery = initialFilterQuery;
    liveCategory = initialCategory;
    stopPolling();
    stopExternalWatch();
    clearFilterTimer();
    batch(() => {
      progress.set(null);
      nodeView.set(null);
      focusedPath.set(root);
      filterQuery.set(initialFilterQuery);
      selectedCategory.set(initialCategory);
      searchResult.set(null);
      hoveredIndex.set(null);
      contextRow.set(null);
      statusMsg.set(null);
      externalChangeCount.set(0);
      externalBannerDismissed.set(false);
    });
    try {
      const scanId = DiskTree.startScan(root, includeHidden, apparentSize, workers);
      activeScanId = scanId;
      setDiskTreeSession(tabId, {
        scanId,
        rootPath: root,
        includeHidden,
        apparentSize,
        focusedPath: root,
        listTab: initialListTab,
        filterQuery: initialFilterQuery,
        selectedCategory: initialCategory,
        viewMode: viewMode(),
        dedupeJobId: null,
        dedupeScopePath: null,
      });
      const snap = pollOnce(scanId, root);
      if (snap?.state === "scanning") {
        pollTimer = setInterval(() => {
          pollOnce(scanId, root);
        }, 100);
      }
    } catch (err) {
      statusMsg.set(err instanceof Error ? err.message : String(err));
    }
  };

  const attachOrStartScan = (
    tabId: string,
    root: string,
    includeHidden: boolean,
    apparentSize: boolean,
    workers: number,
  ) => {
    stopPolling();
    stopWatchPolling();
    clearFilterTimer();
    activeTabKey = tabId;
    scanDone = false;
    lastInspectedPath = null;

    const existing = getDiskTreeSession(tabId);
    if (
      existing &&
      existing.rootPath.toLowerCase() === root.toLowerCase() &&
      existing.includeHidden === includeHidden &&
      existing.apparentSize === apparentSize
    ) {
      const snap = DiskTree.pollStatus(existing.scanId);
      if (!(snap.state === "error" && !snap.rootPath)) {
        activeScanId = existing.scanId;
        liveFilterQuery = existing.filterQuery;
        liveCategory = existing.selectedCategory;
        batch(() => {
          viewMode.set(existing.viewMode ?? "analyzer");
          listTab.set(existing.listTab);
          filterQuery.set(existing.filterQuery);
          selectedCategory.set(existing.selectedCategory);
          searchResult.set(null);
          progress.set(snap);
          hoveredIndex.set(null);
          statusMsg.set(null);
          if (snap.state !== "done") {
            nodeView.set(null);
            focusedPath.set(existing.focusedPath || root);
          }
        });
        if (snap.state === "done") {
          scanDone = true;
          inspectCurrent(
            existing.scanId,
            existing.focusedPath || snap.rootPath || root,
            liveMetric,
            liveSort,
            liveDepth,
          );
          startExternalWatch(existing.scanId, snap.rootPath || root);
        } else if (snap.state === "scanning") {
          pollTimer = setInterval(() => {
            pollOnce(existing.scanId, root);
          }, 100);
        }
        return;
      }
    }

    viewMode.set("analyzer");
    listTab.set("items");
    startNewScan(tabId, root, includeHidden, apparentSize, workers, "items", "", null);
  };

  const triggerRescan = () => {
    if (isBusy()) return;
    startNewScan(
      props.tabId,
      props.rootPath,
      diskTreeShowHidden(),
      diskTreeApparentSize(),
      liveWorkers,
      listTab(),
      liveFilterQuery,
      liveCategory,
    );
  };

  effect(() => {
    liveWorkers = resolveDiskTreeWorkers(diskTreeWorkerPreset(), cpuCount);
  });

  effect(() => {
    const metric = diskTreeMetric();
    const sort = diskTreeSort();
    const depth = diskTreeDepth();
    liveMetric = metric;
    liveSort = sort;
    liveDepth = depth;
    if (activeScanId !== null && scanDone && lastInspectedPath !== null) {
      inspectCurrent(activeScanId, lastInspectedPath, metric, sort, depth);
    }
  });

  effect(() => {
    const tabId = props.tabId;
    const root = props.rootPath;
    const includeHidden = diskTreeShowHidden();
    const apparentSize = diskTreeApparentSize();
    if (tabId && root) {
      attachOrStartScan(tabId, root, includeHidden, apparentSize, liveWorkers);
    }
  });

  cleanup(() => {
    stopPolling();
    // Keep the Rust subtree watcher bound to `scanId` alive across tab switches so edits made
    // while in another tab are surfaced immediately when returning; `releaseScan` stops it on close.
    stopWatchPolling();
    watchedScanId = null;
    clearFilterTimer();
    dedupeBusy.set(false);
    activeScanId = null;
    activeTabKey = null;
    liveFilterQuery = "";
    liveCategory = null;
    nodeView.set(null);
    progress.set(null);
    searchResult.set(null);
    contextRow.set(null);
  });

  const drillTo = (targetPath: string) => {
    if (activeScanId === null || !targetPath) return;
    statusMsg.set(null);
    inspectCurrent(activeScanId, targetPath, liveMetric, liveSort, liveDepth);
  };

  const goParentNode = () => {
    const crumbs = nodeView()?.breadcrumbs ?? [];
    if (crumbs.length <= 1) return;
    drillTo(crumbs[crumbs.length - 2].path);
  };

  const cancelCurrentScan = () => {
    if (activeScanId === null) return;
    const id = activeScanId;
    DiskTree.cancelScan(id);
    pollOnce(id, props.rootPath);
  };

  const trashFromAnalyzer = (itemPath: string, itemName: string) => {
    if (activeScanId === null || busyTrash()) return;
    const id = activeScanId;
    busyTrash.set(true);
    void (async () => {
      let failed = false;
      beginBackgroundTask();
      try {
        let deletedPermanently = false;
        let cancelled = false;
        suppressSelfMutation();
        const trashRes = await runTrashJob([itemPath], itemName);
        cancelled = trashRes.cancelled;
        if (trashRes.error) {
          const fallback = parseRecycleFallbackError(trashRes.error);
          if (!fallback) throw new Error(trashRes.error);
          const allowPerm = await promptPermanentDeleteFallback(fallback, itemName, 1);
          if (!allowPerm) return;
          const permRes = await runPermanentDeleteJob([itemPath], itemName);
          cancelled = permRes.cancelled;
          deletedPermanently = true;
          if (permRes.error) throw new Error(permRes.error);
        }
        if (cancelled) {
          invalidateFolderSizesForPaths([itemPath]);
          bumpRefreshTickAllWindows();
          void refreshGlobalDrives();
          statusMsg.set(
            deletedPermanently ? t("actions.deleteCancelled") : t("actions.trashCancelled"),
          );
          return;
        }
        invalidateFolderSizesForPaths([itemPath]);
        if (deletedPermanently) {
          clearTagsUnderPaths([itemPath]);
        }
        bumpRefreshTickAllWindows();
        bumpTrashVersion();
        void refreshGlobalDrives();
        suppressSelfMutation();
        DiskTree.removePath(id, itemPath);
        arenaVersion.update((v) => v + 1);
        const curFocused = focusedPath();
        const fallback =
          curFocused.toLowerCase() === itemPath.toLowerCase()
            ? (FileSystem.parentDir(itemPath) ?? props.rootPath)
            : curFocused;
        inspectCurrent(id, fallback, liveMetric, liveSort, liveDepth);
        statusMsg.set(
          deletedPermanently
            ? t("actions.deletedPermOne")
            : t("diskTree.trashedOk", { name: itemName }),
        );
      } catch (err) {
        failed = true;
        statusMsg.set(err instanceof Error ? err.message : String(err));
      } finally {
        endBackgroundTask(failed);
        busyTrash.set(false);
      }
    })();
  };

  const vizPalette = computed(() => getDiskTreeVizPalette(colorScheme()));

  const childColorMap = computed(() => {
    const map = new Map<string, { slot: string; hex: string }>();
    const list = nodeView()?.children ?? [];
    const items = vizPalette().items;
    for (let i = 0; i < list.length; i++) {
      const slotIdx = i % items.length;
      map.set(list[i].path, {
        slot: `slot-${slotIdx}`,
        hex: items[slotIdx],
      });
    }
    return map;
  });

  const childColorHex = (path: string): string =>
    childColorMap().get(path)?.hex ?? vizPalette().other;

  const ageColorHex = (modifiedSecs: number, nowSecs: number): string =>
    vizPalette().age[ageBucketKey(modifiedSecs, nowSecs)];

  const categoryColorHex = (category: string): string =>
    vizPalette().categories[category] ?? vizPalette().categories.other ?? vizPalette().other;

  const isAgeSort = () => diskTreeSort() === "oldest" || diskTreeSort() === "newest";

  const treemapRows = computed<EnrichedTreemapItem[]>(() => {
    const raw = nodeView()?.treemapNodes ?? [];
    const metric = diskTreeMetric();
    const ageMode = isAgeSort();
    const nowSecs = Math.floor(Date.now() / 1000);
    const colors = childColorMap();
    const nameById = new Map<string, string>();
    const parentById = new Map<string, string>();
    for (const node of raw) {
      nameById.set(node.id, node.name);
      if (node.parent) {
        parentById.set(node.id, node.parent);
      }
    }
    return raw.map((node) => {
      let topId = node.id;
      while (parentById.has(topId)) {
        const nextParent = parentById.get(topId);
        if (!nextParent || nextParent === topId) break;
        topId = nextParent;
      }
      const colorKey = node.isOther
        ? "other"
        : ageMode
          ? ageBucketKey(node.modifiedSecs, nowSecs)
          : (colors.get(topId)?.slot ?? "other");
      const parentName = node.parent ? (nameById.get(node.parent) ?? "") : "";
      const groupHeader =
        metric === "files"
          ? `${node.name} · ${t("diskTree.filesCount", { count: node.fileCount.toLocaleString() })}`
          : `${node.name} · ${formatBytes(node.totalBytes)}`;
      return {
        ...node,
        colorKey,
        groupHeader,
        parentName,
        topPath: node.isOther && !node.parent ? node.path : topId,
      };
    });
  });

  const treemapTreeKey = computed(() => {
    const view = nodeView();
    if (!view || view.treemapNodes.length === 0) return "";
    const groupIds = new Set<string>();
    for (const n of view.treemapNodes) {
      if (n.parent) groupIds.add(n.parent);
    }
    return `${view.scanId}|${view.path}|${diskTreeMetric()}|${diskTreeDepth()}|${colorScheme()}|${view.treemapNodes.length}|${Array.from(groupIds).join(",")}`;
  });

  const hoveredRow = (): EnrichedTreemapItem | null => {
    const idx = hoveredIndex();
    const nodes = treemapRows();
    if (idx === null || idx < 0 || idx >= nodes.length) return null;
    return nodes[idx];
  };

  const hoveredTopPath = (): string | null => {
    const row = hoveredRow();
    return row ? row.topPath : null;
  };

  const canStepUp = () => (nodeView()?.breadcrumbs.length ?? 0) > 1;
  const canUseDiskTreeKeys = () =>
    !activeDialog() && !launcherOpen() && !quickLookEntry() && !propertiesEntry();
  const maxChildWeight = () => {
    const list = nodeView()?.children ?? [];
    const isFiles = diskTreeMetric() === "files";
    if (diskTreeSort() === "metric") {
      const first = list[0];
      const w = first ? (isFiles ? first.fileCount : first.size) : 1;
      return w > 0 ? w : 1;
    }
    let max = 1;
    for (const item of list) {
      const w = isFiles ? item.fileCount : item.size;
      if (w > max) max = w;
    }
    return max;
  };
  const maxLargestSize = () => {
    const first = nodeView()?.largestFiles[0];
    return first && first.size > 0 ? first.size : 1;
  };
  const maxSearchResultSize = () => {
    const first = searchResult()?.items[0];
    return first && first.size > 0 ? first.size : 1;
  };
  const maxCrowdedDirectFiles = () => {
    const first = nodeView()?.crowdedFolders[0];
    return first && first.directFiles > 0 ? first.directFiles : 1;
  };

  return (
    <View testID="disk-tree-view" class="flex-1 min-h-0 bg-card">
      <If when={canUseDiskTreeKeys()}>
        <DiskTreeKeymap
          onGoParent={goParentNode}
          onRescan={triggerRescan}
          onOpenTerminal={() => openInTerminal(focusedPath())}
          onFocusFilter={() => filterInputRef?.focus()}
        />
      </If>
      <DiskTreeControlsBar
        rootPath={props.rootPath}
        focusedPath={focusedPath()}
        nodeView={nodeView()}
        canStepUp={canStepUp()}
        cpuCount={cpuCount}
        viewMode={viewMode()}
        busy={isBusy()}
        onSelectViewMode={selectViewMode}
        onGoParent={goParentNode}
        onDrill={drillTo}
        onRescan={triggerRescan}
      />

      <If
        when={
          progress()?.state === "done" &&
          externalChangeCount() > 0 &&
          !externalBannerDismissed()
        }
      >
        <View
          testID="disk-tree-external-changes-banner"
          class="flex-row items-center gap-2.5 border-b border-warning/35 bg-warning/10 px-3 py-1.5"
        >
          <Icon name="alert-circle" size={14} tone="warning" />
          <Text class="flex-1 truncate text-xs font-medium text-foreground">
            {t("diskTree.externalChangesMsg", {
              count: externalChangeCount().toLocaleString(),
            })}
          </Text>
          <View class="shrink-0 flex-row items-center gap-1.5">
            <Button
              testID="disk-tree-external-rescan-btn"
              label={t("diskTree.rescan")}
              icon="refresh-cw"
              variant="primary"
              size="xs"
              onPress={triggerRescan}
            />
            <Button
              testID="disk-tree-external-dismiss-btn"
              label={t("diskTree.externalChangesDismiss")}
              variant="ghost"
              size="xs"
              onPress={() => externalBannerDismissed.set(true)}
            />
          </View>
        </View>
      </If>

      {/* Main Analyzer Body */}
      <If
        when={progress()?.state === "done" && nodeView() !== null}
        else={
          <View class="flex-1 min-h-0 items-center justify-center gap-3 p-6 bg-background">
            <Icon name="chart-pie" size={32} tone="primary" />
            <If
              when={progress()?.state === "error"}
              else={
                <If
                  when={progress()?.state === "cancelled"}
                  else={
                    <>
                      <Text class="text-sm font-semibold text-foreground">
                        {t("diskTree.scanning", { path: props.rootPath })}
                      </Text>
                      <If when={progress()}>
                        {(p) => (
                          <Text class="text-xs text-muted-foreground tabular-nums">
                            {t("diskTree.scanProgress", {
                              files: p().scannedFiles.toLocaleString(),
                              dirs: p().scannedDirs.toLocaleString(),
                              size: formatBytes(p().scannedBytes),
                            })}
                          </Text>
                        )}
                      </If>
                      <Button
                        label={t("diskTree.cancelScan")}
                        variant="outline"
                        size="sm"
                        onPress={cancelCurrentScan}
                      />
                    </>
                  }
                >
                  <Text class="text-sm font-medium text-foreground">
                    {t("diskTree.scanCancelled")}
                  </Text>
                  <Button
                    label={t("diskTree.retryScan")}
                    icon="refresh-cw"
                    variant="outline"
                    size="sm"
                    onPress={triggerRescan}
                  />
                </If>
              }
            >
              <Text class="text-sm font-medium text-destructive">
                {progress()?.error ?? statusMsg() ?? t("diskTree.scanFailed")}
              </Text>
              <Button
                label={t("diskTree.retryScan")}
                icon="refresh-cw"
                variant="outline"
                size="sm"
                onPress={triggerRescan}
              />
            </If>
          </View>
        }
      >
        <If when={viewMode() === "duplicates"}>
          <DiskTreeDuplicatesPanel
            scanId={nodeView()!.scanId}
            focusedPath={focusedPath()}
            workers={liveWorkers}
            initialJobId={(activeTabKey ? getDiskTreeSession(activeTabKey)?.dedupeJobId : null) ?? null}
            initialScopePath={
              (activeTabKey ? getDiskTreeSession(activeTabKey)?.dedupeScopePath : null) ?? null
            }
            initialMinSizeBytes={
              (activeTabKey ? getDiskTreeSession(activeTabKey)?.dedupeMinSizeBytes : 0) ?? 0
            }
            statusMsg={statusMsg()}
            onSessionPatch={(patch) => {
              if (activeTabKey) updateDiskTreeSession(activeTabKey, patch);
            }}
            onPathsRemovedFromArena={handleArenaPathsRemoved}
            onSelfMutation={suppressSelfMutation}
            onBusyChange={(busy) => dedupeBusy.set(busy)}
            onStatusMsg={(msg) => statusMsg.set(msg)}
          />
        </If>
        <If when={viewMode() === "health"}>
          <DiskTreeHealthPanel
            scanId={nodeView()!.scanId}
            focusedPath={focusedPath()}
            arenaVersion={arenaVersion()}
            statusMsg={statusMsg()}
            onDrillInAnalyzer={(path) => {
              selectViewMode("analyzer");
              drillTo(path);
            }}
            onPathsRemovedFromArena={handleArenaPathsRemoved}
            onSelfMutation={suppressSelfMutation}
            onStatusMsg={(msg) => statusMsg.set(msg)}
          />
        </If>
        <If when={viewMode() === "analyzer"}>
        <ResizablePanelGroup
          axis="horizontal"
          class="flex-1 min-h-0"
          handleClass="bg-border group-hover:bg-primary/50 group-active:bg-primary transition-colors"
          handleThumbClass="h-8 w-[3px] rounded-full bg-muted-foreground opacity-0 group-hover:opacity-50 transition"
          handleAccessibilityLabel={t("diskTree.resizeList")}
        >
          {/* Left Panel: Ranked Folders / Files & Largest Files */}
          <ResizablePanel fixed size={360} minSize={260} maxSize={520}>
            <View class="flex-1 min-h-0 border-r border-border bg-card">
              <View class="h-9 shrink-0 flex-row items-center gap-1 border-b border-border px-2.5">
                <View class="flex-1 flex-row items-center gap-0.5 rounded-(--radius) bg-muted/60 p-0.5">
                  <BaseButton
                    selected={listTab() === "items"}
                    accessibilityLabel={t("diskTree.itemsTabA11y")}
                    onPress={() => selectListTab("items")}
                    class={`h-6 flex-1 items-center justify-center rounded-sm px-2 focus-visible:outline-none ${
                      listTab() === "items"
                        ? "bg-card shadow-2xs"
                        : "hover:bg-muted"
                    } ${MOTION_CLASSES.hoverWash}`}
                  >
                    <Text
                      class={`text-xs ${
                        listTab() === "items"
                          ? "font-semibold text-foreground"
                          : "font-medium text-muted-foreground"
                      }`}
                    >
                      {t("diskTree.itemsTab")}
                    </Text>
                  </BaseButton>
                  <BaseButton
                    selected={listTab() === "largest"}
                    accessibilityLabel={
                      diskTreeMetric() === "files"
                        ? t("diskTree.mostFilesTabA11y")
                        : t("diskTree.largestTabA11y")
                    }
                    onPress={() => selectListTab("largest")}
                    class={`h-6 flex-1 items-center justify-center rounded-sm px-2 focus-visible:outline-none ${
                      listTab() === "largest"
                        ? "bg-card shadow-2xs"
                        : "hover:bg-muted"
                    } ${MOTION_CLASSES.hoverWash}`}
                  >
                    <Text
                      class={`text-xs ${
                        listTab() === "largest"
                          ? "font-semibold text-foreground"
                          : "font-medium text-muted-foreground"
                      }`}
                    >
                      {diskTreeMetric() === "files"
                        ? t("diskTree.sortMostFiles")
                        : t("diskTree.largestTab")}
                    </Text>
                  </BaseButton>
                </View>
              </View>

              <View class="h-9 shrink-0 flex-row items-center gap-1.5 border-b border-border px-2.5">
                <Icon name="search" size={13} tone="muted" />
                <BaseInput
                  ref={(r) => (filterInputRef = r)}
                  testID="disk-tree-filter-input"
                  accessibilityLabel={t("diskTree.filterA11y")}
                  placeholder={t("diskTree.filterPlaceholder")}
                  returnKeyType="search"
                  value={filterQuery()}
                  onChange={({ value }) => setFilterQueryValue(value)}
                  class="flex-1 h-7 bg-transparent px-1 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
                />
                <If when={isFilterActive()}>
                  <IconButton
                    icon="x"
                    size="xs"
                    accessibilityLabel={t("diskTree.clearFilterA11y")}
                    tooltip={t("common.clearFilter")}
                    onPress={clearFilters}
                  />
                </If>
              </View>

              <View class="flex-1 min-h-0">
                <If
                  when={isFilterActive()}
                  else={
                    <If
                      when={listTab() === "items"}
                  else={
                    <If
                      when={diskTreeMetric() === "files"}
                      else={
                        <If
                          when={(nodeView()?.largestFiles.length ?? 0) > 0}
                          else={
                            <View class="flex-1 py-8 items-center justify-center">
                              <Text class="text-xs text-muted-foreground">
                                {t("diskTree.noFilesFound")}
                              </Text>
                            </View>
                          }
                        >
                          <List
                            ref={(r) => (largestListRef = r)}
                            each={nodeView()?.largestFiles ?? []}
                            keyExtractor={(f) => f.path}
                            estimatedItemSize={54}
                            class="flex-1 min-h-0"
                            contentClass="p-2 gap-1"
                          >
                            {(file) => {
                              const barWidth = (): `${number}%` =>
                                `${Math.max(4, Math.round((file().size / maxLargestSize()) * 100))}%`;
                              const barColor = () =>
                                categoryColorHex(file().category);
                              return (
                                <DiskLargestRow
                                  file={file()}
                                  barWidth={barWidth()}
                                  barColor={barColor()}
                                  onReveal={() => void revealPathInExplorer(file().path)}
                                  onOpenTerminal={() => openInTerminal(file().parentPath)}
                                  onCopyPath={() => void copyPathsToClipboard([file().path])}
                                  onTrash={() => trashFromAnalyzer(file().path, file().name)}
                                />
                              );
                            }}
                          </List>
                        </If>
                      }
                    >
                      <If
                        when={(nodeView()?.crowdedFolders.length ?? 0) > 0}
                        else={
                          <View class="flex-1 py-8 items-center justify-center">
                            <Text class="text-xs text-muted-foreground">
                              {t("diskTree.noSubfoldersWithFiles")}
                            </Text>
                          </View>
                        }
                      >
                        <List
                          ref={(r) => (crowdedListRef = r)}
                          each={nodeView()?.crowdedFolders ?? []}
                          keyExtractor={(f) => f.path}
                          estimatedItemSize={54}
                          class="flex-1 min-h-0"
                          contentClass="p-2 gap-1"
                        >
                          {(folder) => {
                            const nowSecs = Math.floor(Date.now() / 1000);
                            const barWidth = (): `${number}%` =>
                              `${Math.max(4, Math.round((folder().directFiles / maxCrowdedDirectFiles()) * 100))}%`;
                            const barColor = () =>
                              isAgeSort()
                                ? ageColorHex(folder().modifiedSecs, nowSecs)
                                : categoryColorHex("folder");
                            return (
                              <DiskCrowdedFolderRow
                                folder={folder()}
                                barWidth={barWidth()}
                                barColor={barColor()}
                                onDrill={() => drillTo(folder().path)}
                                onReveal={() => void revealPathInExplorer(folder().path)}
                                onOpenTerminal={() => openInTerminal(folder().path)}
                                onCopyPath={() => void copyPathsToClipboard([folder().path])}
                                onTrash={() => trashFromAnalyzer(folder().path, folder().name)}
                              />
                            );
                          }}
                        </List>
                      </If>
                    </If>
                  }
                >
                  <If
                    when={(nodeView()?.children.length ?? 0) > 0}
                    else={
                      <View class="flex-1 py-8 items-center justify-center">
                        <Text class="text-xs text-muted-foreground">{t("diskTree.emptyFolder")}</Text>
                      </View>
                    }
                  >
                    <List
                      ref={(r) => (itemsListRef = r)}
                      each={nodeView()?.children ?? []}
                      keyExtractor={(c) => c.path}
                      estimatedItemSize={44}
                      class="flex-1 min-h-0"
                      contentClass="p-2 gap-1"
                    >
                      {(child) => {
                        const nowSecs = Math.floor(Date.now() / 1000);
                        const metric = () => diskTreeMetric();
                        const ageSorted = () => isAgeSort();
                        const itemWeight = () =>
                          metric() === "files" ? child().fileCount : child().size;
                        const barWidth = (): `${number}%` =>
                          `${Math.max(3, Math.round((itemWeight() / maxChildWeight()) * 100))}%`;
                        const barColor = () =>
                          ageSorted()
                            ? ageColorHex(child().modifiedSecs, nowSecs)
                            : childColorHex(child().path);
                        const primaryStat = () =>
                          metric() === "files"
                            ? t("diskTree.filesCount", { count: child().fileCount.toLocaleString() })
                            : formatBytes(child().size);
                        const secondaryStat = () =>
                          ageSorted()
                            ? formatRelativeAge(child().modifiedSecs, nowSecs)
                            : `${(child().shareOfParent * 100).toFixed(1)}%`;
                        return (
                          <DiskChildRow
                            item={child()}
                            primaryStat={primaryStat()}
                            secondaryStat={secondaryStat()}
                            barWidth={barWidth()}
                            barColor={barColor()}
                            highlighted={hoveredTopPath() === child().path}
                            onPress={() => {
                              if (child().isDir) {
                                drillTo(child().path);
                              } else {
                                void revealPathInExplorer(child().path);
                              }
                            }}
                            onDrill={() => drillTo(child().path)}
                            onReveal={() => void revealPathInExplorer(child().path)}
                            onOpenTerminal={() => openInTerminal(child().path)}
                            onCopyPath={() => void copyPathsToClipboard([child().path])}
                            onTrash={() => trashFromAnalyzer(child().path, child().name)}
                          />
                        );
                      }}
                      </List>
                    </If>
                  </If>
                  }
                >
                  <View class="flex-1 min-h-0">
                    <View class="h-7 shrink-0 flex-row items-center justify-between gap-2 border-b border-border bg-muted/35 px-2.5">
                      <Text class="truncate text-[11px] text-muted-foreground tabular-nums">
                        {(searchResult()?.totalMatches ?? 0) === 1
                          ? t("diskTree.matchOne", { size: formatBytes(searchResult()?.totalBytes ?? 0) })
                          : t("diskTree.matchMany", {
                              count: (searchResult()?.totalMatches ?? 0).toLocaleString(),
                              size: formatBytes(searchResult()?.totalBytes ?? 0),
                            })}
                      </Text>
                      <View class="flex-row items-center gap-1.5">
                        <If when={selectedCategory()}>
                          {(cat) => (
                            <View class="rounded-sm bg-accent px-1.5 py-0.5">
                              <Text class="text-[11px] font-medium text-foreground capitalize">
                                {localizedDiskCategoryLabel(cat(), cat())}
                              </Text>
                            </View>
                          )}
                        </If>
                        <BaseButton
                          accessibilityLabel={t("diskTree.resetFiltersA11y")}
                          onPress={clearFilters}
                          class="rounded-sm px-1.5 py-0.5 hover:bg-muted focus-visible:outline-none"
                        >
                          <Text class="text-[11px] text-primary">{t("common.clear")}</Text>
                        </BaseButton>
                      </View>
                    </View>
                    <If
                      when={(searchResult()?.items.length ?? 0) > 0}
                      else={
                        <View class="flex-1 gap-2 py-8 items-center justify-center">
                          <Text class="text-xs text-muted-foreground">
                            {t("diskTree.noMatchingFiles")}
                          </Text>
                          <Button
                            label={t("common.clearFilter")}
                            variant="outline"
                            size="xs"
                            onPress={clearFilters}
                          />
                        </View>
                      }
                    >
                      <List
                        each={searchResult()?.items ?? []}
                        keyExtractor={(f) => f.path}
                        estimatedItemSize={54}
                        class="flex-1 min-h-0"
                        contentClass="p-2 gap-1"
                      >
                        {(file) => {
                          const barWidth = (): `${number}%` =>
                            `${Math.max(4, Math.round((file().size / maxSearchResultSize()) * 100))}%`;
                          const barColor = () =>
                            categoryColorHex(file().category);
                          return (
                            <DiskLargestRow
                              file={file()}
                              barWidth={barWidth()}
                              barColor={barColor()}
                              onReveal={() => void revealPathInExplorer(file().path)}
                              onOpenTerminal={() => openInTerminal(file().parentPath)}
                              onCopyPath={() => void copyPathsToClipboard([file().path])}
                              onTrash={() => trashFromAnalyzer(file().path, file().name)}
                            />
                          );
                        }}
                      </List>
                    </If>
                  </View>
                </If>
              </View>
            </View>
          </ResizablePanel>

          {/* Right Panel: Interactive Squarified Treemap + Category Strip */}
          <ResizablePanel minSize={360}>
            <DiskTreeTreemapPanel
              nodeView={nodeView()}
              focusedPath={focusedPath()}
              treemapRows={treemapRows()}
              treemapTreeKey={treemapTreeKey()}
              vizPalette={vizPalette()}
              hoveredRow={hoveredRow()}
              contextRow={contextRow()}
              canStepUp={canStepUp()}
              isAgeSort={isAgeSort()}
              selectedCategory={selectedCategory()}
              statusMsg={statusMsg()}
              onHoverIndexChange={(idx) => hoveredIndex.set(idx)}
              onCaptureContextRow={(row) => contextRow.set(row)}
              onDrill={drillTo}
              onGoParent={goParentNode}
              onRescan={triggerRescan}
              onTrash={trashFromAnalyzer}
              onToggleCategoryFilter={toggleCategoryFilter}
            />
          </ResizablePanel>
        </ResizablePanelGroup>
        </If>
      </If>
    </View>
  );
}
