import type { InputRef, MouseEvent } from "nsh";
import { cleanup, effect, mount, View } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { Application, isAvailable as desktopAvailable, Window } from "nsh/desktop";
import { OsShell } from "os-shell";
import nshManifest from "./nsh.json";
import appUpdateIcon from "./assets/icon-update.png";
import { t } from "./src/i18n";
import { installGlobalErrorLogging, logInfo, logWarn } from "./src/logger";
import {
  bindExplorerWindowKeymaps,
  canNavigateFileList,
  canToggleQuickLook,
  FileListKeymap,
  QuickLookSpaceKey,
} from "./src/app/ExplorerKeymaps";
import { setupAppRuntime } from "./src/app/AppRuntime";
import { AddressBar } from "./src/components/AddressBar";
import { AppErrorBoundary } from "./src/components/AppErrorBoundary";
import { BatchRenameDialog } from "./src/components/BatchRenameDialog";
import { CommandBar } from "./src/components/CommandBar";
import { DetailsPane } from "./src/components/DetailsPane";
import { DiskTreeView } from "./src/components/DiskTreeView";
import { ExplorerDialogs } from "./src/components/ExplorerDialogs";
import { FileDragGhost } from "./src/components/FileDragGhost";
import { prewarmCommonSystemIcons } from "./src/components/FileEntryIcon";
import { FileListView } from "./src/components/FileListView";
import { resolveMouseNavigationAction } from "./src/components/explorerMouseInteractions";
import { PropertiesDialog } from "./src/components/PropertiesDialog";
import { QuickLauncherModal, QuickLauncherPanel } from "./src/components/QuickLauncherModal";
import { QuickLookModal } from "./src/components/QuickLookModal";
import { ReleaseNotesModal } from "./src/components/ReleaseNotesModal";
import { ServiceUpdateBanner } from "./src/components/ServiceUpdateBanner";
import { SettingsView } from "./src/components/SettingsView";
import { ShelfPanel } from "./src/components/ShelfPanel";
import { Sidebar } from "./src/components/Sidebar";
import { StatusBar } from "./src/components/StatusBar";
import { ToastStack } from "./src/components/ToastStack";
import { TopTabTitleBar } from "./src/components/TopTabTitleBar";
import { TransferConflictDialog } from "./src/components/TransferConflictDialog";
import { TransferProgressBanner } from "./src/components/TransferProgressBanner";
import { TrashView } from "./src/components/TrashView";
import {
  activeDialog,
  activeTabId,
  activeTaskCount,
  applyCurrentAppearance,
  bumpGitRefreshSeq,
  cancelInlineRename,
  cancelUpdateDownload,
  cleanupWindowDragRefs,
  cleanupWindowShelf,
  closeLauncher,
  closeReleaseNotesModal,
  confirmQuitIfBusy,
  conflictPrompt,
  createTabsStore,
  createWindowActionUi,
  currentPath,
  detailsOpen,
  detailsWidth,
  diskTreeTargetFromPath,
  dualPaneEnabled,
  floatingLauncher,
  focusExplorerWindow,
  goBack,
  goForward,
  HOME_VIEW_PATH,
  isSettingsView,
  isTrashView,
  isVirtualView,
  launcherOpen,
  minimizeToTray,
  navigate,
  notifyLauncherWindowFocused,
  openWindowCount,
  openWindows,
  parseVirtualShellNamespaceArg,
  propertiesEntry,
  quickLookEntry,
  quickSearchEnabled,
  refreshKnownFolderShortcuts,
  registerTabsStore,
  registerWindowActionUi,
  registerWorkspaceDropRef,
  removeExplorerWindow,
  scheduleStartupUpdateCheck,
  setDetailsWidth,
  setFocusedWindowId,
  setSidebarWidth,
  shortcutRecording,
  sidebarOpen,
  sidebarWidth,
  TabsStoreProvider,
  unregisterTabsStore,
  unregisterWindowActionUi,
  updateStatus,
  WindowActionUiProvider,
  windowBackdrop,
  WindowIdProvider,
  workspaceSplitDropSide,
  workspaceSwapDropSide,
  type ExplorerWindowSpec,
  type PaneId,
} from "./src/store";
import { Icon, Text } from "./src/ui";

function App(props: { windowId: string; onCloseWindow: () => void }) {
  let pathInput: InputRef | undefined;
  let searchInput: InputRef | undefined;
  let hoveredPane: PaneId | null = null;

  bindExplorerWindowKeymaps({
    windowId: props.windowId,
    getPathInput: () => pathInput,
    getSearchInput: () => searchInput,
    onCloseWindow: props.onCloseWindow,
  });

  let lastRenameRoute = "";
  effect(() => {
    const route = `${activeTabId()}|${currentPath()}`;
    if (lastRenameRoute && route !== lastRenameRoute) {
      cancelInlineRename();
    }
    lastRenameRoute = route;
  });

  const hasBackdrop = () => windowBackdrop() !== "none";
  cleanup(() => registerWorkspaceDropRef(null));

  const handleWindowMouseUp = (e: MouseEvent) => {
    const allowed =
      shortcutRecording() === null &&
      activeDialog() === null &&
      conflictPrompt() === null &&
      propertiesEntry() === null &&
      quickLookEntry() === null &&
      !launcherOpen();
    const action = resolveMouseNavigationAction(e, allowed);
    if (!action) return;
    const targetPane = dualPaneEnabled() && hoveredPane ? hoveredPane : undefined;
    if (action === "back") {
      goBack(targetPane);
    } else {
      goForward(targetPane);
    }
  };

  return (
    <View
      testID={`explorer-window-${props.windowId}`}
      onTouchStartCapture={() => setFocusedWindowId(props.windowId)}
      onMouseUp={handleWindowMouseUp}
      class={hasBackdrop() ? "relative flex-1 bg-background/65" : "relative flex-1 bg-background"}
    >
      <If when={canNavigateFileList()}>
        <FileListKeymap />
      </If>
      <If when={canToggleQuickLook()}>
        <QuickLookSpaceKey />
      </If>
      {/* Row 1: Custom TitleBar with Sidebar toggle + Horizontal Tabs + circular New Tab */}
      <TopTabTitleBar onCloseLastTab={props.onCloseWindow} />

      {/* Row 2: Back/Forward/Up/Refresh + Full-width Pill Breadcrumb/Search Bar + Pane Toggles */}
      <AddressBar
        onPathInputRef={(r) => (pathInput = r)}
        onSearchInputRef={(r) => (searchInput = r)}
      />

      {/* Main Shell: Sidebar | Content Canvas */}
      <ResizablePanelGroup
        axis="horizontal"
        class="flex-1 min-h-0"
        handleClass="bg-border group-hover:bg-primary/50 group-active:bg-primary transition-colors"
        handleThumbClass="h-8 w-[3px] rounded-full bg-muted-foreground opacity-0 group-hover:opacity-50 transition"
        handleAccessibilityLabel={t("app.resizeSidebar")}
      >
        <ResizablePanel
          fixed
          visible={sidebarOpen()}
          size={sidebarWidth()}
          minSize={196}
          maxSize={340}
          onResize={({ size }) => setSidebarWidth(size)}
        >
          <If when={sidebarOpen()}>
            <Sidebar />
          </If>
        </ResizablePanel>

        <ResizablePanel minSize={420}>
          <View class={hasBackdrop() ? "flex-1 min-w-0 bg-card/90" : "flex-1 min-w-0 bg-card"}>
            <AppErrorBoundary scope="workspace" onGoHome={() => navigate(HOME_VIEW_PATH)}>
              <If
                when={isSettingsView(currentPath())}
                else={
                  <If
                    when={isTrashView(currentPath())}
                    else={
                      <If
                        when={diskTreeTargetFromPath(currentPath())}
                        else={
                          <View class="flex-1 min-h-0">
                            <If when={!isVirtualView(currentPath())}>
                              <CommandBar />
                            </If>

                            <View
                              ref={(r) => registerWorkspaceDropRef(r)}
                              class="relative flex-1 min-h-0 min-w-0"
                            >
                              <ResizablePanelGroup
                                axis="horizontal"
                                class="flex-1 min-h-0"
                                handleClass="bg-border group-hover:bg-primary/50 group-active:bg-primary transition-colors"
                                handleThumbClass="h-8 w-[3px] rounded-full bg-muted-foreground opacity-0 group-hover:opacity-50 transition"
                                handleAccessibilityLabel={t("app.resizePane")}
                              >
                                <ResizablePanel minSize={260}>
                                  <FileListView
                                    pane="left"
                                    onHoverChange={(hovered) => {
                                      if (hovered) hoveredPane = "left";
                                      else if (hoveredPane === "left") hoveredPane = null;
                                    }}
                                  />
                                </ResizablePanel>

                                <ResizablePanel visible={dualPaneEnabled()} minSize={260}>
                                  <If when={dualPaneEnabled()}>
                                    <FileListView
                                      pane="right"
                                      onHoverChange={(hovered) => {
                                        if (hovered) hoveredPane = "right";
                                        else if (hoveredPane === "right") hoveredPane = null;
                                      }}
                                    />
                                  </If>
                                </ResizablePanel>

                                <ResizablePanel
                                  fixed
                                  visible={detailsOpen()}
                                  size={detailsWidth()}
                                  minSize={220}
                                  maxSize={380}
                                  onResize={({ size }) => setDetailsWidth(size)}
                                >
                                  <If when={detailsOpen()}>
                                    <DetailsPane />
                                  </If>
                                </ResizablePanel>
                              </ResizablePanelGroup>

                              <If when={workspaceSplitDropSide() ?? workspaceSwapDropSide()}>
                                {(side) => {
                                  const isSwap = () => workspaceSwapDropSide() !== null;
                                  return (
                                    <View
                                      testID="tab-split-drop-preview"
                                      style={{ pointerEvents: "none" }}
                                      class={`absolute inset-y-2 z-20 items-center justify-center rounded-xl border-2 border-dashed border-primary bg-primary/10 ${
                                        side() === "left"
                                          ? "left-2 right-1/2 mr-1"
                                          : "left-1/2 right-2 ml-1"
                                      }`}
                                    >
                                      <View class="flex-row items-center gap-2 rounded-lg border border-primary/40 bg-popover px-4 py-2.5 shadow-lg">
                                        <Icon
                                          name={isSwap() ? "arrow-left-right" : "columns-2"}
                                          size={16}
                                          tone="primary"
                                        />
                                        <Text class="text-xs font-semibold text-foreground">
                                          {isSwap()
                                            ? t("app.dropSwapPanes")
                                            : side() === "left"
                                              ? t("app.dropSplitLeft")
                                              : t("app.dropSplitRight")}
                                        </Text>
                                      </View>
                                    </View>
                                  );
                                }}
                              </If>
                            </View>

                            <ShelfPanel />
                            <ServiceUpdateBanner />
                            <TransferProgressBanner />
                            <StatusBar />
                          </View>
                        }
                      >
                        {(root) => (
                          <View class="flex-1 min-h-0">
                            <DiskTreeView tabId={activeTabId()} rootPath={root()} />
                            <TransferProgressBanner />
                          </View>
                        )}
                      </If>
                    }
                  >
                    <TrashView />
                  </If>
                }
              >
                <SettingsView />
              </If>
            </AppErrorBoundary>
          </View>
        </ResizablePanel>
      </ResizablePanelGroup>

      <ExplorerDialogs />
      <BatchRenameDialog />
      <TransferConflictDialog />
      <FileDragGhost />
      <PropertiesDialog />
      <AppErrorBoundary scope="quick-look">
        <QuickLookModal />
      </AppErrorBoundary>
      <AppErrorBoundary scope="launcher">
        <QuickLauncherModal />
      </AppErrorBoundary>
      <ReleaseNotesModal />
      <ToastStack />
    </View>
  );
}

function ExplorerWindow(props: { spec: ExplorerWindowSpec; onQuitRequested: () => void }) {
  const { spec } = props;
  const tabsStore = createTabsStore({
    windowId: spec.id,
    initialPath: spec.initialPath,
    selectPath: spec.selectPath,
    initialTab: spec.initialTab,
    isPrimary: spec.isPrimary,
    skipSessionRestore: spec.skipSessionRestore,
  });
  const actionUi = createWindowActionUi();
  registerTabsStore(spec.id, tabsStore);
  registerWindowActionUi(spec.id, actionUi);

  cleanup(() => {
    unregisterTabsStore(spec.id, tabsStore);
    unregisterWindowActionUi(spec.id, actionUi);
    cleanupWindowDragRefs(spec.id);
    cleanupWindowShelf(spec.id);
    closeReleaseNotesModal(spec.id);
  });

  const isSoleWindow = () => openWindowCount() <= 1;

  const handleCloseWindow = () => {
    if (!isSoleWindow()) {
      removeExplorerWindow(spec.id);
      return;
    }
    if (minimizeToTray()) {
      Window.get(spec.id)?.hide();
      return;
    }
    if (activeTaskCount() <= 0) {
      cancelUpdateDownload();
      Window.get(spec.id)?.close();
      return;
    }
    props.onQuitRequested();
  };

  return (
    <Window
      id={spec.id}
      title="VeloFiles"
      titleBar={{ style: "hidden", height: 40 }}
      defaultSize={{ width: 1220, height: 780 }}
      minSize={{ width: 820, height: 520 }}
      defaultPosition={spec.defaultPosition}
      restoreBounds={Boolean(spec.isPrimary)}
      backdrop={windowBackdrop()}
      closeOnPress={
        !isSoleWindow() ||
        (!minimizeToTray() && activeTaskCount() === 0 && updateStatus() !== "downloading")
      }
      onFocusChange={(e) => {
        if (e.focused) {
          setFocusedWindowId(spec.id);
          refreshKnownFolderShortcuts();
          bumpGitRefreshSeq();
        }
      }}
      onOpenChange={(e) => {
        if (!e.open && !isSoleWindow()) {
          removeExplorerWindow(spec.id);
        }
      }}
      onClosePress={handleCloseWindow}
    >
      <WindowIdProvider value={spec.id}>
        <TabsStoreProvider value={tabsStore}>
          <WindowActionUiProvider value={actionUi}>
            <AppErrorBoundary scope="window">
              <App windowId={spec.id} onCloseWindow={handleCloseWindow} />
            </AppErrorBoundary>
          </WindowActionUiProvider>
        </TabsStoreProvider>
      </WindowIdProvider>
    </Window>
  );
}

function Root() {
  installGlobalErrorLogging(nshManifest.version);

  // If Windows invoked VeloFiles via Folder\shell\open\command for a virtual Shell namespace
  // (e.g. Control Panel `::{26EE0668-A00A-44D7-9371-BEB064C98683}`), forward directly to native
  // Windows Explorer and exit without mounting any VeloFiles window.
  const coldLaunchArgs = (() => {
    try {
      return OsShell.launchArgs?.() ?? [];
    } catch {
      return [];
    }
  })();
  const coldVirtualShellTarget = parseVirtualShellNamespaceArg(coldLaunchArgs);
  if (coldVirtualShellTarget) {
    logInfo("app", `Forwarding Windows shell target "${coldVirtualShellTarget}" to Explorer`);
    try {
      OsShell.openInSystemExplorer?.(coldVirtualShellTarget);
    } catch (err) {
      logWarn("app", `Failed to forward "${coldVirtualShellTarget}" to Explorer`, err);
    }
    Application.quit();
    return null;
  }

  applyCurrentAppearance();
  prewarmCommonSystemIcons();
  scheduleStartupUpdateCheck();

  const showActiveWindow = () => {
    focusExplorerWindow();
  };

  const requestAppQuit = () => {
    if (activeTaskCount() <= 0) {
      cancelUpdateDownload();
      Application.quit();
      return;
    }
    showActiveWindow();
    void confirmQuitIfBusy().then((allowQuit) => {
      if (allowQuit) {
        cancelUpdateDownload();
        Application.quit();
      } else {
        Application.cancelQuitRequest();
      }
    });
  };

  setupAppRuntime({
    showActiveWindow,
    requestAppQuit,
    updateBadgeIcon: appUpdateIcon,
  });

  return (
    <>
      <Each of={openWindows()} key={(w) => w.id}>
        {(spec) => <ExplorerWindow spec={spec()} onQuitRequested={requestAppQuit} />}
      </Each>

      <Window
        id="launcher"
        title={t("app.quickLauncherTitle")}
        open={desktopAvailable && quickSearchEnabled() && floatingLauncher() && launcherOpen()}
        kind="popup"
        frame="none"
        level="floating"
        movable
        maximizable={false}
        resizable={false}
        taskbar={false}
        transparent
        backdrop="none"
        shadow={false}
        closeOnEscape
        closeOnBlur
        defaultSize={{ width: 712, height: 562 }}
        defaultPosition="center"
        restoreBounds
        onOpenChange={(e) => {
          if (!e.open) closeLauncher();
        }}
        onFocusChange={(e) => {
          if (e.focused) notifyLauncherWindowFocused();
        }}
      >
        <QuickLauncherPanel standalone />
      </Window>
    </>
  );
}

mount(() => <Root />);
