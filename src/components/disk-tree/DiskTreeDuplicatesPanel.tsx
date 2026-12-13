// Master-detail duplicate file funnel scanner & safe NTFS hardlink deduplication workspace.
import { batch, cleanup, computed, effect, List, signal, View } from "nsh";
import { Button as BaseButton, ResizablePanel, ResizablePanelGroup } from "nsh/base";
import {
  DiskTree,
  type DedupeFileItem,
  type DedupeProgress,
  type DuplicateGroup,
  type LinkedPathPair,
} from "disk-tree";
import {
  FileSystem,
  type HardlinkJobProgress,
  type HardlinkTaskItem,
} from "explorer-fs";
import { formatBytes } from "../../format";
import { t } from "../../i18n";
import {
  beginBackgroundTask,
  bumpRefreshTickAllWindows,
  bumpTrashVersion,
  clearTagsUnderPaths,
  cloudDrives,
  copyPathsToClipboard,
  endBackgroundTask,
  invalidateFolderSizesForPaths,
  openInTerminal,
  parseRecycleFallbackError,
  promptPermanentDeleteFallback,
  refreshGlobalDrives,
  revealPathInExplorer,
  runPermanentDeleteJob,
  runTrashJob,
} from "../../store";
import {
  Badge,
  Button,
  ContextMenu,
  Dialog,
  EmptyState,
  Icon,
  Menu,
  MenuItem,
  MenuSeparator,
  MOTION_CLASSES,
  ProgressBar,
  Text,
  TooltipBubble,
} from "../../ui";
import {
  DEDUPE_MIN_SIZE_OPTIONS,
  dedupeIneligibleReasonText,
  dedupeMinSizeLabel,
  formatRelativeAge,
  isEditableCategory,
  itemIcon,
  type DedupeSelectPolicy,
} from "./diskTreeHelpers";

const DEFAULT_DEDUPE_MIN_SIZE = 10 * 1024 * 1024; // 10 MB
const POLL_INTERVAL_MS = 80;
const HARDLINK_POLL_MS = 50;

function pickMasterForPolicy(group: DuplicateGroup, policy: DedupeSelectPolicy): DedupeFileItem {
  const files = group.files;
  let best = files[0];
  for (let i = 1; i < files.length; i++) {
    const cur = files[i];
    if (policy === "keepOldest") {
      const bestZero = best.modifiedSecs <= 0;
      const curZero = cur.modifiedSecs <= 0;
      if (
        (bestZero && !curZero) ||
        (!bestZero && !curZero && cur.modifiedSecs < best.modifiedSecs) ||
        (cur.modifiedSecs === best.modifiedSecs && cur.path.length < best.path.length)
      ) {
        best = cur;
      }
    } else if (policy === "keepNewest") {
      if (
        cur.modifiedSecs > best.modifiedSecs ||
        (cur.modifiedSecs === best.modifiedSecs && cur.path.length < best.path.length)
      ) {
        best = cur;
      }
    } else if (policy === "keepShortest") {
      if (
        cur.path.length < best.path.length ||
        (cur.path.length === best.path.length && cur.path < best.path)
      ) {
        best = cur;
      }
    } else {
      if (
        cur.path.length > best.path.length ||
        (cur.path.length === best.path.length && cur.path < best.path)
      ) {
        best = cur;
      }
    }
  }
  return best;
}

export function DiskTreeDuplicatesPanel(props: {
  scanId: number;
  focusedPath: string;
  workers: number;
  initialJobId: number | null;
  initialScopePath: string | null;
  initialMinSizeBytes: number;
  statusMsg: string | null;
  onSessionPatch: (patch: {
    dedupeJobId?: number | null;
    dedupeScopePath?: string | null;
    dedupeMinSizeBytes?: number;
  }) => void;
  onPathsRemovedFromArena: (paths: string[]) => void;
  onSelfMutation?: () => void;
  onBusyChange?: (busy: boolean) => void;
  onStatusMsg: (msg: string | null) => void;
}) {
  let activeJobId: number | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let lastScopeKey = "";

  const minSizeBytes = signal<number>(props.initialMinSizeBytes || DEFAULT_DEDUPE_MIN_SIZE);
  const progress = signal<DedupeProgress | null>(null);
  const groups = signal<DuplicateGroup[]>([]);
  const selectedGroupId = signal<string | null>(null);
  const masterByGroup = signal<Record<string, string>>({});
  const checkedPaths = signal<Record<string, true>>({});
  const busyAction = signal<null | "trash" | "hardlink">(null);
  const hardlinkProgress = signal<HardlinkJobProgress | null>(null);
  const confirmHardlinkOpen = signal(false);

  const stopPolling = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const getCloudRoots = (): string[] =>
    cloudDrives()
      .map((c) => c.path)
      .filter((p) => p.length > 0);

  const loadGroups = (jobId: number) => {
    try {
      const res = DiskTree.getDedupeResult(jobId, 0, 500);
      if (activeJobId !== jobId) return;
      batch(() => {
        groups.set(res.groups);
        const curSel = selectedGroupId();
        if (!curSel || !res.groups.some((g) => g.groupId === curSel)) {
          selectedGroupId.set(res.groups[0]?.groupId ?? null);
        }
      });
    } catch (err) {
      props.onStatusMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const pollOnce = (jobId: number): DedupeProgress | null => {
    if (activeJobId !== jobId) return null;
    const snap = DiskTree.pollDedupeStatus(jobId);
    if (activeJobId !== jobId) return null;
    progress.set(snap);
    if (snap.stage === "done") {
      stopPolling();
      loadGroups(jobId);
    } else if (snap.stage === "cancelled" || snap.stage === "error") {
      stopPolling();
    }
    return snap;
  };

  const startFreshDedupe = (scanId: number, scopePath: string, minBytes: number) => {
    stopPolling();
    activeJobId = null;
    batch(() => {
      progress.set(null);
      groups.set([]);
      selectedGroupId.set(null);
      masterByGroup.set({});
      checkedPaths.set({});
    });
    try {
      const jobId = DiskTree.startDedupeScan(
        scanId,
        scopePath,
        minBytes,
        props.workers,
        getCloudRoots(),
      );
      activeJobId = jobId;
      props.onSessionPatch({
        dedupeJobId: jobId,
        dedupeScopePath: scopePath,
        dedupeMinSizeBytes: minBytes,
      });
      const snap = pollOnce(jobId);
      if (snap && snap.stage !== "done" && snap.stage !== "cancelled" && snap.stage !== "error") {
        pollTimer = setInterval(() => {
          pollOnce(jobId);
        }, POLL_INTERVAL_MS);
      }
    } catch (err) {
      props.onStatusMsg(err instanceof Error ? err.message : String(err));
    }
  };

  effect(() => {
    const scanId = props.scanId;
    const scopePath = props.focusedPath;
    const minBytes = minSizeBytes();
    const key = `${scanId}|${scopePath.toLowerCase()}|${minBytes}`;
    if (key === lastScopeKey) return;
    lastScopeKey = key;

    // Re-attach existing session job when returning from another tab with matching scope & threshold
    if (
      activeJobId === null &&
      props.initialJobId != null &&
      props.initialScopePath &&
      props.initialScopePath.toLowerCase() === scopePath.toLowerCase() &&
      (props.initialMinSizeBytes || DEFAULT_DEDUPE_MIN_SIZE) === minBytes
    ) {
      const snap = DiskTree.pollDedupeStatus(props.initialJobId);
      if (!(snap.stage === "error" && snap.error?.includes("not found"))) {
        activeJobId = props.initialJobId;
        progress.set(snap);
        if (snap.stage === "done") {
          loadGroups(props.initialJobId);
        } else if (snap.stage !== "cancelled" && snap.stage !== "error") {
          pollTimer = setInterval(() => {
            if (activeJobId !== null) pollOnce(activeJobId);
          }, POLL_INTERVAL_MS);
        }
        return;
      }
    }

    startFreshDedupe(scanId, scopePath, minBytes);
  });

  cleanup(() => {
    stopPolling();
    activeJobId = null;
    props.onBusyChange?.(false);
  });

  const effectiveMaster = (group: DuplicateGroup): DedupeFileItem => {
    const custom = masterByGroup()[group.groupId];
    if (custom) {
      const found = group.files.find((f) => f.path === custom);
      if (found) return found;
    }
    return group.files[0];
  };

  const hardlinkStatusForFile = (
    group: DuplicateGroup,
    file: DedupeFileItem,
  ): { kind: "master" | "already_linked" | "eligible" | "ineligible"; reason: string } => {
    const master = effectiveMaster(group);
    if (file.path === master.path) {
      return { kind: "master", reason: "" };
    }
    if (file.inodeKey === master.inodeKey) {
      return { kind: "already_linked", reason: "already_linked" };
    }
    if (!master.hardlinkEligible) {
      return { kind: "ineligible", reason: master.hardlinkIneligibleReason };
    }
    if (!file.hardlinkEligible) {
      return { kind: "ineligible", reason: file.hardlinkIneligibleReason };
    }
    if (file.volumeSerial !== master.volumeSerial) {
      return { kind: "ineligible", reason: "cross_volume" };
    }
    return { kind: "eligible", reason: "" };
  };

  const setGroupMaster = (group: DuplicateGroup, file: DedupeFileItem) => {
    batch(() => {
      masterByGroup.update((prev) => ({ ...prev, [group.groupId]: file.path }));
      // Uncheck the newly promoted master and any path sharing its physical inode (Last-Copy Guard)
      checkedPaths.update((prev) => {
        const next = { ...prev };
        for (const f of group.files) {
          if (f.inodeKey === file.inodeKey) {
            delete next[f.path];
          }
        }
        return next;
      });
    });
  };

  const toggleFileCheck = (group: DuplicateGroup, file: DedupeFileItem) => {
    const master = effectiveMaster(group);
    if (file.inodeKey === master.inodeKey) return; // Last-Copy Guard: never check master inode
    checkedPaths.update((prev) => {
      const next = { ...prev };
      if (next[file.path]) {
        delete next[file.path];
      } else {
        next[file.path] = true;
      }
      return next;
    });
  };

  const applySmartSelect = (policy: DedupeSelectPolicy) => {
    const nextMasters: Record<string, string> = {};
    const nextChecked: Record<string, true> = {};
    for (const g of groups()) {
      if (g.files.length < 2 || g.physicalCopies < 2) continue;
      const master = pickMasterForPolicy(g, policy);
      nextMasters[g.groupId] = master.path;
      for (const f of g.files) {
        if (f.inodeKey !== master.inodeKey) {
          nextChecked[f.path] = true;
        }
      }
    }
    batch(() => {
      masterByGroup.set(nextMasters);
      checkedPaths.set(nextChecked);
    });
  };

  const clearSelection = () => {
    checkedPaths.set({});
  };

  const selectedGroup = computed<DuplicateGroup | null>(() => {
    const id = selectedGroupId();
    const list = groups();
    if (!id) return list[0] ?? null;
    return list.find((g) => g.groupId === id) ?? list[0] ?? null;
  });

  const selectionSummary = computed(() => {
    const checked = checkedPaths();
    let count = 0;
    let totalBytes = 0;
    let eligibleCount = 0;
    let eligibleBytes = 0;
    let editableEligibleCount = 0;
    let ineligibleCount = 0;
    const tasks: HardlinkTaskItem[] = [];
    const trashPaths: string[] = [];

    for (const g of groups()) {
      const master = effectiveMaster(g);
      const seenInodesForReclaim = new Set<string>();
      for (const f of g.files) {
        if (!checked[f.path]) continue;
        if (f.inodeKey === master.inodeKey) continue;
        count += 1;
        trashPaths.push(f.path);
        const isFirstOfInode = !seenInodesForReclaim.has(f.inodeKey);
        if (isFirstOfInode) {
          seenInodesForReclaim.add(f.inodeKey);
          totalBytes += g.fileSize;
        }
        const status = hardlinkStatusForFile(g, f);
        if (status.kind === "eligible") {
          eligibleCount += 1;
          if (isFirstOfInode) {
            eligibleBytes += g.fileSize;
          }
          if (isEditableCategory(f.category)) {
            editableEligibleCount += 1;
          }
          tasks.push({
            masterPath: master.path,
            targetPath: f.path,
            expectedSize: g.fileSize,
            expectedHash: g.contentHash,
          });
        } else if (status.kind === "ineligible") {
          ineligibleCount += 1;
        }
      }
    }
    return {
      count,
      totalBytes,
      eligibleCount,
      eligibleBytes,
      editableEligibleCount,
      ineligibleCount,
      tasks,
      trashPaths,
    };
  });

  const executeTrashSelected = () => {
    const summary = selectionSummary();
    if (summary.trashPaths.length === 0 || busyAction() !== null || activeJobId === null) return;
    const jobId = activeJobId;
    const targets = summary.trashPaths;
    busyAction.set("trash");
    void (async () => {
      let failed = false;
      beginBackgroundTask();
      try {
        let cancelled = false;
        let deletedPermanently = false;
        let removedPaths = targets;
        const label = targets.length === 1 ? targets[0].split(/[\\/]/).pop() : undefined;
        props.onSelfMutation?.();
        const trashRes = await runTrashJob(targets, label);
        cancelled = trashRes.cancelled;
        if (trashRes.error) {
          const fallback = parseRecycleFallbackError(trashRes.error);
          if (!fallback) throw new Error(trashRes.error);
          const allowPerm = await promptPermanentDeleteFallback(fallback, label, targets.length);
          if (!allowPerm) return;
          const permRes = await runPermanentDeleteJob(targets, label);
          cancelled = permRes.cancelled;
          removedPaths = permRes.removedTopLevel;
          deletedPermanently = true;
          if (permRes.error) {
            if (removedPaths.length > 0) {
              for (const p of removedPaths) DiskTree.removePath(props.scanId, p);
              invalidateFolderSizesForPaths(removedPaths);
              clearTagsUnderPaths(removedPaths);
              bumpRefreshTickAllWindows();
              void refreshGlobalDrives();
              props.onPathsRemovedFromArena(removedPaths);
            }
            throw new Error(permRes.error);
          }
        }
        if (cancelled) {
          if (removedPaths.length > 0) {
            for (const p of removedPaths) DiskTree.removePath(props.scanId, p);
            invalidateFolderSizesForPaths(removedPaths);
            if (deletedPermanently) clearTagsUnderPaths(removedPaths);
            bumpRefreshTickAllWindows();
            props.onPathsRemovedFromArena(removedPaths);
          }
          void refreshGlobalDrives();
          props.onStatusMsg(
            deletedPermanently ? t("actions.deleteCancelled") : t("actions.trashCancelled"),
          );
          return;
        }
        for (const p of removedPaths) {
          DiskTree.removePath(props.scanId, p);
        }
        const updatedProg = DiskTree.applyDedupeMutations(jobId, removedPaths, []);
        if (updatedProg && activeJobId === jobId) {
          progress.set(updatedProg);
          loadGroups(jobId);
        }
        checkedPaths.update((prev) => {
          const next = { ...prev };
          for (const p of removedPaths) delete next[p];
          return next;
        });
        invalidateFolderSizesForPaths(removedPaths);
        if (deletedPermanently) {
          clearTagsUnderPaths(removedPaths);
        }
        bumpRefreshTickAllWindows();
        bumpTrashVersion();
        void refreshGlobalDrives();
        props.onPathsRemovedFromArena(removedPaths);
        props.onStatusMsg(t("diskTree.dedupe.trashDoneMsg", { count: removedPaths.length }));
      } catch (err) {
        failed = true;
        props.onStatusMsg(err instanceof Error ? err.message : String(err));
      } finally {
        endBackgroundTask(failed);
        busyAction.set(null);
      }
    })();
  };

  const executeHardlinkMerge = () => {
    const summary = selectionSummary();
    if (summary.tasks.length === 0 || busyAction() !== null || activeJobId === null) return;
    confirmHardlinkOpen.set(false);
    const dedupeJobId = activeJobId;
    const tasks = summary.tasks;
    const taskMasterByTarget = new Map<string, string>();
    for (const task of tasks) {
      taskMasterByTarget.set(task.targetPath, task.masterPath);
    }

    busyAction.set("hardlink");
    void (async () => {
      let failed = false;
      beginBackgroundTask();
      let hlJobId: number | null = null;
      try {
        props.onSelfMutation?.();
        hlJobId = FileSystem.startHardlinkDedupeJob(tasks, getCloudRoots());
        let finalSnap: HardlinkJobProgress | null = null;
        while (true) {
          await new Promise<void>((r) => setTimeout(r, HARDLINK_POLL_MS));
          const snap = FileSystem.pollHardlinkDedupeJob(hlJobId);
          if (!snap) break;
          hardlinkProgress.set(snap);
          finalSnap = snap;
          if (snap.state !== "running") break;
        }
        if (finalSnap) {
          const linkedPairs: LinkedPathPair[] = finalSnap.succeededTargets
            .map((targetPath) => {
              const masterPath = taskMasterByTarget.get(targetPath);
              return masterPath ? { masterPath, targetPath } : null;
            })
            .filter((p): p is LinkedPathPair => p !== null);

          if (linkedPairs.length > 0) {
            props.onSelfMutation?.();
            const updatedProg = DiskTree.applyDedupeMutations(dedupeJobId, [], linkedPairs);
            if (updatedProg && activeJobId === dedupeJobId) {
              progress.set(updatedProg);
              loadGroups(dedupeJobId);
            }
          }

          checkedPaths.update((prev) => {
            const next = { ...prev };
            for (const p of finalSnap!.succeededTargets) delete next[p];
            return next;
          });

          void refreshGlobalDrives();
          bumpRefreshTickAllWindows();
          const skippedOrFailed = finalSnap.failures.length + finalSnap.skippedAlreadyLinked;
          if (skippedOrFailed > 0) {
            props.onStatusMsg(
              t("diskTree.dedupe.hardlinkDoneWithSkipped", {
                linked: finalSnap.linkedCount,
                skipped: skippedOrFailed,
                size: formatBytes(finalSnap.reclaimedBytes),
              }),
            );
          } else {
            props.onStatusMsg(
              t("diskTree.dedupe.hardlinkDoneMsg", {
                linked: finalSnap.linkedCount,
                size: formatBytes(finalSnap.reclaimedBytes),
              }),
            );
          }
        }
      } catch (err) {
        failed = true;
        props.onStatusMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (hlJobId !== null) {
          FileSystem.releaseHardlinkDedupeJob(hlJobId);
        }
        hardlinkProgress.set(null);
        endBackgroundTask(failed);
        busyAction.set(null);
      }
    })();
  };

  const isScanning = () => {
    const st = progress()?.stage;
    return st === "bucketing" || st === "metadata" || st === "partial_hash" || st === "full_hash";
  };

  effect(() => {
    props.onBusyChange?.(isScanning() || busyAction() !== null);
  });

  const stageDescription = () => {
    const p = progress();
    if (!p) return t("diskTree.dedupe.stageBucketing");
    switch (p.stage) {
      case "metadata":
        return t("diskTree.dedupe.stageMetadata", {
          count: Math.round(p.candidateFiles).toLocaleString(),
        });
      case "partial_hash":
        return t("diskTree.dedupe.stagePartial", {
          done: Math.round(p.hashedFiles).toLocaleString(),
          total: Math.round(p.totalToHash).toLocaleString(),
        });
      case "full_hash":
        return t("diskTree.dedupe.stageFull", {
          done: Math.round(p.hashedFiles).toLocaleString(),
          total: Math.round(p.totalToHash).toLocaleString(),
          bytes: formatBytes(p.hashedBytes),
        });
      default:
        return t("diskTree.dedupe.stageBucketing");
    }
  };

  const scanProgressFraction = () => {
    const p = progress();
    if (!p) return 0;
    if (p.stage === "full_hash" && p.totalBytesToHash > 0) {
      return p.hashedBytes / p.totalBytesToHash;
    }
    if (p.totalToHash > 0) {
      return p.hashedFiles / p.totalToHash;
    }
    return 0;
  };

  return (
    <View testID="dedupe-panel" class="flex-1 min-h-0 bg-card">
      {/* Top Action & Filter Strip */}
      <View class="h-10 shrink-0 flex-row items-center justify-between gap-2 border-b border-border bg-card px-3">
        <View class="flex-row items-center gap-2 min-w-0">
          <Menu
            align="start"
            trigger={
              <BaseButton
                testID="dedupe-min-size-btn"
                disabled={isScanning() || busyAction() !== null}
                accessibilityLabel={t("diskTree.dedupe.minSizeA11y")}
                tooltip={<TooltipBubble label={t("diskTree.dedupe.minSizeTooltip")} />}
                class={`h-6 flex-row items-center gap-1 rounded-(--radius) border border-border bg-card px-2 hover:bg-muted disabled:opacity-40 focus-visible:outline-none ${MOTION_CLASSES.hoverWash}`}
              >
                <Text class="text-xs text-foreground tabular-nums">
                  {t("diskTree.dedupe.minSizePrefix", { size: dedupeMinSizeLabel(minSizeBytes()) })}
                </Text>
                <Icon name="chevron-down" size={11} tone="muted" />
              </BaseButton>
            }
          >
            <Each of={[...DEDUPE_MIN_SIZE_OPTIONS]} key={(o) => String(o.bytes)}>
              {(opt) => (
                <MenuItem
                  label={`≥ ${opt().label}`}
                  checked={minSizeBytes() === opt().bytes}
                  onSelect={() => {
                    if (isScanning() || busyAction() !== null) return;
                    minSizeBytes.set(opt().bytes);
                    props.onSessionPatch({ dedupeMinSizeBytes: opt().bytes });
                  }}
                />
              )}
            </Each>
          </Menu>

          <If when={progress()?.stage === "done"}>
            <Text class="truncate text-xs text-muted-foreground tabular-nums">
              {t("diskTree.dedupe.summary", {
                groups: (progress()?.groupCount ?? 0).toLocaleString(),
                reclaimable: formatBytes(progress()?.totalReclaimableBytes ?? 0),
              })}
            </Text>
          </If>

          <If when={selectionSummary().count > 0}>
            <Badge
              tone="primary"
              label={t("diskTree.dedupe.selectedSummary", {
                count: selectionSummary().count,
                size: formatBytes(selectionSummary().totalBytes),
              })}
            />
          </If>
        </View>

        <View class="shrink-0 flex-row items-center gap-1.5">
          <Menu
            align="end"
            trigger={
              <BaseButton
                testID="dedupe-smart-select"
                disabled={groups().length === 0 || busyAction() !== null}
                accessibilityLabel={t("diskTree.dedupe.autoSelectA11y")}
                class={`h-7 flex-row items-center gap-1.5 rounded-(--radius) border border-border bg-card px-2.5 hover:bg-muted disabled:opacity-40 focus-visible:outline-none ${MOTION_CLASSES.hoverWash}`}
              >
                <Icon name="check" size={13} tone="primary" />
                <Text class="text-xs font-medium text-foreground">
                  {t("diskTree.dedupe.autoSelect")}
                </Text>
                <Icon name="chevron-down" size={11} tone="muted" />
              </BaseButton>
            }
          >
            <MenuItem
              label={t("diskTree.dedupe.keepOldest")}
              onSelect={() => applySmartSelect("keepOldest")}
            />
            <MenuItem
              label={t("diskTree.dedupe.keepNewest")}
              onSelect={() => applySmartSelect("keepNewest")}
            />
            <MenuItem
              label={t("diskTree.dedupe.keepShortest")}
              onSelect={() => applySmartSelect("keepShortest")}
            />
            <MenuItem
              label={t("diskTree.dedupe.keepLongest")}
              onSelect={() => applySmartSelect("keepLongest")}
            />
            <MenuSeparator />
            <MenuItem
              label={t("diskTree.dedupe.clearSelection")}
              onSelect={clearSelection}
            />
          </Menu>

          <Button
            testID="dedupe-trash-btn"
            label={t("diskTree.dedupe.trashSelected")}
            icon="trash-2"
            variant="outline"
            size="sm"
            disabled={selectionSummary().count === 0 || busyAction() !== null}
            onPress={executeTrashSelected}
          />

          <Button
            testID="dedupe-hardlink-btn"
            label={t("diskTree.dedupe.hardlinkSelected")}
            icon="link-2"
            variant="primary"
            size="sm"
            tooltip={t("diskTree.dedupe.hardlinkTooltip")}
            disabled={selectionSummary().eligibleCount === 0 || busyAction() !== null}
            onPress={() => confirmHardlinkOpen.set(true)}
          />

          <Button
            label={t("diskTree.dedupe.rescan")}
            icon="refresh-cw"
            variant="ghost"
            size="sm"
            disabled={isScanning() || busyAction() !== null}
            onPress={() => {
              lastScopeKey = "";
              startFreshDedupe(props.scanId, props.focusedPath, minSizeBytes());
            }}
          />
        </View>
      </View>

      {/* Hardlink Active Progress Banner */}
      <If when={hardlinkProgress()}>
        {(hp) => (
          <View class="shrink-0 gap-1.5 border-b border-border bg-accent/50 px-3 py-2">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="truncate text-xs font-medium text-foreground tabular-nums">
                {t("diskTree.dedupe.hardlinkingProgress", {
                  done: hp().processedItems,
                  total: hp().totalItems,
                  name: hp().currentName,
                })}
              </Text>
              <Text class="text-xs text-primary tabular-nums">
                {formatBytes(hp().reclaimedBytes)}
              </Text>
            </View>
            <ProgressBar
              value={hp().totalItems > 0 ? hp().processedItems / hp().totalItems : 0}
            />
          </View>
        )}
      </If>

      {/* Body: Scanning / Empty / Master-Detail */}
      <If
        when={progress()?.stage === "done"}
        else={
          <View class="flex-1 min-h-0 items-center justify-center gap-3 p-8 bg-background">
            <Icon name="copy" size={28} tone="primary" />
            <If
              when={progress()?.stage === "cancelled"}
              else={
                <If
                  when={progress()?.stage === "error"}
                  else={
                    <View class="w-96 max-w-full items-center gap-2.5">
                      <Text class="text-sm font-semibold text-foreground">
                        {t("diskTree.dedupe.scanningTitle", { path: props.focusedPath })}
                      </Text>
                      <Text class="text-xs text-muted-foreground tabular-nums">
                        {stageDescription()}
                      </Text>
                      <ProgressBar
                        value={scanProgressFraction()}
                        indeterminate={scanProgressFraction() <= 0}
                      />
                      <Button
                        label={t("diskTree.dedupe.cancel")}
                        variant="outline"
                        size="sm"
                        onPress={() => {
                          if (activeJobId !== null) {
                            DiskTree.cancelDedupeScan(activeJobId);
                            pollOnce(activeJobId);
                          }
                        }}
                      />
                    </View>
                  }
                >
                  <Text class="text-sm font-medium text-destructive">
                    {progress()?.error ?? t("diskTree.scanFailed")}
                  </Text>
                  <Button
                    label={t("diskTree.dedupe.rescan")}
                    icon="refresh-cw"
                    variant="outline"
                    size="sm"
                    onPress={() => startFreshDedupe(props.scanId, props.focusedPath, minSizeBytes())}
                  />
                </If>
              }
            >
              <Text class="text-sm font-medium text-foreground">
                {t("diskTree.dedupe.cancelledTitle")}
              </Text>
              <Button
                label={t("diskTree.dedupe.scanNow")}
                icon="refresh-cw"
                variant="outline"
                size="sm"
                onPress={() => startFreshDedupe(props.scanId, props.focusedPath, minSizeBytes())}
              />
            </If>
          </View>
        }
      >
        <If
          when={groups().length > 0}
          else={
            <EmptyState
              icon="check"
              title={t("diskTree.dedupe.emptyTitle")}
              description={t("diskTree.dedupe.emptyDesc", {
                minSize: dedupeMinSizeLabel(minSizeBytes()),
              })}
            />
          }
        >
          <ResizablePanelGroup
            axis="horizontal"
            class="flex-1 min-h-0"
            handleClass="bg-border group-hover:bg-primary/50 group-active:bg-primary transition-colors"
            handleThumbClass="h-8 w-[3px] rounded-full bg-muted-foreground opacity-0 group-hover:opacity-50 transition"
            handleAccessibilityLabel={t("diskTree.resizeList")}
          >
            {/* Left Pane: Duplicate Groups List */}
            <ResizablePanel fixed size={340} minSize={250} maxSize={480}>
              <View class="flex-1 min-h-0 border-r border-border bg-card">
                <List
                  each={groups()}
                  keyExtractor={(g) => g.groupId}
                  estimatedItemSize={58}
                  accessibilityLabel={t("diskTree.dedupe.groupsListA11y")}
                  class="flex-1 min-h-0"
                  contentClass="p-2 gap-1"
                >
                  {(group) => {
                    const isSelected = () => selectedGroup()?.groupId === group().groupId;
                    const repName = () => group().files[0]?.name ?? group().groupId;
                    const checkedInGroup = () => {
                      const map = checkedPaths();
                      let n = 0;
                      for (const f of group().files) {
                        if (map[f.path]) n += 1;
                      }
                      return n;
                    };
                    const isResolved = () => group().physicalCopies <= 1;
                    return (
                      <BaseButton
                        selected={isSelected()}
                        accessibilityLabel={repName()}
                        onPress={() => selectedGroupId.set(group().groupId)}
                        class={`gap-1 rounded-(--radius) border px-2.5 py-2 focus-visible:outline-none ${
                          isSelected()
                            ? "border-primary/50 bg-accent"
                            : "border-transparent hover:bg-muted active:bg-accent"
                        } ${MOTION_CLASSES.hoverWash}`}
                      >
                        <View class="flex-row items-center gap-2">
                          <Icon
                            name={itemIcon(false, group().category)}
                            size={14}
                            tone={isResolved() ? "success" : "muted"}
                          />
                          <Text class="flex-1 truncate text-xs font-medium text-foreground">
                            {repName()}
                          </Text>
                          <Text class="shrink-0 text-xs font-semibold text-foreground tabular-nums">
                            {formatBytes(group().fileSize)}
                          </Text>
                        </View>
                        <View class="flex-row items-center justify-between gap-2">
                          <Text class="text-[11px] text-muted-foreground tabular-nums">
                            {t("diskTree.dedupe.groupCopies", { count: group().totalPaths })}
                            <If when={checkedInGroup() > 0}>
                              {` · ${checkedInGroup()}✓`}
                            </If>
                          </Text>
                          <If
                            when={isResolved()}
                            else={
                              <Text class="text-[11px] font-medium text-primary tabular-nums">
                                {t("diskTree.dedupe.groupReclaimable", {
                                  size: formatBytes(group().reclaimableBytes),
                                })}
                              </Text>
                            }
                          >
                            <Badge tone="success" label={t("diskTree.dedupe.groupResolved")} />
                          </If>
                        </View>
                      </BaseButton>
                    );
                  }}
                </List>
              </View>
            </ResizablePanel>

            {/* Right Pane: Selected Duplicate Group Members */}
            <ResizablePanel minSize={380}>
              <View class="flex-1 min-h-0 bg-background">
                <If when={selectedGroup()}>
                  {(grp) => (
                    <View class="flex-1 min-h-0">
                      <View class="shrink-0 gap-1 border-b border-border bg-card px-4 py-2.5">
                        <View class="flex-row items-center justify-between gap-2">
                          <Text class="truncate text-sm font-semibold text-foreground">
                            {grp().files[0]?.name ?? grp().groupId}
                          </Text>
                          <If
                            when={grp().physicalCopies <= 1}
                            else={
                              <Badge
                                tone="primary"
                                label={t("diskTree.dedupe.groupReclaimable", {
                                  size: formatBytes(grp().reclaimableBytes),
                                })}
                              />
                            }
                          >
                            <Badge tone="success" label={t("diskTree.dedupe.groupResolved")} />
                          </If>
                        </View>
                        <Text class="font-mono text-[11px] text-muted-foreground tabular-nums">
                          {t("diskTree.dedupe.groupMeta", {
                            size: formatBytes(grp().fileSize),
                            physical: grp().physicalCopies,
                            paths: grp().totalPaths,
                            hash: grp().contentHash.slice(0, 12),
                          })}
                        </Text>
                      </View>

                      <List
                        each={grp().files}
                        keyExtractor={(f) => f.path}
                        estimatedItemSize={56}
                        class="flex-1 min-h-0"
                        contentClass="p-3 gap-1.5"
                      >
                        {(file) => {
                          const status = () => hardlinkStatusForFile(grp(), file());
                          const isChecked = () => Boolean(checkedPaths()[file().path]);
                          const isLocked = () =>
                            status().kind === "master" || status().kind === "already_linked";
                          const nowSecs = Math.floor(Date.now() / 1000);
                          return (
                            <ContextMenu
                              trigger={
                                <View
                                  class={`flex-row items-center gap-2.5 rounded-(--radius) border px-3 py-2 bg-card ${
                                    isChecked()
                                      ? "border-primary/45 bg-accent/60"
                                      : "border-border hover:bg-muted/60"
                                  } ${MOTION_CLASSES.hoverWash}`}
                                >
                                  <BaseButton
                                    testID={`dedupe-check-${file().name}`}
                                    disabled={isLocked()}
                                    selected={isChecked()}
                                    accessibilityLabel={`Select ${file().path}`}
                                    onPress={() => toggleFileCheck(grp(), file())}
                                    class={`size-4 shrink-0 items-center justify-center rounded-sm border focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-35 ${
                                      isChecked()
                                        ? "border-primary bg-primary"
                                        : "border-input bg-card hover:border-primary/60"
                                    }`}
                                  >
                                    <If when={isChecked()}>
                                      <Icon name="check" size={11} tone="primary-foreground" />
                                    </If>
                                  </BaseButton>

                                  <View class="flex-1 min-w-0 gap-0.5">
                                    <View class="flex-row items-center gap-2">
                                      <Text class="truncate text-xs font-medium text-foreground">
                                        {file().name}
                                      </Text>
                                      <If when={status().kind === "master"}>
                                        <Badge
                                          tone="primary"
                                          label={t("diskTree.dedupe.masterBadge")}
                                        />
                                      </If>
                                      <If when={status().kind === "already_linked"}>
                                        <Badge
                                          tone="success"
                                          label={t("diskTree.dedupe.alreadyLinkedBadge")}
                                        />
                                      </If>
                                      <If when={status().kind === "eligible"}>
                                        <Badge
                                          tone="muted"
                                          label={t("diskTree.dedupe.eligibleBadge")}
                                        />
                                      </If>
                                      <If when={status().kind === "ineligible"}>
                                        <View
                                          tooltip={
                                            <TooltipBubble
                                              label={dedupeIneligibleReasonText(status().reason)}
                                            />
                                          }
                                        >
                                          <Badge
                                            tone="warning"
                                            label={t("diskTree.dedupe.deleteOnlyBadge")}
                                          />
                                        </View>
                                      </If>
                                    </View>
                                    <Text class="truncate font-mono text-[11px] text-muted-foreground">
                                      {file().parentPath}
                                    </Text>
                                  </View>

                                  <View class="shrink-0 flex-row items-center gap-2">
                                    <Text class="text-[11px] text-muted-foreground tabular-nums">
                                      {formatRelativeAge(file().modifiedSecs, nowSecs)}
                                    </Text>
                                    <If when={status().kind !== "master"}>
                                      <Button
                                        label={t("diskTree.dedupe.setAsMaster")}
                                        variant="ghost"
                                        size="xs"
                                        onPress={() => setGroupMaster(grp(), file())}
                                      />
                                    </If>
                                  </View>
                                </View>
                              }
                            >
                              <If when={status().kind !== "master"}>
                                <MenuItem
                                  label={t("diskTree.dedupe.setAsMaster")}
                                  icon="shield"
                                  onSelect={() => setGroupMaster(grp(), file())}
                                />
                                <MenuSeparator />
                              </If>
                              <MenuItem
                                label={t("diskTree.revealInApp")}
                                icon="external-link"
                                onSelect={() => void revealPathInExplorer(file().path)}
                              />
                              <MenuItem
                                label={t("diskTree.openFolderInTerminal")}
                                icon="terminal"
                                onSelect={() => openInTerminal(file().parentPath)}
                              />
                              <MenuItem
                                label={t("common.copyPath")}
                                icon="copy"
                                onSelect={() => void copyPathsToClipboard([file().path])}
                              />
                            </ContextMenu>
                          );
                        }}
                      </List>

                      <View class="h-8 shrink-0 flex-row items-center justify-between gap-2 border-t border-border bg-card px-3">
                        <Text class="text-[11px] text-muted-foreground">
                          {t("diskTree.dedupe.lastCopyHint")}
                        </Text>
                        <If when={props.statusMsg}>
                          {(msg) => (
                            <Text class="truncate text-xs text-primary">{msg()}</Text>
                          )}
                        </If>
                      </View>
                    </View>
                  )}
                </If>
              </View>
            </ResizablePanel>
          </ResizablePanelGroup>
        </If>
      </If>

      {/* Safe NTFS Hardlink Confirmation Dialog */}
      <Dialog
        open={confirmHardlinkOpen()}
        onOpenChange={(open) => confirmHardlinkOpen.set(open)}
        testID="dedupe-hardlink-dialog"
        class="w-[460px]"
        title={t("diskTree.dedupe.confirmHardlinkTitle", {
          count: selectionSummary().eligibleCount,
        })}
        description={t("diskTree.dedupe.confirmHardlinkDesc", {
          size: formatBytes(selectionSummary().eligibleBytes),
        })}
        footer={
          <>
            <Button
              label={t("common.cancel")}
              variant="outline"
              size="sm"
              onPress={() => confirmHardlinkOpen.set(false)}
            />
            <Button
              testID="dedupe-confirm-hardlink-btn"
              label={t("diskTree.dedupe.confirmHardlinkAction")}
              icon="link-2"
              variant="primary"
              size="sm"
              onPress={executeHardlinkMerge}
            />
          </>
        }
      >
        <View class="gap-2">
          <View class="flex-row items-start gap-2 rounded-(--radius) border border-warning/35 bg-warning/10 p-2.5">
            <Icon name="alert-circle" size={15} tone="warning" class="mt-0.5 shrink-0" />
            <Text class="flex-1 text-xs text-foreground">
              {t("diskTree.dedupe.confirmHardlinkWarning")}
            </Text>
          </View>
          <If when={selectionSummary().editableEligibleCount > 0}>
            <View class="flex-row items-start gap-2 rounded-(--radius) border border-border bg-muted/60 p-2.5">
              <Icon name="info" size={14} tone="primary" class="mt-0.5 shrink-0" />
              <Text class="flex-1 text-xs text-muted-foreground">
                {t("diskTree.dedupe.confirmHardlinkEditableWarn", {
                  count: selectionSummary().editableEligibleCount,
                })}
              </Text>
            </View>
          </If>
          <If when={selectionSummary().ineligibleCount > 0}>
            <Text class="text-xs text-muted-foreground">
              {t("diskTree.dedupe.confirmHardlinkIneligible", {
                count: selectionSummary().ineligibleCount,
              })}
            </Text>
          </If>
        </View>
      </Dialog>
    </View>
  );
}
