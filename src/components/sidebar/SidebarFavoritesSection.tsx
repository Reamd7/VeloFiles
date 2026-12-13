// Draggable Favorites and File Tags tabbed section in the Sidebar.
import { batch, cleanup, effect, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { quickAccessIcon } from "../../format";
import { localizedQuickAccessLabel, localizedTagLabel, t } from "../../i18n";
import {
  currentPath,
  customFavorites,
  FAVORITES_DROP_SENTINEL,
  fileTagsEnabled,
  importDroppedFiles,
  isDraggingFolders,
  isDropTargetHovered,
  isFileDragFromSidebar,
  moveSidebarShortcut,
  navigate,
  openNewTab,
  pinDroppedFolders,
  quickGridItems,
  registerDropTarget,
  removeFavorite,
  resolveShortcutNavigationPath,
  setKeyboardZone,
  TAG_COLORS,
  tagCounts,
  tagDroppedUrisWithColor,
  TAGS_TAB_DROP_SENTINEL,
  tagViewPath,
  unregisterDropTarget,
  type TagColor,
} from "../../store";
import {
  ContextMenu,
  Icon,
  MenuItem,
  MenuSeparator,
  MOTION_CLASSES,
  Separator,
  Text,
  TruncatedText,
} from "../../ui";
import { FolderShortcutIcon } from "../FileEntryIcon";
import {
  normalizeSidebarPath,
  quickTone,
  SectionHeader,
  sidebarShortcutRefKey,
} from "./sidebarShared";
import type { SidebarShortcutDragController } from "./sidebarShortcutDrag";

const FAVORITES_DROP_ID = "sidebar:favorites";
const FAV_TAB_DROP_ID = "sidebar:fav-tab";
const TAGS_TAB_DROP_ID = "sidebar:tags-tab";

export function SidebarFavoritesSection(props: {
  drag: SidebarShortcutDragController;
  favoritesOpen: () => boolean;
  setFavoritesOpen: (open: boolean) => void;
  toggleFavoritesOpen: () => void;
  isExternalDragOver: () => boolean;
  isShortcutCursor: (zone: "sidebar-favorites" | "sidebar-grid", path: string) => boolean;
  onFocusShortcut: (path: string) => void;
}) {
  const favTab = signal<"favorites" | "tags">("favorites");
  const extDropFolder = signal<string | null>(null);
  const extDropFavorites = signal(false);
  const extDropTag = signal<TagColor | null>(null);

  const draggingFolders = () => !isFileDragFromSidebar() && isDraggingFolders();
  const internalFavDropHovered = () =>
    isDropTargetHovered(FAVORITES_DROP_ID) || isDropTargetHovered(FAV_TAB_DROP_ID);
  const activeFavTab = () => (fileTagsEnabled() ? favTab() : "favorites");
  const totalTaggedCount = () => {
    const counts = tagCounts();
    return TAG_COLORS.reduce((sum, tag) => sum + counts[tag.id], 0);
  };
  const showFavZone = () =>
    customFavorites().length > 0 ||
    fileTagsEnabled() ||
    props.drag.dragState()?.zone === "grid" ||
    extDropFavorites() ||
    props.isExternalDragOver() ||
    draggingFolders();

  effect(() => {
    if (!showFavZone() || activeFavTab() !== "favorites") {
      unregisterDropTarget(FAVORITES_DROP_ID);
    } else {
      const ref = props.drag.getFavZoneRef();
      if (ref) {
        registerDropTarget({
          id: FAVORITES_DROP_ID,
          kind: "favorites",
          priority: 15,
          ref,
          getDestPath: () => FAVORITES_DROP_SENTINEL,
          getLabel: () => t("common.favorites"),
        });
      }
    }
  });

  effect(() => {
    if (!showFavZone() || !fileTagsEnabled()) {
      unregisterDropTarget(FAV_TAB_DROP_ID);
      unregisterDropTarget(TAGS_TAB_DROP_ID);
    }
  });

  let tabSwitchTimer: ReturnType<typeof setTimeout> | null = null;
  const clearTabSwitchTimer = () => {
    if (tabSwitchTimer !== null) {
      clearTimeout(tabSwitchTimer);
      tabSwitchTimer = null;
    }
  };

  effect(() => {
    const overFavTab = isDropTargetHovered(FAV_TAB_DROP_ID);
    const overTagsTab = isDropTargetHovered(TAGS_TAB_DROP_ID);
    clearTabSwitchTimer();
    if (overFavTab && (favTab() !== "favorites" || !props.favoritesOpen())) {
      tabSwitchTimer = setTimeout(() => {
        tabSwitchTimer = null;
        if (isDropTargetHovered(FAV_TAB_DROP_ID)) {
          favTab.set("favorites");
          props.setFavoritesOpen(true);
        }
      }, 320);
    } else if (overTagsTab && (favTab() !== "tags" || !props.favoritesOpen())) {
      tabSwitchTimer = setTimeout(() => {
        tabSwitchTimer = null;
        if (isDropTargetHovered(TAGS_TAB_DROP_ID)) {
          favTab.set("tags");
          props.setFavoritesOpen(true);
        }
      }, 320);
    }
  });

  cleanup(() => {
    clearTabSwitchTimer();
    unregisterDropTarget(FAVORITES_DROP_ID);
    unregisterDropTarget(FAV_TAB_DROP_ID);
    unregisterDropTarget(TAGS_TAB_DROP_ID);
  });

  return (
    <If when={showFavZone()}>
      <View
        testID="sidebar-favorites-drop"
        ref={(r) => {
          props.drag.setFavZoneRef(r);
          if (activeFavTab() === "favorites") {
            registerDropTarget({
              id: FAVORITES_DROP_ID,
              kind: "favorites",
              priority: 15,
              ref: r,
              getDestPath: () => FAVORITES_DROP_SENTINEL,
              getLabel: () => t("common.favorites"),
            });
          }
        }}
        onFileDragEnter={() => {
          if (activeFavTab() === "favorites") extDropFavorites.set(true);
        }}
        onFileDragLeave={() => extDropFavorites.set(false)}
        onFileDrop={(e) => {
          extDropFavorites.set(false);
          if (activeFavTab() === "favorites") {
            void pinDroppedFolders(e.uris);
          }
        }}
        class={`gap-0.5 rounded-lg p-0.5 ${
          props.drag.dropTarget()?.zone === "favorites" ||
          extDropFavorites() ||
          internalFavDropHovered()
            ? "border border-dashed border-primary/70 bg-accent/45"
            : ""
        }`}
      >
        <If
          when={fileTagsEnabled()}
          else={
            <View class="flex-row items-center">
              <SectionHeader
                title={t("common.favorites")}
                expanded={props.favoritesOpen()}
                onToggle={props.toggleFavoritesOpen}
              />
            </View>
          }
        >
          <View class="min-h-8 flex-row items-center gap-1 px-1">
            <BaseButton
              accessibilityLabel={t("sidebar.toggleFavTags")}
              onPress={props.toggleFavoritesOpen}
              class={`size-5 items-center justify-center rounded-sm hover:bg-sidebar-accent focus-visible:outline-none ${MOTION_CLASSES.hoverWash}`}
            >
              <Icon
                name={props.favoritesOpen() ? "chevron-down" : "chevron-right"}
                size={12}
                tone="muted"
              />
            </BaseButton>
            <View class="flex-1 flex-row items-center gap-0.5 rounded-(--radius) bg-muted/50 p-0.5">
              <View
                ref={(r) =>
                  registerDropTarget({
                    id: FAV_TAB_DROP_ID,
                    kind: "favorites",
                    priority: 23,
                    ref: r,
                    getDestPath: () => FAVORITES_DROP_SENTINEL,
                    getLabel: () => t("common.favorites"),
                  })
                }
                onFileDragEnter={() => {
                  favTab.set("favorites");
                  props.setFavoritesOpen(true);
                  extDropFavorites.set(true);
                }}
                class="flex-1"
              >
                <BaseButton
                  testID="sidebar-favorites-tab-btn"
                  selected={activeFavTab() === "favorites"}
                  accessibilityLabel={t("sidebar.favoritesTab")}
                  onPress={() => {
                    favTab.set("favorites");
                    props.setFavoritesOpen(true);
                  }}
                  class={`min-h-6 w-full items-center justify-center rounded-sm px-1.5 py-0.5 focus-visible:outline-none ${
                    isDropTargetHovered(FAV_TAB_DROP_ID)
                      ? "bg-primary/20"
                      : activeFavTab() === "favorites"
                        ? "bg-card shadow-2xs"
                        : "hover:bg-sidebar-accent"
                  } ${MOTION_CLASSES.hoverWash}`}
                >
                  <Text
                    class={`text-xs ${
                      activeFavTab() === "favorites"
                        ? "font-semibold text-foreground"
                        : "font-medium text-muted-foreground"
                    }`}
                  >
                    {t("common.favorites")}
                  </Text>
                </BaseButton>
              </View>
              <View
                ref={(r) =>
                  registerDropTarget({
                    id: TAGS_TAB_DROP_ID,
                    kind: "tags-tab",
                    priority: 23,
                    ref: r,
                    getDestPath: () => TAGS_TAB_DROP_SENTINEL,
                    getLabel: () => t("common.tags"),
                  })
                }
                onFileDragEnter={() => {
                  favTab.set("tags");
                  props.setFavoritesOpen(true);
                }}
                class="flex-1"
              >
                <BaseButton
                  testID="sidebar-tags-tab-btn"
                  selected={activeFavTab() === "tags"}
                  accessibilityLabel={t("sidebar.tagsTab")}
                  onPress={() => {
                    favTab.set("tags");
                    props.setFavoritesOpen(true);
                  }}
                  class={`min-h-6 w-full flex-row items-center justify-center gap-1 rounded-sm px-1.5 py-0.5 focus-visible:outline-none ${
                    isDropTargetHovered(TAGS_TAB_DROP_ID)
                      ? "bg-primary/20"
                      : activeFavTab() === "tags"
                        ? "bg-card shadow-2xs"
                        : "hover:bg-sidebar-accent"
                  } ${MOTION_CLASSES.hoverWash}`}
                >
                  <Text
                    class={`text-xs ${
                      activeFavTab() === "tags"
                        ? "font-semibold text-foreground"
                        : "font-medium text-muted-foreground"
                    }`}
                  >
                    {t("common.tags")}
                  </Text>
                  <If when={totalTaggedCount() > 0}>
                    <Text class="text-[10px] text-muted-foreground tabular-nums">
                      {totalTaggedCount()}
                    </Text>
                  </If>
                </BaseButton>
              </View>
            </View>
          </View>
        </If>
        <If when={props.favoritesOpen()}>
          <If
            when={activeFavTab() === "tags"}
            else={
              <If
                when={customFavorites().length > 0}
                else={
                  <If
                    when={props.drag.dragState() !== null || extDropFavorites() || draggingFolders()}
                    else={
                      <View class="h-7 flex-row items-center px-2">
                        <Text class="text-xs text-muted-foreground">
                          {t("sidebar.noPinnedFolders")}
                        </Text>
                      </View>
                    }
                  >
                    <View
                      testID="sidebar-favorites-drop-hint"
                      class={`h-9 items-center justify-center rounded-(--radius) border border-dashed mt-0.5 ${
                        internalFavDropHovered() || extDropFavorites()
                          ? "border-primary bg-primary/10"
                          : "border-primary/50"
                      }`}
                    >
                      <Text class="text-xs text-muted-foreground">
                        {t("sidebar.dropForFavorites")}
                      </Text>
                    </View>
                  </If>
                }
              >
                <View testID="sidebar-favorites" class="gap-0.5 pt-0.5">
                  <Each
                    of={customFavorites().map((item, index) => ({ item, index }))}
                    key={(entry) => entry.item.path}
                  >
                    {(entry) => {
                      const active = () =>
                        normalizeSidebarPath(currentPath()) ===
                        normalizeSidebarPath(entry().item.path);
                      const dragging = () =>
                        props.drag.isDraggingItem("favorites", entry().item.path);
                      const targeted = () =>
                        props.drag.isDropSlot("favorites", entry().index) ||
                        extDropFolder() === entry().item.path ||
                        isDropTargetHovered(
                          `sidebar-${sidebarShortcutRefKey("favorites", entry().item.path)}`,
                        );
                      return (
                        <View
                          ref={(r) => props.drag.setItemRef("favorites", entry().item.path, r)}
                          onMoveShouldSetResponder={(_e, g) => Math.hypot(g.dx, g.dy) > 8}
                          onResponderGrant={(e) => {
                            props.drag.startDrag(
                              "favorites",
                              entry().item,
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
                          onFileDragEnter={() => extDropFolder.set(entry().item.path)}
                          onFileDragLeave={() => {
                            if (extDropFolder() === entry().item.path) extDropFolder.set(null);
                          }}
                          onFileDrop={(e) => {
                            extDropFolder.set(null);
                            importDroppedFiles(e.uris, entry().item.path);
                          }}
                          class={`rounded-(--radius) ${
                            dragging() ? "opacity-40" : ""
                          } ${targeted() ? "border border-primary bg-accent/60" : ""}`}
                        >
                          <ContextMenu
                            trigger={
                              <BaseButton
                                selected={active()}
                                accessibilityLabel={t("sidebar.favoriteItem", {
                                  label: localizedQuickAccessLabel(
                                    entry().item.id,
                                    entry().item.label,
                                  ),
                                })}
                                onPress={() => {
                                  const targetPath = resolveShortcutNavigationPath(entry().item);
                                  batch(() => {
                                    props.onFocusShortcut(targetPath);
                                    setKeyboardZone("sidebar-favorites");
                                    navigate(targetPath, undefined, { keepZone: true });
                                  });
                                }}
                                class={`h-7 flex-row items-center gap-2 rounded-(--radius) border px-2 focus-visible:outline-none ${
                                  active()
                                    ? props.isShortcutCursor("sidebar-favorites", entry().item.path)
                                      ? "border-primary/70 bg-accent"
                                      : "border-transparent bg-accent"
                                    : props.isShortcutCursor("sidebar-favorites", entry().item.path)
                                      ? "border-primary/70 bg-sidebar-accent"
                                      : "border-transparent hover:bg-sidebar-accent active:bg-accent"
                                } ${MOTION_CLASSES.hoverWash}`}
                              >
                                <FolderShortcutIcon
                                  path={entry().item.path}
                                  size={14}
                                  systemSize={16}
                                  fallbackIcon={quickAccessIcon(entry().item.id ?? "folder")}
                                  fallbackTone={quickTone(entry().item.id)}
                                />
                                <TruncatedText
                                  text={localizedQuickAccessLabel(
                                    entry().item.id,
                                    entry().item.label,
                                  )}
                                  class="flex-1 truncate text-[13px] text-sidebar-foreground"
                                />
                                <Icon name="pin" size={11} tone="muted" />
                              </BaseButton>
                            }
                          >
                            <MenuItem
                              label={t("common.open")}
                              icon="folder"
                              onSelect={() => navigate(resolveShortcutNavigationPath(entry().item))}
                            />
                            <MenuItem
                              label={t("common.openInNewTab")}
                              icon="plus"
                              onSelect={() => openNewTab(resolveShortcutNavigationPath(entry().item))}
                            />
                            <MenuItem
                              label={t("sidebar.moveToIconGrid")}
                              icon="layout-grid"
                              onSelect={() =>
                                moveSidebarShortcut(
                                  "favorites",
                                  entry().item.path,
                                  "grid",
                                  quickGridItems().length,
                                )
                              }
                            />
                            <MenuSeparator />
                            <MenuItem
                              label={t("commandBar.unpinFromFavorites")}
                              icon="pin-off"
                              onSelect={() => removeFavorite(entry().item.path)}
                            />
                          </ContextMenu>
                        </View>
                      );
                    }}
                  </Each>
                  <If when={draggingFolders() || extDropFavorites()}>
                    <View
                      testID="sidebar-favorites-drop-hint"
                      class={`mt-1 h-7 flex-row items-center justify-center gap-1 rounded-(--radius) border border-dashed px-2 ${
                        internalFavDropHovered() || extDropFavorites()
                          ? "border-primary bg-primary/10"
                          : "border-primary/45 bg-accent/20"
                      }`}
                    >
                      <Icon name="pin" size={11} tone="primary" />
                      <Text class="truncate text-xs text-primary">
                        {t("sidebar.dropForFavorites")}
                      </Text>
                    </View>
                  </If>
                </View>
              </If>
            }
          >
            <View testID="sidebar-tags" class="gap-0.5 pt-0.5">
              <Each of={TAG_COLORS} key={(tag) => tag.id}>
                {(tag) => {
                  const viewPath = () => tagViewPath(tag().id);
                  const active = () => currentPath() === viewPath();
                  const count = () => tagCounts()[tag().id];
                  const tagDropId = `sidebar:tag:${tag().id}`;
                  cleanup(() => unregisterDropTarget(tagDropId));
                  const tagHovered = () =>
                    isDropTargetHovered(tagDropId) || extDropTag() === tag().id;
                  return (
                    <View
                      testID={`sidebar-tag-${tag().id}`}
                      ref={(r) =>
                        registerDropTarget({
                          id: tagDropId,
                          kind: "tag",
                          priority: 22,
                          ref: r,
                          getDestPath: () => tag().id,
                          getLabel: () => localizedTagLabel(tag().id),
                        })
                      }
                      onFileDragEnter={() => extDropTag.set(tag().id)}
                      onFileDragLeave={() => {
                        if (extDropTag() === tag().id) extDropTag.set(null);
                      }}
                      onFileDrop={(e) => {
                        extDropTag.set(null);
                        tagDroppedUrisWithColor(e.uris, tag().id);
                      }}
                      class={`rounded-(--radius) ${
                        tagHovered() ? "border border-primary bg-primary/15" : ""
                      }`}
                    >
                      <BaseButton
                        selected={active()}
                        accessibilityLabel={t("sidebar.tagItem", {
                          label: localizedTagLabel(tag().id),
                        })}
                        onPress={() => navigate(viewPath())}
                        class={`h-7 flex-row items-center gap-2 rounded-(--radius) px-2 focus-visible:outline-none ${
                          active()
                            ? "bg-accent"
                            : "hover:bg-sidebar-accent active:bg-accent"
                        } ${MOTION_CLASSES.hoverWash}`}
                      >
                        <View
                          style={{ backgroundColor: tag().hex }}
                          class="size-2.5 shrink-0 rounded-full"
                        />
                        <Text class="flex-1 truncate text-[13px] text-sidebar-foreground">
                          {localizedTagLabel(tag().id)}
                        </Text>
                        <If when={count() > 0}>
                          <Text class="text-xs text-muted-foreground tabular-nums">{count()}</Text>
                        </If>
                      </BaseButton>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>
        </If>
      </View>
      <Separator class="my-0" />
    </If>
  );
}
