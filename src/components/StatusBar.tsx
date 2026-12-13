import { cleanup, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { formatBytes } from "../format";
import { t } from "../i18n";
import {
  activePane,
  clipboard,
  currentPath,
  detailsOpen,
  dualPaneEnabled,
  folderSizeFor,
  gitRepoSummaryFor,
  gitShowStatusBarBranch,
  gitStatusEnabled,
  isDraggingForShelf,
  isDropTargetHovered,
  isNonDirectoryPath,
  paneIsGlobalSearch,
  rawEntries,
  registerDropTarget,
  selectedEntries,
  setViewMode,
  SHELF_DROP_SENTINEL,
  shelfCount,
  shelfOpen,
  shortcutLabel,
  supportsColumnsViewForPath,
  toggleDetailsPane,
  toggleDualPane,
  toggleShelf,
  triggerGitStatusRefresh,
  unregisterDropTarget,
  viewMode,
  visibleEntries,
} from "../store";
import { Icon, IconButton, MOTION_CLASSES, Separator, Text, TooltipBubble } from "../ui";

export function StatusBar() {
  const SHELF_PILL_DROP_ID = "shelf:statusbar";
  cleanup(() => unregisterDropTarget(SHELF_PILL_DROP_ID));
  const shelfDropHovered = () => isDropTargetHovered(SHELF_PILL_DROP_ID);
  const draggingForShelf = () => isDraggingForShelf();
  const totalCount = () => rawEntries().length;
  const shownCount = () => visibleEntries().length;
  const selCount = () => selectedEntries().length;
  const selBytes = () =>
    selectedEntries().reduce(
      (acc, e) => acc + (e.isDir ? (folderSizeFor(e.path, e.modifiedMs)?.bytes ?? 0) : e.size),
      0,
    );
  const gitSummary = () => {
    if (!gitStatusEnabled() || !gitShowStatusBarBranch()) return null;
    const p = currentPath();
    if (!p || isNonDirectoryPath(p)) return null;
    return gitRepoSummaryFor(p);
  };

  return (
    <View class="h-8 flex-row items-center justify-between border-t border-border bg-background px-3">
      {/* Left: counts & selection size */}
      <View class="flex-1 min-w-0 flex-row items-center gap-2 pe-2">
        <Text class="shrink-0 text-xs text-muted-foreground tabular-nums">
          {paneIsGlobalSearch(activePane()) || shownCount() === totalCount()
            ? shownCount() === 1
              ? t("statusBar.countSingle")
              : t("statusBar.countMany", { count: shownCount() })
            : t("statusBar.filteredCount", { shown: shownCount(), total: totalCount() })}
        </Text>

        <If when={selCount() > 0}>
          <Separator vertical class="h-3 shrink-0" />
          <Text class="shrink-0 text-xs text-foreground tabular-nums">
            {t("statusBar.selectedCount", { count: selCount() })}
            {selBytes() > 0 ? ` (${formatBytes(selBytes())})` : ""}
          </Text>
        </If>

        <If when={gitSummary()}>
          {(repo) => {
            const dirtyTotal = () =>
              repo().modifiedCount + repo().stagedCount + repo().untrackedCount;
            const tooltipText = () => {
              const parts = [t("git.statusBar.branch", { branch: repo().branch })];
              if (repo().conflictCount > 0) {
                parts.push(t("git.statusBar.conflicts", { count: repo().conflictCount }));
              }
              if (repo().modifiedCount > 0) {
                parts.push(t("git.statusBar.modified", { count: repo().modifiedCount }));
              }
              if (repo().untrackedCount > 0) {
                parts.push(t("git.statusBar.untracked", { count: repo().untrackedCount }));
              }
              if (repo().isClean) {
                parts.push(t("git.status.clean"));
              }
              parts.push(t("git.statusBar.clickToRefresh"));
              return parts.join(" · ");
            };
            return (
              <>
                <Separator vertical class="h-3 shrink-0" />
                <BaseButton
                  testID="statusbar-git-pill"
                  accessibilityLabel={tooltipText()}
                  onPress={() => triggerGitStatusRefresh(currentPath())}
                  class={`h-6 shrink-0 flex-row items-center gap-1 rounded-(--radius) px-1.5 hover:bg-muted active:bg-accent focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
                >
                  <Icon
                    name="git-branch"
                    size={11}
                    tone={
                      repo().conflictCount > 0
                        ? "warning"
                        : repo().isClean
                          ? "success"
                          : "primary"
                    }
                  />
                  <Text class="max-w-36 truncate text-xs font-medium text-foreground">
                    {repo().branch}
                  </Text>
                  <If when={repo().ahead > 0 || repo().behind > 0}>
                    <Text class="text-xs text-muted-foreground tabular-nums">
                      {`${repo().ahead > 0 ? `↑${repo().ahead}` : ""}${
                        repo().ahead > 0 && repo().behind > 0 ? " " : ""
                      }${repo().behind > 0 ? `↓${repo().behind}` : ""}`}
                    </Text>
                  </If>
                  <If when={repo().conflictCount > 0}>
                    <Text class="text-xs font-medium text-warning tabular-nums">
                      {`${repo().conflictCount}!`}
                    </Text>
                  </If>
                  <If when={repo().conflictCount === 0 && dirtyTotal() > 0}>
                    <Text class="text-xs text-destructive tabular-nums">
                      {`•${dirtyTotal()}`}
                    </Text>
                  </If>
                  <TooltipBubble label={tooltipText()} placement="top" />
                </BaseButton>
              </>
            );
          }}
        </If>

        <If when={clipboard()}>
          {(clip) => (
            <>
              <Separator vertical class="h-3 shrink-0" />
              <Text class="shrink-0 text-xs text-muted-foreground">
                {clip().mode === "cut"
                  ? t("statusBar.cutCount", { count: clip().paths.length })
                  : t("statusBar.copiedCount", { count: clip().paths.length })}
              </Text>
            </>
          )}
        </If>
      </View>

      {/* Right: Shelf toggle + compact view & details toggles */}
      <View class="shrink-0 flex-row items-center gap-1">
        <BaseButton
          ref={(r) =>
            registerDropTarget({
              id: SHELF_PILL_DROP_ID,
              kind: "shelf",
              priority: 55,
              ref: r,
              getDestPath: () => SHELF_DROP_SENTINEL,
              getLabel: () => t("shelf.title"),
            })
          }
          testID="statusbar-shelf-btn"
          selected={shelfOpen()}
          accessibilityLabel={t("shelf.toggleTooltip")}
          onPress={toggleShelf}
          class={`h-6 shrink-0 flex-row items-center gap-1 rounded-(--radius) border px-1.5 focus-visible:outline-2 focus-visible:outline-ring ${
            shelfDropHovered()
              ? "border-primary bg-primary/20"
              : draggingForShelf()
                ? "border-dashed border-primary/55 bg-primary/10"
                : shelfOpen()
                  ? "border-transparent bg-accent"
                  : "border-transparent hover:bg-muted active:bg-accent"
          } ${MOTION_CLASSES.hoverWash}`}
        >
          <Icon
            name="inbox"
            size={12}
            tone={
              shelfDropHovered() || draggingForShelf() || shelfOpen() || shelfCount() > 0
                ? "primary"
                : "muted"
            }
          />
          <If when={shelfCount() > 0}>
            <Text class="text-xs font-medium text-foreground tabular-nums">
              {String(shelfCount())}
            </Text>
          </If>
          <TooltipBubble label={t("shelf.toggleTooltip")} shortcut={shortcutLabel("fileShelf")} placement="top" />
        </BaseButton>
        <Separator vertical class="h-3 shrink-0" />
        <IconButton
          icon="list"
          size="xs"
          accessibilityLabel={t("statusBar.detailsView")}
          selected={viewMode() === "details"}
          onPress={() => setViewMode("details")}
        />
        <IconButton
          icon="layout-list"
          size="xs"
          accessibilityLabel={t("statusBar.listView")}
          selected={viewMode() === "list"}
          onPress={() => setViewMode("list")}
        />
        <IconButton
          icon="layout-grid"
          size="xs"
          accessibilityLabel={t("statusBar.gridView")}
          selected={viewMode() === "grid"}
          onPress={() => setViewMode("grid")}
        />
        <IconButton
          icon="columns-3"
          size="xs"
          accessibilityLabel={t("statusBar.columnsView")}
          selected={viewMode() === "columns"}
          disabled={
            !supportsColumnsViewForPath(currentPath()) ||
            dualPaneEnabled() ||
            paneIsGlobalSearch(activePane())
          }
          onPress={() => setViewMode("columns")}
        />
        <IconButton
          icon="columns-2"
          size="xs"
          accessibilityLabel={t("statusBar.dualPane")}
          selected={dualPaneEnabled()}
          onPress={toggleDualPane}
        />
        <IconButton
          icon="panel-right"
          size="xs"
          accessibilityLabel={t("statusBar.toggleDetailsPane")}
          selected={detailsOpen()}
          onPress={toggleDetailsPane}
        />
      </View>
    </View>
  );
}
