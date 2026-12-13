import type { PressEvent } from "nsh";
import { Clipboard, computed, effect, List, resource, signal, View } from "nsh";
import { AlertDialog, Button as BaseButton } from "nsh/base";
import { OsShell, type TrashItem } from "os-shell";
import { formatBytes, formatDate } from "../format";
import { t } from "../i18n";
import {
  activeTabId,
  bumpRefreshTick,
  currentWindowId,
  invalidateFolderSizesForPaths,
  refreshGlobalDrives,
  trashVersion,
} from "../store";
import {
  Badge,
  Button,
  ContextMenu,
  EmptyState,
  Icon,
  IconButton,
  Input,
  MenuItem,
  MenuSeparator,
  MOTION_CLASSES,
  Text,
} from "../ui";

type TrashSortKey = "deleted" | "name" | "size" | "location";

const SORT_OPTIONS: { id: TrashSortKey; label: () => string }[] = [
  { id: "deleted", label: () => t("trash.sortDeleted") },
  { id: "name", label: () => t("common.name") },
  { id: "size", label: () => t("common.size") },
  { id: "location", label: () => t("trash.sortOriginalPath") },
];

interface TrashTabUiState {
  filterQuery: string;
  sortBy: TrashSortKey;
  sortAsc: boolean;
}

const _trashTabStates = new Map<string, TrashTabUiState>();

function saveTrashTabState(key: string, state: TrashTabUiState) {
  _trashTabStates.delete(key);
  _trashTabStates.set(key, state);
  if (_trashTabStates.size > 32) {
    const oldest = _trashTabStates.keys().next().value;
    if (oldest !== undefined) _trashTabStates.delete(oldest);
  }
}

/** Full-page in-app Recycle Bin browser (`trash://`) with restore, permanent delete, and empty actions. */
export function TrashView() {
  const initialKey = `${currentWindowId()}:${activeTabId()}`;
  const saved = _trashTabStates.get(initialKey);
  const filterQuery = signal(saved?.filterQuery ?? "");
  const sortBy = signal<TrashSortKey>(saved?.sortBy ?? "deleted");
  const sortAsc = signal(saved?.sortAsc ?? false);
  const selectedIds = signal<string[]>([]);
  const anchorId = signal<string | null>(null);
  const reloadTick = signal(0);
  const busy = signal(false);
  const statusBanner = signal<{ message: string; isError?: boolean } | null>(null);

  effect(() => {
    saveTrashTabState(`${currentWindowId()}:${activeTabId()}`, {
      filterQuery: filterQuery(),
      sortBy: sortBy(),
      sortAsc: sortAsc(),
    });
  });

  const trashResource = resource(
    () => `${trashVersion()}:${reloadTick()}`,
    async () => OsShell.listTrash(),
  );

  const rawItems = computed<TrashItem[]>(() => trashResource() ?? []);

  const visibleItems = computed<TrashItem[]>(() => {
    const q = filterQuery().trim().toLowerCase();
    const list = q
      ? rawItems().filter(
          (it) =>
            it.name.toLowerCase().includes(q) ||
            it.originalPath.toLowerCase().includes(q),
        )
      : rawItems().slice();

    const dir = sortAsc() ? 1 : -1;
    const key = sortBy();
    list.sort((a, b) => {
      switch (key) {
        case "deleted":
          return (a.deletedMs - b.deletedMs) * dir;
        case "name":
          return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) * dir;
        case "size":
          return (a.size - b.size) * dir;
        case "location":
          return (
            a.originalDir.localeCompare(b.originalDir, undefined, {
              sensitivity: "base",
            }) * dir
          );
      }
    });
    return list;
  });

  const totalBytes = computed(() =>
    rawItems().reduce((sum, it) => sum + (it.size > 0 ? it.size : 0), 0),
  );

  const selectedSet = computed(() => new Set(selectedIds()));
  const activeSelectedIds = computed(() => {
    const visibleMap = new Set(visibleItems().map((it) => it.id));
    return selectedIds().filter((id) => visibleMap.has(id));
  });

  const reloadNow = () => {
    reloadTick.update((n) => n + 1);
  };

  const toggleSort = (next: TrashSortKey) => {
    if (sortBy() === next) {
      sortAsc.update((v) => !v);
    } else {
      sortBy.set(next);
      sortAsc.set(next === "name" || next === "location");
    }
  };

  const handleRowPress = (item: TrashItem, e?: PressEvent) => {
    const id = item.id;
    const isShift = Boolean(e?.modifiers.shift);
    const isCtrl = Boolean(e?.modifiers.control);
    const list = visibleItems();

    if (isShift && anchorId()) {
      const aIdx = list.findIndex((x) => x.id === anchorId());
      const bIdx = list.findIndex((x) => x.id === id);
      if (aIdx !== -1 && bIdx !== -1) {
        const lo = Math.min(aIdx, bIdx);
        const hi = Math.max(aIdx, bIdx);
        selectedIds.set(list.slice(lo, hi + 1).map((x) => x.id));
        return;
      }
    }

    if (isCtrl) {
      const cur = selectedIds();
      if (cur.includes(id)) {
        selectedIds.set(cur.filter((x) => x !== id));
      } else {
        selectedIds.set([...cur, id]);
        anchorId.set(id);
      }
      return;
    }

    selectedIds.set([id]);
    anchorId.set(id);
  };

  const restoreIds = async (ids: string[]) => {
    if (busy() || ids.length === 0) return;
    busy.set(true);
    statusBanner.set(null);
    try {
      const idSet = new Set(ids);
      const restoredPaths = rawItems()
        .filter((it) => idSet.has(it.id) && it.originalPath)
        .map((it) => it.originalPath);
      const restored = await OsShell.restoreTrashItems(ids);
      if (restoredPaths.length > 0) {
        invalidateFolderSizesForPaths(restoredPaths);
      }
      selectedIds.set([]);
      anchorId.set(null);
      reloadNow();
      bumpRefreshTick();
      void refreshGlobalDrives();
      statusBanner.set({
        message:
          restored === 1
            ? t("trash.restoredOne")
            : t("trash.restoredMany", { count: restored }),
      });
    } catch (err) {
      statusBanner.set({
        message: err instanceof Error ? err.message : String(err),
        isError: true,
      });
    } finally {
      busy.set(false);
    }
  };

  const deleteIdsPermanently = async (ids: string[]) => {
    if (busy() || ids.length === 0) return;
    const { action } = await AlertDialog.show({
      title:
        ids.length === 1
          ? t("trash.confirmDeleteOne")
          : t("trash.confirmDeleteMany", { count: ids.length }),
      description: t("trash.confirmDeleteDesc"),
      actions: [
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
        { id: "delete", label: t("common.deletePermanently"), role: "destructive" },
      ],
    });
    if (action !== "delete") return;
    busy.set(true);
    statusBanner.set(null);
    try {
      const deleted = await OsShell.deleteTrashItems(ids);
      selectedIds.set([]);
      anchorId.set(null);
      reloadNow();
      void refreshGlobalDrives();
      statusBanner.set({
        message:
          deleted === 1
            ? t("trash.deletedOne")
            : t("trash.deletedMany", { count: deleted }),
      });
    } catch (err) {
      statusBanner.set({
        message: err instanceof Error ? err.message : String(err),
        isError: true,
      });
    } finally {
      busy.set(false);
    }
  };

  const emptyRecycleBin = async () => {
    if (busy() || rawItems().length === 0) return;
    const { action } = await AlertDialog.show({
      title: t("trash.confirmEmptyTitle", { count: rawItems().length }),
      description: t("trash.confirmEmptyDesc"),
      actions: [
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
        { id: "empty", label: t("trash.emptyAction"), role: "destructive" },
      ],
    });
    if (action !== "empty") return;
    busy.set(true);
    statusBanner.set(null);
    try {
      await OsShell.emptyTrash();
      selectedIds.set([]);
      anchorId.set(null);
      reloadNow();
      void refreshGlobalDrives();
      statusBanner.set({ message: t("trash.emptied") });
    } catch (err) {
      statusBanner.set({
        message: err instanceof Error ? err.message : String(err),
        isError: true,
      });
    } finally {
      busy.set(false);
    }
  };

  const copyOriginalPath = async (originalPath: string) => {
    try {
      await Clipboard.writeText(originalPath);
      statusBanner.set({ message: t("trash.copiedOriginalPath", { path: originalPath }) });
    } catch (err) {
      statusBanner.set({
        message: err instanceof Error ? err.message : String(err),
        isError: true,
      });
    }
  };

  return (
    <View testID="trash-view" class="flex-1 min-h-0 bg-card">
      {/* Top Toolbar Header */}
      <View class="flex-row items-center justify-between gap-3 border-b border-border bg-card px-4 py-2.5">
        <View class="flex-row items-center gap-2.5 min-w-0">
          <Icon name="trash-2" size={18} tone="primary" />
          <Text class="text-sm font-semibold text-foreground">{t("common.recycleBin")}</Text>
          <Badge
            label={`${
              rawItems().length === 1
                ? t("statusBar.countSingle")
                : t("statusBar.countMany", { count: rawItems().length })
            } · ${formatBytes(totalBytes())}`}
          />
        </View>

        <View class="flex-row items-center gap-2">
          <View class="h-7 w-56 flex-row items-center gap-1.5 rounded-full border border-input bg-background px-2.5">
            <Icon name="search" size={13} tone="muted" />
            <Input
              value={filterQuery()}
              onChange={filterQuery.set}
              placeholder={t("trash.filterPlaceholder")}
              accessibilityLabel={t("trash.filterA11y")}
              returnKeyType="search"
              testID="trash-filter-input"
              class="h-6 flex-1 border-0 bg-transparent px-0 text-xs"
            />
            <If when={filterQuery().length > 0}>
              <IconButton
                icon="x"
                size="xs"
                accessibilityLabel={t("trash.clearFilterA11y")}
                onPress={() => filterQuery.set("")}
                class="size-4 rounded-full"
              />
            </If>
          </View>

          <Button
            label={
              activeSelectedIds().length > 0
                ? t("trash.restoreCount", { count: activeSelectedIds().length })
                : t("trash.restore")
            }
            icon="rotate-ccw"
            variant="primary"
            size="xs"
            disabled={busy() || activeSelectedIds().length === 0}
            testID="trash-restore-btn"
            onPress={() => void restoreIds(activeSelectedIds())}
          />
          <Button
            label={t("common.delete")}
            icon="trash-2"
            variant="outline"
            size="xs"
            disabled={busy() || activeSelectedIds().length === 0}
            testID="trash-delete-btn"
            onPress={() => void deleteIdsPermanently(activeSelectedIds())}
          />
          <Button
            label={t("trash.empty")}
            variant="danger"
            size="xs"
            disabled={busy() || rawItems().length === 0}
            testID="trash-empty-btn"
            onPress={() => void emptyRecycleBin()}
          />
          <IconButton
            icon="refresh-cw"
            size="xs"
            accessibilityLabel={t("trash.refreshA11y")}
            tooltip={t("trash.refreshA11y")}
            onPress={reloadNow}
          />
        </View>
      </View>

      {/* Sort & Status Strip */}
      <View class="flex-row items-center justify-between gap-2 border-b border-border bg-background/60 px-4 py-1.5">
        <View class="flex-row items-center gap-1.5">
          <Text class="text-xs text-muted-foreground pe-1">{t("trash.sortLabel")}</Text>
          <Each of={SORT_OPTIONS} key={(opt) => opt.id}>
            {(opt) => {
              const active = () => sortBy() === opt().id;
              return (
                <BaseButton
                  selected={active()}
                  accessibilityLabel={t("trash.sortByA11y", { label: opt().label() })}
                  onPress={() => toggleSort(opt().id)}
                  class={`h-6 flex-row items-center gap-1 rounded-(--radius) px-2 text-xs ${
                    active()
                      ? "bg-accent font-medium text-foreground"
                      : "hover:bg-muted text-muted-foreground"
                  } ${MOTION_CLASSES.hoverWash}`}
                >
                  <Text
                    class={`text-xs ${
                      active() ? "font-semibold text-foreground" : "text-muted-foreground"
                    }`}
                  >
                    {opt().label()}
                  </Text>
                  <If when={active()}>
                    <Icon
                      name={sortAsc() ? "chevron-up" : "chevron-down"}
                      size={11}
                      tone="primary"
                    />
                  </If>
                </BaseButton>
              );
            }}
          </Each>
        </View>

        <View class="flex-row items-center gap-3">
          <If when={statusBanner()}>
            {(banner) => (
              <Text
                class={`text-xs ${
                  banner().isError ? "text-destructive" : "text-primary"
                }`}
              >
                {banner().message}
              </Text>
            )}
          </If>
          <If when={visibleItems().length > 0}>
            <BaseButton
              accessibilityLabel={t("trash.selectAllA11y")}
              onPress={() => {
                const all = visibleItems().map((it) => it.id);
                selectedIds.set(
                  selectedIds().length === all.length ? [] : all,
                );
              }}
              class="px-1.5 py-0.5 rounded-sm hover:bg-muted"
            >
              <Text class="text-xs text-muted-foreground">
                {activeSelectedIds().length === visibleItems().length &&
                visibleItems().length > 0
                  ? t("trash.deselectAll")
                  : t("trash.selectAll")}
              </Text>
            </BaseButton>
          </If>
        </View>
      </View>

      {/* Column Headers */}
      <If when={visibleItems().length > 0}>
        <View class="flex-row items-center border-b border-border bg-card px-4 py-1.5">
          <Text class="flex-1 min-w-44 text-xs font-medium text-muted-foreground">
            {t("common.name")}
          </Text>
          <Text class="flex-1 min-w-48 px-2 text-xs font-medium text-muted-foreground">
            {t("trash.originalLocation")}
          </Text>
          <Text class="w-36 px-2 text-xs font-medium text-muted-foreground">
            {t("trash.dateDeleted")}
          </Text>
          <Text class="w-20 text-right text-xs font-medium text-muted-foreground">
            {t("common.size")}
          </Text>
        </View>
      </If>

      {/* Main Content */}
      <If
        when={trashResource.state() === "pending" && rawItems().length === 0}
        else={
          <If
            when={visibleItems().length > 0}
            else={
              <EmptyState
                icon="trash-2"
                title={
                  rawItems().length === 0
                    ? t("trash.emptyTitle")
                    : t("trash.noMatchTitle")
                }
                description={
                  rawItems().length === 0
                    ? t("trash.emptyDesc")
                    : t("trash.noMatchDesc")
                }
              />
            }
          >
            <List
              testID="trash-list"
              each={visibleItems()}
              keyExtractor={(item) => item.id}
              estimatedItemSize={40}
              onPress={() => selectedIds.set([])}
              class="flex-1"
              contentClass="px-2 py-1.5 gap-0.5"
            >
              {(item) => {
                const isSelected = () => selectedSet().has(item().id);
                const contextIds = () =>
                  isSelected() && activeSelectedIds().length > 1
                    ? activeSelectedIds()
                    : [item().id];
                return (
                  <ContextMenu
                    trigger={
                      <View
                        accessible
                        focusable
                        role="option"
                        accessibilityLabel={item().name}
                        accessibilityState={{ selected: isSelected() }}
                        onPress={(e) => handleRowPress(item(), e)}
                        class={`h-9 flex-row items-center rounded-(--radius) border px-2 focus-visible:outline-none ${
                          isSelected()
                            ? "border-primary/50 bg-accent"
                            : "border-transparent hover:bg-muted active:bg-accent"
                        } ${MOTION_CLASSES.hoverWash}`}
                      >
                        <View class="flex-1 min-w-44 overflow-hidden flex-row items-center gap-2 pe-2">
                          <Icon
                            name={item().isDir ? "folder" : "file"}
                            size={15}
                            tone={item().isDir ? "folder" : "muted"}
                          />
                          <Text class="min-w-0 flex-1 overflow-hidden truncate text-xs font-medium text-foreground">
                            {item().name}
                          </Text>
                        </View>
                        <Text class="flex-1 min-w-48 overflow-hidden truncate px-2 text-xs text-muted-foreground">
                          {item().originalDir || "—"}
                        </Text>
                        <Text class="w-36 truncate px-2 text-xs text-muted-foreground tabular-nums">
                          {item().deletedMs > 0 ? formatDate(item().deletedMs) : "—"}
                        </Text>
                        <Text class="w-20 truncate text-right text-xs text-muted-foreground tabular-nums">
                          {formatBytes(item().size)}
                        </Text>
                      </View>
                    }
                  >
                    <MenuItem
                      label={
                        contextIds().length > 1
                          ? t("trash.restoreCount", { count: contextIds().length })
                          : t("trash.restore")
                      }
                      icon="rotate-ccw"
                      onSelect={() => void restoreIds(contextIds())}
                    />
                    <MenuItem
                      label={t("trash.copyOriginalPath")}
                      icon="copy"
                      onSelect={() => void copyOriginalPath(item().originalPath)}
                    />
                    <MenuSeparator />
                    <MenuItem
                      label={
                        contextIds().length > 1
                          ? t("trash.deleteCountEllipsis", { count: contextIds().length })
                          : t("common.deletePermanentlyEllipsis")
                      }
                      icon="trash-2"
                      destructive
                      onSelect={() => void deleteIdsPermanently(contextIds())}
                    />
                  </ContextMenu>
                );
              }}
            </List>
          </If>
        }
      >
        <View class="flex-1 items-center justify-center">
          <Text class="text-xs text-muted-foreground">{t("trash.loading")}</Text>
        </View>
      </If>
    </View>
  );
}
