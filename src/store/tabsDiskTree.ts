// Per-window DiskTree scan session lifecycle registry and in-explorer full-disk search executor.
import { DiskTree } from "disk-tree";
import { FileSystem, type FileEntry } from "explorer-fs";
import { QuickSearch } from "quick-search";
import {
  diskTreeTargetFromPath,
  isNonDirectoryPath,
  type DiskTreeTabSession,
  type ExplorerTab,
} from "./tabsHelpers";

export interface GlobalSearchResultPayload {
  query: string;
  entries: FileEntry[];
  elapsedMs: number;
  totalIndexed: number;
}

function tabStillHasDiskTreeRoot(tab: ExplorerTab, rootPath: string): boolean {
  const expected = rootPath.toLowerCase();
  const leftRoot = diskTreeTargetFromPath(tab.left.path);
  if (leftRoot !== null && leftRoot.toLowerCase() === expected) return true;
  if (tab.dualPane) {
    const rightRoot = diskTreeTargetFromPath(tab.right.path);
    if (rightRoot !== null && rightRoot.toLowerCase() === expected) return true;
  }
  return false;
}

export function createDiskTreeSessionRegistry() {
  const sessions = new Map<string, DiskTreeTabSession>();

  function pruneDiskTreeSessions(tabList: ExplorerTab[]) {
    if (sessions.size === 0) return;
    for (const [tabId, session] of Array.from(sessions.entries())) {
      const tab = tabList.find((t) => t.id === tabId);
      if (!tab || !tabStillHasDiskTreeRoot(tab, session.rootPath)) {
        sessions.delete(tabId);
        DiskTree.releaseScan(session.scanId);
      }
    }
  }

  function getDiskTreeSession(tabId: string): DiskTreeTabSession | undefined {
    return sessions.get(tabId);
  }

  function setDiskTreeSession(tabId: string, session: DiskTreeTabSession): void {
    const prev = sessions.get(tabId);
    if (prev && prev.scanId !== session.scanId) {
      DiskTree.releaseScan(prev.scanId);
    }
    sessions.set(tabId, session);
  }

  function updateDiskTreeSession(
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
  ): void {
    const cur = sessions.get(tabId);
    if (!cur) return;
    if (
      patch.dedupeJobId !== undefined &&
      cur.dedupeJobId != null &&
      cur.dedupeJobId !== patch.dedupeJobId
    ) {
      DiskTree.releaseDedupeScan(cur.dedupeJobId);
    }
    sessions.set(tabId, { ...cur, ...patch });
  }

  function releaseDiskTreeSession(tabId: string): void {
    const cur = sessions.get(tabId);
    if (!cur) return;
    sessions.delete(tabId);
    DiskTree.releaseScan(cur.scanId);
  }

  function clearOwnDiskTreeSessions(): void {
    for (const session of sessions.values()) {
      DiskTree.releaseScan(session.scanId);
    }
    sessions.clear();
  }

  return {
    pruneDiskTreeSessions,
    getDiskTreeSession,
    setDiskTreeSession,
    updateDiskTreeSession,
    releaseDiskTreeSession,
    clearOwnDiskTreeSessions,
  };
}

export async function executeGlobalSearchQuery(options: {
  rawQuery: string;
  dirHint: string;
  isDisposed: () => boolean;
  onScheduleRetry: () => void;
}): Promise<GlobalSearchResultPayload> {
  const q = options.rawQuery.trim();
  if (!q) {
    return { query: "", entries: [], elapsedMs: 0, totalIndexed: 0 };
  }
  const st = await QuickSearch.statusAsync();
  if (st.state === "idle" || st.state === "standby") {
    QuickSearch.startIndex([]);
  }
  const dirArg = isNonDirectoryPath(options.dirHint) ? "" : options.dirHint;
  let res = await QuickSearch.searchAsync(q, "files", dirArg, 200);
  let fileHits = res.items.filter((h) => h.kind === "file" || h.kind === "folder");

  if (fileHits.length === 0 && !options.isDisposed()) {
    const latestSt = await QuickSearch.statusAsync();
    if (
      res.totalIndexed === 0 &&
      latestSt.state === "ready" &&
      latestSt.indexedFiles > 0 &&
      !options.isDisposed()
    ) {
      res = await QuickSearch.searchAsync(q, "files", dirArg, 200);
      fileHits = res.items.filter((h) => h.kind === "file" || h.kind === "folder");
    }
    if (
      fileHits.length === 0 &&
      (latestSt.state === "indexing" ||
        latestSt.state === "standby" ||
        latestSt.state === "idle") &&
      !options.isDisposed()
    ) {
      if (latestSt.state === "idle" || latestSt.state === "standby") {
        QuickSearch.startIndex([]);
      }
      options.onScheduleRetry();
    }
  }

  if (fileHits.length === 0) {
    return {
      query: q,
      entries: [],
      elapsedMs: res.elapsedMs,
      totalIndexed: res.totalIndexed,
    };
  }

  const stats = await FileSystem.statEntries(fileHits.map((h) => h.path));
  const statMap = new Map<string, FileEntry>();
  for (const entry of stats) {
    statMap.set(entry.path.toLowerCase(), entry);
  }

  const entries: FileEntry[] = fileHits.map((h) => {
    const found = statMap.get(h.path.toLowerCase());
    if (found) return found;
    return {
      name: h.name,
      path: h.path,
      isDir: h.kind === "folder",
      size: 0,
      modifiedMs: 0,
      extension: h.extension,
      isHidden: false,
      kind: h.kind === "folder" ? "folder" : "file",
    };
  });

  return {
    query: q,
    entries,
    elapsedMs: res.elapsedMs,
    totalIndexed: res.totalIndexed,
  };
}
