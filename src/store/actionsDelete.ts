// Recycle Bin and permanent delete background job workflows.
import { batch } from "nsh";
import { AlertDialog } from "nsh/base";
import { FileSystem, type FileEntry } from "explorer-fs";
import { Git } from "git";
import { OsShell } from "os-shell";
import { isArchiveView } from "../archivePath";
import { formatBytes } from "../format";
import { t } from "../i18n";
import { invalidateFolderSizesForPaths } from "./folderSizes";
import { clearTagsUnderPaths } from "./tags";
import {
  bumpRefreshTickAllWindows,
  bumpTrashVersion,
  refreshGlobalDrives,
} from "./tabs";
import {
  beginBackgroundTask,
  captureActionOrigin,
  endBackgroundTask,
  removeActiveTransfer,
  showNotice,
  upsertActiveTransfer,
  type ActionOrigin,
} from "./actionsCore";

const DELETE_POLL_MS = 40;

export type RecycleFallbackReason =
  | { kind: "tooLarge"; limitBytes: number }
  | { kind: "unavailable" };

export function parseRecycleFallbackError(err: unknown): RecycleFallbackReason | null {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const tooLarge = /RECYCLE_TOO_LARGE:(\d+)/.exec(msg);
  if (tooLarge) {
    return { kind: "tooLarge", limitBytes: Number(tooLarge[1]) || 0 };
  }
  if (msg.includes("RECYCLE_UNAVAILABLE:")) {
    return { kind: "unavailable" };
  }
  return null;
}

export async function promptPermanentDeleteFallback(
  reason: RecycleFallbackReason,
  singleName: string | undefined,
  count: number,
): Promise<boolean> {
  const isSingle = count === 1 && Boolean(singleName);
  let title: string;
  let description: string;
  if (reason.kind === "tooLarge") {
    title = t("actions.recycleTooLargeTitle");
    if (reason.limitBytes > 0) {
      const limit = formatBytes(reason.limitBytes);
      description = isSingle
        ? t("actions.recycleTooLargeOneDesc", { name: singleName!, limit })
        : t("actions.recycleTooLargeManyDesc", { count, limit });
    } else {
      description = isSingle
        ? t("actions.recycleTooLargeUnknownOneDesc", { name: singleName! })
        : t("actions.recycleTooLargeUnknownManyDesc", { count });
    }
  } else {
    title = t("actions.recycleUnavailableTitle");
    description = isSingle
      ? t("actions.recycleUnavailableOneDesc", { name: singleName! })
      : t("actions.recycleUnavailableManyDesc", { count });
  }
  const { action } = await AlertDialog.show({
    title,
    description,
    actions: [
      { id: "cancel", label: t("common.cancel"), role: "cancel" },
      { id: "delete", label: t("common.deletePermanently"), role: "destructive" },
    ],
  });
  return action === "delete";
}

export interface DeleteJobOutcome {
  cancelled: boolean;
  removedTopLevel: string[];
  error: string | null;
}

export async function runPermanentDeleteJob(
  paths: string[],
  targetLabel: string | undefined,
  origin: ActionOrigin = captureActionOrigin(),
): Promise<DeleteJobOutcome> {
  try {
    Git.unwatchUnder(paths);
  } catch {
    // ignore if git module unavailable
  }
  const jobId = await Promise.resolve(FileSystem.startDeleteJob(paths));
  const taskKey = `delete:${jobId}`;
  const startedAt = Date.now();
  let finalSnap: ReturnType<typeof FileSystem.pollDeleteJob> = null;
  try {
    while (true) {
      await new Promise<void>((resolve) => setTimeout(resolve, DELETE_POLL_MS));
      const snap = await Promise.resolve(FileSystem.pollDeleteJob(jobId));
      if (!snap) {
        finalSnap = null;
        break;
      }
      finalSnap = snap;
      if (snap.state !== "running") {
        break;
      }
      const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
      const bytesPerSec = snap.deletedBytes > 0 ? snap.deletedBytes / elapsedSec : 0;
      upsertActiveTransfer({
        taskKey,
        windowId: origin.windowId,
        jobId,
        kind: "delete",
        destDir: "",
        targetLabel,
        totalBytes: snap.totalBytes,
        transferredBytes: snap.deletedBytes,
        totalItems: snap.totalItems,
        processedItems: snap.processedItems,
        currentName: snap.currentName,
        bytesPerSec,
        cancelling: false,
      });
    }
  } finally {
    FileSystem.releaseDeleteJob(jobId);
    removeActiveTransfer(taskKey);
  }
  if (!finalSnap) {
    return { cancelled: true, removedTopLevel: [], error: null };
  }
  return {
    cancelled: finalSnap.state === "cancelled",
    removedTopLevel: finalSnap.removedTopLevel,
    error: finalSnap.error ?? null,
  };
}

export interface TrashJobOutcome {
  cancelled: boolean;
  error: string | null;
}

export async function runTrashJob(
  paths: string[],
  targetLabel: string | undefined,
  origin: ActionOrigin = captureActionOrigin(),
): Promise<TrashJobOutcome> {
  try {
    Git.unwatchUnder(paths);
  } catch {
    // ignore if git module unavailable
  }
  const jobId = await Promise.resolve(OsShell.startTrashJob(paths));
  const taskKey = `trash:${jobId}`;
  const startedAt = Date.now();
  let finalSnap: ReturnType<typeof OsShell.pollTrashJob> = null;
  try {
    while (true) {
      await new Promise<void>((resolve) => setTimeout(resolve, DELETE_POLL_MS));
      const snap = await Promise.resolve(OsShell.pollTrashJob(jobId));
      if (!snap) {
        finalSnap = null;
        break;
      }
      finalSnap = snap;
      if (snap.state !== "running") {
        break;
      }
      const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
      const bytesPerSec = snap.processedBytes > 0 ? snap.processedBytes / elapsedSec : 0;
      upsertActiveTransfer({
        taskKey,
        windowId: origin.windowId,
        jobId,
        kind: "trash",
        destDir: "",
        targetLabel,
        totalBytes: snap.totalBytes,
        transferredBytes: snap.processedBytes,
        totalItems: snap.totalItems,
        processedItems: snap.processedItems,
        currentName: snap.currentName,
        bytesPerSec,
        cancelling: false,
      });
    }
  } finally {
    OsShell.releaseTrashJob(jobId);
    removeActiveTransfer(taskKey);
  }
  if (!finalSnap) {
    return { cancelled: true, error: null };
  }
  return {
    cancelled: finalSnap.state === "cancelled",
    error: finalSnap.error ?? null,
  };
}

export async function confirmDelete(overrideEntries?: FileEntry[], permanent = false) {
  const origin = captureActionOrigin();
  const targets = overrideEntries ?? origin.tabs.selectedEntries();
  if (targets.length === 0) return;
  if (targets.some((e) => isArchiveView(e.path))) return;

  const isSingle = targets.length === 1;
  const targetLabel = isSingle ? targets[0].name : undefined;

  // Move to Recycle Bin is reversible and runs immediately (matching Windows 11 Explorer);
  // permanent deletion (Shift+Delete) always requires explicit confirmation.
  if (permanent) {
    const title = isSingle
      ? t("actions.deletePermOneTitle", { name: targets[0].name })
      : t("actions.deletePermManyTitle", { count: targets.length });
    const { action } = await AlertDialog.show({
      title,
      description: t("actions.deletePermDesc"),
      actions: [
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
        { id: "delete", label: t("common.deletePermanently"), role: "destructive" },
      ],
    });
    if (action !== "delete") return;
  }
  const paths = targets.map((e) => e.path);
  let failed = false;
  let deletedPermanently = permanent;
  let cancelled = false;
  let removedPaths: string[] = paths;
  beginBackgroundTask();
  try {
    if (permanent) {
      const res = await runPermanentDeleteJob(paths, targetLabel, origin);
      cancelled = res.cancelled;
      removedPaths = res.removedTopLevel;
      if (res.error) throw new Error(res.error);
    } else {
      const trashRes = await runTrashJob(paths, targetLabel, origin);
      cancelled = trashRes.cancelled;
      if (trashRes.error) {
        const fallback = parseRecycleFallbackError(trashRes.error);
        if (!fallback) throw new Error(trashRes.error);
        const allowPerm = await promptPermanentDeleteFallback(
          fallback,
          targetLabel,
          targets.length,
        );
        if (!allowPerm) return;
        const permRes = await runPermanentDeleteJob(paths, targetLabel, origin);
        cancelled = permRes.cancelled;
        removedPaths = permRes.removedTopLevel;
        deletedPermanently = true;
        if (permRes.error) throw new Error(permRes.error);
      }
    }
    invalidateFolderSizesForPaths(paths);
    batch(() => {
      if (removedPaths.length > 0) {
        origin.tabs.removePathsFromSelection(removedPaths);
        if (deletedPermanently) {
          clearTagsUnderPaths(removedPaths);
        }
      }
      void refreshGlobalDrives();
      bumpRefreshTickAllWindows();
      bumpTrashVersion();
    });
    if (cancelled) {
      showNotice(
        deletedPermanently ? t("actions.deleteCancelled") : t("actions.trashCancelled"),
        false,
        origin.ui,
      );
      return;
    }
    showNotice(
      deletedPermanently
        ? targets.length === 1
          ? t("actions.deletedPermOne")
          : t("actions.deletedPermMany", { count: targets.length })
        : targets.length === 1
          ? t("actions.trashedOne")
          : t("actions.trashedMany", { count: targets.length }),
      false,
      origin.ui,
    );
  } catch (err) {
    failed = true;
    showNotice(err instanceof Error ? err.message : String(err), true, origin.ui);
  } finally {
    endBackgroundTask(failed);
  }
}
