// Virtualized Windows-Explorer-style List view: compact 16dp icon + filename items arranged
// top-to-bottom in columns with horizontal scrolling (or grouped multi-column flow when Group By is active).
import type { ListRef, WheelEvent } from "nsh";
import { cleanup, List, View } from "nsh";
import type { FileEntry } from "explorer-fs";
import { displayEntryName } from "../../format";
import {
  cancelFileDrag,
  clearSelection,
  compactView,
  finishFileDrag,
  isArchiveView,
  isDropTargetHovered,
  isInlineRenaming,
  isPathBeingDragged,
  paneGridColumnCount,
  paneState,
  registerDropTarget,
  setActivePane,
  showFileExtensions,
  unregisterDropTarget,
  updateFileDrag,
  type PaneId,
} from "../../store";
import { MOTION_CLASSES, TruncatedText } from "../../ui";
import { FileEntryIcon } from "../FileEntryIcon";
import { InlineRenameInput } from "../InlineRenameInput";
import { ShellContextMenuHost } from "../ShellContextMenu";
import { GroupSectionHeader, type GridListRow } from "./FileListChrome";
import { ArchiveEntryContextMenuItems, EntryContextMenuItems } from "./FileListContextMenus";
import {
  allocateDropSlotId,
  handleItemPress,
  TagDots,
} from "./fileListInteractions";
import type {
  CompactListColumn,
  IndexedCompactListColumnSource,
  IndexedGridListSource,
} from "./listSources";
import {
  createMarqueeController,
  estimateGridContentHeight,
  hitTestCompactListColumns,
  hitTestGridRows,
  MarqueeOverlay,
  wasMarqueeJustEnded,
} from "./marqueeSelection";

export const COMPACT_LIST_COL_WIDTH = 224;
export const COMPACT_LIST_COL_GAP = 4;

interface CompactListItemProps {
  pane: PaneId;
  entry: FileEntry;
  itemWidth?: number;
  isSelected: (path: string) => boolean;
  isFocusCursor: (path: string) => boolean;
  isCut: (path: string) => boolean;
  canDragEntries: () => boolean;
  entryDropDest: (entry: FileEntry) => string;
  entryMenuPaths: (entry: FileEntry) => string[];
  ensureEntrySelectedForMenu: (entry: FileEntry) => void;
  beginEntryDrag: (entry: FileEntry, pageX: number, pageY: number, copyMode: boolean) => void;
  onEntryTouchStart: () => void;
}

function CompactListItem(props: CompactListItemProps) {
  const pane = () => props.pane;
  const entry = () => props.entry;
  const state = () => paneState(pane());
  let dropSlotId = "";
  cleanup(() => {
    if (dropSlotId) unregisterDropTarget(dropSlotId);
  });

  const canAcceptDrop = () => Boolean(props.entryDropDest(entry()));
  const dropHovered = () => Boolean(dropSlotId && isDropTargetHovered(dropSlotId));
  const dragged = () => isPathBeingDragged(entry().path);
  const renaming = () => isInlineRenaming(pane(), entry().path);

  return (
    <View
      style={props.itemWidth ? { width: props.itemWidth } : undefined}
      class={props.itemWidth ? "shrink-0" : "w-full min-w-0"}
    >
      <ShellContextMenuHost
        pane={pane()}
        disabled={renaming()}
        class="w-full"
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
                props.onEntryTouchStart();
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
            } w-full flex-row items-center gap-2 rounded-(--radius) border px-2 focus-visible:outline-none ${
              dropHovered()
                ? "border-primary bg-primary/15"
                : props.isSelected(entry().path)
                  ? props.isFocusCursor(entry().path)
                    ? "border-primary/60 bg-accent"
                    : "border-transparent bg-accent"
                  : "border-transparent hover:bg-muted active:bg-accent"
            } ${props.isCut(entry().path) || dragged() ? "opacity-45" : ""} ${
              MOTION_CLASSES.hoverWash
            }`}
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
                  knownWidth={Math.max(40, (props.itemWidth ?? COMPACT_LIST_COL_WIDTH) - 40)}
                  class="min-w-0 flex-1 overflow-hidden truncate text-[13px] text-foreground"
                />
              }
            >
              <InlineRenameInput entry={entry()} variant="list" />
            </If>
            <TagDots path={entry().path} />
          </View>
        )}
      >
        {(shell) => (
          <If
            when={isArchiveView(state().path)}
            else={<EntryContextMenuItems entry={entry} pane={pane()} shell={shell} />}
          >
            <ArchiveEntryContextMenuItems entry={entry} pane={pane()} />
          </If>
        )}
      </ShellContextMenuHost>
    </View>
  );
}

export interface FileCompactListProps {
  pane: PaneId;
  grouped: boolean;
  columns: IndexedCompactListColumnSource;
  groupedRows: IndexedGridListSource;
  isSelected: (path: string) => boolean;
  isFocusCursor: (path: string) => boolean;
  isCut: (path: string) => boolean;
  canDragEntries: () => boolean;
  entryDropDest: (entry: FileEntry) => string;
  entryMenuPaths: (entry: FileEntry) => string[];
  ensureEntrySelectedForMenu: (entry: FileEntry) => void;
  beginEntryDrag: (entry: FileEntry, pageX: number, pageY: number, copyMode: boolean) => void;
  onListRef: (ref: ListRef | undefined) => void;
  onViewportSize: (w: number, h: number) => void;
  onScrollMetrics: (offset: number, viewportExtent: number) => void;
  onToggleGroup: (groupId: string) => void;
  onCollapseAllGroups: () => void;
  onExpandAllGroups: () => void;
  onWheelZoom?: (e: WheelEvent) => void;
}

function FlatCompactList(props: FileCompactListProps) {
  const pane = () => props.pane;
  let localListRef: ListRef | undefined;
  let scrollLeft = 0;
  let viewportW = 0;
  let contentW = 0;

  cleanup(() => {
    localListRef = undefined;
    props.onListRef(undefined);
  });

  const estimateTotalWidth = () => {
    const count = props.columns.length;
    if (count === 0) return 0;
    return 16 + count * COMPACT_LIST_COL_WIDTH + Math.max(0, count - 1) * COMPACT_LIST_COL_GAP;
  };

  const marquee = createMarqueeController({
    pane,
    getListRef: () => localListRef,
    horizontal: true,
    hitTest: (rect) =>
      hitTestCompactListColumns(props.columns, rect, {
        compact: compactView(),
        colWidth: COMPACT_LIST_COL_WIDTH,
        colGap: COMPACT_LIST_COL_GAP,
        padX: 8,
        padY: 4,
      }),
    estimateContentHeight: estimateTotalWidth,
  });

  const handleHorizontalWheel = (e: WheelEvent) => {
    if (e.modifiers.control) {
      // NSH dispatches `onWheel` only to the nearest listener; forward Ctrl+Wheel to pane view zoom.
      props.onWheelZoom?.(e);
      return;
    }
    if (e.modifiers.platform || e.modifiers.alt) return;
    if (Math.abs(e.delta.y) <= 0 || Math.abs(e.delta.x) > Math.abs(e.delta.y)) return;
    const ref = localListRef;
    if (!ref) return;
    const totalW = Math.max(contentW, estimateTotalWidth());
    const maxLeft = Math.max(0, totalW - viewportW);
    if (maxLeft <= 0) return;

    const stepPx =
      e.deltaMode === "lines" ? e.delta.y * 120 : e.delta.y;
    const nextLeft = Math.max(0, Math.min(maxLeft, scrollLeft + stepPx));
    if (Math.abs(nextLeft - scrollLeft) < 0.5) return;
    scrollLeft = nextLeft;
    ref.scrollToOffset({ offset: nextLeft, animated: false });
  };

  return (
    <View
      testID={`pane-${pane()}-compact-list`}
      ref={(r) => marquee.setContainerRef(r)}
      onLayout={(e) => {
        const w = e.bounds.size.width;
        const h = e.bounds.size.height;
        if (w > 0) viewportW = w;
        props.onViewportSize(w, h);
        marquee.onContainerLayout(w, h);
      }}
      onWheel={handleHorizontalWheel}
      onTouchStartCapture={marquee.onTouchStartCapture}
      onMoveShouldSetResponder={marquee.onMoveShouldSetResponder}
      onResponderTerminationRequest={marquee.onResponderTerminationRequest}
      onResponderGrant={marquee.onResponderGrant}
      onResponderMove={marquee.onResponderMove}
      onResponderRelease={marquee.onResponderRelease}
      onResponderTerminate={marquee.onResponderTerminate}
      class="relative flex-1 min-h-0"
    >
      <List
        ref={(r) => {
          localListRef = r;
          props.onListRef(r);
        }}
        horizontal
        each={props.columns}
        keyExtractor={(col: CompactListColumn) => col.id}
        estimatedItemSize={COMPACT_LIST_COL_WIDTH + COMPACT_LIST_COL_GAP}
        onPress={() => {
          if (wasMarqueeJustEnded(pane())) return;
          setActivePane(pane());
          clearSelection(pane());
        }}
        onScroll={(e) => {
          scrollLeft = Math.max(0, e.offset.x);
          if (e.size.width > 0) viewportW = e.size.width;
          if (e.contentSize.width > 0) contentW = e.contentSize.width;
          props.onScrollMetrics(scrollLeft, e.size.width);
          marquee.onScroll(scrollLeft, e.size.width, e.contentSize.width);
        }}
        class="flex-1"
        contentClass="px-2 py-1 gap-1"
      >
        {(col) => (
          <View style={{ width: COMPACT_LIST_COL_WIDTH }} class="shrink-0">
            <Each of={col().items} key={(entry) => entry.path}>
              {(entry) => (
                <CompactListItem
                  pane={pane()}
                  entry={entry()}
                  itemWidth={COMPACT_LIST_COL_WIDTH}
                  isSelected={props.isSelected}
                  isFocusCursor={props.isFocusCursor}
                  isCut={props.isCut}
                  canDragEntries={props.canDragEntries}
                  entryDropDest={props.entryDropDest}
                  entryMenuPaths={props.entryMenuPaths}
                  ensureEntrySelectedForMenu={props.ensureEntrySelectedForMenu}
                  beginEntryDrag={props.beginEntryDrag}
                  onEntryTouchStart={marquee.markEntryTouchStart}
                />
              )}
            </Each>
          </View>
        )}
      </List>
      <MarqueeOverlay pane={pane()} rect={marquee.visualRect} />
    </View>
  );
}

function GroupedCompactList(props: FileCompactListProps) {
  const pane = () => props.pane;
  let localListRef: ListRef | undefined;
  const measuredRowHeights = new Map<string, number>();

  cleanup(() => {
    localListRef = undefined;
    props.onListRef(undefined);
  });

  const estimatedRowH = () => (compactView() ? 24 : 28);

  const marquee = createMarqueeController({
    pane,
    getListRef: () => localListRef,
    hitTest: (rect, viewportWidth) =>
      hitTestGridRows(props.groupedRows, rect, {
        compact: compactView(),
        cols: paneGridColumnCount(pane()),
        viewportWidth,
        estimatedRowHeight: estimatedRowH(),
        measuredHeights: measuredRowHeights,
      }),
    estimateContentHeight: () =>
      estimateGridContentHeight(
        props.groupedRows,
        compactView(),
        estimatedRowH(),
        measuredRowHeights,
      ),
  });

  return (
    <View
      testID={`pane-${pane()}-compact-list-grouped`}
      ref={(r) => marquee.setContainerRef(r)}
      onLayout={(e) => {
        const w = e.bounds.size.width;
        const h = e.bounds.size.height;
        props.onViewportSize(w, h);
        marquee.onContainerLayout(w, h);
      }}
      onTouchStartCapture={marquee.onTouchStartCapture}
      onMoveShouldSetResponder={marquee.onMoveShouldSetResponder}
      onResponderTerminationRequest={marquee.onResponderTerminationRequest}
      onResponderGrant={marquee.onResponderGrant}
      onResponderMove={marquee.onResponderMove}
      onResponderRelease={marquee.onResponderRelease}
      onResponderTerminate={marquee.onResponderTerminate}
      class="relative flex-1 min-h-0"
    >
      <List
        ref={(r) => {
          localListRef = r;
          props.onListRef(r);
        }}
        each={props.groupedRows}
        keyExtractor={(row: GridListRow) => row.id}
        estimatedItemSize={estimatedRowH()}
        onPress={() => {
          if (wasMarqueeJustEnded(pane())) return;
          setActivePane(pane());
          clearSelection(pane());
        }}
        onScroll={(e) => {
          props.onScrollMetrics(e.offset.y, e.size.height);
          marquee.onScroll(e.offset.y, e.size.height, e.contentSize.height);
        }}
        class="flex-1"
        contentClass={compactView() ? "px-2 py-2 gap-1.5" : "px-3 py-3 gap-2"}
      >
        {(row) => (
          <View
            onLayout={(e) => {
              const h = e.bounds.size.height;
              if (h > 0) measuredRowHeights.set(row().id, h);
            }}
            class="w-full"
          >
            <If
              when={
                row().kind === "group"
                  ? (row() as Extract<GridListRow, { kind: "group" }>)
                  : undefined
              }
              else={
                <View class={`flex-row ${compactView() ? "gap-1.5" : "gap-2"}`}>
                  <Each
                    of={
                      row().kind === "items"
                        ? (row() as { kind: "items"; id: string; items: FileEntry[] }).items
                        : []
                    }
                    key={(entry) => entry.path}
                  >
                    {(entry) => (
                      <View class="flex-1 min-w-0">
                        <CompactListItem
                          pane={pane()}
                          entry={entry()}
                          isSelected={props.isSelected}
                          isFocusCursor={props.isFocusCursor}
                          isCut={props.isCut}
                          canDragEntries={props.canDragEntries}
                          entryDropDest={props.entryDropDest}
                          entryMenuPaths={props.entryMenuPaths}
                          ensureEntrySelectedForMenu={props.ensureEntrySelectedForMenu}
                          beginEntryDrag={props.beginEntryDrag}
                          onEntryTouchStart={marquee.markEntryTouchStart}
                        />
                      </View>
                    )}
                  </Each>
                  <Each
                    of={Array.from(
                      {
                        length: Math.max(
                          0,
                          paneGridColumnCount(pane()) -
                            (row().kind === "items"
                              ? (row() as { kind: "items"; id: string; items: FileEntry[] }).items
                                  .length
                              : 0),
                        ),
                      },
                      (_, idx) => idx,
                    )}
                    key={(idx) => String(idx)}
                  >
                    {() => (
                      <View
                        onPress={() => {
                          if (wasMarqueeJustEnded(pane())) return;
                          setActivePane(pane());
                          clearSelection(pane());
                        }}
                        class="flex-1 min-w-0"
                      />
                    )}
                  </Each>
                </View>
              }
            >
              {(grp) => (
                <GroupSectionHeader
                  groupId={grp().groupId}
                  label={grp().label}
                  count={grp().count}
                  collapsed={grp().collapsed}
                  onToggle={() => props.onToggleGroup(grp().groupId)}
                  onCollapseAll={props.onCollapseAllGroups}
                  onExpandAll={props.onExpandAllGroups}
                />
              )}
            </If>
          </View>
        )}
      </List>
      <MarqueeOverlay pane={pane()} rect={marquee.visualRect} />
    </View>
  );
}

export function FileCompactList(props: FileCompactListProps) {
  return (
    <If when={props.grouped} else={<FlatCompactList {...props} />}>
      <GroupedCompactList {...props} />
    </If>
  );
}
