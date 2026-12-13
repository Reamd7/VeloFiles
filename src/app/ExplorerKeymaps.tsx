// Window-scoped keyboard shortcut bindings for the Explorer shell and file list.
import type { InputRef, KeyBindingOptions } from "nsh";
import { cleanup, effect, keymap } from "nsh";
import { is3mfPath } from "../archivePath";
import {
  activeDialog,
  activeFileDrag,
  activePane,
  activePaneDrag,
  activeTabDrag,
  activeTabId,
  cancelConflictPrompt,
  cancelFileDrag,
  cancelInlineRename,
  cancelPaneDrag,
  cancelTabDrag,
  clearSelection,
  closeDialog,
  closeLauncher,
  closeProperties,
  closeQuickLook,
  closeTab,
  confirmDelete,
  conflictPrompt,
  copyPathsToClipboard,
  copySelected,
  currentPath,
  cutSelected,
  dualPaneEnabled,
  editingPath,
  globalHotkeyCombo,
  goBack,
  goForward,
  goUp,
  gridColumnCount,
  groupBy,
  inlineRename,
  isBrowsableArchivePath,
  isKeystrokeBound,
  isShortcutCustomized,
  isVirtualView,
  keyboardZone,
  launcherOpen,
  listRowCount,
  moveSelection,
  openEntry,
  openExplorerWindow,
  openInTerminal,
  openNewFolderDialog,
  openNewTab,
  openProperties,
  openRenameDialog,
  openSettings,
  openWindowCount,
  paneIsGlobalSearch,
  pasteHere,
  previewSpaceQuickLook,
  primarySelectedEntry,
  propertiesEntry,
  quickLookEntry,
  quickSearchEnabled,
  redoLastAction,
  refresh,
  removeExplorerWindow,
  reopenClosedTab,
  searchQuery,
  selectAll,
  selectEdge,
  setEditingPath,
  setSearchQuery,
  setSearchScope,
  settingsOpen,
  shortcutKey,
  shortcutRecording,
  stepQuickLook,
  switchActivePane,
  tabs,
  toggleDualPane,
  toggleLauncher,
  toggleQuickLook,
  toggleShelf,
  undoLastAction,
  viewMode,
  type ShortcutActionId,
} from "../store";

/** Active only when at least one file/folder is selected in the file list so Enter opens it instead of re-clicking a focused row. */
function SelectedEntryOpenKey() {
  keymap.bind(
    "enter",
    () => {
      const entry = primarySelectedEntry();
      if (entry) openEntry(entry);
    },
    { when: "notEditing", forFocus: true, overFocused: true },
  );
  return null;
}

/** Active only while browsing a real folder; auto-unbinds when dialogs, Settings, Home, or Quick Look open. */
export function FileListKeymap() {
  const isGridMode = () => viewMode() === "grid";
  const isListMode = () => viewMode() === "list";
  const isGroupedListMode = () =>
    isListMode() && groupBy() !== "none" && !paneIsGlobalSearch(activePane());
  const isFlatListMode = () => isListMode() && !isGroupedListMode();
  const isColumnsMode = () => viewMode() === "columns" && !dualPaneEnabled();
  const verticalStep = () =>
    isGridMode() || isGroupedListMode() ? gridColumnCount() : 1;

  keymap.bind(
    {
      up: () => moveSelection(-verticalStep(), false),
      down: () => moveSelection(verticalStep(), false),
      "shift+up": () => moveSelection(-verticalStep(), true),
      "shift+down": () => moveSelection(verticalStep(), true),
    },
    { when: "notEditing", repeat: true, overFocused: true },
  );

  keymap.bind(
    {
      left: () => {
        if (isGridMode() || isGroupedListMode()) {
          moveSelection(-1, false);
        } else if (isFlatListMode()) {
          moveSelection(-listRowCount(), false);
        } else if (isColumnsMode()) {
          goUp();
        }
      },
      right: () => {
        if (isGridMode() || isGroupedListMode()) {
          moveSelection(1, false);
        } else if (isFlatListMode()) {
          moveSelection(listRowCount(), false);
        } else if (isColumnsMode()) {
          const entry = primarySelectedEntry();
          if (entry?.isDir) openEntry(entry);
        }
      },
      "shift+left": () => {
        if (isGridMode() || isGroupedListMode()) {
          moveSelection(-1, true);
        } else if (isFlatListMode()) {
          moveSelection(-listRowCount(), true);
        }
      },
      "shift+right": () => {
        if (isGridMode() || isGroupedListMode()) {
          moveSelection(1, true);
        } else if (isFlatListMode()) {
          moveSelection(listRowCount(), true);
        }
      },
      home: () => selectEdge("first", false),
      end: () => selectEdge("last", false),
      "shift+home": () => selectEdge("first", true),
      "shift+end": () => selectEdge("last", true),
      backspace: () => goUp(),
      tab: () => {
        if (dualPaneEnabled()) switchActivePane();
      },
    },
    { when: "notEditing", overFocused: true },
  );

  return (
    <If when={primarySelectedEntry() !== null}>
      <SelectedEntryOpenKey />
    </If>
  );
}

/** Active only while Quick Look can toggle (open or an entry is selected). */
export function QuickLookSpaceKey() {
  effect(() => {
    if (shortcutRecording() !== null) return;
    const stroke = shortcutKey("quickLook");
    if (!stroke) return;
    try {
      const unbind = keymap.bind(stroke, () => toggleQuickLook(), {
        when: "notEditing",
        forFocus: true,
        overFocused: true,
      });
      cleanup(unbind);
    } catch {
      // Ignore invalid/reserved keystrokes safely.
    }
  });
  return null;
}

export function canNavigateFileList(): boolean {
  return (
    shortcutRecording() === null &&
    !activeDialog() &&
    !inlineRename() &&
    !conflictPrompt() &&
    !editingPath() &&
    !settingsOpen() &&
    !quickLookEntry() &&
    !propertiesEntry() &&
    !launcherOpen() &&
    (!isVirtualView(currentPath()) || paneIsGlobalSearch(activePane())) &&
    keyboardZone() === "files"
  );
}

export function canToggleQuickLook(): boolean {
  if (
    shortcutRecording() !== null ||
    activeDialog() ||
    inlineRename() ||
    conflictPrompt() ||
    settingsOpen() ||
    launcherOpen()
  ) {
    return false;
  }
  const stroke = shortcutKey("quickLook");
  if (!stroke) return false;
  if (quickLookEntry() !== null) return true;
  if (stroke === "space" && !previewSpaceQuickLook()) return false;
  const selected = primarySelectedEntry();
  return (
    selected !== null &&
    (selected.isDir || is3mfPath(selected.path) || !isBrowsableArchivePath(selected.path))
  );
}

export function bindExplorerWindowKeymaps(options: {
  windowId: string;
  getPathInput: () => InputRef | undefined;
  getSearchInput: () => InputRef | undefined;
  onCloseWindow: () => void;
}) {
  effect(() => {
    // Suspend all Explorer shortcuts while the user is recording a new keybinding in Settings.
    if (shortcutRecording() !== null) return;

    const unbinds: (() => void)[] = [];
    const bindOne = (
      stroke: string | null | undefined,
      handler: () => void,
      opts?: KeyBindingOptions,
    ) => {
      if (!stroke) return;
      try {
        unbinds.push(keymap.bind(stroke, handler, opts));
      } catch {
        // Ignore platform-reserved or malformed bindings so other shortcuts remain active.
      }
    };
    const bindAction = (
      id: ShortcutActionId,
      handler: () => void,
      opts?: KeyBindingOptions,
    ) => {
      bindOne(shortcutKey(id), handler, opts);
    };

    // Core navigation, tab, and workspace shortcuts
    bindAction("goBack", () => goBack());
    bindAction("goForward", () => goForward());
    bindAction("goUp", () => goUp());
    bindAction("refresh", () => refresh());
    if (!isShortcutCustomized("refresh") && !isKeystrokeBound("mod+r")) {
      bindOne("mod+r", () => refresh());
    }
    bindAction("newWindow", () => openExplorerWindow());
    bindAction("newTab", () => openNewTab());
    bindAction("reopenTab", () => reopenClosedTab());
    bindAction("closeTab", () => {
      const list = tabs();
      const curId = activeTabId();
      const curTab = list.find((item) => item.id === curId);
      if (curTab?.pinned) return;
      if (list.length > 1) {
        closeTab(curId);
      } else {
        options.onCloseWindow();
      }
    });
    bindAction("fullDiskSearch", () => {
      if (quickSearchEnabled()) {
        setSearchScope("global");
        const searchInput = options.getSearchInput();
        searchInput?.focus();
        searchInput?.setSelection(0, 99999);
      }
    });
    const launcherCombo = globalHotkeyCombo();
    if (!isKeystrokeBound(launcherCombo)) {
      bindOne(launcherCombo, () => {
        if (quickSearchEnabled()) toggleLauncher();
      });
    }
    bindAction("newFolder", () => openNewFolderDialog());
    bindAction("openSettings", () => openSettings());
    bindAction("openTerminal", () => openInTerminal());
    bindAction("dualPane", () => toggleDualPane());
    bindAction("fileShelf", () => toggleShelf());

    // Always-active focus shortcuts (work even inside text inputs)
    bindAction(
      "editAddress",
      () => {
        if (editingPath()) {
          const pathInput = options.getPathInput();
          pathInput?.focus();
          pathInput?.setSelection(0, 99999);
        } else {
          setEditingPath(true);
        }
      },
      { when: "always" },
    );
    bindAction("focusFilter", () => options.getSearchInput()?.focus(), { when: "always" });

    // File operations (disabled while typing inside text inputs)
    bindAction("rename", () => openRenameDialog(), { when: "notEditing" });
    bindAction("copy", () => copySelected(), { when: "notEditing" });
    bindAction("copyPath", () => void copyPathsToClipboard(), { when: "notEditing" });
    bindAction("cut", () => cutSelected(), { when: "notEditing" });
    bindAction("paste", () => void pasteHere(), { when: "notEditing" });
    bindAction("undo", () => undoLastAction(), { when: "notEditing" });
    bindAction("redo", () => redoLastAction(), { when: "notEditing" });
    if (!isShortcutCustomized("redo") && !isKeystrokeBound("mod+shift+z")) {
      bindOne("mod+shift+z", () => redoLastAction(), { when: "notEditing" });
    }
    bindAction("selectAll", () => selectAll(), { when: "notEditing" });
    bindAction("deleteToTrash", () => void confirmDelete(undefined, false), { when: "notEditing" });
    bindAction("permanentDelete", () => void confirmDelete(undefined, true), {
      when: "notEditing",
    });
    bindAction(
      "properties",
      () => {
        if (
          activeDialog() ||
          conflictPrompt() ||
          settingsOpen() ||
          quickLookEntry() ||
          launcherOpen()
        ) {
          return;
        }
        openProperties();
      },
      { when: "notEditing" },
    );

    // Fixed built-in Quick Look stepping and Escape dismissal
    bindOne(
      "left",
      () => {
        if (quickLookEntry()) stepQuickLook(-1);
      },
      { when: "notEditing" },
    );
    bindOne(
      "right",
      () => {
        if (quickLookEntry()) stepQuickLook(1);
      },
      { when: "notEditing" },
    );
    bindOne(
      "escape",
      () => {
        if (launcherOpen()) {
          closeLauncher();
        } else if (inlineRename()) {
          cancelInlineRename();
        } else if (activeFileDrag()) {
          cancelFileDrag();
        } else if (activeTabDrag()) {
          cancelTabDrag();
        } else if (activePaneDrag()) {
          cancelPaneDrag();
        } else if (quickLookEntry()) {
          closeQuickLook();
        } else if (propertiesEntry()) {
          closeProperties();
        } else if (conflictPrompt()) {
          cancelConflictPrompt();
        } else if (activeDialog()) {
          closeDialog();
        } else if (editingPath()) {
          setEditingPath(false);
        } else if (searchQuery()) {
          setSearchQuery("");
        } else {
          clearSelection();
        }
      },
      { when: "notEditing" },
    );

    cleanup(() => {
      for (const unbind of unbinds) {
        unbind();
      }
    });
  });
}
