// Zero-I/O Smart Space Health advisor built over DiskArena (dev caches, old installers, extracted archives, dumps/logs).
import { computed, effect, List, signal, View } from "nsh";
import { AlertDialog, Button as BaseButton } from "nsh/base";
import { DiskTree, type HealthFindingItem, type HealthReport } from "disk-tree";
import { formatBytes } from "../../format";
import { t } from "../../i18n";
import {
  beginBackgroundTask,
  bumpRefreshTickAllWindows,
  bumpTrashVersion,
  clearTagsUnderPaths,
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
  EmptyState,
  Icon,
  Menu,
  MenuItem,
  MenuSeparator,
  MOTION_CLASSES,
  Text,
} from "../../ui";
import {
  HEALTH_AGE_OPTIONS,
  healthCategoryIcon,
  healthCategoryLabel,
  healthRuleLabel,
} from "./diskTreeHelpers";

const DEFAULT_HEALTH_MIN_SIZE = 5 * 1024 * 1024; // 5 MB (dev caches internally allow >= 1 MB)

export function DiskTreeHealthPanel(props: {
  scanId: number;
  focusedPath: string;
  arenaVersion: number;
  statusMsg: string | null;
  onDrillInAnalyzer: (path: string) => void;
  onPathsRemovedFromArena: (paths: string[]) => void;
  onSelfMutation?: () => void;
  onStatusMsg: (msg: string | null) => void;
}) {
  const minAgeDays = signal(30);
  const selectedCategory = signal<string>("all");
  const idleOnly = signal(false);
  const report = signal<HealthReport | null>(null);
  const checkedPaths = signal<Record<string, true>>({});
  const busyDelete = signal(false);

  effect(() => {
    const scanId = props.scanId;
    const path = props.focusedPath;
    const age = minAgeDays();
    void props.arenaVersion;
    try {
      const res = DiskTree.analyzeHealth(scanId, path, age, DEFAULT_HEALTH_MIN_SIZE);
      report.set(res);
      // Prune checked paths no longer present in the refreshed report
      const valid = new Set(res.items.map((i) => i.path));
      checkedPaths.update((prev) => {
        const next: Record<string, true> = {};
        for (const p of Object.keys(prev)) {
          if (valid.has(p)) next[p] = true;
        }
        return next;
      });
    } catch (err) {
      props.onStatusMsg(err instanceof Error ? err.message : String(err));
    }
  });

  const filteredItems = computed<HealthFindingItem[]>(() => {
    const items = report()?.items ?? [];
    const cat = selectedCategory();
    const onlyIdle = idleOnly();
    return items.filter((item) => {
      if (cat !== "all" && item.category !== cat) return false;
      if (onlyIdle && item.idleDays < 30) return false;
      return true;
    });
  });

  const maxItemSize = computed(() => {
    const first = filteredItems()[0];
    return first && first.size > 0 ? first.size : 1;
  });

  const selectionStats = computed(() => {
    const checked = checkedPaths();
    const paths: string[] = [];
    let bytes = 0;
    for (const item of report()?.items ?? []) {
      if (checked[item.path]) {
        paths.push(item.path);
        bytes += item.size;
      }
    }
    return { paths, count: paths.length, bytes };
  });

  const toggleItem = (path: string) => {
    checkedPaths.update((prev) => {
      const next = { ...prev };
      if (next[path]) {
        delete next[path];
      } else {
        next[path] = true;
      }
      return next;
    });
  };

  const selectAllSafe = () => {
    const next: Record<string, true> = {};
    for (const item of filteredItems()) {
      if (item.risk === "safe") {
        next[item.path] = true;
      }
    }
    checkedPaths.set(next);
  };

  const clearSelection = () => {
    checkedPaths.set({});
  };

  const safeSelectState = computed<"none" | "partial" | "all">(() => {
    const checked = checkedPaths();
    const safe = filteredItems().filter((i) => i.risk === "safe");
    const checkedSafe = safe.filter((i) => Boolean(checked[i.path])).length;
    if (safe.length > 0 && checkedSafe === safe.length) return "all";
    if (selectionStats().count > 0) return "partial";
    return "none";
  });

  const toggleSelectSafe = () => {
    const state = safeSelectState();
    const hasSafe = filteredItems().some((i) => i.risk === "safe");
    if (state === "all" || (state === "partial" && !hasSafe)) {
      clearSelection();
    } else {
      selectAllSafe();
    }
  };

  const executeClean = (permanent: boolean, overrideItems?: HealthFindingItem[]) => {
    if (busyDelete()) return;
    const targets = overrideItems
      ? overrideItems.map((i) => i.path)
      : selectionStats().paths;
    const targetBytes = overrideItems
      ? overrideItems.reduce((sum, i) => sum + i.size, 0)
      : selectionStats().bytes;
    if (targets.length === 0) return;

    busyDelete.set(true);
    void (async () => {
      let failed = false;
      beginBackgroundTask();
      try {
        if (permanent) {
          const { action } = await AlertDialog.show({
            title: t("diskTree.health.permDeleteTitle", { count: targets.length }),
            description: t("diskTree.health.permDeleteDesc", {
              count: targets.length,
              size: formatBytes(targetBytes),
            }),
            actions: [
              { id: "cancel", label: t("common.cancel"), role: "cancel" },
              { id: "delete", label: t("common.deletePermanently"), role: "destructive" },
            ],
          });
          if (action !== "delete") return;
        }

        const label = targets.length === 1 ? targets[0].split(/[\\/]/).pop() : undefined;
        let deletedPermanently = permanent;
        let cancelled = false;
        let removedPaths = targets;

        let deleteErr: string | null = null;
        props.onSelfMutation?.();
        if (permanent) {
          const permRes = await runPermanentDeleteJob(targets, label);
          cancelled = permRes.cancelled;
          removedPaths = permRes.removedTopLevel;
          deleteErr = permRes.error;
        } else {
          const trashRes = await runTrashJob(targets, label);
          cancelled = trashRes.cancelled;
          if (trashRes.error) {
            const fallback = parseRecycleFallbackError(trashRes.error);
            if (!fallback) {
              deleteErr = trashRes.error;
              removedPaths = [];
            } else {
              const allowPerm = await promptPermanentDeleteFallback(
                fallback,
                label,
                targets.length,
              );
              if (!allowPerm) return;
              const permRes = await runPermanentDeleteJob(targets, label);
              cancelled = permRes.cancelled;
              removedPaths = permRes.removedTopLevel;
              deletedPermanently = true;
              deleteErr = permRes.error;
            }
          }
        }

        if (removedPaths.length > 0) {
          for (const p of removedPaths) {
            DiskTree.removePath(props.scanId, p);
          }
          invalidateFolderSizesForPaths(removedPaths);
          if (deletedPermanently) {
            clearTagsUnderPaths(removedPaths);
          }
          props.onPathsRemovedFromArena(removedPaths);
        }
        bumpRefreshTickAllWindows();
        bumpTrashVersion();
        void refreshGlobalDrives();

        if (deleteErr) {
          throw new Error(deleteErr);
        }

        if (cancelled) {
          props.onStatusMsg(
            deletedPermanently ? t("actions.deleteCancelled") : t("actions.trashCancelled"),
          );
          return;
        }

        props.onStatusMsg(
          deletedPermanently
            ? t("diskTree.health.permDeleteDoneMsg", {
                count: removedPaths.length,
                size: formatBytes(targetBytes),
              })
            : t("diskTree.health.trashDoneMsg", {
                count: removedPaths.length,
                size: formatBytes(targetBytes),
              }),
        );
      } catch (err) {
        failed = true;
        props.onStatusMsg(err instanceof Error ? err.message : String(err));
      } finally {
        endBackgroundTask(failed);
        busyDelete.set(false);
      }
    })();
  };

  return (
    <View testID="health-panel" class="flex-1 min-h-0 bg-card">
      {/* Top Action & Summary Strip */}
      <View class="h-10 shrink-0 flex-row items-center justify-between gap-2 border-b border-border bg-card px-3">
        <View class="flex-row items-center gap-2 min-w-0">
          <Menu
            align="start"
            trigger={
              <BaseButton
                testID="health-age-btn"
                accessibilityLabel={t("diskTree.health.ageA11y")}
                class={`h-6 flex-row items-center gap-1 rounded-(--radius) border border-border bg-card px-2 hover:bg-muted focus-visible:outline-none ${MOTION_CLASSES.hoverWash}`}
              >
                <Text class="text-xs text-foreground tabular-nums">
                  {t("diskTree.health.agePrefix", { days: minAgeDays() })}
                </Text>
                <Icon name="chevron-down" size={11} tone="muted" />
              </BaseButton>
            }
          >
            <Each of={[...HEALTH_AGE_OPTIONS]} key={(o) => String(o.days)}>
              {(opt) => (
                <MenuItem
                  label={opt().label()}
                  checked={minAgeDays() === opt().days}
                  onSelect={() => minAgeDays.set(opt().days)}
                />
              )}
            </Each>
          </Menu>

          <If when={report()}>
            {(r) => (
              <Text class="truncate text-xs text-muted-foreground tabular-nums">
                {t("diskTree.health.summary", {
                  count: r().items.length.toLocaleString(),
                  total: formatBytes(r().totalReclaimableBytes),
                  safe: formatBytes(r().safeReclaimableBytes),
                })}
              </Text>
            )}
          </If>

          <If when={selectionStats().count > 0}>
            <Badge
              tone="primary"
              label={t("diskTree.health.selectedSummary", {
                count: selectionStats().count,
                size: formatBytes(selectionStats().bytes),
              })}
            />
          </If>
        </View>

        <View class="shrink-0 flex-row items-center gap-1.5">
          <BaseButton
            testID="health-select-safe-btn"
            selected={safeSelectState() !== "none"}
            disabled={
              busyDelete() ||
              (filteredItems().every((i) => i.risk !== "safe") && selectionStats().count === 0)
            }
            accessibilityLabel={t("diskTree.health.selectSafe")}
            onPress={toggleSelectSafe}
            class={`h-7 flex-row items-center gap-2 rounded-(--radius) px-2 hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-45 ${MOTION_CLASSES.hoverWash}`}
          >
            <View
              class={`size-4 shrink-0 items-center justify-center rounded-sm border ${
                safeSelectState() !== "none"
                  ? "border-primary bg-primary"
                  : "border-input bg-card"
              }`}
            >
              <If when={safeSelectState() === "all"}>
                <Icon name="check" size={11} tone="primary-foreground" />
              </If>
              <If when={safeSelectState() === "partial"}>
                <Icon name="minus" size={11} tone="primary-foreground" />
              </If>
            </View>
            <Text class="text-xs font-medium text-foreground">
              {t("diskTree.health.selectSafe")}
            </Text>
          </BaseButton>
          <Button
            testID="health-trash-btn"
            label={t("diskTree.health.trashSelected")}
            icon="trash-2"
            variant="primary"
            size="sm"
            disabled={selectionStats().count === 0 || busyDelete()}
            onPress={() => executeClean(false)}
          />
          <Button
            testID="health-perm-delete-btn"
            label={t("diskTree.health.permDeleteSelected")}
            variant="danger"
            size="sm"
            disabled={selectionStats().count === 0 || busyDelete()}
            onPress={() => executeClean(true)}
          />
        </View>
      </View>

      {/* Main Split: Left Category Rail + Right Findings List */}
      <View class="flex-1 min-h-0 flex-row">
        {/* Left Category Summary Rail */}
        <View class="w-60 shrink-0 justify-between border-r border-border bg-card p-2.5">
          <View class="gap-1">
            <BaseButton
              testID="health-cat-all"
              selected={selectedCategory() === "all"}
              accessibilityLabel={t("diskTree.health.catAll")}
              onPress={() => selectedCategory.set("all")}
              class={`flex-row items-center justify-between gap-2 rounded-(--radius) border px-2.5 py-2 focus-visible:outline-none ${
                selectedCategory() === "all"
                  ? "border-primary/50 bg-accent"
                  : "border-transparent hover:bg-muted"
              } ${MOTION_CLASSES.hoverWash}`}
            >
              <View class="flex-row items-center gap-2 min-w-0">
                <Icon
                  name="shield"
                  size={14}
                  tone={selectedCategory() === "all" ? "primary" : "muted"}
                />
                <Text class="truncate text-xs font-medium text-foreground">
                  {t("diskTree.health.catAll")}
                </Text>
              </View>
              <Text class="shrink-0 text-xs text-muted-foreground tabular-nums">
                {formatBytes(report()?.totalReclaimableBytes ?? 0)}
              </Text>
            </BaseButton>

            <Each of={report()?.categories ?? []} key={(c) => c.category}>
              {(cat) => {
                const isSelected = () => selectedCategory() === cat().category;
                return (
                  <BaseButton
                    testID={`health-cat-${cat().category}`}
                    selected={isSelected()}
                    accessibilityLabel={healthCategoryLabel(cat().category)}
                    onPress={() => selectedCategory.set(cat().category)}
                    class={`gap-0.5 rounded-(--radius) border px-2.5 py-2 focus-visible:outline-none ${
                      isSelected()
                        ? "border-primary/50 bg-accent"
                        : "border-transparent hover:bg-muted"
                    } ${MOTION_CLASSES.hoverWash}`}
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2 min-w-0">
                        <Icon
                          name={healthCategoryIcon(cat().category)}
                          size={14}
                          tone={isSelected() ? "primary" : "muted"}
                        />
                        <Text class="truncate text-xs font-medium text-foreground">
                          {healthCategoryLabel(cat().category)}
                        </Text>
                      </View>
                      <Text class="shrink-0 text-xs font-medium text-foreground tabular-nums">
                        {formatBytes(cat().totalBytes)}
                      </Text>
                    </View>
                    <Text class="pl-5 text-[11px] text-muted-foreground tabular-nums">
                      {cat().itemCount.toLocaleString()}
                    </Text>
                  </BaseButton>
                );
              }}
            </Each>
          </View>

          <BaseButton
            testID="health-idle-toggle"
            selected={idleOnly()}
            accessibilityLabel={t("diskTree.health.idleOnly")}
            onPress={() => idleOnly.update((v) => !v)}
            class={`h-8 flex-row items-center gap-2 rounded-(--radius) border px-2.5 focus-visible:outline-none ${
              idleOnly()
                ? "border-primary/40 bg-accent"
                : "border-border bg-card hover:bg-muted"
            } ${MOTION_CLASSES.hoverWash}`}
          >
            <Icon
              name={idleOnly() ? "check" : "info"}
              size={13}
              tone={idleOnly() ? "primary" : "muted"}
            />
            <Text class="text-xs text-foreground">{t("diskTree.health.idleOnly")}</Text>
          </BaseButton>
        </View>

        {/* Right Virtualized Findings List */}
        <View class="flex-1 min-h-0 bg-background">
          <If
            when={filteredItems().length > 0}
            else={
              <EmptyState
                icon="shield"
                title={t("diskTree.health.emptyTitle")}
                description={t("diskTree.health.emptyDesc")}
              />
            }
          >
            <List
              each={filteredItems()}
              keyExtractor={(item) => item.path}
              estimatedItemSize={64}
              class="flex-1 min-h-0"
              contentClass="p-3 gap-1.5"
            >
              {(item) => {
                const isChecked = () => Boolean(checkedPaths()[item().path]);
                const barWidth = (): `${number}%` =>
                  `${Math.max(4, Math.round((item().size / maxItemSize()) * 100))}%`;
                const siblingName = () =>
                  item().relatedPath?.split(/[\\/]/).filter(Boolean).pop() ?? "";
                return (
                  <ContextMenu
                    trigger={
                      <View
                        class={`gap-1.5 rounded-(--radius) border px-3 py-2 bg-card ${
                          isChecked()
                            ? "border-primary/45 bg-accent/60"
                            : "border-border hover:bg-muted/60"
                        } ${MOTION_CLASSES.hoverWash}`}
                      >
                        <View class="flex-row items-center gap-2.5">
                          <BaseButton
                            testID={`health-check-${item().name}`}
                            selected={isChecked()}
                            accessibilityLabel={`Select ${item().path}`}
                            onPress={() => toggleItem(item().path)}
                            class={`size-4 shrink-0 items-center justify-center rounded-sm border focus-visible:outline-2 focus-visible:outline-ring ${
                              isChecked()
                                ? "border-primary bg-primary"
                                : "border-input bg-card hover:border-primary/60"
                            }`}
                          >
                            <If when={isChecked()}>
                              <Icon name="check" size={11} tone="primary-foreground" />
                            </If>
                          </BaseButton>

                          <Icon
                            name={item().isDir ? "folder" : healthCategoryIcon(item().category)}
                            size={15}
                            tone={item().isDir ? "folder" : "muted"}
                          />

                          <View class="flex-1 min-w-0 gap-0.5">
                            <View class="flex-row items-center gap-1.5">
                              <Text class="truncate text-xs font-medium text-foreground">
                                {item().name}
                              </Text>
                              <Badge
                                tone={item().risk === "safe" ? "success" : "warning"}
                                label={
                                  item().risk === "safe"
                                    ? t("diskTree.health.riskSafe")
                                    : t("diskTree.health.riskReview")
                                }
                              />
                              <Badge tone="muted" label={healthRuleLabel(item().ruleId)} />
                              <If when={item().idleDays > 0}>
                                <Text class="text-[11px] text-muted-foreground tabular-nums">
                                  {t("diskTree.health.idleDays", { days: item().idleDays })}
                                </Text>
                              </If>
                            </View>
                            <View class="flex-row items-center gap-2">
                              <Text class="truncate font-mono text-[11px] text-muted-foreground">
                                {item().parentPath}
                              </Text>
                              <If when={item().relatedPath}>
                                <Text class="shrink-0 text-[11px] text-primary tabular-nums">
                                  {t("diskTree.health.extractedSibling", {
                                    name: siblingName(),
                                    size: formatBytes(item().relatedSize),
                                  })}
                                </Text>
                              </If>
                            </View>
                          </View>

                          <View class="shrink-0 items-end">
                            <Text class="text-xs font-semibold text-foreground tabular-nums">
                              {formatBytes(item().size)}
                            </Text>
                            <If when={item().isDir}>
                              <Text class="text-[11px] text-muted-foreground tabular-nums">
                                {t("diskTree.filesCount", {
                                  count: item().fileCount.toLocaleString(),
                                })}
                              </Text>
                            </If>
                          </View>
                        </View>

                        <View class="h-1 overflow-hidden rounded-full bg-muted">
                          <View
                            style={{ width: barWidth() }}
                            class={`h-full rounded-full ${
                              item().risk === "safe" ? "bg-success" : "bg-warning"
                            }`}
                          />
                        </View>
                      </View>
                    }
                  >
                    <If when={item().isDir}>
                      <MenuItem
                        label={t("diskTree.drillIntoFolder")}
                        icon="folder-open"
                        onSelect={() => props.onDrillInAnalyzer(item().path)}
                      />
                    </If>
                    <MenuItem
                      label={t("diskTree.revealInApp")}
                      icon="external-link"
                      onSelect={() => void revealPathInExplorer(item().path)}
                    />
                    <MenuItem
                      label={t("diskTree.openInTerminal")}
                      icon="terminal"
                      onSelect={() =>
                        openInTerminal(item().isDir ? item().path : item().parentPath)
                      }
                    />
                    <MenuItem
                      label={t("common.copyPath")}
                      icon="copy"
                      onSelect={() => void copyPathsToClipboard([item().path])}
                    />
                    <MenuSeparator />
                    <MenuItem
                      label={t("common.moveToRecycleBin")}
                      icon="trash-2"
                      destructive
                      onSelect={() => executeClean(false, [item()])}
                    />
                  </ContextMenu>
                );
              }}
            </List>
          </If>
        </View>
      </View>

      <If when={props.statusMsg}>
        {(msg) => (
          <View class="h-8 shrink-0 flex-row items-center justify-end border-t border-border bg-card px-3">
            <Text class="truncate text-xs text-primary">{msg()}</Text>
          </View>
        )}
      </If>
    </View>
  );
}
