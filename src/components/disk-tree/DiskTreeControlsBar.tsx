// Top breadcrumb header and secondary metric/sort/depth/worker control bar for DiskTreeView.
import { Scroll, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { DiskNodeView } from "disk-tree";
import { formatBytes } from "../../format";
import { t } from "../../i18n";
import {
  closeDiskTree,
  diskTreeApparentSize,
  diskTreeDepth,
  diskTreeMetric,
  diskTreeShowHidden,
  diskTreeSort,
  diskTreeWorkerPreset,
  getAvailableDiskTreeWorkerPresets,
  openNewTab,
  resolveDiskTreeWorkers,
  resolveEffectiveDiskTreeWorkerPreset,
  setDiskTreeApparentSize,
  setDiskTreeDepth,
  setDiskTreeMetric,
  setDiskTreeShowHidden,
  setDiskTreeSort,
  setDiskTreeWorkerPreset,
  type DiskTreeViewMode,
} from "../../store";
import {
  Button,
  Icon,
  IconButton,
  Menu,
  MenuItem,
  MenuSeparator,
  MOTION_CLASSES,
  Separator,
  Text,
} from "../../ui";
import {
  METRIC_OPTIONS,
  SORT_OPTIONS,
  sortMenuLabel,
  sortShortLabel,
  WORKER_PRESETS,
  workerPresetLabel,
} from "./diskTreeHelpers";

export function DiskTreeControlsBar(props: {
  rootPath: string;
  focusedPath: string;
  nodeView: DiskNodeView | null;
  canStepUp: boolean;
  cpuCount: number;
  viewMode: DiskTreeViewMode;
  busy?: boolean;
  onSelectViewMode: (mode: DiskTreeViewMode) => void;
  onGoParent: () => void;
  onDrill: (path: string) => void;
  onRescan: () => void;
}) {
  return (
    <>
      {/* Top Header & Breadcrumbs */}
      <View class="h-11 shrink-0 flex-row items-center justify-between gap-2 border-b border-border bg-card px-3">
        <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
          <IconButton
            icon="arrow-up"
            size="xs"
            accessibilityLabel={t("diskTree.upToParent")}
            tooltip={t("diskTree.parentFolder")}
            shortcut="Backspace"
            disabled={!props.canStepUp || Boolean(props.busy)}
            onPress={props.onGoParent}
          />
          <Icon name="chart-pie" size={15} tone="primary" />
          <If
            when={(props.nodeView?.breadcrumbs.length ?? 0) > 0}
            else={
              <Text class="truncate text-xs font-medium text-foreground">
                {props.rootPath}
              </Text>
            }
          >
            <Scroll
              horizontal
              scrollbar={false}
              class="flex-1 min-w-0"
              contentClass="flex-row items-center gap-0.5"
            >
              <Each of={props.nodeView?.breadcrumbs ?? []} key={(c) => c.path}>
                {(crumb, idx) => (
                  <View class="flex-row items-center gap-0.5 shrink-0">
                    <If when={idx() > 0}>
                      <Icon name="chevron-right" size={12} tone="muted" />
                    </If>
                    <BaseButton
                      disabled={Boolean(props.busy)}
                      accessibilityLabel={t("addressBar.navigateTo", { label: crumb().name })}
                      onPress={() => props.onDrill(crumb().path)}
                      class={`h-6 flex-row items-center gap-1 rounded-(--radius) px-1.5 hover:bg-muted disabled:opacity-45 focus-visible:outline-none ${MOTION_CLASSES.hoverWash}`}
                    >
                      <Text
                        class={`text-xs ${
                          crumb().path.toLowerCase() === props.focusedPath.toLowerCase()
                            ? "font-semibold text-foreground"
                            : "text-muted-foreground"
                        }`}
                      >
                        {crumb().name}
                      </Text>
                      <Text class="text-[11px] text-muted-foreground tabular-nums">
                        ({formatBytes(crumb().totalBytes)})
                      </Text>
                    </BaseButton>
                  </View>
                )}
              </Each>
            </Scroll>
          </If>
        </View>

        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={props.nodeView}>
            {(nv) => (
              <Text class="text-xs text-muted-foreground tabular-nums">
                {t("diskTree.summary", {
                  size: formatBytes(nv().totalBytes),
                  files: nv().fileCount.toLocaleString(),
                  dirs: nv().dirCount.toLocaleString(),
                })}
              </Text>
            )}
          </If>
          <Button
            label={t("diskTree.rescan")}
            icon="refresh-cw"
            variant="outline"
            size="xs"
            disabled={Boolean(props.busy)}
            tooltip={t("diskTree.rescanTooltip")}
            shortcut="F5"
            onPress={props.onRescan}
          />
          <Button
            label={t("diskTree.openFolder")}
            icon="folder-open"
            variant="outline"
            size="xs"
            onPress={() => openNewTab(props.focusedPath)}
          />
          <IconButton
            icon="x"
            size="xs"
            accessibilityLabel={t("diskTree.closeTab")}
            tooltip={t("diskTree.closeTooltip")}
            onPress={closeDiskTree}
          />
        </View>
      </View>

      {/* Secondary DiskTree Controls (View Mode + Analyzer Metric/Sort/Hidden/Apparent/Depth/Workers) */}
      <View class="h-9 shrink-0 flex-row items-center justify-between gap-2 border-b border-border bg-background/60 px-3">
        <View class="flex-row items-center gap-2">
          {/* Top-level DiskTree Workspace Mode Switcher */}
          <View class="flex-row items-center gap-0.5 rounded-(--radius) bg-muted/70 p-0.5">
            <BaseButton
              testID="disk-tree-mode-analyzer"
              selected={props.viewMode === "analyzer"}
              disabled={Boolean(props.busy)}
              accessibilityLabel={t("diskTree.viewAnalyzerA11y")}
              onPress={() => props.onSelectViewMode("analyzer")}
              class={`h-6 flex-row items-center gap-1 rounded-sm px-2 disabled:opacity-45 focus-visible:outline-none ${
                props.viewMode === "analyzer"
                  ? "bg-card shadow-2xs"
                  : "hover:bg-muted"
              } ${MOTION_CLASSES.hoverWash}`}
            >
              <Icon
                name="chart-pie"
                size={12}
                tone={props.viewMode === "analyzer" ? "primary" : "muted"}
              />
              <Text
                class={`text-xs ${
                  props.viewMode === "analyzer"
                    ? "font-semibold text-foreground"
                    : "font-medium text-muted-foreground"
                }`}
              >
                {t("diskTree.viewAnalyzer")}
              </Text>
            </BaseButton>
            <BaseButton
              testID="disk-tree-mode-duplicates"
              selected={props.viewMode === "duplicates"}
              disabled={Boolean(props.busy)}
              accessibilityLabel={t("diskTree.viewDuplicatesA11y")}
              onPress={() => props.onSelectViewMode("duplicates")}
              class={`h-6 flex-row items-center gap-1 rounded-sm px-2 disabled:opacity-45 focus-visible:outline-none ${
                props.viewMode === "duplicates"
                  ? "bg-card shadow-2xs"
                  : "hover:bg-muted"
              } ${MOTION_CLASSES.hoverWash}`}
            >
              <Icon
                name="copy"
                size={12}
                tone={props.viewMode === "duplicates" ? "primary" : "muted"}
              />
              <Text
                class={`text-xs ${
                  props.viewMode === "duplicates"
                    ? "font-semibold text-foreground"
                    : "font-medium text-muted-foreground"
                }`}
              >
                {t("diskTree.viewDuplicates")}
              </Text>
            </BaseButton>
            <BaseButton
              testID="disk-tree-mode-health"
              selected={props.viewMode === "health"}
              disabled={Boolean(props.busy)}
              accessibilityLabel={t("diskTree.viewHealthA11y")}
              onPress={() => props.onSelectViewMode("health")}
              class={`h-6 flex-row items-center gap-1 rounded-sm px-2 disabled:opacity-45 focus-visible:outline-none ${
                props.viewMode === "health"
                  ? "bg-card shadow-2xs"
                  : "hover:bg-muted"
              } ${MOTION_CLASSES.hoverWash}`}
            >
              <Icon
                name="shield"
                size={12}
                tone={props.viewMode === "health" ? "primary" : "muted"}
              />
              <Text
                class={`text-xs ${
                  props.viewMode === "health"
                    ? "font-semibold text-foreground"
                    : "font-medium text-muted-foreground"
                }`}
              >
                {t("diskTree.viewHealth")}
              </Text>
            </BaseButton>
          </View>

          <If when={props.viewMode === "analyzer"}>
            <>
              <Separator vertical class="mx-0.5" />
              <View class="flex-row items-center gap-0.5 rounded-(--radius) bg-muted/60 p-0.5">
                <Each of={METRIC_OPTIONS} key={(m) => m.id}>
                  {(opt) => (
                    <BaseButton
                      selected={diskTreeMetric() === opt().id}
                      disabled={Boolean(props.busy)}
                      accessibilityLabel={t("diskTree.modeA11y", { label: opt().label() })}
                      onPress={() => setDiskTreeMetric(opt().id)}
                      class={`h-6 items-center justify-center rounded-sm px-2.5 disabled:opacity-45 focus-visible:outline-none ${
                        diskTreeMetric() === opt().id
                          ? "bg-card shadow-2xs"
                          : "hover:bg-muted"
                      } ${MOTION_CLASSES.hoverWash}`}
                    >
                      <Text
                        class={`text-xs ${
                          diskTreeMetric() === opt().id
                            ? "font-semibold text-foreground"
                            : "font-medium text-muted-foreground"
                        }`}
                      >
                        {opt().label()}
                      </Text>
                    </BaseButton>
                  )}
                </Each>
              </View>

              <Menu
                align="start"
                trigger={
                  <BaseButton
                    disabled={Boolean(props.busy)}
                    accessibilityLabel={t("diskTree.sortOrderA11y")}
                    class={`h-6 flex-row items-center gap-1 rounded-(--radius) border border-border bg-card px-2 hover:bg-muted disabled:opacity-40 focus-visible:outline-none ${MOTION_CLASSES.hoverWash}`}
                  >
                    <Icon name="arrow-up-down" size={12} tone="muted" />
                    <Text class="text-xs text-foreground">
                      {t("diskTree.sortPrefix", { label: sortShortLabel(diskTreeSort(), diskTreeMetric()) })}
                    </Text>
                    <Icon name="chevron-down" size={11} tone="muted" />
                  </BaseButton>
                }
              >
                <Each of={SORT_OPTIONS} key={(opt) => opt.id}>
                  {(opt) => (
                    <MenuItem
                      label={sortMenuLabel(opt().id, diskTreeMetric())}
                      checked={diskTreeSort() === opt().id}
                      onSelect={() => {
                        if (!props.busy) setDiskTreeSort(opt().id);
                      }}
                    />
                  )}
                </Each>
              </Menu>

              <BaseButton
                selected={diskTreeShowHidden()}
                disabled={Boolean(props.busy)}
                accessibilityLabel={t("diskTree.toggleHiddenA11y")}
                onPress={() => setDiskTreeShowHidden(!diskTreeShowHidden())}
                class={`h-6 flex-row items-center gap-1.5 rounded-(--radius) border px-2 disabled:opacity-40 focus-visible:outline-none ${
                  diskTreeShowHidden()
                    ? "border-primary/40 bg-accent"
                    : "border-border bg-card hover:bg-muted"
                } ${MOTION_CLASSES.hoverWash}`}
              >
                <Icon
                  name={diskTreeShowHidden() ? "check" : "eye-off"}
                  size={12}
                  tone={diskTreeShowHidden() ? "primary" : "muted"}
                />
                <Text class="text-xs text-foreground">{t("diskTree.hiddenFiles")}</Text>
              </BaseButton>

              <BaseButton
                selected={diskTreeApparentSize()}
                disabled={Boolean(props.busy)}
                accessibilityLabel={t("diskTree.toggleApparentA11y")}
                onPress={() => setDiskTreeApparentSize(!diskTreeApparentSize())}
                class={`h-6 flex-row items-center gap-1.5 rounded-(--radius) border px-2 disabled:opacity-40 focus-visible:outline-none ${
                  diskTreeApparentSize()
                    ? "border-primary/40 bg-accent"
                    : "border-border bg-card hover:bg-muted"
                } ${MOTION_CLASSES.hoverWash}`}
              >
                <Icon
                  name={diskTreeApparentSize() ? "check" : "file"}
                  size={12}
                  tone={diskTreeApparentSize() ? "primary" : "muted"}
                />
                <Text class="text-xs text-foreground">{t("diskTree.apparentSize")}</Text>
              </BaseButton>
            </>
          </If>
        </View>

        <View class="flex-row items-center gap-1.5">
          <If when={props.viewMode === "analyzer"}>
            <View class="h-6 flex-row items-center gap-1 rounded-(--radius) border border-border bg-card px-2">
              <Text class="text-xs text-foreground tabular-nums">
                {t("diskTree.depthValue", { depth: diskTreeDepth() })}
              </Text>
              <IconButton
                icon="chevron-down"
                size="xs"
                accessibilityLabel={t("diskTree.decreaseDepthA11y")}
                tooltip={t("diskTree.decreaseDepth")}
                disabled={diskTreeDepth() <= 1 || Boolean(props.busy)}
                onPress={() => setDiskTreeDepth(diskTreeDepth() - 1)}
              />
              <IconButton
                icon="chevron-up"
                size="xs"
                accessibilityLabel={t("diskTree.increaseDepthA11y")}
                tooltip={t("diskTree.increaseDepth")}
                disabled={diskTreeDepth() >= 3 || Boolean(props.busy)}
                onPress={() => setDiskTreeDepth(diskTreeDepth() + 1)}
              />
            </View>
          </If>

          <Menu
            align="end"
            trigger={
              <BaseButton
                disabled={Boolean(props.busy)}
                accessibilityLabel={t("diskTree.workersA11y")}
                class={`h-6 flex-row items-center gap-1.5 rounded-(--radius) border border-border bg-card px-2 hover:bg-muted disabled:opacity-40 focus-visible:outline-none ${MOTION_CLASSES.hoverWash}`}
              >
                <Icon name="zap" size={12} tone="muted" />
                <Text class="text-xs text-foreground tabular-nums">
                  {t("diskTree.workerShort", {
                    preset: workerPresetLabel(
                      resolveEffectiveDiskTreeWorkerPreset(diskTreeWorkerPreset(), props.cpuCount),
                    ),
                    count: resolveDiskTreeWorkers(diskTreeWorkerPreset(), props.cpuCount),
                  })}
                </Text>
                <Icon name="chevron-down" size={11} tone="muted" />
              </BaseButton>
            }
          >
            <View class="flex-row items-center justify-between gap-4 px-2.5 py-1">
              <Text class="text-[11px] font-medium text-muted-foreground">
                {t("diskTree.scanWorkers")}
              </Text>
              <Text class="text-[11px] text-muted-foreground tabular-nums">
                {t("diskTree.cpusBadge", { count: props.cpuCount })}
              </Text>
            </View>
            <MenuSeparator />
            <Each
              of={WORKER_PRESETS.filter((p) =>
                getAvailableDiskTreeWorkerPresets(props.cpuCount).includes(p.id),
              )}
              key={(p) => p.id}
            >
              {(preset) => {
                const count = () => resolveDiskTreeWorkers(preset().id, props.cpuCount);
                const effective = () =>
                  resolveEffectiveDiskTreeWorkerPreset(diskTreeWorkerPreset(), props.cpuCount);
                return (
                  <MenuItem
                    label={preset().label()}
                    shortcut={
                      count() === 1
                        ? t("diskTree.workerCountOne")
                        : t("diskTree.workerCountMany", { count: count() })
                    }
                    checked={effective() === preset().id}
                    onSelect={() => {
                      if (!props.busy) setDiskTreeWorkerPreset(preset().id);
                    }}
                  />
                );
              }}
            </Each>
          </Menu>
        </View>
      </View>
    </>
  );
}
