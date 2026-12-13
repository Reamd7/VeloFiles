// Draggable 3-column Quick Access icon grid in the Sidebar.
import { batch, computed, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { quickAccessIcon } from "../../format";
import { localizedQuickAccessLabel, t } from "../../i18n";
import {
  currentPath,
  customFavorites,
  importDroppedFiles,
  isDropTargetHovered,
  moveSidebarShortcut,
  navigate,
  openNewTab,
  quickGridItems,
  resolveShortcutNavigationPath,
  setKeyboardZone,
  type FavoriteFolder,
} from "../../store";
import { ContextMenu, MenuItem, MenuSeparator, MOTION_CLASSES, Text } from "../../ui";
import { FolderShortcutIcon } from "../FileEntryIcon";
import {
  normalizeSidebarPath,
  quickTone,
  sidebarShortcutRefKey,
} from "./sidebarShared";
import type { SidebarShortcutDragController } from "./sidebarShortcutDrag";

export function SidebarQuickGrid(props: {
  drag: SidebarShortcutDragController;
  isShortcutCursor: (zone: "sidebar-favorites" | "sidebar-grid", path: string) => boolean;
  onFocusShortcut: (path: string) => void;
}) {
  const extDropFolder = signal<string | null>(null);

  // Chunk quickGridItems into rows of 3 so any count (0..N) lays out cleanly
  const gridRows = computed(() => {
    const items = quickGridItems();
    const rows: { rowIndex: number; items: { item: FavoriteFolder; index: number }[] }[] = [];
    for (let i = 0; i < items.length; i += 3) {
      rows.push({
        rowIndex: i / 3,
        items: items.slice(i, i + 3).map((item, offset) => ({ item, index: i + offset })),
      });
    }
    return rows;
  });

  const showGridZone = () =>
    quickGridItems().length > 0 || props.drag.dragState()?.zone === "favorites";

  return (
    <If when={showGridZone()}>
      <View
        ref={(r) => props.drag.setGridZoneRef(r)}
        testID="sidebar-quick-grid"
        class={`gap-1 rounded-lg p-0.5 ${
          props.drag.dropTarget()?.zone === "grid" ? "bg-accent/35" : ""
        }`}
      >
        <If
          when={gridRows().length > 0}
          else={
            <View class="h-12 items-center justify-center rounded-(--radius) border border-dashed border-primary/50">
              <Text class="text-xs text-muted-foreground">{t("sidebar.dropPinIcon")}</Text>
            </View>
          }
        >
          <Each of={gridRows()} key={(row) => String(row.rowIndex)}>
            {(row) => (
              <View class="flex-row gap-1">
                <Each of={row().items} key={(cell) => cell.item.path}>
                  {(cell) => {
                    const active = () =>
                      normalizeSidebarPath(currentPath()) ===
                      normalizeSidebarPath(cell().item.path);
                    const dragging = () => props.drag.isDraggingItem("grid", cell().item.path);
                    const targeted = () =>
                      props.drag.isDropSlot("grid", cell().index) ||
                      extDropFolder() === cell().item.path ||
                      isDropTargetHovered(
                        `sidebar-${sidebarShortcutRefKey("grid", cell().item.path)}`,
                      );
                    return (
                      <View
                        ref={(r) => props.drag.setItemRef("grid", cell().item.path, r)}
                        onMoveShouldSetResponder={(_e, g) => Math.hypot(g.dx, g.dy) > 8}
                        onResponderGrant={(e) => {
                          props.drag.startDrag(
                            "grid",
                            cell().item,
                            e.pageX,
                            e.pageY,
                            Boolean(e.modifiers?.control),
                          );
                          return true;
                        }}
                        onResponderMove={(e) =>
                          props.drag.updateDrag(e.pageX, e.pageY, Boolean(e.modifiers?.control))
                        }
                        onResponderRelease={props.drag.finishDrag}
                        onResponderTerminate={props.drag.cancelDrag}
                        onFileDragEnter={() => extDropFolder.set(cell().item.path)}
                        onFileDragLeave={() => {
                          if (extDropFolder() === cell().item.path) extDropFolder.set(null);
                        }}
                        onFileDrop={(e) => {
                          extDropFolder.set(null);
                          importDroppedFiles(e.uris, cell().item.path);
                        }}
                        class={`flex-1 min-w-0 rounded-(--radius) ${
                          dragging() ? "opacity-40" : ""
                        } ${targeted() ? "border border-primary bg-accent/60" : ""}`}
                      >
                        <ContextMenu
                          trigger={
                            <BaseButton
                              selected={active()}
                              accessibilityLabel={localizedQuickAccessLabel(
                                cell().item.id,
                                cell().item.label,
                              )}
                              onPress={() => {
                                const targetPath = resolveShortcutNavigationPath(cell().item);
                                batch(() => {
                                  props.onFocusShortcut(targetPath);
                                  setKeyboardZone("sidebar-grid");
                                  navigate(targetPath, undefined, { keepZone: true });
                                });
                              }}
                              class={`w-full items-center justify-center gap-1 rounded-(--radius) border py-2 focus-visible:outline-none ${
                                active()
                                  ? props.isShortcutCursor("sidebar-grid", cell().item.path)
                                    ? "border-primary/70 bg-accent"
                                    : "border-transparent bg-accent"
                                  : props.isShortcutCursor("sidebar-grid", cell().item.path)
                                    ? "border-primary/70 bg-sidebar-accent"
                                    : "border-transparent hover:bg-sidebar-accent active:bg-accent"
                              } ${MOTION_CLASSES.hoverWash}`}
                            >
                              <FolderShortcutIcon
                                path={cell().item.path}
                                size={18}
                                systemSize={20}
                                fallbackIcon={quickAccessIcon(cell().item.id ?? "folder")}
                                fallbackTone={quickTone(cell().item.id)}
                              />
                              <Text class="truncate text-xs text-sidebar-foreground">
                                {localizedQuickAccessLabel(cell().item.id, cell().item.label)}
                              </Text>
                            </BaseButton>
                          }
                        >
                          <MenuItem
                            label={t("common.open")}
                            icon="folder"
                            onSelect={() => navigate(resolveShortcutNavigationPath(cell().item))}
                          />
                          <MenuItem
                            label={t("common.openInNewTab")}
                            icon="plus"
                            onSelect={() => openNewTab(resolveShortcutNavigationPath(cell().item))}
                          />
                          <MenuSeparator />
                          <MenuItem
                            label={t("sidebar.moveToFavorites")}
                            icon="pin"
                            onSelect={() =>
                              moveSidebarShortcut(
                                "grid",
                                cell().item.path,
                                "favorites",
                                customFavorites().length,
                              )
                            }
                          />
                        </ContextMenu>
                      </View>
                    );
                  }}
                </Each>
              </View>
            )}
          </Each>
        </If>
      </View>
    </If>
  );
}
