// Virtualized Details view for FileListView with resizable columns, grouping, global search columns, and drag/drop.
import type { ListRef } from "nsh";
import { cleanup, effect, List, View } from "nsh";
import { FileSystem, type FileEntry } from "explorer-fs";
import { displayEntryName, formatBytes, formatDate, kindLabel } from "../../format";
import { t } from "../../i18n";
import {
  cancelFileDrag,
  clearSelection,
  compactView,
  dualPaneEnabled,
  finishFileDrag,
  folderSizeFor,
  isArchiveView,
  isDropTargetHovered,
  isFolderSizeCalculating,
  isInlineRenaming,
  isPathBeingDragged,
  navigateAndSelect,
  openQuickLook,
  paneIsGlobalSearch,
  paneState,
  registerDropTarget,
  selectOnly,
  setActivePane,
  showFileExtensions,
  unregisterDropTarget,
  updateFileDrag,
  type PaneId,
} from "../../store";
import { IconButton, MOTION_CLASSES, Text, TruncatedText } from "../../ui";
import { FileEntryIcon } from "../FileEntryIcon";
import { InlineRenameInput } from "../InlineRenameInput";
import { ShellContextMenuHost } from "../ShellContextMenu";
import { ColumnHeader, GroupSectionHeader, type DetailsListRow } from "./FileListChrome";
import type { IndexedDetailsListSource } from "./listSources";
import { ArchiveEntryContextMenuItems, EntryContextMenuItems } from "./FileListContextMenus";
import {
  allocateDropSlotId,
  handleItemPress,
  TagDots,
  type DetailsColumnLayout,
} from "./fileListInteractions";
import {
  createMarqueeController,
  estimateDetailsContentHeight,
  hitTestDetailsRows,
  MarqueeOverlay,
  wasMarqueeJustEnded,
} from "./marqueeSelection";

export function FileDetailsList(props: {
  pane: PaneId;
  rows: IndexedDetailsListSource;
  cols: DetailsColumnLayout;
  isSelected: (path: string) => boolean;
  isFocusCursor: (path: string) => boolean;
  isCut: (path: string) => boolean;
  canDragEntries: () => boolean;
  entryDropDest: (entry: FileEntry) => string;
  entryMenuPaths: (entry: FileEntry) => string[];
  ensureEntrySelectedForMenu: (entry: FileEntry) => void;
  beginEntryDrag: (entry: FileEntry, pageX: number, pageY: number, copyMode: boolean) => void;
  onListRef: (ref: ListRef | undefined) => void;
  onViewportWidth: (w: number) => void;
  onScrollMetrics: (scrollTop: number, viewportHeight: number) => void;
  onToggleGroup: (groupId: string) => void;
  onCollapseAllGroups: () => void;
  onExpandAllGroups: () => void;
}) {
  const pane = () => props.pane;
  const state = () => paneState(pane());
  let localListRef: ListRef | undefined;
  cleanup(() => {
    localListRef = undefined;
    props.onListRef(undefined);
  });
  const measuredRowHeights = new Map<string, number>();

  const marquee = createMarqueeController({
    pane,
    getListRef: () => localListRef,
    hitTest: (rect) =>
      hitTestDetailsRows(props.rows, rect, {
        compact: compactView(),
        rowWidth: props.cols.rowWidth,
        measuredHeights: measuredRowHeights,
      }),
    estimateContentHeight: () =>
      estimateDetailsContentHeight(props.rows, compactView(), measuredRowHeights),
  });

  let lastPath = state().path;
  effect(() => {
    const nextPath = state().path;
    if (nextPath === lastPath) return;
    lastPath = nextPath;
    measuredRowHeights.clear();
    marquee.resetScroll();
  });

  let lastCompact = compactView();
  effect(() => {
    const nextCompact = compactView();
    if (nextCompact === lastCompact) return;
    lastCompact = nextCompact;
    measuredRowHeights.clear();
  });

  return (
    <View
      class="flex-1 min-w-0"
      onLayout={(e) => {
        const w = e.bounds.size.width;
        if (w > 0) {
          props.onViewportWidth(w);
        }
      }}
    >
      <View class="flex-row items-center border-b border-border bg-card px-2">
        <View
          style={{ width: props.cols.rowWidth }}
          class="shrink-0 flex-row items-center px-2"
        >
          <ColumnHeader
            pane={pane()}
            label={t("common.name")}
            sortBy="name"
            col="name"
            width={() => props.cols.name}
          />
          <If when={paneIsGlobalSearch(pane())}>
            <View
              style={{ width: props.cols.location }}
              class="h-7 shrink-0 flex-row items-center px-2"
            >
              <Text class="truncate text-xs text-muted-foreground">
                {t("fileList.locationColumn")}
              </Text>
            </View>
          </If>
          <ColumnHeader
            pane={pane()}
            label={t("common.dateModified")}
            sortBy="modified"
            col="modified"
            width={() => props.cols.modified}
          />
          <If when={!dualPaneEnabled() && !paneIsGlobalSearch(pane())}>
            <ColumnHeader
              pane={pane()}
              label={t("common.type")}
              sortBy="kind"
              col="kind"
              width={() => props.cols.kind}
            />
          </If>
          <ColumnHeader
            pane={pane()}
            label={t("common.size")}
            sortBy="size"
            col="size"
            width={() => props.cols.size}
            alignEnd
          />
          <If when={paneIsGlobalSearch(pane())}>
            <View
              style={{ width: props.cols.actions }}
              class="h-7 shrink-0 flex-row items-center justify-end pe-1"
            >
              <Text class="text-xs text-muted-foreground">
                {t("fileList.actionsColumn")}
              </Text>
            </View>
          </If>
        </View>
        <View class="flex-1 min-w-0" />
      </View>

      <View
        ref={(r) => marquee.setContainerRef(r)}
        onLayout={(e) => marquee.onContainerLayout(e.bounds.size.width, e.bounds.size.height)}
        onTouchStartCapture={marquee.onTouchStartCapture}
        onMoveShouldSetResponder={marquee.onMoveShouldSetResponder}
        onResponderTerminationRequest={marquee.onResponderTerminationRequest}
        onResponderGrant={marquee.onResponderGrant}
        onResponderMove={marquee.onResponderMove}
        onResponderRelease={marquee.onResponderRelease}
        onResponderTerminate={marquee.onResponderTerminate}
        class="relative flex-1 min-w-0"
      >
      <List
        ref={(r) => {
          localListRef = r;
          props.onListRef(r);
        }}
        testID={`pane-${pane()}-list`}
        each={props.rows}
        keyExtractor={(row) => row.id}
        estimatedItemSize={compactView() ? 24 : 28}
        onPress={() => {
          if (wasMarqueeJustEnded(pane())) return;
          setActivePane(pane());
          clearSelection(pane());
        }}
        onScroll={(e) => {
          marquee.onScroll(e.offset.y, e.size.height, e.contentSize.height);
          props.onScrollMetrics(e.offset.y, e.size.height);
        }}
        class="flex-1"
        contentClass="px-2 py-0.5 gap-0"
      >
        {(row) => (
          <If
            when={
              row().kind === "group"
                ? (row() as Extract<DetailsListRow, { kind: "group" }>)
                : undefined
            }
            else={
              <If
                when={
                  row().kind === "entry"
                    ? (row() as Extract<DetailsListRow, { kind: "entry" }>).entry
                    : undefined
                }
              >
                {(entry) => {
                  const canAcceptDrop = () => entry().isDir && !isArchiveView(entry().path);
                  let dropSlotId: string | null = null;
                  cleanup(() => {
                    if (dropSlotId) unregisterDropTarget(dropSlotId);
                  });
                  const dropHovered = () =>
                    dropSlotId !== null && isDropTargetHovered(dropSlotId);
                  const dragged = () => isPathBeingDragged(entry().path);
                  const renaming = () => isInlineRenaming(pane(), entry().path);
                  return (
                    <View
                      onLayout={(e) => {
                        const h = e.bounds.size.height;
                        if (h > 0) measuredRowHeights.set(entry().path, h);
                      }}
                      class="w-full flex-row items-center"
                    >
                      <ShellContextMenuHost
                        pane={pane()}
                        class="shrink-0"
                        style={{ width: props.cols.rowWidth }}
                        getTarget={() =>
                          !isArchiveView(state().path)
                            ? {
                                paths: props.entryMenuPaths(entry()),
                                background: false,
                                context: entry().isDir ? "dir" : "file",
                              }
                            : null
                        }
                        onBeforeOpen={() => props.ensureEntrySelectedForMenu(entry())}
                        renameEntry={() => entry()}
                        trigger={(onContextMenu) => (
                          <View
                            onContextMenu={onContextMenu}
                            ref={(r) => {
                              if (!canAcceptDrop()) return;
                              if (!dropSlotId) {
                                dropSlotId = allocateDropSlotId(pane(), "list");
                              }
                              registerDropTarget({
                                id: dropSlotId,
                                kind: "folder",
                                priority: 30,
                                ref: r,
                                getDestPath: () => props.entryDropDest(entry()),
                                getLabel: () => entry().name,
                              });
                            }}
                            accessible={!renaming()}
                            focusable={!renaming()}
                            role="option"
                            accessibilityLabel={entry().name}
                            accessibilityState={{ selected: props.isSelected(entry().path) }}
                            onTouchStart={() => {
                              if (renaming() || props.canDragEntries()) {
                                marquee.markEntryTouchStart();
                              }
                            }}
                            onPress={(e) => {
                              if (!renaming()) handleItemPress(pane(), entry(), e);
                            }}
                            onMoveShouldSetResponder={(_e, g) =>
                              !renaming() && props.canDragEntries() && Math.hypot(g.dx, g.dy) > 6
                            }
                            onResponderGrant={(e) => {
                              props.beginEntryDrag(
                                entry(),
                                e.pageX,
                                e.pageY,
                                Boolean(e.modifiers.control),
                              );
                              return true;
                            }}
                            onResponderMove={(e) =>
                              updateFileDrag(e.pageX, e.pageY, Boolean(e.modifiers.control))
                            }
                            onResponderRelease={finishFileDrag}
                            onResponderTerminate={cancelFileDrag}
                            onResponderTerminationRequest={() => false}
                            class={`${
                              compactView() ? "h-6" : "h-7"
                            } w-full flex-row items-center rounded-(--radius) border px-2 focus-visible:outline-none ${
                              dropHovered()
                                ? "border-primary bg-primary/15"
                                : props.isSelected(entry().path)
                                  ? props.isFocusCursor(entry().path)
                                    ? "border-primary/60 bg-accent"
                                    : "border-transparent bg-accent"
                                  : "border-transparent hover:bg-muted active:bg-accent"
                            } ${
                              props.isCut(entry().path) || dragged() ? "opacity-45" : ""
                            } ${MOTION_CLASSES.hoverWash}`}
                          >
                            <View
                              style={{ width: props.cols.name }}
                              class="shrink-0 overflow-hidden flex-row items-center gap-2 pe-2"
                            >
                              <View class="w-4 shrink-0 items-center justify-center">
                                <FileEntryIcon entry={entry()} size={16} />
                              </View>
                              <If
                                when={renaming()}
                                else={
                                  <TruncatedText
                                    text={displayEntryName(entry(), showFileExtensions())}
                                    tooltipText={entry().name}
                                    knownWidth={Math.max(40, props.cols.name - 32)}
                                    class="min-w-0 flex-1 overflow-hidden truncate text-[13px] text-foreground"
                                  />
                                }
                              >
                                <InlineRenameInput entry={entry()} variant="list" />
                              </If>
                              <TagDots path={entry().path} />
                            </View>
                            <If when={paneIsGlobalSearch(pane())}>
                              <View
                                style={{ width: props.cols.location }}
                                class="shrink-0 overflow-hidden flex-row items-center px-2"
                              >
                                <TruncatedText
                                  text={FileSystem.parentDir(entry().path) ?? ""}
                                  knownWidth={Math.max(40, props.cols.location - 16)}
                                  class="min-w-0 flex-1 overflow-hidden truncate text-xs text-muted-foreground"
                                />
                              </View>
                            </If>
                            <Text
                              style={{ width: props.cols.modified }}
                              class="shrink-0 truncate px-2 text-xs text-muted-foreground tabular-nums"
                            >
                              {formatDate(entry().modifiedMs)}
                            </Text>
                            <If when={!dualPaneEnabled() && !paneIsGlobalSearch(pane())}>
                              <Text
                                style={{ width: props.cols.kind }}
                                class="shrink-0 truncate px-2 text-xs text-muted-foreground"
                              >
                                {kindLabel(entry())}
                              </Text>
                            </If>
                            <Text
                              style={{ width: props.cols.size }}
                              class="shrink-0 truncate px-2 text-right text-xs text-muted-foreground tabular-nums"
                            >
                              {entry().isDir
                                ? (() => {
                                    const cached = folderSizeFor(
                                      entry().path,
                                      entry().modifiedMs,
                                    );
                                    if (cached) return formatBytes(cached.bytes);
                                    return isFolderSizeCalculating(entry().path) ? "…" : "—";
                                  })()
                                : formatBytes(entry().size)}
                            </Text>
                            <If when={paneIsGlobalSearch(pane())}>
                              <View
                                style={{ width: props.cols.actions }}
                                class="shrink-0 flex-row items-center justify-end gap-0.5"
                              >
                                <IconButton
                                  icon="folder-open"
                                  size="xs"
                                  tooltip={t("fileList.openFileLocation")}
                                  accessibilityLabel={t("fileList.openLocationFor", {
                                    name: entry().name,
                                  })}
                                  onPress={() => {
                                    const parent = FileSystem.parentDir(entry().path);
                                    if (parent) {
                                      setActivePane(pane());
                                      navigateAndSelect(parent, entry().path);
                                    }
                                  }}
                                />
                                <IconButton
                                  icon="eye"
                                  size="xs"
                                  tooltip={t("common.quickLook")}
                                  accessibilityLabel={t("fileList.previewFor", {
                                    name: entry().name,
                                  })}
                                  onPress={() => {
                                    selectOnly(entry().path, pane());
                                    openQuickLook(entry());
                                  }}
                                />
                              </View>
                            </If>
                          </View>
                        )}
                      >
                        {(shell) => (
                          <If
                            when={isArchiveView(state().path)}
                            else={
                              <EntryContextMenuItems
                                pane={pane()}
                                entry={entry}
                                shell={shell}
                              />
                            }
                          >
                            <ArchiveEntryContextMenuItems
                              pane={pane()}
                              entry={entry}
                            />
                          </If>
                        )}
                      </ShellContextMenuHost>
                      <View
                        testID={`pane-${pane()}-row-gutter`}
                        onPress={() => {
                          if (wasMarqueeJustEnded(pane())) return;
                          setActivePane(pane());
                          clearSelection(pane());
                        }}
                        class="flex-1 min-w-0 self-stretch"
                      />
                    </View>
                  );
                }}
              </If>
            }
          >
            {(grp) => (
              <View
                onLayout={(e) => {
                  const h = e.bounds.size.height;
                  if (h > 0) measuredRowHeights.set(grp().id, h);
                }}
              >
                <GroupSectionHeader
                  groupId={grp().groupId}
                  label={grp().label}
                  count={grp().count}
                  collapsed={grp().collapsed}
                  onToggle={() => props.onToggleGroup(grp().groupId)}
                  onCollapseAll={props.onCollapseAllGroups}
                  onExpandAll={props.onExpandAllGroups}
                />
              </View>
            )}
          </If>
        )}
      </List>
      <MarqueeOverlay pane={pane()} rect={marquee.visualRect} />
      </View>
    </View>
  );
}
