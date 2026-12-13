// Rubber-band (marquee) drag selection controller, pure geometry hit-testers, and overlay for FileListView.
import type {
  GestureResponderEvent,
  ListRef,
  ReadonlyListSource,
  ResponderGestureState,
  ViewRef,
} from "nsh";
import { cleanup, signal, View } from "nsh";
import {
  currentWindowId,
  inlineRename,
  paneState,
  requestPaneFocus,
  setActivePane,
  setSelection,
  type PaneId,
} from "../../store";
import type { DetailsListRow, GridListRow } from "./FileListChrome";
import type { CompactListColumn } from "./listSources";

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface MarqueeVisualRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type MarqueeMode = "replace" | "toggle" | "add";

const DRAG_ACTIVATION_PX = 5;
const SCROLLBAR_GUARD_PX = 14;
const AUTO_SCROLL_EDGE_PX = 30;
const AUTO_SCROLL_INTERVAL_MS = 16;
const BLANK_PRESS_SUPPRESS_MS = 150;
const DEFAULT_GROUP_HEADER_HEIGHT = 26;

const lastMarqueeEndByPane = new Map<string, number>();

function paneKey(pane: PaneId): string {
  return `${currentWindowId()}:${pane}`;
}

export function markMarqueeEnded(pane: PaneId) {
  lastMarqueeEndByPane.set(paneKey(pane), Date.now());
}

export function clearMarqueeEnded(pane: PaneId) {
  lastMarqueeEndByPane.delete(paneKey(pane));
}

export function wasMarqueeJustEnded(pane: PaneId): boolean {
  const ts = lastMarqueeEndByPane.get(paneKey(pane));
  if (ts === undefined) return false;
  return Date.now() - ts < BLANK_PRESS_SUPPRESS_MS;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function mergeMarqueeSelection(
  initial: readonly string[],
  hit: readonly string[],
  mode: MarqueeMode,
): string[] {
  if (mode === "replace") return [...hit];
  if (mode === "add") {
    if (initial.length === 0) return [...hit];
    const seen = new Set(initial);
    const out = [...initial];
    for (const p of hit) {
      if (!seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
    return out;
  }
  // "toggle" (Ctrl): symmetric difference against the pre-drag snapshot.
  const hitSet = new Set(hit);
  const initialSet = new Set(initial);
  const out: string[] = [];
  for (const p of initial) {
    if (!hitSet.has(p)) out.push(p);
  }
  for (const p of hit) {
    if (!initialSet.has(p)) out.push(p);
  }
  return out;
}

export function computeMarqueeRects(params: {
  anchorPageX: number;
  anchorPageY: number;
  currentPageX: number;
  currentPageY: number;
  originX: number;
  originY: number;
  viewportW: number;
  viewportH: number;
  startScrollTop: number;
  currentScrollTop: number;
  horizontal?: boolean;
}): { contentRect: Rect; visualRect: MarqueeVisualRect } {
  const {
    anchorPageX,
    anchorPageY,
    currentPageX,
    currentPageY,
    originX,
    originY,
    viewportW,
    viewportH,
    startScrollTop,
    currentScrollTop,
    horizontal,
  } = params;

  if (horizontal) {
    const anchorContentX = Math.max(0, anchorPageX - originX + startScrollTop);
    const anchorContentY = clamp(anchorPageY - originY, 0, viewportH);
    const curViewX = clamp(currentPageX - originX, 0, viewportW);
    const curViewY = clamp(currentPageY - originY, 0, viewportH);
    const curContentX = Math.max(0, curViewX + currentScrollTop);
    const curContentY = curViewY;

    const contentLeft = Math.min(anchorContentX, curContentX);
    const contentRight = Math.max(anchorContentX, curContentX);
    const contentTop = Math.min(anchorContentY, curContentY);
    const contentBottom = Math.max(anchorContentY, curContentY);

    const visLeft = clamp(contentLeft - currentScrollTop, 0, viewportW);
    const visRight = clamp(contentRight - currentScrollTop, 0, viewportW);
    const visTop = clamp(contentTop, 0, viewportH);
    const visBottom = clamp(contentBottom, 0, viewportH);

    return {
      contentRect: {
        left: contentLeft,
        top: contentTop,
        right: contentRight,
        bottom: contentBottom,
      },
      visualRect: {
        left: visLeft,
        top: visTop,
        width: Math.max(0, visRight - visLeft),
        height: Math.max(0, visBottom - visTop),
      },
    };
  }

  const anchorContentX = clamp(anchorPageX - originX, 0, viewportW);
  const anchorContentY = Math.max(0, anchorPageY - originY + startScrollTop);
  const curViewX = clamp(currentPageX - originX, 0, viewportW);
  const curViewY = clamp(currentPageY - originY, 0, viewportH);
  const curContentX = curViewX;
  const curContentY = Math.max(0, curViewY + currentScrollTop);

  const contentLeft = Math.min(anchorContentX, curContentX);
  const contentRight = Math.max(anchorContentX, curContentX);
  const contentTop = Math.min(anchorContentY, curContentY);
  const contentBottom = Math.max(anchorContentY, curContentY);

  const visLeft = clamp(contentLeft, 0, viewportW);
  const visRight = clamp(contentRight, 0, viewportW);
  const visTop = clamp(contentTop - currentScrollTop, 0, viewportH);
  const visBottom = clamp(contentBottom - currentScrollTop, 0, viewportH);

  return {
    contentRect: {
      left: contentLeft,
      top: contentTop,
      right: contentRight,
      bottom: contentBottom,
    },
    visualRect: {
      left: visLeft,
      top: visTop,
      width: Math.max(0, visRight - visLeft),
      height: Math.max(0, visBottom - visTop),
    },
  };
}

type RowCollection<T> = readonly T[] | ReadonlyListSource<T>;

function rowAt<T>(rows: RowCollection<T>, index: number): T {
  return Array.isArray(rows) ? rows[index] : (rows as ReadonlyListSource<T>).at(index);
}

function knownGroupCount<T>(rows: RowCollection<T>): number | null {
  if (!Array.isArray(rows) && "groupCount" in rows && typeof (rows as { groupCount?: unknown }).groupCount === "number") {
    return (rows as { groupCount: number }).groupCount;
  }
  return null;
}

export function hitTestDetailsRows(
  rows: RowCollection<DetailsListRow>,
  rect: Rect,
  opts: {
    compact: boolean;
    rowWidth: number;
    measuredHeights?: ReadonlyMap<string, number>;
  },
): string[] {
  // Matches FileDetailsList <List contentClass="px-2 py-0.5 gap-0">
  const padX = 8;
  const padTop = 2;
  const entryLeft = padX;
  const entryRight = padX + opts.rowWidth;

  if (rect.right <= entryLeft || rect.left >= entryRight) {
    return [];
  }

  const defaultEntryH = opts.compact ? 24 : 28;
  const hits: string[] = [];

  // Fast O(visible hits) path for large flat ungrouped directories when uniform row height holds.
  const hasMeasured = (opts.measuredHeights?.size ?? 0) > 0;
  const groups = knownGroupCount(rows);
  if (!hasMeasured && groups === 0) {
    const startIdx = Math.max(0, Math.floor((rect.top - padTop) / defaultEntryH));
    for (let i = startIdx; i < rows.length; i++) {
      const y = padTop + i * defaultEntryH;
      if (y >= rect.bottom) break;
      const row = rowAt(rows, i);
      if (row.kind === "entry" && y + defaultEntryH > rect.top) {
        hits.push(row.entry.path);
      }
    }
    return hits;
  }

  let y = padTop;
  for (let i = 0; i < rows.length; i++) {
    const row = rowAt(rows, i);
    const h =
      opts.measuredHeights?.get(row.id) ??
      (row.kind === "group" ? DEFAULT_GROUP_HEADER_HEIGHT : defaultEntryH);
    const rowBottom = y + h;
    if (row.kind === "entry" && rowBottom > rect.top && y < rect.bottom) {
      hits.push(row.entry.path);
    }
    y = rowBottom;
    if (y >= rect.bottom) break;
  }

  return hits;
}

export function estimateDetailsContentHeight(
  rows: RowCollection<DetailsListRow>,
  compact: boolean,
  measuredHeights?: ReadonlyMap<string, number>,
): number {
  const defaultEntryH = compact ? 24 : 28;
  const groups = knownGroupCount(rows);
  if (groups !== null && rows.length > 2000) {
    return 4 + groups * DEFAULT_GROUP_HEADER_HEIGHT + (rows.length - groups) * defaultEntryH;
  }
  let total = 4; // py-0.5 top + bottom
  for (let i = 0; i < rows.length; i++) {
    const row = rowAt(rows, i);
    total +=
      measuredHeights?.get(row.id) ??
      (row.kind === "group" ? DEFAULT_GROUP_HEADER_HEIGHT : defaultEntryH);
  }
  return total;
}

export function hitTestGridRows(
  rows: RowCollection<GridListRow>,
  rect: Rect,
  opts: {
    compact: boolean;
    cols: number;
    viewportWidth: number;
    estimatedRowHeight: number;
    measuredHeights?: ReadonlyMap<string, number>;
  },
): string[] {
  // Matches FileGridList <List contentClass={compact ? "p-2 gap-1.5" : "p-3 gap-2"}> and row gap-2.
  const padX = opts.compact ? 8 : 12;
  const padTop = opts.compact ? 8 : 12;
  const rowGap = opts.compact ? 6 : 8;
  const colGap = 8;
  const cols = Math.max(1, opts.cols);
  const innerWidth = Math.max(0, opts.viewportWidth - padX * 2);
  if (innerWidth <= 0) return [];
  const cellWidth = (innerWidth - colGap * (cols - 1)) / cols;
  if (cellWidth <= 0) return [];

  const hits: string[] = [];
  const hasMeasured = (opts.measuredHeights?.size ?? 0) > 0;
  const groups = knownGroupCount(rows);
  const uniformStep = opts.estimatedRowHeight + rowGap;

  if (!hasMeasured && groups === 0 && uniformStep > 0) {
    const startIdx = Math.max(0, Math.floor((rect.top - padTop) / uniformStep));
    for (let i = startIdx; i < rows.length; i++) {
      const y = padTop + i * uniformStep;
      if (y >= rect.bottom) break;
      const row = rowAt(rows, i);
      if (row.kind === "items" && y + opts.estimatedRowHeight > rect.top) {
        for (let c = 0; c < row.items.length; c++) {
          const cellLeft = padX + c * (cellWidth + colGap);
          const cellRight = cellLeft + cellWidth;
          if (rect.left < cellRight && rect.right > cellLeft) {
            hits.push(row.items[c].path);
          }
        }
      }
    }
    return hits;
  }

  let y = padTop;
  for (let i = 0; i < rows.length; i++) {
    const row = rowAt(rows, i);
    const h =
      opts.measuredHeights?.get(row.id) ??
      (row.kind === "group" ? DEFAULT_GROUP_HEADER_HEIGHT : opts.estimatedRowHeight);
    const rowBottom = y + h;

    if (row.kind === "items" && rowBottom > rect.top && y < rect.bottom) {
      for (let c = 0; c < row.items.length; c++) {
        const cellLeft = padX + c * (cellWidth + colGap);
        const cellRight = cellLeft + cellWidth;
        if (rect.left < cellRight && rect.right > cellLeft) {
          hits.push(row.items[c].path);
        }
      }
    }

    y = rowBottom + rowGap;
    if (y >= rect.bottom) break;
  }

  return hits;
}

export function estimateGridContentHeight(
  rows: RowCollection<GridListRow>,
  compact: boolean,
  estimatedRowHeight: number,
  measuredHeights?: ReadonlyMap<string, number>,
): number {
  const padY = compact ? 8 : 12;
  const rowGap = compact ? 6 : 8;
  const groups = knownGroupCount(rows);
  if (groups !== null && rows.length > 2000) {
    const gaps = rows.length > 1 ? (rows.length - 1) * rowGap : 0;
    return (
      padY * 2 +
      groups * DEFAULT_GROUP_HEADER_HEIGHT +
      (rows.length - groups) * estimatedRowHeight +
      gaps
    );
  }
  let total = padY * 2;
  for (let i = 0; i < rows.length; i++) {
    const row = rowAt(rows, i);
    total +=
      measuredHeights?.get(row.id) ??
      (row.kind === "group" ? DEFAULT_GROUP_HEADER_HEIGHT : estimatedRowHeight);
    if (i > 0) total += rowGap;
  }
  return total;
}

export function hitTestCompactListColumns(
  columns: RowCollection<CompactListColumn>,
  rect: Rect,
  opts: {
    compact: boolean;
    colWidth: number;
    colGap: number;
    padX?: number;
    padY?: number;
  },
): string[] {
  const padX = opts.padX ?? 8;
  const padY = opts.padY ?? 4;
  const rowH = opts.compact ? 24 : 28;
  const colStep = opts.colWidth + opts.colGap;
  const hits: string[] = [];

  if (columns.length === 0 || colStep <= 0) return hits;

  const firstCol = Math.max(0, Math.floor((rect.left - padX) / colStep));
  const lastCol = Math.min(columns.length - 1, Math.floor((rect.right - padX) / colStep));

  for (let c = firstCol; c <= lastCol; c++) {
    const colLeft = padX + c * colStep;
    const colRight = colLeft + opts.colWidth;
    if (rect.right <= colLeft || rect.left >= colRight) continue;

    const col = rowAt(columns, c);
    const firstRow = Math.max(0, Math.floor((rect.top - padY) / rowH));
    const lastRow = Math.min(col.items.length - 1, Math.floor((rect.bottom - padY) / rowH));
    for (let r = firstRow; r <= lastRow; r++) {
      const top = padY + r * rowH;
      const bottom = top + rowH;
      if (rect.bottom > top && rect.top < bottom) {
        hits.push(col.items[r].path);
      }
    }
  }

  return hits;
}

export interface MarqueeControllerOptions {
  pane: () => PaneId;
  getListRef: () => ListRef | undefined;
  hitTest: (contentRect: Rect, viewportWidth: number) => string[];
  estimateContentHeight: () => number;
  horizontal?: boolean;
}

export function createMarqueeController(opts: MarqueeControllerOptions) {
  const visualRect = signal<MarqueeVisualRect | null>(null);

  let containerRef: ViewRef | undefined;
  let viewportW = 0;
  let viewportH = 0;
  let scrollTop = 0;
  let measuredContentH = 0;
  let originX = 0;
  let originY = 0;
  let hasOrigin = false;

  let entryPressed = false;
  let touchStartPageX = 0;
  let touchStartPageY = 0;
  let touchStartMode: MarqueeMode = "replace";

  let active = false;
  let sessionGen = 0;
  let anchorPageX = 0;
  let anchorPageY = 0;
  let currentPageX = 0;
  let currentPageY = 0;
  let startScrollTop = 0;
  let activeMode: MarqueeMode = "replace";
  let initialSelection: string[] = [];
  let autoScrollTimer: ReturnType<typeof setInterval> | null = null;
  let pendingMeasure: Promise<boolean> | null = null;

  const stopAutoScroll = () => {
    if (autoScrollTimer !== null) {
      clearInterval(autoScrollTimer);
      autoScrollTimer = null;
    }
  };

  const refreshOrigin = (): Promise<boolean> => {
    const ref = containerRef;
    if (!ref) return Promise.resolve(hasOrigin);
    return ref
      .measure()
      .then((m) => {
        if (!m) return hasOrigin;
        originX = m.pagePosition.x;
        originY = m.pagePosition.y;
        if (m.bounds.size.width > 0) viewportW = m.bounds.size.width;
        if (m.bounds.size.height > 0) viewportH = m.bounds.size.height;
        hasOrigin = true;
        return true;
      })
      .catch(() => hasOrigin);
  };

  const applySelectionForState = (params: {
    anchorX: number;
    anchorY: number;
    curX: number;
    curY: number;
    startScroll: number;
    curScroll: number;
    mode: MarqueeMode;
    initial: readonly string[];
    updateVisual: boolean;
  }) => {
    if (!hasOrigin || viewportW <= 0 || viewportH <= 0) return;
    const { contentRect, visualRect: vis } = computeMarqueeRects({
      anchorPageX: params.anchorX,
      anchorPageY: params.anchorY,
      currentPageX: params.curX,
      currentPageY: params.curY,
      originX,
      originY,
      viewportW,
      viewportH,
      startScrollTop: params.startScroll,
      currentScrollTop: params.curScroll,
      horizontal: opts.horizontal,
    });
    if (params.updateVisual) {
      visualRect.set(vis);
    }
    const hits = opts.hitTest(contentRect, viewportW);
    const merged = mergeMarqueeSelection(params.initial, hits, params.mode);
    setSelection(merged, opts.pane(), {
      anchor: merged[0] ?? null,
      focus: merged[merged.length - 1] ?? null,
    });
  };

  const recompute = () => {
    if (!active) return;
    applySelectionForState({
      anchorX: anchorPageX,
      anchorY: anchorPageY,
      curX: currentPageX,
      curY: currentPageY,
      startScroll: startScrollTop,
      curScroll: scrollTop,
      mode: activeMode,
      initial: initialSelection,
      updateVisual: true,
    });
  };

  const stepAutoScroll = () => {
    const axisSize = opts.horizontal ? viewportW : viewportH;
    if (!active || !hasOrigin || axisSize <= 0) return;
    const rel = opts.horizontal ? currentPageX - originX : currentPageY - originY;
    let delta = 0;
    if (rel < AUTO_SCROLL_EDGE_PX) {
      const ratio = (AUTO_SCROLL_EDGE_PX - rel) / AUTO_SCROLL_EDGE_PX;
      delta = -Math.max(4, Math.min(20, Math.round(ratio * 14 + 4)));
    } else if (rel > axisSize - AUTO_SCROLL_EDGE_PX) {
      const ratio = (rel - (axisSize - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX;
      delta = Math.max(4, Math.min(20, Math.round(ratio * 14 + 4)));
    }
    if (delta === 0) return;

    const totalSize = Math.max(measuredContentH, opts.estimateContentHeight());
    const maxScroll = Math.max(0, totalSize - axisSize);
    const nextScroll = clamp(scrollTop + delta, 0, maxScroll);
    if (Math.abs(nextScroll - scrollTop) < 0.5) return;

    scrollTop = nextScroll;
    opts.getListRef()?.scrollToOffset({ offset: nextScroll, animated: false });
    recompute();
  };

  const finish = () => {
    active = false;
    stopAutoScroll();
    visualRect.set(null);
  };

  const cancel = () => {
    sessionGen++;
    finish();
  };

  cleanup(cancel);

  return {
    visualRect,
    setContainerRef: (ref: ViewRef | undefined) => {
      containerRef = ref;
      if (ref) {
        void refreshOrigin();
      }
    },
    onContainerLayout: (w: number, h: number) => {
      if (w > 0) viewportW = w;
      if (h > 0) viewportH = h;
      void refreshOrigin();
    },
    onScroll: (offset: number, viewExtent: number, contentExtent: number) => {
      scrollTop = Math.max(0, offset);
      if (viewExtent > 0) {
        if (opts.horizontal) viewportW = viewExtent;
        else viewportH = viewExtent;
      }
      if (contentExtent > 0) measuredContentH = contentExtent;
      if (active) {
        recompute();
      }
    },
    resetScroll: () => {
      scrollTop = 0;
      measuredContentH = 0;
      if (active) cancel();
    },
    markEntryTouchStart: () => {
      entryPressed = true;
    },
    cancel,
    onTouchStartCapture: (e: GestureResponderEvent) => {
      clearMarqueeEnded(opts.pane());
      entryPressed = false;
      touchStartPageX = e.pageX;
      touchStartPageY = e.pageY;
      touchStartMode =
        e.modifiers.control || e.modifiers.platform
          ? "toggle"
          : e.modifiers.shift
            ? "add"
            : "replace";
    },
    onMoveShouldSetResponder: (_e: GestureResponderEvent, g: ResponderGestureState) => {
      if (entryPressed || inlineRename()) return false;
      if (Math.hypot(g.dx, g.dy) <= DRAG_ACTIVATION_PX) return false;
      // Avoid hijacking scrollbar drags on the overflow edge.
      if (hasOrigin && viewportW > 0 && viewportH > 0) {
        const totalSize = Math.max(measuredContentH, opts.estimateContentHeight());
        if (opts.horizontal) {
          if (totalSize > viewportW + 1 && g.y0 - originY >= viewportH - SCROLLBAR_GUARD_PX) {
            return false;
          }
        } else if (totalSize > viewportH + 1 && g.x0 - originX >= viewportW - SCROLLBAR_GUARD_PX) {
          return false;
        }
      }
      return true;
    },
    onResponderTerminationRequest: () => false,
    onResponderGrant: (e: GestureResponderEvent) => {
      active = true;
      const gen = ++sessionGen;
      anchorPageX = touchStartPageX || e.pageX;
      anchorPageY = touchStartPageY || e.pageY;
      currentPageX = e.pageX;
      currentPageY = e.pageY;
      startScrollTop = scrollTop;
      activeMode = touchStartMode;
      initialSelection = [...paneState(opts.pane()).selectedPaths];
      setActivePane(opts.pane());

      stopAutoScroll();
      autoScrollTimer = setInterval(stepAutoScroll, AUTO_SCROLL_INTERVAL_MS);

      if (hasOrigin) {
        recompute();
      }
      pendingMeasure = refreshOrigin().then((ok) => {
        if (ok && active && gen === sessionGen) {
          recompute();
        }
        return ok;
      });
      return true;
    },
    onResponderMove: (e: GestureResponderEvent) => {
      if (!active) return;
      currentPageX = e.pageX;
      currentPageY = e.pageY;
      if (hasOrigin) {
        recompute();
      }
    },
    onResponderRelease: (e: GestureResponderEvent) => {
      if (!active) return;
      currentPageX = e.pageX;
      currentPageY = e.pageY;
      const snapshot = {
        gen: sessionGen,
        anchorX: anchorPageX,
        anchorY: anchorPageY,
        curX: currentPageX,
        curY: currentPageY,
        startScroll: startScrollTop,
        curScroll: scrollTop,
        mode: activeMode,
        initial: initialSelection,
      };
      if (hasOrigin) {
        applySelectionForState({ ...snapshot, updateVisual: false });
      } else if (pendingMeasure) {
        void pendingMeasure.then((ok) => {
          if (ok && snapshot.gen === sessionGen) {
            applySelectionForState({ ...snapshot, updateVisual: false });
          }
        });
      }
      markMarqueeEnded(opts.pane());
      finish();
      requestPaneFocus();
    },
    onResponderTerminate: () => {
      if (!active) return;
      markMarqueeEnded(opts.pane());
      finish();
    },
  };
}

export function MarqueeOverlay(props: {
  pane: PaneId;
  rect: () => MarqueeVisualRect | null;
}) {
  return (
    <If when={props.rect()}>
      {(rect) => (
        <View
          testID={`pane-${props.pane}-marquee`}
          style={{
            position: "absolute",
            left: rect().left,
            top: rect().top,
            width: rect().width,
            height: rect().height,
            pointerEvents: "none",
            zIndex: 15,
          }}
          class="rounded-[2px] border border-primary/80 bg-primary/15"
        />
      )}
    </If>
  );
}
