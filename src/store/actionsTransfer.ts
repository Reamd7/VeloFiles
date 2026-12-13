// Async file copy/move transfers, paste, dual-pane transfer, and folder drag-drop actions.
import { batch } from "nsh";
import {
  FileSystem,
  type ConflictPolicy,
  type FileEntry,
  type TransferKind,
  type TransferPair,
  type TransferPlanItem,
} from "explorer-fs";
import { isArchiveView } from "../archivePath";
import { fileUrlsToPaths, folderTitleFromPath } from "../format";
import { t } from "../i18n";
import { invalidateFolderSizesForPaths } from "./folderSizes";
import {
  bumpRefreshTickAllWindows,
  dualPaneEnabled,
  isNonDirectoryPath,
  type PaneId,
} from "./tabs";
import { migrateMovedTags } from "./tags";
import {
  askConflictResolution,
  beginBackgroundTask,
  captureActionOrigin,
  clipboard,
  endBackgroundTask,
  refreshSystemClipboard,
  removeActiveTransfer,
  setInternalClipboard,
  showNotice,
  upsertActiveTransfer,
  type ActionOrigin,
} from "./actionsCore";
import { historyRecord, pushUndo } from "./actionsHistory";
import { extractSelectedArchiveItems } from "./actionsArchive";
import { isRecentExternalDragPath } from "./dragDrop";

const TRANSFER_POLL_MS = 40;

export interface TransferBatchOutcome {
  completed: TransferPair[];
  processedCount: number;
  cancelled: boolean;
  error: string | null;
}

function normalizeDirKey(path: string): string {
  return path.replace(/[\\/]+$/, "").toLowerCase();
}

function joinDestPath(destDir: string, name: string): string {
  const sep = destDir.includes("/") && !destDir.includes("\\") ? "/" : "\\";
  return `${destDir.replace(/[\\/]+$/, "")}${sep}${name}`;
}

function isSameOrAncestor(sourcePath: string, destDir: string): boolean {
  const src = sourcePath.replace(/[\\/]+$/, "").toLowerCase();
  const dst = destDir.replace(/[\\/]+$/, "").toLowerCase();
  if (!src || !dst) return false;
  return src === dst || dst.startsWith(`${src}\\`) || dst.startsWith(`${src}/`);
}

export async function transferEntries(
  kind: TransferKind,
  paths: string[],
  dest: string,
  origin: ActionOrigin = captureActionOrigin(),
): Promise<TransferBatchOutcome> {
  if (!paths.length || !dest || isNonDirectoryPath(dest)) {
    return { completed: [], processedCount: 0, cancelled: false, error: null };
  }
  if (origin.ui.conflictPrompt()) {
    showNotice(t("actions.finishConflictFirst"), true, origin.ui);
    return { completed: [], processedCount: 0, cancelled: false, error: null };
  }

  const destKey = normalizeDirKey(dest);
  const probePaths = new Set<string>();
  const expectedDestByIndex: (string | null)[] = paths.map((src) => {
    probePaths.add(src);
    const parent = FileSystem.parentDir(src) ?? "";
    if (normalizeDirKey(parent) === destKey) return null;
    const dstPath = joinDestPath(dest, folderTitleFromPath(src));
    probePaths.add(dstPath);
    return dstPath;
  });

  const stats = await FileSystem.statEntries(Array.from(probePaths));
  const statByPath = new Map<string, FileEntry>();
  for (const entry of stats) {
    statByPath.set(entry.path.toLowerCase(), entry);
  }

  let totalConflicts = 0;
  for (let i = 0; i < paths.length; i++) {
    const dstPath = expectedDestByIndex[i];
    if (!dstPath) continue;
    if (statByPath.has(paths[i].toLowerCase()) && statByPath.has(dstPath.toLowerCase())) {
      totalConflicts += 1;
    }
  }

  // Stage 1: Resolve all conflict choices before launching background I/O.
  const plan: TransferPlanItem[] = [];
  let applyAllPolicy: ConflictPolicy | null = null;
  let seenConflicts = 0;

  for (let i = 0; i < paths.length; i++) {
    const src = paths[i];
    const dstPath = expectedDestByIndex[i];
    const sameDir = dstPath === null;

    if (sameDir && kind === "move") {
      plan.push({ source: src, policy: "skip" });
      continue;
    }

    let policy: ConflictPolicy = "keepBoth";
    if (!sameDir && dstPath) {
      const srcEntry = statByPath.get(src.toLowerCase());
      const existingEntry = statByPath.get(dstPath.toLowerCase());
      if (srcEntry && existingEntry) {
        seenConflicts += 1;
        if (applyAllPolicy) {
          policy = applyAllPolicy;
        } else {
          const res = await askConflictResolution(
            {
              kind,
              destDir: dest,
              source: srcEntry,
              existing: existingEntry,
              conflictIndex: seenConflicts,
              totalConflicts,
            },
            origin.ui,
          );
          if (res.choice === "cancel") {
            showNotice(t("actions.transferCancelled"), false, origin.ui, { tone: "info" });
            return { completed: [], processedCount: 0, cancelled: true, error: null };
          }
          policy = res.choice;
          if (res.applyAll) {
            applyAllPolicy = policy;
          }
        }
      }
    }
    plan.push({ source: src, policy });
  }

  // Stage 2: Execute chunked copy/move in background thread and stream progress.
  let jobId = 0;
  try {
    jobId = await Promise.resolve(FileSystem.startTransferJob(plan, dest, kind));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showNotice(msg, true, origin.ui);
    return { completed: [], processedCount: 0, cancelled: false, error: msg };
  }

  const taskKey = `transfer:${jobId}`;
  beginBackgroundTask();
  let lastTickAt = Date.now();
  let activeMs = 0;
  let finalSnap: ReturnType<typeof FileSystem.pollTransferJob> = null;

  try {
    while (true) {
      await new Promise<void>((resolve) => setTimeout(resolve, TRANSFER_POLL_MS));
      const now = Date.now();
      const dt = Math.max(0, now - lastTickAt);
      lastTickAt = now;
      const snap = await Promise.resolve(FileSystem.pollTransferJob(jobId));
      if (!snap) {
        finalSnap = null;
        break;
      }
      finalSnap = snap;
      if (snap.state !== "running" && snap.state !== "paused") {
        break;
      }
      const isPaused = snap.state === "paused";
      if (!isPaused) {
        activeMs += dt;
      }
      const elapsedSec = Math.max(0.05, activeMs / 1000);
      const bytesPerSec =
        !isPaused && snap.transferredBytes > 0 ? snap.transferredBytes / elapsedSec : 0;
      upsertActiveTransfer({
        taskKey,
        windowId: origin.windowId,
        jobId,
        kind,
        destDir: dest,
        totalBytes: snap.totalBytes,
        transferredBytes: snap.transferredBytes,
        totalItems: snap.totalItems,
        processedItems: snap.processedItems,
        currentName: snap.currentName,
        bytesPerSec,
        paused: isPaused,
        cancelling: false,
      });
    }
  } finally {
    FileSystem.releaseTransferJob(jobId);
    removeActiveTransfer(taskKey);
    endBackgroundTask(finalSnap?.state === "error");
  }

  if (!finalSnap) {
    showNotice(t("actions.transferCancelled"), false, origin.ui, { tone: "info" });
    return { completed: [], processedCount: 0, cancelled: true, error: null };
  }

  const completed = finalSnap.completed;
  const overwrittenSet = new Set(
    finalSnap.overwrittenDestinations.map((p) => p.toLowerCase()),
  );
  const undoablePairs = completed.filter(
    (pair) => !overwrittenSet.has(pair.to.toLowerCase()),
  );
  const overwrittenCount = finalSnap.overwrittenDestinations.length;
  const skippedCount = finalSnap.skippedCount;
  const processedCount = finalSnap.processedItems;
  const cancelled = finalSnap.state === "cancelled";
  const error = finalSnap.error ?? null;

  if (completed.length > 0) {
    const affectedPaths =
      kind === "move"
        ? completed.flatMap((pair) => [pair.from, pair.to])
        : completed.map((pair) => pair.to);
    invalidateFolderSizesForPaths(affectedPaths);
    batch(() => {
      if (kind === "move") {
        migrateMovedTags(completed);
        origin.tabs.removePathsFromSelection(completed.map((pair) => pair.from));
      }
      if (undoablePairs.length > 0) {
        pushUndo(historyRecord(kind, undoablePairs));
      }
      bumpRefreshTickAllWindows();
    });
  }

  if (error) {
    showNotice(
      kind === "copy"
        ? t("actions.copiedPartialError", {
            done: completed.length,
            total: paths.length,
            error,
          })
        : t("actions.movedPartialError", {
            done: completed.length,
            total: paths.length,
            error,
          }),
      true,
      origin.ui,
    );
  } else if (cancelled) {
    if (completed.length === 0) {
      showNotice(t("actions.transferCancelled"), false, origin.ui, { tone: "info" });
    } else if (kind === "copy") {
      showNotice(
        completed.length === 1
          ? t("actions.copiedBeforeCancelOne")
          : t("actions.copiedBeforeCancelMany", { count: completed.length }),
        false,
        origin.ui,
      );
    } else {
      showNotice(
        completed.length === 1
          ? t("actions.movedBeforeCancelOne")
          : t("actions.movedBeforeCancelMany", { count: completed.length }),
        false,
        origin.ui,
      );
    }
  } else if (completed.length === 0 && skippedCount > 0) {
    showNotice(
      skippedCount === 1
        ? t("actions.skippedOne")
        : t("actions.skippedMany", { count: skippedCount }),
      false,
      origin.ui,
    );
  } else if (completed.length > 0) {
    const details: string[] = [];
    if (overwrittenCount > 0) details.push(t("actions.replacedDetail", { count: overwrittenCount }));
    if (skippedCount > 0) details.push(t("actions.skippedDetail", { count: skippedCount }));
    const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
    const destName = folderTitleFromPath(dest);
    if (kind === "copy") {
      showNotice(
        completed.length === 1
          ? t("actions.copiedToOne", { dest: destName, suffix })
          : t("actions.copiedToMany", { count: completed.length, dest: destName, suffix }),
        false,
        origin.ui,
      );
    } else {
      showNotice(
        completed.length === 1
          ? t("actions.movedToOne", { dest: destName, suffix })
          : t("actions.movedToMany", { count: completed.length, dest: destName, suffix }),
        false,
        origin.ui,
      );
    }
  }

  return { completed, processedCount, cancelled, error };
}

export async function pasteHere(targetPane?: PaneId) {
  const origin = captureActionOrigin();
  const dest = origin.tabs.paneState(targetPane ?? origin.tabs.activePane()).path;
  if (!dest || isNonDirectoryPath(dest)) return;
  const clip = clipboard();
  if (!clip) {
    await transferEntries("copy", await refreshSystemClipboard(), dest, origin);
    return;
  }
  const kind = clip.mode === "cut" ? "move" : "copy";
  const result = await transferEntries(kind, clip.paths, dest, origin);
  if (clip.mode === "cut" && result.processedCount > 0) {
    const remaining = clip.paths.slice(result.processedCount);
    setInternalClipboard(remaining.length ? { mode: "cut", paths: remaining } : null);
  }
}

function transferToOtherPane(kind: TransferKind, sourcePane: PaneId, paths: string[]) {
  if (!dualPaneEnabled()) return;
  const origin = captureActionOrigin();
  const dest = origin.tabs.paneState(sourcePane === "left" ? "right" : "left").path;
  void transferEntries(kind, paths, dest, origin);
}

export function copyToOtherPane(sourcePane: PaneId, paths: string[]) {
  transferToOtherPane("copy", sourcePane, paths);
}

export function moveToOtherPane(sourcePane: PaneId, paths: string[]) {
  transferToOtherPane("move", sourcePane, paths);
}

/** Drops internally dragged local or virtual-archive items (`dragDrop`) onto `destDir`. */
export function dropEntriesToFolder(
  kind: TransferKind,
  paths: string[],
  destDir: string,
  origin: ActionOrigin = captureActionOrigin(),
) {
  if (!destDir || isNonDirectoryPath(destDir) || paths.length === 0) return;

  if (paths.every((p) => isArchiveView(p))) {
    void extractSelectedArchiveItems(paths, destDir);
    return;
  }

  const validPaths = paths.filter((p) => !isArchiveView(p) && !isSameOrAncestor(p, destDir));
  if (validPaths.length > 0) {
    void transferEntries(kind, validPaths, destDir, origin);
  }
}

/** Copies externally dragged local files (`onFileDrop` URIs) into `destDir`. */
export function importDroppedFiles(uris: readonly string[], destDir: string) {
  if (!destDir || isNonDirectoryPath(destDir)) return;
  const destKey = normalizeDirKey(destDir);
  const paths = fileUrlsToPaths(uris).filter((p) => {
    if (isSameOrAncestor(p, destDir)) return false;
    // Ignore dropping an outbound VeloFiles OLE drag back onto its own source directory.
    if (isRecentExternalDragPath(p)) {
      const parent = FileSystem.parentDir(p) ?? "";
      if (normalizeDirKey(parent) === destKey) return false;
    }
    return true;
  });
  void transferEntries("copy", paths, destDir);
}
