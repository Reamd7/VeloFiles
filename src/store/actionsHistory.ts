// Undo/Redo history stack, two-phase transactional batch rename, and file/folder creation actions.
import { batch, signal } from "nsh";
import { FileSystem, type FileEntry, type TransferPair } from "explorer-fs";
import { folderTitleFromPath } from "../format";
import { localizeNativeError, t } from "../i18n";
import { isArchiveView } from "../archivePath";
import { invalidateFolderSizesForPaths } from "./folderSizes";
import { migrateMovedTags } from "./tags";
import {
  activePane,
  bumpRefreshTick,
  bumpRefreshTickAllWindows,
  isNonDirectoryPath,
  isVirtualView,
  paneState,
  primarySelectedEntry,
  selectedEntries,
  selectOnly,
  updatePane,
  type PaneId,
} from "./tabs";
import {
  beginBackgroundTask,
  captureActionOrigin,
  currentUi,
  endBackgroundTask,
  inlineRename,
  inlineRenameDraft,
  setDialogState,
  setInlineRenameState,
  showNotice,
  type UndoRecord,
} from "./actionsCore";

const MAX_UNDO_STACK = 50;

const _undoStack = signal<UndoRecord[]>([]);
const _redoStack = signal<UndoRecord[]>([]);

export const canUndo = () => _undoStack().length > 0;
export const canRedo = () => _redoStack().length > 0;
export const undoLabel = () => {
  const s = _undoStack();
  return s.length > 0 ? s[s.length - 1].label : "";
};
export const redoLabel = () => {
  const s = _redoStack();
  return s.length > 0 ? s[s.length - 1].label : "";
};

export function pushUndo(record: UndoRecord) {
  batch(() => {
    _undoStack.update((stack) => [...stack.slice(-(MAX_UNDO_STACK - 1)), record]);
    _redoStack.set([]);
  });
}

export function historyRecord(kind: UndoRecord["kind"], pairs: TransferPair[]): UndoRecord {
  const first = pairs[0];
  let label = "";
  if (kind === "rename") {
    label =
      pairs.length === 1
        ? t("actions.histRenameOne", {
            from: folderTitleFromPath(first.from),
            to: folderTitleFromPath(first.to),
          })
        : t("actions.histBatchRename", { count: pairs.length });
  } else if (kind === "copy") {
    label =
      pairs.length === 1
        ? t("actions.histCopyOne", { name: folderTitleFromPath(first.to) })
        : t("actions.histCopyMany", { count: pairs.length });
  } else {
    label =
      pairs.length === 1
        ? t("actions.histMoveOne", { name: folderTitleFromPath(first.to) })
        : t("actions.histMoveMany", { count: pairs.length });
  }
  return { kind, pairs, label };
}

let batchTempSeq = 1;

function executeTwoPhaseRenames(items: { from: string; toName: string }[]): TransferPair[] {
  if (items.length === 0) return [];
  const staged: { originalFrom: string; tempPath: string; toName: string }[] = [];
  const stamp = Date.now();
  try {
    for (let i = 0; i < items.length; i++) {
      const { from, toName } = items[i];
      const tempName = `.velofiles_batch_tmp_${stamp}_${i}_${batchTempSeq++}`;
      const tempPath = FileSystem.renameEntry(from, tempName);
      staged.push({ originalFrom: from, tempPath, toName });
    }
  } catch (err) {
    for (let i = staged.length - 1; i >= 0; i--) {
      const s = staged[i];
      try {
        FileSystem.renameEntry(s.tempPath, folderTitleFromPath(s.originalFrom));
      } catch {
        // Best-effort rollback
      }
    }
    throw err;
  }

  const finished: { originalFrom: string; tempPath: string; finalPath: string }[] = [];
  try {
    for (const s of staged) {
      const finalPath = FileSystem.renameEntry(s.tempPath, s.toName);
      finished.push({ originalFrom: s.originalFrom, tempPath: s.tempPath, finalPath });
    }
    return finished.map((f) => ({ from: f.originalFrom, to: f.finalPath }));
  } catch (err) {
    for (let i = finished.length - 1; i >= 0; i--) {
      const f = finished[i];
      try {
        f.tempPath = FileSystem.renameEntry(
          f.finalPath,
          `.velofiles_batch_rb_${stamp}_${i}_${batchTempSeq++}`,
        );
      } catch {
        try {
          FileSystem.renameEntry(f.finalPath, folderTitleFromPath(f.originalFrom));
          f.tempPath = "";
        } catch {
          // Best-effort rollback
        }
      }
    }
    for (let i = staged.length - 1; i >= finished.length; i--) {
      const s = staged[i];
      try {
        FileSystem.renameEntry(s.tempPath, folderTitleFromPath(s.originalFrom));
      } catch {
        // Best-effort rollback
      }
    }
    for (let i = finished.length - 1; i >= 0; i--) {
      const f = finished[i];
      if (!f.tempPath) continue;
      try {
        FileSystem.renameEntry(f.tempPath, folderTitleFromPath(f.originalFrom));
      } catch {
        // Best-effort rollback
      }
    }
    throw err;
  }
}

async function replayPair(
  kind: UndoRecord["kind"],
  pair: TransferPair,
  undo: boolean,
): Promise<TransferPair> {
  if (kind === "copy") {
    if (undo) {
      await FileSystem.deleteEntriesAsync([pair.to]);
      return pair;
    }
    const dest = FileSystem.parentDir(pair.to);
    if (!dest) throw new Error("Copy destination has no parent directory.");
    const result = await FileSystem.transferEntriesAsync([pair.from], dest, "copy");
    if (result.error) throw new Error(result.error);
    return result.completed[0];
  }
  const from = undo ? pair.to : pair.from;
  const to = undo ? pair.from : pair.to;
  await FileSystem.moveExactAsync(from, to);
  return pair;
}

let isReplayingHistory = false;

async function replayHistory(direction: "undo" | "redo"): Promise<void> {
  if (isReplayingHistory) return;
  const origin = captureActionOrigin();
  const originPane = origin.tabs.activePane();
  const undo = direction === "undo";
  const source = undo ? _undoStack : _redoStack;
  const target = undo ? _redoStack : _undoStack;
  const stack = source();
  const action = stack[stack.length - 1];
  if (!action) return;

  isReplayingHistory = true;
  const isAsyncIo = action.kind !== "rename";
  if (isAsyncIo) beginBackgroundTask();

  const pending = undo ? action.pairs.slice().reverse() : action.pairs;
  let completed: TransferPair[] = [];
  let remaining: TransferPair[] = [];
  let failure: string | null = null;

  try {
    if (action.kind === "rename") {
      try {
        const renameInputs = pending.map((pair) => ({
          from: undo ? pair.to : pair.from,
          toName: folderTitleFromPath(undo ? pair.from : pair.to),
        }));
        const executed = executeTwoPhaseRenames(renameInputs);
        completed = undo
          ? executed.map((ex) => ({ from: ex.to, to: ex.from }))
          : executed;
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
      }
    } else {
      for (const pair of pending) {
        try {
          completed.push(await replayPair(action.kind, pair, undo));
        } catch (err) {
          failure = err instanceof Error ? err.message : String(err);
          break;
        }
      }
      if (completed.length > 0) {
        remaining = pending.slice(completed.length);
      }
    }
  } finally {
    if (isAsyncIo) endBackgroundTask(failure !== null);
    isReplayingHistory = false;
  }

  if (completed.length > 0) {
    if (undo) {
      completed.reverse();
      remaining.reverse();
    }
    invalidateFolderSizesForPaths(completed.flatMap((pair) => [pair.from, pair.to]));
    batch(() => {
      const next = stack.slice(0, -1);
      if (remaining.length) next.push(historyRecord(action.kind, remaining));
      source.set(next);
      target.update((items) => [
        ...items.slice(-(MAX_UNDO_STACK - 1)),
        historyRecord(action.kind, completed),
      ]);
      if (action.kind !== "copy") {
        const moves = undo ? completed.map(({ from, to }) => ({ from: to, to: from })) : completed;
        migrateMovedTags(moves);
      }
      if (action.kind !== "copy" || undo) {
        origin.tabs.removePathsFromSelection(completed.map((pair) => (undo ? pair.to : pair.from)));
      }
      if (action.kind === "rename") {
        const nextPaths = completed.map((pair) => (undo ? pair.from : pair.to));
        origin.tabs.updatePane(originPane, (p) => ({
          ...p,
          selectedPaths: nextPaths,
          selectionAnchor: nextPaths[0] ?? null,
          selectionFocus: nextPaths[0] ?? null,
        }));
      }
      bumpRefreshTickAllWindows();
    });
  }

  if (failure !== null) {
    showNotice(
      undo
        ? t("actions.undoFailed", {
            action: action.label,
            done: completed.length,
            total: pending.length,
            error: failure,
          })
        : t("actions.redoFailed", {
            action: action.label,
            done: completed.length,
            total: pending.length,
            error: failure,
          }),
      true,
      origin.ui,
    );
  } else {
    showNotice(
      undo
        ? t("actions.undid", { action: action.label })
        : t("actions.redid", { action: action.label }),
      false,
      origin.ui,
    );
  }
}

export function undoLastAction() {
  void replayHistory("undo");
}

export function redoLastAction() {
  void replayHistory("redo");
}

export function createFolder(name: string): string | null {
  try {
    const pane = activePane();
    const curPath = paneState(pane).path;
    if (isNonDirectoryPath(curPath)) {
      return t("actions.cannotCreateInView");
    }
    const created = FileSystem.createDir(curPath, name);
    invalidateFolderSizesForPaths([created]);
    batch(() => {
      setDialogState(null);
      updatePane(pane, (p) => ({
        ...p,
        selectedPaths: [created],
        selectionAnchor: created,
        selectionFocus: created,
      }));
      bumpRefreshTick();
    });
    return null;
  } catch (err) {
    return localizeNativeError(err instanceof Error ? err.message : String(err));
  }
}

export function createFile(name: string): string | null {
  try {
    const pane = activePane();
    const created = FileSystem.createFile(paneState(pane).path, name);
    invalidateFolderSizesForPaths([created]);
    batch(() => {
      setDialogState(null);
      updatePane(pane, (p) => ({ ...p, selectedPaths: [created] }));
      bumpRefreshTick();
    });
    return null;
  } catch (err) {
    return localizeNativeError(err instanceof Error ? err.message : String(err));
  }
}

export function renameEntry(
  entry: FileEntry,
  newName: string,
  targetPane?: PaneId,
): string | null {
  try {
    const pane = targetPane ?? activePane();
    const renamed = FileSystem.renameEntry(entry.path, newName);
    if (renamed !== entry.path) {
      const pairs = [{ from: entry.path, to: renamed }];
      invalidateFolderSizesForPaths([entry.path, renamed]);
      migrateMovedTags(pairs);
      pushUndo(historyRecord("rename", pairs));
    }
    batch(() => {
      setDialogState(null);
      updatePane(pane, (p) => ({
        ...p,
        selectedPaths: [renamed],
        selectionAnchor: renamed,
        selectionFocus: renamed,
      }));
      bumpRefreshTick();
    });
    return null;
  } catch (err) {
    return localizeNativeError(err instanceof Error ? err.message : String(err));
  }
}

export function batchRenameEntries(renames: { entry: FileEntry; newName: string }[]): string | null {
  const changing = renames.filter((r) => r.entry.name !== r.newName);
  if (changing.length === 0) {
    setDialogState(null);
    return null;
  }
  try {
    const pane = activePane();
    const pairs = executeTwoPhaseRenames(
      changing.map((r) => ({ from: r.entry.path, toName: r.newName })),
    );
    const pairMap = new Map(pairs.map((p) => [p.from.toLowerCase(), p.to]));
    const nextPaths = renames.map((r) => pairMap.get(r.entry.path.toLowerCase()) ?? r.entry.path);
    invalidateFolderSizesForPaths(pairs.flatMap((p) => [p.from, p.to]));
    migrateMovedTags(pairs);
    pushUndo(historyRecord("rename", pairs));
    batch(() => {
      setDialogState(null);
      updatePane(pane, (p) => ({
        ...p,
        selectedPaths: nextPaths,
        selectionAnchor: nextPaths[0] ?? null,
        selectionFocus: nextPaths[0] ?? null,
      }));
      bumpRefreshTick();
    });
    showNotice(
      pairs.length === 1
        ? t("actions.renamedOne")
        : t("actions.renamedMany", { count: pairs.length }),
    );
    return null;
  } catch (err) {
    return localizeNativeError(err instanceof Error ? err.message : String(err));
  }
}

export function startInlineRename(entry?: FileEntry, pane?: PaneId) {
  const ui = currentUi();
  const p = pane ?? activePane();
  const curPath = paneState(p).path;
  if (isArchiveView(curPath) || isVirtualView(curPath)) return;
  const target = entry ?? primarySelectedEntry();
  if (!target || isArchiveView(target.path)) return;
  batch(() => {
    setDialogState(null, ui);
    selectOnly(target.path, p);
    setInlineRenameState({ pane: p, entry: target }, target.name, ui);
  });
}

export function cancelInlineRename() {
  batch(() => {
    setInlineRenameState(null, "");
  });
}

export function commitInlineRename(rawName?: string): boolean {
  const target = inlineRename();
  if (!target) return false;
  const next = (rawName ?? inlineRenameDraft()).trim();
  batch(() => {
    setInlineRenameState(null, "");
  });
  if (!next || next === target.entry.name) {
    return true;
  }
  const err = renameEntry(target.entry, next, target.pane);
  if (err) {
    showNotice(err, true);
    return false;
  }
  return true;
}

export function openRenameDialog(entry?: FileEntry, pane?: PaneId) {
  const p = pane ?? activePane();
  if (isArchiveView(paneState(p).path) || isVirtualView(paneState(p).path)) return;
  if (!entry) {
    const sel = selectedEntries();
    if (sel.length >= 2) {
      setDialogState({ kind: "batchRename", entries: sel });
      return;
    }
    const target = primarySelectedEntry();
    if (!target || isArchiveView(target.path)) return;
    startInlineRename(target, p);
    return;
  }
  if (isArchiveView(entry.path)) return;
  startInlineRename(entry, p);
}

export function openBatchRenameDialog(entries?: FileEntry[]) {
  const targets = entries ?? selectedEntries();
  if (targets.length >= 2) {
    setDialogState({ kind: "batchRename", entries: targets });
  } else if (targets.length === 1) {
    startInlineRename(targets[0]);
  }
}
