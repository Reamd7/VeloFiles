import { View } from "nsh";
import { Toolbar, ToolbarGroup, ToolbarSeparator } from "nsh/base";
import { FileSystem } from "explorer-fs";
import { OsShell } from "os-shell";
import { archiveExtractFolderName } from "../archivePath";
import { localizedTagLabel, t } from "../i18n";
import {
  activePane,
  addSelectedToShelf,
  calculateCurrentFolderSizes,
  canRedo,
  canUndo,
  clearTagsOnPaths,
  compactView,
  confirmDelete,
  copySelected,
  currentPath,
  cutSelected,
  detailsOpen,
  diskTreeEnabled,
  dualPaneEnabled,
  extractSelectedArchiveItems,
  fileTagsEnabled,
  gridSize,
  groupBy,
  hasPasteableFiles,
  hasTag,
  is3mfPath,
  isArchiveView,
  isFavorite,
  isLinuxView,
  isTagView,
  navigate,
  openDiskTree,
  openExtractCurrentArchiveDialog,
  openExtractDialog,
  openNewFileDialog,
  openNewFolderDialog,
  openRenameDialog,
  paneIsGlobalSearch,
  parseArchiveViewPath,
  pasteHere,
  redoLabel,
  redoLastAction,
  selectedEntries,
  shortcutLabel,
  selectedPaths,
  setGridSize,
  setGroupBy,
  setSort,
  setSortDirection,
  setViewMode,
  showFileExtensions,
  showHidden,
  sortDir,
  sortKey,
  supportsColumnsViewForPath,
  TAG_COLORS,
  toggleCompactView,
  toggleDetailsPane,
  toggleFavorite,
  toggleShowFileExtensions,
  toggleShowHidden,
  toggleTagOnPaths,
  undoLabel,
  undoLastAction,
  viewMode,
} from "../store";
import {
  Button,
  IconButton,
  Menu,
  MenuItem,
  MenuSeparator,
  MenuSub,
} from "../ui";

/** Compact Command Bar inside the main canvas when browsing a folder. */
export function CommandBar() {
  const hasSelection = () => selectedPaths().length > 0;
  const inArchive = () => isArchiveView(currentPath());
  const archiveInfo = () => parseArchiveViewPath(currentPath());
  const hasClipboard = () =>
    hasPasteableFiles() && !isTagView(currentPath()) && !isLinuxView(currentPath()) && !inArchive();
  const inTagView = () => isTagView(currentPath()) || isLinuxView(currentPath());
  const selectedExtractableArchive = () => {
    if (inArchive()) return null;
    const entries = selectedEntries();
    if (entries.length !== 1) return null;
    const entry = entries[0];
    return !entry.isDir && FileSystem.isSupportedArchive(entry.path) ? entry : null;
  };

  return (
    <Toolbar
      accessibilityLabel={t("commandBar.fileActions")}
      class="h-9 flex-row items-center justify-between gap-2 border-b border-border bg-card px-2.5"
    >
      <View class="flex-row items-center gap-1">
        <If
          when={inArchive()}
          else={
            <>
              <If when={!inTagView()}>
          <Menu
            trigger={
              <Button
                label={t("commandBar.new")}
                icon="plus"
                iconTone="primary"
                trailingIcon="chevron-down"
                variant="outline"
                size="xs"
                testID="new-menu-trigger"
              />
            }
          >
            <MenuItem
              label={t("commandBar.newFolderEllipsis")}
              icon="folder-plus"
              shortcut={shortcutLabel("newFolder")}
              onSelect={openNewFolderDialog}
            />
            <MenuItem
              label={t("commandBar.newTextFileEllipsis")}
              icon="file-plus"
              onSelect={openNewFileDialog}
            />
          </Menu>

          <ToolbarSeparator class="mx-1 h-4 w-px bg-border" />
        </If>

        <ToolbarGroup accessibilityLabel={t("commandBar.clipboard")} class="flex-row items-center gap-0.5">
          <IconButton
            icon="scissors"
            size="xs"
            accessibilityLabel={t("common.cut")}
            shortcut={shortcutLabel("cut")}
            disabled={!hasSelection()}
            onPress={() => cutSelected()}
          />
          <IconButton
            icon="copy"
            size="xs"
            accessibilityLabel={t("common.copy")}
            shortcut={shortcutLabel("copy")}
            disabled={!hasSelection()}
            onPress={() => copySelected()}
          />
          <IconButton
            icon="clipboard-paste"
            size="xs"
            accessibilityLabel={t("common.paste")}
            shortcut={shortcutLabel("paste")}
            disabled={!hasClipboard()}
            onPress={() => void pasteHere()}
          />
          <IconButton
            icon="pencil"
            size="xs"
            accessibilityLabel={t("common.rename")}
            tooltip={selectedPaths().length > 1 ? t("common.batchRename") : t("common.rename")}
            shortcut={shortcutLabel("rename")}
            disabled={!hasSelection()}
            onPress={() => openRenameDialog()}
          />
          <IconButton
            icon="inbox"
            size="xs"
            accessibilityLabel={t("shelf.addToShelf")}
            tooltip={t("shelf.addToShelf")}
            disabled={!hasSelection()}
            testID="commandbar-add-shelf-btn"
            onPress={() => addSelectedToShelf()}
          />
          <IconButton
            icon="trash-2"
            size="xs"
            accessibilityLabel={t("common.moveToRecycleBin")}
            tooltip={t("common.moveToRecycleBin")}
            shortcut={shortcutLabel("deleteToTrash")}
            iconTone={hasSelection() ? "destructive" : "muted"}
            disabled={!hasSelection()}
            onPress={() => void confirmDelete(undefined, false)}
          />
          <If when={fileTagsEnabled()}>
            <Menu
              trigger={
                <IconButton
                  icon="tag"
                  size="xs"
                  accessibilityLabel={t("tags.assignTags")}
                  tooltip={t("tags.assignTags")}
                  disabled={!hasSelection()}
                />
              }
            >
              <Each of={TAG_COLORS} key={(t) => t.id}>
                {(tag) => (
                  <MenuItem
                    label={localizedTagLabel(tag().id)}
                    dotColor={tag().hex}
                    checked={
                      hasSelection() && selectedPaths().every((p) => hasTag(p, tag().id))
                    }
                    onSelect={() => toggleTagOnPaths(selectedPaths(), tag().id)}
                  />
                )}
              </Each>
              <MenuSeparator />
              <MenuItem
                label={t("tags.clearTags")}
                icon="x"
                onSelect={() => clearTagsOnPaths(selectedPaths())}
              />
            </Menu>
          </If>
        </ToolbarGroup>

        <ToolbarSeparator class="mx-1 h-4 w-px bg-border" />

        <ToolbarGroup accessibilityLabel={t("commandBar.history")} class="flex-row items-center gap-0.5">
          <IconButton
            icon="undo-2"
            size="xs"
            accessibilityLabel={t("common.undo")}
            tooltip={canUndo() ? t("commandBar.undoAction", { action: undoLabel() }) : t("common.undo")}
            shortcut={shortcutLabel("undo")}
            disabled={!canUndo()}
            onPress={() => undoLastAction()}
          />
          <IconButton
            icon="redo-2"
            size="xs"
            accessibilityLabel={t("common.redo")}
            tooltip={canRedo() ? t("commandBar.redoAction", { action: redoLabel() }) : t("common.redo")}
            shortcut={shortcutLabel("redo")}
            disabled={!canRedo()}
            onPress={() => redoLastAction()}
          />
        </ToolbarGroup>
            </>
          }
        >
          <View class="flex-row items-center gap-1.5">
            <Button
              label={t("commandBar.exitArchive")}
              icon="arrow-up"
              variant="outline"
              size="xs"
              testID="archive-exit-btn"
              onPress={() => {
                const info = archiveInfo();
                const parent = info ? FileSystem.parentDir(info.archivePath) : null;
                if (parent) navigate(parent);
              }}
            />
            <Button
              label={t("commandBar.extractSelected")}
              icon="folder-plus"
              variant="outline"
              size="xs"
              disabled={!hasSelection()}
              testID="archive-extract-selected-btn"
              onPress={() => void extractSelectedArchiveItems()}
            />
            <Button
              label={t("commandBar.extractAll")}
              icon="file-archive"
              variant="outline"
              size="xs"
              testID="archive-extract-all-btn"
              onPress={() => openExtractCurrentArchiveDialog()}
            />
            <If when={(() => { const info = archiveInfo(); return Boolean(info && is3mfPath(info.archivePath)); })()}>
              <Button
                label={t("common.openInApp")}
                icon="external-link"
                variant="outline"
                size="xs"
                testID="archive-open-external-btn"
                onPress={() => {
                  const info = archiveInfo();
                  if (info) OsShell.openExternal(info.archivePath);
                }}
              />
            </If>
          </View>
        </If>

        <ToolbarSeparator class="mx-1 h-4 w-px bg-border" />

        <Menu
          trigger={
            <Button
              label={t("commandBar.sort")}
              icon="arrow-up-down"
              trailingIcon="chevron-down"
              variant="ghost"
              size="xs"
              testID="sort-menu-trigger"
            />
          }
        >
          <MenuItem
            label={t("common.name")}
            checked={sortKey() === "name"}
            onSelect={() => setSort("name")}
          />
          <MenuItem
            label={t("common.dateModified")}
            checked={sortKey() === "modified"}
            onSelect={() => setSort("modified")}
          />
          <MenuItem
            label={t("common.type")}
            checked={sortKey() === "kind"}
            onSelect={() => setSort("kind")}
          />
          <MenuItem
            label={t("common.size")}
            checked={sortKey() === "size"}
            onSelect={() => setSort("size")}
          />
          <MenuSeparator />
          <MenuItem
            label={t("commandBar.ascending")}
            checked={sortDir() === "asc"}
            onSelect={() => setSortDirection("asc")}
          />
          <MenuItem
            label={t("commandBar.descending")}
            checked={sortDir() === "desc"}
            onSelect={() => setSortDirection("desc")}
          />
          <MenuSeparator />
          <MenuSub label={t("commandBar.groupBy")}>
            <MenuItem
              label={t("commandBar.groupNone")}
              checked={groupBy() === "none"}
              onSelect={() => setGroupBy("none")}
            />
            <MenuItem
              label={t("common.name")}
              checked={groupBy() === "name"}
              onSelect={() => setGroupBy("name")}
            />
            <MenuItem
              label={t("common.dateModified")}
              checked={groupBy() === "modified"}
              onSelect={() => setGroupBy("modified")}
            />
            <MenuItem
              label={t("common.type")}
              checked={groupBy() === "kind"}
              onSelect={() => setGroupBy("kind")}
            />
            <MenuItem
              label={t("common.size")}
              checked={groupBy() === "size"}
              onSelect={() => setGroupBy("size")}
            />
          </MenuSub>
          <If when={!inArchive()}>
            <>
              <MenuSeparator />
              <MenuItem
                label={t("commandBar.calculateFolderSizes")}
                icon="calculator"
                onSelect={() => calculateCurrentFolderSizes(undefined, true)}
              />
            </>
          </If>
        </Menu>

        <Menu
          trigger={
            <Button
              label={t("commandBar.view")}
              icon="monitor"
              trailingIcon="chevron-down"
              variant="ghost"
              size="xs"
              testID="view-menu-trigger"
            />
          }
        >
          <MenuItem
            label={t("commandBar.extraLargeIcons")}
            checked={viewMode() === "grid" && gridSize() === "xl"}
            onSelect={() => setGridSize("xl")}
          />
          <MenuItem
            label={t("commandBar.largeIcons")}
            checked={viewMode() === "grid" && gridSize() === "lg"}
            onSelect={() => setGridSize("lg")}
          />
          <MenuItem
            label={t("commandBar.mediumIcons")}
            checked={viewMode() === "grid" && gridSize() === "md"}
            onSelect={() => setGridSize("md")}
          />
          <MenuItem
            label={t("commandBar.smallIcons")}
            checked={viewMode() === "grid" && gridSize() === "sm"}
            onSelect={() => setGridSize("sm")}
          />
          <MenuItem
            label={t("commandBar.list")}
            checked={viewMode() === "list"}
            onSelect={() => setViewMode("list")}
          />
          <MenuItem
            label={t("commandBar.details")}
            checked={viewMode() === "details"}
            onSelect={() => setViewMode("details")}
          />
          <If
            when={
              supportsColumnsViewForPath(currentPath()) &&
              !dualPaneEnabled() &&
              !paneIsGlobalSearch(activePane())
            }
          >
            <MenuItem
              label={t("commandBar.columns")}
              checked={viewMode() === "columns"}
              onSelect={() => setViewMode("columns")}
            />
          </If>
          <MenuSeparator />
          <MenuItem
            label={t("commandBar.compactView")}
            checked={compactView()}
            onSelect={toggleCompactView}
          />
          <MenuSub label={t("commandBar.show")}>
            <MenuItem
              label={t("commandBar.fileNameExtensions")}
              checked={showFileExtensions()}
              onSelect={toggleShowFileExtensions}
            />
            <If when={!inArchive()}>
              <MenuItem
                label={t("commandBar.hiddenItems")}
                checked={showHidden()}
                onSelect={toggleShowHidden}
              />
            </If>
            <MenuItem
              label={t("commandBar.detailsPane")}
              checked={detailsOpen()}
              onSelect={toggleDetailsPane}
            />
          </MenuSub>
        </Menu>

        <If when={selectedExtractableArchive()}>
          {(archive) => (
            <>
              <ToolbarSeparator class="mx-1 h-4 w-px bg-border" />
              <Button
                label={t("commandBar.extractAll")}
                icon="folder-input"
                iconTone="primary"
                variant="ghost"
                size="xs"
                testID="commandbar-extract-all-btn"
                tooltip={t("fileList.extractToFolder", {
                  name: archiveExtractFolderName(archive().name),
                })}
                onPress={() => openExtractDialog(archive())}
              />
            </>
          )}
        </If>
      </View>

      <View class="flex-row items-center gap-1.5">
        <If when={!inArchive()}>
          <>
            <If when={diskTreeEnabled()}>
              <IconButton
                icon="chart-pie"
                size="xs"
                accessibilityLabel={t("commandBar.analyzeFolderSpace")}
                tooltip={t("commandBar.analyzeSpaceTooltip")}
                onPress={() => openDiskTree(currentPath())}
              />
            </If>

            <IconButton
              icon={isFavorite(currentPath()) ? "pin-off" : "pin"}
              size="xs"
              iconTone={isFavorite(currentPath()) ? "primary" : "muted"}
              accessibilityLabel={
                isFavorite(currentPath())
                  ? t("commandBar.unpinFolderFromFavorites")
                  : t("commandBar.pinFolderToFavorites")
              }
              tooltip={
                isFavorite(currentPath())
                  ? t("commandBar.unpinFromFavorites")
                  : t("commandBar.pinCurrentToFavorites")
              }
              selected={isFavorite(currentPath())}
              onPress={() => toggleFavorite(currentPath())}
            />
          </>
        </If>
      </View>
    </Toolbar>
  );
}
