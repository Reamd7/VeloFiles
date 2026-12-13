// Archive compression, extraction, virtual archive opening, and encrypted archive unlock workflows.
import { batch } from "nsh";
import {
  FileSystem,
  type ArchiveFormat,
  type ConflictPolicy,
  type ExtractConflictRule,
  type FileEntry,
} from "explorer-fs";
import { FilePreview } from "file-preview";
import { OsShell } from "os-shell";
import {
  archiveStemName,
  archiveViewPath,
  isBrowsableArchivePath,
  parseArchiveViewPath,
} from "../archivePath";
import { folderTitleFromPath } from "../format";
import { t } from "../i18n";
import {
  classifyArchivePasswordError,
  clearArchivePassword,
  getArchivePassword,
  setArchivePassword,
} from "./archivePasswords";
import { invalidateFolderSizesForDir, invalidateFolderSizesForPaths } from "./folderSizes";
import {
  activePane,
  bumpRefreshTickAllWindows,
  currentTabsStore,
  isNonDirectoryPath,
  navigate,
  openNewTab,
  selectedPaths,
  type PaneId,
} from "./tabs";
import {
  askArchivePassword,
  askConflictResolution,
  beginBackgroundTask,
  captureActionOrigin,
  currentUi,
  endBackgroundTask,
  removeActiveTransfer,
  setDialogState,
  showNotice,
  upsertActiveTransfer,
} from "./actionsCore";

const ARCHIVE_POLL_MS = 40;

export function openCompressDialog(overridePaths?: string[], pane?: PaneId) {
  const p = pane ?? activePane();
  const targets = overridePaths ?? selectedPaths();
  if (targets.length === 0) return;
  const defaultName =
    targets.length === 1
      ? folderTitleFromPath(targets[0]).replace(/\.[^.]+$/, "") || "Archive"
      : "Archive";
  setDialogState({ kind: "compress", paths: targets, defaultName, pane: p });
}

export function openExtractDialog(entry: FileEntry, pane?: PaneId) {
  const tabsStore = currentTabsStore();
  const p = pane ?? tabsStore.activePane();
  const panePath = tabsStore.paneState(p).path;
  const fallbackParent = FileSystem.parentDir(entry.path) ?? "";
  const baseDir = isNonDirectoryPath(panePath) ? fallbackParent : panePath || fallbackParent;
  const stem = archiveStemName(entry.name);
  const sep = baseDir.endsWith("\\") || baseDir.endsWith("/") ? "" : "\\";
  const defaultDestDir = baseDir ? `${baseDir}${sep}${stem}` : stem;
  setDialogState({ kind: "extract", entry, defaultDestDir, pane: p });
}

export function openExtractCurrentArchiveDialog(pane?: PaneId) {
  const tabsStore = currentTabsStore();
  const p = pane ?? tabsStore.activePane();
  const cur = tabsStore.currentPath();
  const parsed = parseArchiveViewPath(cur) ?? parseArchiveViewPath(tabsStore.paneState(p).path);
  if (!parsed) return;
  const name = folderTitleFromPath(parsed.archivePath);
  openExtractDialog(
    {
      name,
      path: parsed.archivePath,
      isDir: false,
      isHidden: false,
      size: 0,
      modifiedMs: 0,
      extension: name.split(".").pop()?.toLowerCase() ?? "",
      kind: "archive",
    },
    p,
  );
}

/** Prompts for an archive password and caches it so virtual archive views & previews refresh automatically. */
export async function unlockArchiveAndRefresh(
  archivePath: string,
  invalidAttempt = false,
  pane?: PaneId,
): Promise<boolean> {
  const origin = captureActionOrigin();
  const archiveName = folderTitleFromPath(archivePath);
  if (invalidAttempt) {
    clearArchivePassword(archivePath);
  }
  const entered = await askArchivePassword(archivePath, archiveName, invalidAttempt, origin.ui);
  if (!entered) return false;
  setArchivePassword(archivePath, entered);
  void pane;
  return true;
}

/** Extracts a single inner archive entry to temp and opens it with the default OS app. */
export async function openArchiveInnerEntry(archivePath: string, innerPath: string) {
  if (!archivePath || !innerPath) return;
  const originUi = currentUi();
  const archiveName = folderTitleFromPath(archivePath);
  showNotice(t("actions.openingInner", { name: folderTitleFromPath(innerPath) }), false, originUi, {
    tone: "info",
  });
  let password = getArchivePassword(archivePath);
  while (true) {
    try {
      const tempFile = await FilePreview.extractEntryToTemp(archivePath, innerPath, password);
      OsShell.openExternal(tempFile);
      return;
    } catch (err) {
      const pwKind = classifyArchivePasswordError(err);
      if (pwKind) {
        if (pwKind === "invalid") clearArchivePassword(archivePath);
        const entered = await askArchivePassword(
          archivePath,
          archiveName,
          pwKind === "invalid",
          originUi,
        );
        if (!entered) return;
        password = entered;
        setArchivePassword(archivePath, entered);
        continue;
      }
      showNotice(err instanceof Error ? err.message : String(err), true, originUi);
      return;
    }
  }
}

/** Opens an archive file (`.zip`, `.7z`, `.3mf`) as a browsable virtual folder. */
export function openArchiveInExplorer(archivePath: string, newTab = false, targetPane?: PaneId) {
  if (!archivePath || !isBrowsableArchivePath(archivePath)) return;
  const viewPath = archiveViewPath(archivePath);
  if (newTab) {
    openNewTab(viewPath);
  } else {
    navigate(viewPath, targetPane);
  }
}

export async function compressEntries(
  format: ArchiveFormat,
  overridePaths?: string[],
  archiveName?: string,
  pane?: PaneId,
  password?: string,
) {
  const origin = captureActionOrigin();
  const p = pane ?? origin.tabs.activePane();
  const targets = overridePaths ?? origin.tabs.selectedPaths();
  if (targets.length === 0) return;
  if (origin.ui.conflictPrompt()) {
    showNotice(t("actions.finishConflictFirst"), true, origin.ui);
    return;
  }

  const destDir = origin.tabs.paneState(p).path;
  const label =
    format === "sevenZ"
      ? "7z"
      : format === "tarGz"
        ? "TAR.GZ"
        : format === "tarXz"
          ? "TAR.XZ"
          : format.toUpperCase();

  let jobId = 0;
  try {
    const cleanPw = password && password.length > 0 ? password : null;
    jobId = FileSystem.startCompressJob(targets, destDir, format, archiveName ?? null, cleanPw);
  } catch (err) {
    showNotice(err instanceof Error ? err.message : String(err), true, origin.ui);
    return;
  }

  const taskKey = `archive:${jobId}`;
  beginBackgroundTask();
  const startedAt = Date.now();
  let finalSnap: ReturnType<typeof FileSystem.pollArchiveJob> = null;

  try {
    while (true) {
      await new Promise<void>((resolve) => setTimeout(resolve, ARCHIVE_POLL_MS));
      const snap = FileSystem.pollArchiveJob(jobId);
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
        kind: "compress",
        destDir,
        targetLabel: label,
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
    FileSystem.releaseArchiveJob(jobId);
    removeActiveTransfer(taskKey);
    endBackgroundTask(finalSnap?.state === "error");
  }

  if (!finalSnap || finalSnap.state === "cancelled") {
    showNotice(t("actions.compressionCancelled"), false, origin.ui, { tone: "info" });
    return;
  }
  if (finalSnap.state === "error") {
    showNotice(finalSnap.error ?? t("actions.compressionFailed"), true, origin.ui);
    return;
  }

  const outPath = finalSnap.outputPath;
  invalidateFolderSizesForPaths(outPath ? [outPath] : [destDir]);
  batch(() => {
    bumpRefreshTickAllWindows();
    if (outPath) {
      origin.tabs.selectOnly(outPath, p);
    }
  });
  showNotice(
    outPath
      ? t("actions.createdNamed", { name: folderTitleFromPath(outPath) })
      : t("actions.createdArchive", { format: label }),
    false,
    origin.ui,
  );
}

export async function compressToZip(overridePaths?: string[], pane?: PaneId) {
  await compressEntries("zip", overridePaths, undefined, pane);
}

export async function extractArchiveEntry(
  entry: FileEntry,
  intoSubfolder: boolean,
  pane?: PaneId,
  overrideDestDir?: string,
  options?: { showWhenComplete?: boolean },
) {
  const origin = captureActionOrigin();
  const p = pane ?? origin.tabs.activePane();
  if (origin.ui.conflictPrompt()) {
    showNotice(t("actions.finishConflictFirst"), true, origin.ui);
    return;
  }

  const panePath = origin.tabs.paneState(p).path;
  const fallbackParent = FileSystem.parentDir(entry.path) ?? "";
  const destDir =
    overrideDestDir ?? (isNonDirectoryPath(panePath) ? fallbackParent : panePath);
  if (!destDir) {
    showNotice(t("actions.noExtractDest"), true, origin.ui);
    return;
  }

  let password = getArchivePassword(entry.path);

  // Stage 1: When extracting directly into an existing folder, check for collisions first
  // so existing files are never silently overwritten without confirmation.
  const conflictRules: ExtractConflictRule[] = [];
  let defaultPolicy: ConflictPolicy = "overwrite";
  if (!intoSubfolder) {
    let conflicts: Awaited<ReturnType<typeof FileSystem.inspectExtractConflicts>> = [];
    while (true) {
      try {
        conflicts = await FileSystem.inspectExtractConflicts(entry.path, destDir, password);
        break;
      } catch (err) {
        const pwKind = classifyArchivePasswordError(err);
        if (pwKind) {
          if (pwKind === "invalid") clearArchivePassword(entry.path);
          const entered = await askArchivePassword(
            entry.path,
            entry.name,
            pwKind === "invalid",
            origin.ui,
          );
          if (!entered) {
            showNotice(t("actions.extractionCancelled"), false, origin.ui, { tone: "info" });
            return;
          }
          password = entered;
          setArchivePassword(entry.path, entered);
          continue;
        }
        showNotice(err instanceof Error ? err.message : String(err), true, origin.ui);
        return;
      }
    }

    if (conflicts.length > 0) {
      let applyAllPolicy: ConflictPolicy | null = null;
      const destTitle = folderTitleFromPath(destDir);
      for (let i = 0; i < conflicts.length; i++) {
        const item = conflicts[i];
        let policy: ConflictPolicy;
        if (applyAllPolicy) {
          policy = applyAllPolicy;
        } else {
          const slashIdx = item.relativePath.lastIndexOf("/");
          const innerParent = slashIdx > 0 ? item.relativePath.slice(0, slashIdx) : "";
          const sourceFolderLabel = innerParent ? `${entry.name}/${innerParent}` : entry.name;
          const destFolderLabel = innerParent ? `${destTitle}/${innerParent}` : destTitle;
          const res = await askConflictResolution(
            {
              kind: "extract",
              destDir,
              source: item.source,
              existing: item.existing,
              sourceFolderLabel,
              destFolderLabel,
              conflictIndex: i + 1,
              totalConflicts: conflicts.length,
            },
            origin.ui,
          );
          if (res.choice === "cancel") {
            showNotice(t("actions.extractionCancelled"), false, origin.ui, { tone: "info" });
            return;
          }
          policy = res.choice;
          if (res.applyAll) {
            applyAllPolicy = policy;
          }
        }
        conflictRules.push({ relativePath: item.relativePath, policy });
      }
      if (applyAllPolicy) {
        defaultPolicy = applyAllPolicy;
      }
    }
  }

  let finalSnap: ReturnType<typeof FileSystem.pollArchiveJob> = null;
  while (true) {
    let jobId = 0;
    try {
      jobId = intoSubfolder
        ? FileSystem.startExtractJob(entry.path, destDir, true, password)
        : FileSystem.startExtractJobWithConflicts(
            entry.path,
            destDir,
            false,
            conflictRules,
            defaultPolicy,
            password,
          );
    } catch (err) {
      const pwKind = classifyArchivePasswordError(err);
      if (pwKind) {
        if (pwKind === "invalid") clearArchivePassword(entry.path);
        const entered = await askArchivePassword(
          entry.path,
          entry.name,
          pwKind === "invalid",
          origin.ui,
        );
        if (!entered) {
          showNotice(t("actions.extractionCancelled"), false, origin.ui, { tone: "info" });
          return;
        }
        password = entered;
        setArchivePassword(entry.path, entered);
        continue;
      }
      showNotice(err instanceof Error ? err.message : String(err), true, origin.ui);
      return;
    }

    const taskKey = `archive:${jobId}`;
    beginBackgroundTask();
    const startedAt = Date.now();
    finalSnap = null;

    try {
      while (true) {
        await new Promise<void>((resolve) => setTimeout(resolve, ARCHIVE_POLL_MS));
        const snap = FileSystem.pollArchiveJob(jobId);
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
          kind: "extract",
          destDir,
          targetLabel: entry.name,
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
      FileSystem.releaseArchiveJob(jobId);
      removeActiveTransfer(taskKey);
      endBackgroundTask(finalSnap?.state === "error" && !classifyArchivePasswordError(finalSnap.error));
    }

    if (finalSnap?.state === "error") {
      const pwKind = classifyArchivePasswordError(finalSnap.error);
      if (pwKind) {
        if (pwKind === "invalid") clearArchivePassword(entry.path);
        const entered = await askArchivePassword(
          entry.path,
          entry.name,
          pwKind === "invalid",
          origin.ui,
        );
        if (!entered) {
          showNotice(t("actions.extractionCancelled"), false, origin.ui, { tone: "info" });
          return;
        }
        password = entered;
        setArchivePassword(entry.path, entered);
        continue;
      }
    }
    break;
  }

  if (!finalSnap || finalSnap.state === "cancelled") {
    showNotice(t("actions.extractionCancelled"), false, origin.ui, { tone: "info" });
    return;
  }
  if (finalSnap.state === "error") {
    showNotice(finalSnap.error ?? t("actions.extractionFailed"), true, origin.ui);
    return;
  }

  const outDir = finalSnap.outputPath || destDir;
  if (intoSubfolder && outDir && outDir.toLowerCase() !== destDir.toLowerCase()) {
    invalidateFolderSizesForPaths([outDir]);
  } else {
    invalidateFolderSizesForDir(destDir);
    const parentOfOut = FileSystem.parentDir(outDir);
    if (parentOfOut) invalidateFolderSizesForPaths([outDir, parentOfOut]);
  }
  batch(() => {
    bumpRefreshTickAllWindows();
    if (options?.showWhenComplete && outDir) {
      origin.tabs.navigate(outDir, p);
    } else if (intoSubfolder && outDir) {
      origin.tabs.selectOnly(outDir, p);
    }
  });
  showNotice(
    (intoSubfolder || Boolean(overrideDestDir)) && outDir
      ? t("actions.extractedTo", { folder: folderTitleFromPath(outDir) })
      : t("actions.extractedHere", { name: entry.name }),
    false,
    origin.ui,
  );
}

/** Extracts selected files or folders from the currently opened virtual archive view. */
export async function extractSelectedArchiveItems(
  overridePaths?: string[],
  targetDestDir?: string,
  pane?: PaneId,
) {
  const origin = captureActionOrigin();
  const p = pane ?? origin.tabs.activePane();
  const state = origin.tabs.paneState(p);
  const selected = overridePaths ?? state.selectedPaths;
  if (selected.length === 0) {
    showNotice(t("actions.selectToExtract"), false, origin.ui);
    return;
  }

  let archivePath = parseArchiveViewPath(state.path)?.archivePath ?? "";
  const innerTargets: string[] = [];
  for (const raw of selected) {
    const parsed = parseArchiveViewPath(raw);
    if (parsed && parsed.innerPath) {
      if (!archivePath) archivePath = parsed.archivePath;
      innerTargets.push(parsed.innerPath);
    }
  }
  if (!archivePath || innerTargets.length === 0) return;

  const destDir = targetDestDir ?? FileSystem.parentDir(archivePath) ?? "";
  if (!destDir || isNonDirectoryPath(destDir)) {
    showNotice(t("actions.noDestFolder"), true, origin.ui);
    return;
  }

  showNotice(
    innerTargets.length === 1
      ? t("actions.extractingOne", { name: folderTitleFromPath(innerTargets[0]) })
      : t("actions.extractingMany", { count: innerTargets.length }),
    false,
    origin.ui,
  );
  const archiveName = folderTitleFromPath(archivePath);
  let password = getArchivePassword(archivePath);
  while (true) {
    beginBackgroundTask();
    let failed = false;
    let pwRetryKind: "required" | "invalid" | null = null;
    try {
      const extracted = await FileSystem.extractArchiveEntries(
        archivePath,
        innerTargets,
        destDir,
        password,
      );
      invalidateFolderSizesForPaths(extracted.length > 0 ? extracted : [destDir]);
      bumpRefreshTickAllWindows();
      showNotice(
        extracted.length === 1
          ? t("actions.extractedNamedTo", {
              name: folderTitleFromPath(extracted[0]),
              dest: folderTitleFromPath(destDir),
            })
          : t("actions.extractedManyTo", {
              count: extracted.length,
              dest: folderTitleFromPath(destDir),
            }),
        false,
        origin.ui,
      );
      return;
    } catch (err) {
      pwRetryKind = classifyArchivePasswordError(err);
      if (!pwRetryKind) {
        failed = true;
        showNotice(err instanceof Error ? err.message : String(err), true, origin.ui);
        return;
      }
    } finally {
      endBackgroundTask(failed);
    }

    if (pwRetryKind === "invalid") clearArchivePassword(archivePath);
    const entered = await askArchivePassword(
      archivePath,
      archiveName,
      pwRetryKind === "invalid",
      origin.ui,
    );
    if (!entered) {
      showNotice(t("actions.extractionCancelled"), false, origin.ui, { tone: "info" });
      return;
    }
    password = entered;
    setArchivePassword(archivePath, entered);
  }
}

/** Extracts the entire currently browsed archive into a subfolder beside the archive. */
export async function extractCurrentArchiveAll(pane?: PaneId) {
  const originTabs = currentTabsStore();
  const p = pane ?? originTabs.activePane();
  const cur = originTabs.currentPath();
  const parsed = parseArchiveViewPath(cur) ?? parseArchiveViewPath(originTabs.paneState(p).path);
  if (!parsed) return;
  const hostParent = FileSystem.parentDir(parsed.archivePath);
  if (!hostParent) return;
  const name = folderTitleFromPath(parsed.archivePath);
  await extractArchiveEntry(
    {
      name,
      path: parsed.archivePath,
      isDir: false,
      isHidden: false,
      size: 0,
      modifiedMs: 0,
      extension: name.split(".").pop()?.toLowerCase() ?? "",
      kind: "archive",
    },
    true,
    p,
    hostParent,
  );
}
