import { FileSystem, type FileEntry } from "explorer-fs";
import { OsShell } from "os-shell";
import { archiveExtractFolderName } from "../../archivePath";
import { localizedTagLabel, t } from "../../i18n";
import {
  addEntriesToShelf,
  canRedo,
  canUndo,
  clearTagsOnPaths,
  clipboard,
  compactView,
  compressToZip,
  confirmDelete,
  copyPathsToClipboard,
  copySelected,
  copyToOtherPane,
  cutSelected,
  diskTreeEnabled,
  dualPaneEnabled,
  extractArchiveEntry,
  extractCurrentArchiveAll,
  extractSelectedArchiveItems,
  fileTagsEnabled,
  hasPasteableFiles,
  hasTag,
  is3mfPath,
  isBrowsableArchivePath,
  isFavorite,
  isNonDirectoryPath,
  moveToOtherPane,
  navigateAndSelect,
  openArchiveInExplorer,
  openArchiveInnerEntry,
  openBatchRenameDialog,
  openCompressDialog,
  openDiskTree,
  openEntry,
  openExplorerWindow,
  openExtractDialog,
  openFileLocation,
  openFolderProperties,
  openNewFileDialog,
  shortcutLabel,
  openNewFolderDialog,
  openNewTab,
  openProperties,
  openQuickLook,
  openRenameDialog,
  paneGridSize,
  paneGroupBy,
  paneIsGlobalSearch,
  paneSortDir,
  paneSortKey,
  paneState,
  paneViewMode,
  paneVisibleEntries,
  parseArchiveViewPath,
  pasteHere,
  redoLabel,
  redoLastAction,
  refresh,
  runAsAdministrator,
  setActivePane,
  setAsDesktopWallpaper,
  setGridSize,
  setGroupBy,
  setSort,
  setSortDirection,
  setViewMode,
  supportsColumnsViewForPath,
  TAG_COLORS,
  tagsForPath,
  toggleCompactView,
  toggleFavorite,
  toggleTagOnPaths,
  undoLabel,
  undoLastAction,
  type PaneId,
} from "../../store";
import {
  isAdminRunnableExt,
  isShortcutExt,
  isWallpaperImageExt,
  MoreOptionsSubmenu,
  PinnedShellMenuItems,
  type ShellMenuController,
} from "../ShellContextMenu";
import {
  MenuItem,
  MenuQuickAction,
  MenuQuickBar,
  MenuSeparator,
  MenuSub,
} from "../../ui";

export function EntryContextMenuItems(props: {
  pane: PaneId;
  entry: () => FileEntry;
  shell: ShellMenuController;
}) {
  const isCut = () => {
    const clip = clipboard();
    return clip?.mode === "cut" && clip.paths.includes(props.entry().path);
  };
  const multiPaths = () => {
    const selected = paneState(props.pane).selectedPaths;
    if (selected.length > 1 && selected.includes(props.entry().path)) {
      return selected;
    }
    return [props.entry().path];
  };
  const multiEntries = () => {
    const paths = multiPaths();
    if (paths.length <= 1) return [props.entry()];
    const set = new Set(paths);
    return paneVisibleEntries(props.pane).filter((e) => set.has(e.path));
  };
  const countSuffix = () => {
    const n = multiPaths().length;
    return n > 1 ? t("fileList.countSuffix", { count: n }) : "";
  };
  const singleFile = () => !props.entry().isDir && multiPaths().length === 1;
  return (
    <>
      <MenuQuickBar>
        <MenuQuickAction
          label={isCut() ? t("fileList.cutInClipboard") : `${t("common.cut")}${countSuffix()}`}
          icon="scissors"
          shortcut={shortcutLabel("cut")}
          active={isCut()}
          onSelect={() => cutSelected(multiPaths())}
        />
        <MenuQuickAction
          label={`${t("common.copy")}${countSuffix()}`}
          icon="copy"
          shortcut={shortcutLabel("copy")}
          onSelect={() => copySelected(multiPaths())}
        />
        <MenuQuickAction
          label={t("common.pasteHere")}
          icon="clipboard-paste"
          shortcut={shortcutLabel("paste")}
          disabled={!hasPasteableFiles()}
          onSelect={() => void pasteHere(props.pane)}
        />
        <MenuQuickAction
          label={
            multiEntries().length > 1
              ? `${t("common.batchRenameEllipsis")}${countSuffix()}`
              : t("common.rename")
          }
          icon="pencil"
          shortcut={shortcutLabel("rename")}
          onSelect={() =>
            multiEntries().length > 1
              ? openBatchRenameDialog(multiEntries())
              : openRenameDialog(props.entry(), props.pane)
          }
        />
        <MenuQuickAction
          label={`${t("common.moveToRecycleBinEllipsis")}${countSuffix()}`}
          icon="trash-2"
          shortcut={shortcutLabel("deleteToTrash")}
          destructive
          onSelect={() => void confirmDelete(multiEntries(), false)}
        />
      </MenuQuickBar>
      <MenuSeparator />
      <If
        when={!props.entry().isDir && isBrowsableArchivePath(props.entry().path)}
        else={
          <>
            <MenuItem
              label={props.entry().isDir ? t("common.open") : t("common.openWithDefaultApp")}
              icon={props.entry().isDir ? "folder" : "external-link"}
              onSelect={() => openEntry(props.entry(), props.pane)}
            />
            <If when={props.entry().isDir && multiPaths().length === 1}>
              <MenuItem
                label={t("common.openInNewTab")}
                icon="plus"
                onSelect={() => openNewTab(props.entry().path)}
              />
              <MenuItem
                label={t("common.openInNewWindow")}
                icon="app-window"
                onSelect={() => openExplorerWindow({ initialPath: props.entry().path })}
              />
            </If>
          </>
        }
      >
        <If
          when={is3mfPath(props.entry().path)}
          else={
            <>
              <MenuItem
                label={t("fileList.browseArchive")}
                icon="folder-open"
                onSelect={() => openArchiveInExplorer(props.entry().path, false, props.pane)}
              />
              <MenuItem
                label={t("fileList.browseInNewTab")}
                icon="plus"
                onSelect={() => openArchiveInExplorer(props.entry().path, true, props.pane)}
              />
              <MenuItem
                label={t("common.openWithDefaultApp")}
                icon="external-link"
                onSelect={() => OsShell.openExternal(props.entry().path)}
              />
            </>
          }
        >
          <MenuItem
            label={t("common.openWithDefaultApp")}
            icon="external-link"
            onSelect={() => OsShell.openExternal(props.entry().path)}
          />
          <MenuItem
            label={t("fileList.browse3mf")}
            icon="folder-open"
            onSelect={() => openArchiveInExplorer(props.entry().path, false, props.pane)}
          />
          <MenuItem
            label={t("fileList.browseInNewTab")}
            icon="plus"
            onSelect={() => openArchiveInExplorer(props.entry().path, true, props.pane)}
          />
        </If>
      </If>
      <If when={!props.entry().isDir}>
        <MenuItem
          label={t("common.openWith")}
          icon="settings"
          onSelect={() => OsShell.openWithDialog(props.entry().path)}
        />
      </If>
      <If
        when={
          props.entry().isDir ||
          is3mfPath(props.entry().path) ||
          !isBrowsableArchivePath(props.entry().path)
        }
      >
        <MenuItem
          label={t("common.quickLook")}
          icon="eye"
          shortcut="Space"
          onSelect={() => openQuickLook(props.entry())}
        />
      </If>
      <If when={singleFile() && isShortcutExt(props.entry().extension)}>
        <MenuItem
          label={t("fileList.openFileLocation")}
          icon="folder-symlink"
          onSelect={() => openFileLocation(props.entry().path, props.pane)}
        />
      </If>
      <If when={paneIsGlobalSearch(props.pane) && !isShortcutExt(props.entry().extension)}>
        <MenuItem
          label={t("fileList.openFileLocation")}
          icon="folder-open"
          onSelect={() => {
            const parent = FileSystem.parentDir(props.entry().path);
            if (parent) {
              setActivePane(props.pane);
              navigateAndSelect(parent, props.entry().path);
            }
          }}
        />
      </If>
      <If when={singleFile() && isAdminRunnableExt(props.entry().extension)}>
        <MenuItem
          label={t("fileList.runAsAdmin")}
          icon="shield"
          onSelect={() => runAsAdministrator(props.entry().path)}
        />
      </If>
      <If when={singleFile() && isWallpaperImageExt(props.entry().extension)}>
        <MenuItem
          label={t("fileList.setDesktopWallpaper")}
          icon="image"
          onSelect={() => setAsDesktopWallpaper(props.entry().path)}
        />
      </If>
      <MenuSeparator />
      <MenuItem
        label={`${t("shelf.addToShelf")}${countSuffix()}`}
        icon="inbox"
        onSelect={() => addEntriesToShelf(multiEntries())}
      />
      <MenuItem
        label={`${t("common.copyPath")}${countSuffix()}`}
        icon="link-2"
        shortcut={shortcutLabel("copyPath")}
        onSelect={() => void copyPathsToClipboard(multiPaths())}
      />
      <If when={fileTagsEnabled()}>
        <MenuSub label={`${t("common.tags")}${countSuffix()}`} icon="tag">
          <Each of={TAG_COLORS} key={(t) => t.id}>
            {(tag) => (
              <MenuItem
                label={localizedTagLabel(tag().id)}
                dotColor={tag().hex}
                checked={hasTag(props.entry().path, tag().id)}
                onSelect={() => toggleTagOnPaths(multiPaths(), tag().id)}
              />
            )}
          </Each>
          <MenuSeparator />
          <MenuItem
            label={t("tags.clearTags")}
            icon="x"
            disabled={tagsForPath(props.entry().path).length === 0 && multiPaths().length === 1}
            onSelect={() => clearTagsOnPaths(multiPaths())}
          />
        </MenuSub>
      </If>
      <If when={props.entry().isDir}>
        <MenuItem
          label={
            isFavorite(props.entry().path)
              ? t("commandBar.unpinFromFavorites")
              : t("commandBar.pinToFavorites")
          }
          icon={isFavorite(props.entry().path) ? "pin-off" : "pin"}
          onSelect={() => toggleFavorite(props.entry().path, props.entry().name)}
        />
        <If when={diskTreeEnabled()}>
          <MenuItem
            label={t("commandBar.analyzeSpaceTooltip")}
            icon="chart-pie"
            onSelect={() => openDiskTree(props.entry().path)}
          />
        </If>
      </If>
      <If when={dualPaneEnabled()}>
        <MenuItem
          label={`${t("fileList.copyToOtherPane")}${countSuffix()}`}
          icon="copy"
          onSelect={() => copyToOtherPane(props.pane, multiPaths())}
        />
        <MenuItem
          label={`${t("fileList.moveToOtherPane")}${countSuffix()}`}
          icon="arrow-right"
          onSelect={() => moveToOtherPane(props.pane, multiPaths())}
        />
      </If>
      <If
        when={singleFile() && FileSystem.isSupportedArchive(props.entry().path)}
        else={
          <>
            <MenuItem
              label={`${t("fileList.compressToZip")}${countSuffix()}`}
              icon="file-archive"
              onSelect={() => void compressToZip(multiPaths(), props.pane)}
            />
            <MenuItem
              label={`${t("fileList.compressAs")}${countSuffix()}`}
              icon="file-archive"
              onSelect={() => openCompressDialog(multiPaths(), props.pane)}
            />
          </>
        }
      >
        <MenuItem
          label={t("fileList.extractToFolder", {
            name: archiveExtractFolderName(props.entry().name),
          })}
          icon="folder-plus"
          onSelect={() => void extractArchiveEntry(props.entry(), true, props.pane)}
        />
        <MenuItem
          label={t("fileList.extractHere")}
          icon="folder"
          onSelect={() => void extractArchiveEntry(props.entry(), false, props.pane)}
        />
        <MenuItem
          label={t("fileList.extractToCustom")}
          icon="folder-input"
          onSelect={() => openExtractDialog(props.entry(), props.pane)}
        />
      </If>
      <MenuItem
        label={t("common.properties")}
        icon="info"
        shortcut={shortcutLabel("properties")}
        onSelect={() => openProperties(props.entry())}
      />
      <MenuSeparator />
      <PinnedShellMenuItems shell={props.shell} />
      <MoreOptionsSubmenu shell={props.shell} />
    </>
  );
}

export function FolderBlankContextMenuItems(props: { pane: PaneId; shell: ShellMenuController }) {
  const folderPath = () => paneState(props.pane).path;
  const viewMode = () => paneViewMode(props.pane);
  const gridSize = () => paneGridSize(props.pane);
  const sortKey = () => paneSortKey(props.pane);
  const sortDir = () => paneSortDir(props.pane);
  const groupBy = () => paneGroupBy(props.pane);
  return (
    <>
      <MenuQuickBar>
        <MenuQuickAction
          label={t("common.pasteHere")}
          icon="clipboard-paste"
          shortcut={shortcutLabel("paste")}
          disabled={!hasPasteableFiles()}
          onSelect={() => void pasteHere(props.pane)}
        />
        <MenuQuickAction
          label={canUndo() ? t("commandBar.undoAction", { action: undoLabel() }) : t("common.undo")}
          icon="undo-2"
          shortcut={shortcutLabel("undo")}
          disabled={!canUndo()}
          onSelect={() => undoLastAction()}
        />
        <MenuQuickAction
          label={canRedo() ? t("commandBar.redoAction", { action: redoLabel() }) : t("common.redo")}
          icon="redo-2"
          shortcut={shortcutLabel("redo")}
          disabled={!canRedo()}
          onSelect={() => redoLastAction()}
        />
        <MenuQuickAction
          label={t("common.refresh")}
          icon="refresh-cw"
          shortcut={shortcutLabel("refresh")}
          onSelect={refresh}
        />
      </MenuQuickBar>
      <MenuSeparator />
      <MenuSub label={t("commandBar.view")} icon="monitor">
        <MenuItem
          label={t("commandBar.extraLargeIcons")}
          checked={viewMode() === "grid" && gridSize() === "xl"}
          onSelect={() => setGridSize("xl", props.pane)}
        />
        <MenuItem
          label={t("commandBar.largeIcons")}
          checked={viewMode() === "grid" && gridSize() === "lg"}
          onSelect={() => setGridSize("lg", props.pane)}
        />
        <MenuItem
          label={t("commandBar.mediumIcons")}
          checked={viewMode() === "grid" && gridSize() === "md"}
          onSelect={() => setGridSize("md", props.pane)}
        />
        <MenuItem
          label={t("commandBar.smallIcons")}
          checked={viewMode() === "grid" && gridSize() === "sm"}
          onSelect={() => setGridSize("sm", props.pane)}
        />
        <MenuItem
          label={t("commandBar.list")}
          checked={viewMode() === "list"}
          onSelect={() => setViewMode("list", props.pane)}
        />
        <MenuItem
          label={t("commandBar.details")}
          checked={viewMode() === "details"}
          onSelect={() => setViewMode("details", props.pane)}
        />
        <If
          when={
            supportsColumnsViewForPath(folderPath()) &&
            !dualPaneEnabled() &&
            !paneIsGlobalSearch(props.pane)
          }
        >
          <MenuItem
            label={t("commandBar.columns")}
            checked={viewMode() === "columns"}
            onSelect={() => setViewMode("columns", props.pane)}
          />
        </If>
        <MenuSeparator />
        <MenuItem
          label={t("commandBar.compactView")}
          checked={compactView()}
          onSelect={toggleCompactView}
        />
      </MenuSub>
      <MenuSub label={t("commandBar.sortBy")} icon="arrow-up-down">
        <MenuItem
          label={t("common.name")}
          checked={sortKey() === "name"}
          onSelect={() => setSort("name", props.pane)}
        />
        <MenuItem
          label={t("common.dateModified")}
          checked={sortKey() === "modified"}
          onSelect={() => setSort("modified", props.pane)}
        />
        <MenuItem
          label={t("common.type")}
          checked={sortKey() === "kind"}
          onSelect={() => setSort("kind", props.pane)}
        />
        <MenuItem
          label={t("common.size")}
          checked={sortKey() === "size"}
          onSelect={() => setSort("size", props.pane)}
        />
        <MenuSeparator />
        <MenuItem
          label={t("commandBar.ascending")}
          checked={sortDir() === "asc"}
          onSelect={() => setSortDirection("asc", props.pane)}
        />
        <MenuItem
          label={t("commandBar.descending")}
          checked={sortDir() === "desc"}
          onSelect={() => setSortDirection("desc", props.pane)}
        />
      </MenuSub>
      <MenuSub label={t("commandBar.groupBy")} icon="list">
        <MenuItem
          label={t("commandBar.groupNone")}
          checked={groupBy() === "none"}
          onSelect={() => setGroupBy("none", props.pane)}
        />
        <MenuItem
          label={t("common.name")}
          checked={groupBy() === "name"}
          onSelect={() => setGroupBy("name", props.pane)}
        />
        <MenuItem
          label={t("common.dateModified")}
          checked={groupBy() === "modified"}
          onSelect={() => setGroupBy("modified", props.pane)}
        />
        <MenuItem
          label={t("common.type")}
          checked={groupBy() === "kind"}
          onSelect={() => setGroupBy("kind", props.pane)}
        />
        <MenuItem
          label={t("common.size")}
          checked={groupBy() === "size"}
          onSelect={() => setGroupBy("size", props.pane)}
        />
      </MenuSub>
      <MenuSeparator />
      <MenuSub label={t("commandBar.new")} icon="plus">
        <MenuItem
          label={t("fileList.newFolderEllipsis")}
          icon="folder-plus"
          shortcut={shortcutLabel("newFolder")}
          onSelect={() => {
            setActivePane(props.pane);
            openNewFolderDialog();
          }}
        />
        <MenuItem
          label={t("fileList.newTextFileEllipsis")}
          icon="file-plus"
          onSelect={() => {
            setActivePane(props.pane);
            openNewFileDialog();
          }}
        />
      </MenuSub>
      <MenuItem
        label={t("common.copyFolderPath")}
        icon="link-2"
        shortcut={shortcutLabel("copyPath")}
        onSelect={() => void copyPathsToClipboard([folderPath()])}
      />
      <If when={diskTreeEnabled()}>
        <MenuSeparator />
        <MenuItem
          label={t("fileList.analyzeFolderSpaceMenu")}
          icon="chart-pie"
          onSelect={() => openDiskTree(folderPath())}
        />
      </If>
      <MenuItem
        label={t("common.properties")}
        icon="info"
        shortcut={shortcutLabel("properties")}
        onSelect={() => void openFolderProperties(folderPath())}
      />
      <MenuSeparator />
      <PinnedShellMenuItems shell={props.shell} />
      <MoreOptionsSubmenu shell={props.shell} />
    </>
  );
}

export function ArchiveEntryContextMenuItems(props: { pane: PaneId; entry: () => FileEntry }) {
  const multiPaths = () => {
    const selected = paneState(props.pane).selectedPaths;
    if (selected.length > 1 && selected.includes(props.entry().path)) {
      return selected;
    }
    return [props.entry().path];
  };
  const countSuffix = () => {
    const n = multiPaths().length;
    return n > 1 ? t("fileList.countSuffix", { count: n }) : "";
  };
  const otherRealPaneDir = () => {
    if (!dualPaneEnabled()) return null;
    const other: PaneId = props.pane === "left" ? "right" : "left";
    const p = paneState(other).path;
    return p && !isNonDirectoryPath(p) ? p : null;
  };
  return (
    <>
      <If
        when={props.entry().isDir}
        else={
          <>
            <MenuItem
              label={t("common.quickLook")}
              icon="eye"
              shortcut="Space"
              onSelect={() => openQuickLook(props.entry())}
            />
            <MenuItem
              label={t("common.openExternally")}
              icon="external-link"
              onSelect={() => {
                const parsed = parseArchiveViewPath(props.entry().path);
                if (parsed && parsed.innerPath) {
                  void openArchiveInnerEntry(parsed.archivePath, parsed.innerPath);
                }
              }}
            />
          </>
        }
      >
        <MenuItem
          label={t("common.open")}
          icon="folder"
          onSelect={() => openEntry(props.entry(), props.pane)}
        />
      </If>
      <MenuSeparator />
      <MenuItem
        label={`${t("fileList.extractToHostFolder")}${countSuffix()}`}
        icon="folder-plus"
        onSelect={() => void extractSelectedArchiveItems(multiPaths(), undefined, props.pane)}
      />
      <If when={otherRealPaneDir()}>
        {(dest) => (
          <MenuItem
            label={`${t("fileList.extractToOtherPane")}${countSuffix()}`}
            icon="arrow-right"
            onSelect={() => void extractSelectedArchiveItems(multiPaths(), dest(), props.pane)}
          />
        )}
      </If>
    </>
  );
}

export function ArchiveBlankContextMenuItems(props: { pane: PaneId }) {
  return (
    <>
      <MenuItem
        label={t("commandBar.extractAll")}
        icon="file-archive"
        onSelect={() => void extractCurrentArchiveAll(props.pane)}
      />
      <MenuSeparator />
      <MenuItem label={t("common.refresh")} icon="refresh-cw" shortcut="F5" onSelect={refresh} />
    </>
  );
}
