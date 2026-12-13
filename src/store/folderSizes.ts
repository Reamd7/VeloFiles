// Asynchronous cached folder-size calculation store for Details view and StatusBar.
import { FileSystem, type FileEntry } from "explorer-fs";
import { signal } from "nsh";

export interface CachedFolderSize {
  bytes: number;
  fileCount: number;
  modifiedMs: number;
}

const MAX_CACHE_ENTRIES = 2000;
const FOLDER_SIZE_POLL_MS = 50;

const sizeCache = new Map<string, CachedFolderSize>();
const _folderSizesVersion = signal(0);
const _calculatingPaths = signal<Record<string, boolean>>({});
// Non-reactive ref-counted mirror so effects calling `calculateFolderSizes` never subscribe
// to `_calculatingPaths` (which would otherwise form a reactive read/write feedback loop).
const calculatingKeyCounts = new Map<string, number>();

interface ActiveChannelJob {
  jobId: number;
  timer: ReturnType<typeof setInterval> | null;
  pendingKeys: string[];
  modifiedByKey: Map<string, number>;
}

const activeChannels = new Map<string, ActiveChannelJob>();

function normalizeKey(path: string): string {
  return path.trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

function parentKeyOf(key: string): string | null {
  const idx = key.lastIndexOf("\\");
  if (idx <= 0) return null;
  if (key.startsWith("\\\\")) {
    const rest = key.slice(2);
    const firstSep = rest.indexOf("\\");
    if (firstSep === -1 || idx <= firstSep + 2) return null;
  }
  return key.slice(0, idx);
}

function setCacheEntry(key: string, entry: CachedFolderSize) {
  if (sizeCache.has(key)) {
    sizeCache.delete(key);
  }
  sizeCache.set(key, entry);
  while (sizeCache.size > MAX_CACHE_ENTRIES) {
    const oldest = sizeCache.keys().next().value;
    if (oldest === undefined) break;
    sizeCache.delete(oldest);
  }
}

function updateCalculatingKeys(keys: string[], active: boolean) {
  if (keys.length === 0) return;
  let signalChanged = false;
  for (const k of keys) {
    const prevCount = calculatingKeyCounts.get(k) ?? 0;
    if (active) {
      calculatingKeyCounts.set(k, prevCount + 1);
      if (prevCount === 0) signalChanged = true;
    } else if (prevCount <= 1) {
      if (prevCount === 1) {
        calculatingKeyCounts.delete(k);
        signalChanged = true;
      }
    } else {
      calculatingKeyCounts.set(k, prevCount - 1);
    }
  }
  if (!signalChanged) return;
  _calculatingPaths.update((prev) => {
    const next = { ...prev };
    let changed = false;
    for (const k of keys) {
      const nowActive = (calculatingKeyCounts.get(k) ?? 0) > 0;
      if (nowActive) {
        if (!next[k]) {
          next[k] = true;
          changed = true;
        }
      } else if (next[k]) {
        delete next[k];
        changed = true;
      }
    }
    return changed ? next : prev;
  });
}

function stopChannel(channel: string) {
  const existing = activeChannels.get(channel);
  if (!existing) return;
  activeChannels.delete(channel);
  if (existing.timer !== null) {
    clearInterval(existing.timer);
  }
  FileSystem.releaseFolderSizeJob(existing.jobId);
  if (existing.pendingKeys.length > 0) {
    const remaining = existing.pendingKeys;
    existing.pendingKeys = [];
    updateCalculatingKeys(remaining, false);
  }
}

/** Reactive signal incremented whenever cached folder sizes update or clear. */
export const folderSizesVersion = () => _folderSizesVersion();

/** Returns cached recursive size for `path` (or `null` when uncached or mtime changed). */
export function folderSizeFor(path: string, modifiedMs?: number): CachedFolderSize | null {
  void _folderSizesVersion();
  const cached = sizeCache.get(normalizeKey(path));
  if (!cached) return null;
  if (modifiedMs !== undefined && cached.modifiedMs !== modifiedMs) {
    return null;
  }
  return cached;
}

/** Returns `true` while a background folder-size calculation is active for `path`. */
export function isFolderSizeCalculating(path: string): boolean {
  return Boolean(_calculatingPaths()[normalizeKey(path)]);
}

/** Cancels any active folder-size calculation running on `channel`. */
export function cancelFolderSizeChannel(channel: string) {
  stopChannel(channel);
}

/** Invalidates cached folder sizes for `dirPath` and nested child directories under it. */
export function invalidateFolderSizesForDir(dirPath: string) {
  const dirKey = normalizeKey(dirPath);
  if (!dirKey) return;
  const prefix = `${dirKey}\\`;
  let removed = false;
  for (const key of Array.from(sizeCache.keys())) {
    if (key === dirKey || key.startsWith(prefix)) {
      sizeCache.delete(key);
      removed = true;
    }
  }
  if (removed) {
    _folderSizesVersion.update((n) => n + 1);
  }
}

/**
 * Surgically invalidates cached folder sizes for mutated `paths` (each path + its descendants)
 * and their ancestor directories (exact ancestor keys only), preserving untouched sibling folders.
 */
export function invalidateFolderSizesForPaths(paths: readonly string[]) {
  if (paths.length === 0 || sizeCache.size === 0) return;
  const subtreeKeys: string[] = [];
  const exactKeys = new Set<string>();
  const seenTargets = new Set<string>();

  for (const raw of paths) {
    const key = normalizeKey(raw);
    if (!key || seenTargets.has(key)) continue;
    seenTargets.add(key);
    subtreeKeys.push(key);
    exactKeys.add(key);

    let ancestor = parentKeyOf(key);
    while (ancestor) {
      exactKeys.add(ancestor);
      ancestor = parentKeyOf(ancestor);
    }
  }

  if (subtreeKeys.length === 0) return;
  const prefixes = subtreeKeys.map((k) => `${k}\\`);

  let removed = false;
  for (const key of Array.from(sizeCache.keys())) {
    if (exactKeys.has(key) || prefixes.some((prefix) => key.startsWith(prefix))) {
      sizeCache.delete(key);
      removed = true;
    }
  }
  if (removed) {
    _folderSizesVersion.update((n) => n + 1);
  }
}

/** Clears all cached folder sizes without stopping active jobs. */
export function clearFolderSizeCache() {
  if (sizeCache.size === 0) return;
  sizeCache.clear();
  _folderSizesVersion.update((n) => n + 1);
}

/** Stops all active folder-size timers/workers cleanly on shutdown or reset. */
export function cleanupFolderSizeJobs() {
  for (const ch of Array.from(activeChannels.keys())) {
    stopChannel(ch);
  }
  calculatingKeyCounts.clear();
  _calculatingPaths.set({});
  FileSystem.cancelAllFolderSizeJobs();
}

/** Starts or refreshes recursive size calculation for folder entries on a named channel. */
export function calculateFolderSizes(
  entries: FileEntry[],
  options?: { force?: boolean; channel?: string },
) {
  const force = options?.force ?? false;
  const channel = options?.channel ?? "manual";
  const dirs = entries.filter((e) => e.isDir);
  if (dirs.length === 0) {
    if (force) stopChannel(channel);
    return;
  }

  const seenKeys = new Set<string>();
  const uncachedDirs: FileEntry[] = [];
  let hasUnscheduledDir = false;

  for (const entry of dirs) {
    const key = normalizeKey(entry.path);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (!force) {
      const cached = sizeCache.get(key);
      if (cached && cached.modifiedMs === entry.modifiedMs) {
        continue;
      }
      if (!calculatingKeyCounts.has(key)) {
        hasUnscheduledDir = true;
      }
    } else {
      hasUnscheduledDir = true;
    }
    uncachedDirs.push(entry);
  }

  if (!hasUnscheduledDir || uncachedDirs.length === 0) {
    return;
  }

  // Stop any previous job on this channel first, then re-filter against other channels' active keys
  // so restarting this channel never drops its own still-pending folders or collides with another pane.
  stopChannel(channel);

  const queuedDirs: FileEntry[] = [];
  const modifiedByKey = new Map<string, number>();
  for (const entry of uncachedDirs) {
    const key = normalizeKey(entry.path);
    if (!force && calculatingKeyCounts.has(key)) {
      continue;
    }
    queuedDirs.push(entry);
    modifiedByKey.set(key, entry.modifiedMs);
  }

  if (queuedDirs.length === 0) {
    return;
  }

  const pendingKeys = queuedDirs.map((e) => normalizeKey(e.path));
  updateCalculatingKeys(pendingKeys, true);

  const jobId = FileSystem.startFolderSizeJob(queuedDirs.map((e) => e.path));
  const record: ActiveChannelJob = {
    jobId,
    timer: null,
    pendingKeys,
    modifiedByKey,
  };

  const pollOnce = () => {
    const current = activeChannels.get(channel);
    if (!current || current.jobId !== jobId) return;

    const snap = FileSystem.pollFolderSizeJob(jobId);
    if (!snap) {
      stopChannel(channel);
      return;
    }

    if (snap.newlyCompleted.length > 0) {
      const doneKeys: string[] = [];
      for (const item of snap.newlyCompleted) {
        const key = normalizeKey(item.path);
        const modMs = record.modifiedByKey.get(key) ?? 0;
        setCacheEntry(key, {
          bytes: item.bytes,
          fileCount: item.fileCount,
          modifiedMs: modMs,
        });
        doneKeys.push(key);
      }
      if (doneKeys.length > 0) {
        const doneSet = new Set(doneKeys);
        record.pendingKeys = record.pendingKeys.filter((k) => !doneSet.has(k));
        updateCalculatingKeys(doneKeys, false);
      }
      _folderSizesVersion.update((n) => n + 1);
    }

    if (snap.done) {
      stopChannel(channel);
    }
  };

  activeChannels.set(channel, record);
  record.timer = setInterval(pollOnce, FOLDER_SIZE_POLL_MS);
}
