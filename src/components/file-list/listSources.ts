// Lazy ReadonlyListSource<T> adapters for NSH 0.9.0 <List> so directories with tens of thousands
// of files avoid O(N) wrapper allocations and full-array key scans on every update.
import type { ReadonlyListSource } from "nsh";
import type { FileEntry } from "explorer-fs";
import type { EntryGroup } from "../../format";
import { pathsEqual } from "../../store";
import type { DetailsListRow, GridListRow } from "./FileListChrome";

export interface IndexedDetailsListSource extends ReadonlyListSource<DetailsListRow> {
  readonly groupCount: number;
  findEntryIndex(targetPath: string): number;
}

export interface IndexedGridListSource extends ReadonlyListSource<GridListRow> {
  readonly groupCount: number;
  findEntryRowIndex(targetPath: string): number;
}

export interface CompactListColumn {
  id: string;
  items: FileEntry[];
}

export interface IndexedCompactListColumnSource extends ReadonlyListSource<CompactListColumn> {
  readonly rowsPerCol: number;
  findEntryColumnIndex(targetPath: string): number;
}

/** Wraps an immutable array as a ReadonlyListSource<T> so <List> only reads rendered rows. */
export function createArrayListSource<T>(items: readonly T[]): ReadonlyListSource<T> {
  return {
    length: items.length,
    at(index: number): T {
      return items[index];
    },
  };
}

/**
 * Creates a lazy ReadonlyListSource<DetailsListRow> over flat or grouped FileEntry arrays.
 * - Flat mode: O(1) construction, zero O(N) row-wrapper array allocation; `at(i)` builds row on demand.
 * - Grouped mode: O(G) group offset table + O(log G) binary search in `at(i)` (where G is group count).
 */
export function createDetailsListSource(
  entries: readonly FileEntry[],
  groups: readonly EntryGroup[] | null,
  collapsedGroupIds?: ReadonlySet<string> | null,
): IndexedDetailsListSource {
  if (!groups) {
    return {
      length: entries.length,
      groupCount: 0,
      at(index: number): DetailsListRow {
        const entry = entries[index];
        return { kind: "entry", id: entry.path, entry };
      },
      findEntryIndex(targetPath: string): number {
        for (let i = 0; i < entries.length; i++) {
          if (pathsEqual(entries[i].path, targetPath)) return i;
        }
        return -1;
      },
    };
  }

  const groupStarts: number[] = new Array(groups.length);
  let totalRows = 0;
  for (let g = 0; g < groups.length; g++) {
    groupStarts[g] = totalRows;
    const isCollapsed = Boolean(collapsedGroupIds?.has(groups[g].id));
    totalRows += 1 + (isCollapsed ? 0 : groups[g].items.length);
  }

  return {
    length: totalRows,
    groupCount: groups.length,
    at(index: number): DetailsListRow {
      // Binary search for largest g with groupStarts[g] <= index.
      let lo = 0;
      let hi = groupStarts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (groupStarts[mid] <= index) lo = mid;
        else hi = mid - 1;
      }
      const grp = groups[lo];
      const offset = index - groupStarts[lo];
      if (offset === 0) {
        const collapsed = Boolean(collapsedGroupIds?.has(grp.id));
        return {
          kind: "group",
          id: `group:${grp.id}`,
          groupId: grp.id,
          label: grp.label,
          count: grp.items.length,
          collapsed,
        };
      }
      const entry = grp.items[offset - 1];
      return { kind: "entry", id: entry.path, entry };
    },
    findEntryIndex(targetPath: string): number {
      for (let g = 0; g < groups.length; g++) {
        if (collapsedGroupIds?.has(groups[g].id)) continue;
        const items = groups[g].items;
        const base = groupStarts[g] + 1;
        for (let i = 0; i < items.length; i++) {
          if (pathsEqual(items[i].path, targetPath)) return base + i;
        }
      }
      return -1;
    },
  };
}

function makeGridItemsRow(
  list: readonly FileEntry[],
  start: number,
  cols: number,
  prefix: string,
  sizeKey: string,
): GridListRow {
  const end = Math.min(list.length, start + cols);
  const slice = list.slice(start, end);
  let id = `${prefix}:${sizeKey}:${cols}:`;
  for (let i = 0; i < slice.length; i++) {
    if (i > 0) id += "|";
    id += slice[i].path;
  }
  return { kind: "items", id, items: slice };
}

/**
 * Creates a lazy ReadonlyListSource<GridListRow> over flat or grouped FileEntry arrays.
 * Slices grid rows on demand ONLY for rendered viewport rows instead of pre-allocating thousands
 * of chunk arrays and joined ID strings.
 */
export function createGridListSource(
  entries: readonly FileEntry[],
  groups: readonly EntryGroup[] | null,
  rawCols: number,
  sizeKey: string,
  collapsedGroupIds?: ReadonlySet<string> | null,
): IndexedGridListSource {
  const cols = Math.max(1, rawCols);

  if (!groups) {
    const rowCount = entries.length === 0 ? 0 : Math.ceil(entries.length / cols);
    return {
      length: rowCount,
      groupCount: 0,
      at(index: number): GridListRow {
        return makeGridItemsRow(entries, index * cols, cols, "all", sizeKey);
      },
      findEntryRowIndex(targetPath: string): number {
        for (let i = 0; i < entries.length; i++) {
          if (pathsEqual(entries[i].path, targetPath)) {
            return Math.floor(i / cols);
          }
        }
        return -1;
      },
    };
  }

  const groupStarts: number[] = new Array(groups.length);
  let totalRows = 0;
  for (let g = 0; g < groups.length; g++) {
    groupStarts[g] = totalRows;
    const isCollapsed = Boolean(collapsedGroupIds?.has(groups[g].id));
    const itemRows =
      isCollapsed || groups[g].items.length === 0 ? 0 : Math.ceil(groups[g].items.length / cols);
    totalRows += 1 + itemRows;
  }

  return {
    length: totalRows,
    groupCount: groups.length,
    at(index: number): GridListRow {
      let lo = 0;
      let hi = groupStarts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (groupStarts[mid] <= index) lo = mid;
        else hi = mid - 1;
      }
      const grp = groups[lo];
      const offset = index - groupStarts[lo];
      if (offset === 0) {
        const collapsed = Boolean(collapsedGroupIds?.has(grp.id));
        return {
          kind: "group",
          id: `group:${grp.id}`,
          groupId: grp.id,
          label: grp.label,
          count: grp.items.length,
          collapsed,
        };
      }
      return makeGridItemsRow(grp.items, (offset - 1) * cols, cols, grp.id, sizeKey);
    },
    findEntryRowIndex(targetPath: string): number {
      for (let g = 0; g < groups.length; g++) {
        if (collapsedGroupIds?.has(groups[g].id)) continue;
        const items = groups[g].items;
        const base = groupStarts[g] + 1;
        for (let i = 0; i < items.length; i++) {
          if (pathsEqual(items[i].path, targetPath)) {
            return base + Math.floor(i / cols);
          }
        }
      }
      return -1;
    },
  };
}

/**
 * Creates a lazy column-major ReadonlyListSource<CompactListColumn> for Windows-Explorer-style
 * horizontal List view (`rowsPerCol` entries top-to-bottom per column, flowing left-to-right).
 */
export function createCompactListColumnSource(
  entries: readonly FileEntry[],
  rawRowsPerCol: number,
): IndexedCompactListColumnSource {
  const rowsPerCol = Math.max(1, Math.floor(rawRowsPerCol));
  const colCount = entries.length === 0 ? 0 : Math.ceil(entries.length / rowsPerCol);

  return {
    length: colCount,
    rowsPerCol,
    at(colIndex: number): CompactListColumn {
      const start = colIndex * rowsPerCol;
      const end = Math.min(entries.length, start + rowsPerCol);
      const slice = entries.slice(start, end);
      let id = `col:${rowsPerCol}:${colIndex}:`;
      if (slice.length > 0) {
        id += slice[0].path;
        if (slice.length > 1) {
          id += `..${slice[slice.length - 1].path}:${slice.length}`;
        }
      }
      return { id, items: slice };
    },
    findEntryColumnIndex(targetPath: string): number {
      for (let i = 0; i < entries.length; i++) {
        if (pathsEqual(entries[i].path, targetPath)) {
          return Math.floor(i / rowsPerCol);
        }
      }
      return -1;
    },
  };
}
