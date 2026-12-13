// E2E tests for Dual Pane, Tab session & drag-split, Grid/Details views, Context menus, Sidebar, and truncation.
import { expect, open, test } from "nsh/test";
import { FileSystem } from "explorer-fs";
import { OsShell } from "os-shell";
import { computeBreadcrumbLayout } from "../src/components/AddressBar";
import {
  adjacentTabId,
  createTabDoubleClickDetector,
  createTabWheelStepper,
  shouldMiddleClickCloseTab,
} from "../src/components/tabBarInteractions";
import {
  hitTestDetailsRows,
  hitTestGridRows,
  mergeMarqueeSelection,
} from "../src/components/file-list/marqueeSelection";
import { folderTitleFromPath, formatBytes } from "../src/format";
import {
  clearPinnedShellVerbs,
  drives,
  gridSizeForPath,
  movePinnedShellVerb,
  pinnedShellVerbs,
  rememberFolderView,
  reorderPinnedShellVerb,
  setFolderGridSize,
  setFolderViewMode,
  setRememberFolderView,
  supportsColumnsViewForPath,
  togglePinnedShellVerb,
  viewModeForPath,
} from "../src/store";
import { APP_ENTRY, DESKTOP, enterFolder } from "./testHelpers";

test("toggles Dual Pane mode on and off", async () => {
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");

  await app.press("label:Dual pane >> nth=0");
  await app.waitFor("label:Close second pane");
  await app.waitFor("id:pane-right");

  await app.press("label:Close second pane");
  await app.waitFor("label:Close second pane", { state: "gone" });

  // Regression: toggling Dual Pane on -> off while in Grid view must not loop gridColumnCount effects
  await app.press("label:Grid view >> nth=0");
  await app.waitFor("id:pane-left-grid");
  await app.press("label:Dual pane >> nth=0");
  await app.waitFor("id:pane-right");
  await app.press("label:Dual pane >> nth=0");
  await app.waitFor("id:pane-right", { state: "gone" });
  await app.waitFor("id:pane-left-grid");
});

test("reopens closed tabs with Ctrl+Shift+T, toggles startup restore in Settings, and restores saved session", async () => {
  const curDir = FileSystem.currentDir();
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");

  // Open two folder tabs (`src` then `ext`), close both, and reopen LIFO with Ctrl+Shift+T
  await app.press("label:New tab");
  await app.waitFor("Recent locations");
  await enterFolder(app, curDir + "\\src");
  await app.waitFor("label:store");

  await app.press("label:New tab");
  await app.waitFor("Recent locations");
  await enterFolder(app, curDir + "\\ext");
  await app.waitFor("label:disk-tree");

  await app.press("label:Close ext tab");
  await app.waitFor("label:store");

  await app.press("label:Close src tab");
  await app.waitFor("App.tsx");

  await app.keyboard.press("mod+shift+t");
  await app.waitFor("label:store");

  await app.keyboard.press("mod+shift+t");
  await app.waitFor("label:disk-tree");

  // Search for "restore tabs" in Settings and toggle the switch cleanly
  await app.press("label:Settings");
  await app.waitFor("id:settings-view");
  await app.type("id:settings-search-input", "restore tabs");
  await app.waitFor("Restore tabs on startup");
  await app.press("label:Restore tabs on startup");
  await app.press("label:Restore tabs on startup");
  await app.press("label:Close Settings tab");
  await app.waitFor("id:settings-view", { state: "gone" });

  // Verify saved tab session hydration on startup
  const savedApp = await open(APP_ENTRY, {
    ...DESKTOP,
    storage: {
      "explorer.session.v1": JSON.stringify({
        activeIndex: 1,
        tabs: [
          {
            pinned: true,
            dualPane: false,
            activePane: "left",
            leftPath: curDir,
            rightPath: curDir,
          },
          {
            pinned: false,
            dualPane: false,
            activePane: "left",
            leftPath: curDir + "\\src",
            rightPath: curDir,
          },
        ],
      }),
    },
  });
  await savedApp.waitFor("label:store");
  await savedApp.waitFor(`label:Unpin ${folderTitleFromPath(curDir)} tab`);
});

test("constrains long unbroken filenames inside Grid view cards without overlapping neighbors", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(curDir + "\\.nsh", "grid-wrap-e2e-" + Date.now());
  try {
    const f1 = "46abbc885a643700841f745f52c1559243700841f745f52c.gif";
    const f2 = "2024-02-24-185137-very-long-screenshot-filename.jpg";
    const f3 = "微信图片_20240821224930_超长文件名测试.png";
    FileSystem.createFile(root, f1);
    FileSystem.createFile(root, f2);
    FileSystem.createFile(root, f3);

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor(`label:${f1}`);

    await app.press("label:Grid view >> nth=0");
    await app.waitFor("id:pane-left-grid");
    await app.waitFor(`label:${f3}`);

    const c1 = app.layout(`label:${f1}`);
    const c2 = app.layout(`label:${f2}`);
    const c3 = app.layout(`label:${f3}`);
    const t1 = app.layout(`text:${f1}`);
    const t2 = app.layout(`text:${f2}`);
    const t3 = app.layout(`text:${f3}`);

    expect(c1).not.toBeNull();
    expect(c2).not.toBeNull();
    expect(c3).not.toBeNull();
    expect(t1).not.toBeNull();
    expect(t2).not.toBeNull();
    expect(t3).not.toBeNull();

    // Adjacent grid cards in the same row must not overlap
    const sortedCards = [c1!, c2!, c3!].sort((a, b) => a.x - b.x);
    expect(sortedCards[0].x + sortedCards[0].width).toBeLessThanOrEqual(sortedCards[1].x + 0.5);
    expect(sortedCards[1].x + sortedCards[1].width).toBeLessThanOrEqual(sortedCards[2].x + 0.5);

    // Every filename Text node must stay strictly inside its own card width
    for (const [card, txt] of [
      [c1!, t1!],
      [c2!, t2!],
      [c3!, t3!],
    ]) {
      expect(txt.x).toBeGreaterThanOrEqual(card.x - 0.5);
      expect(txt.x + txt.width).toBeLessThanOrEqual(card.x + card.width + 0.5);
      expect(txt.width).toBeLessThanOrEqual(card.width);
    }

    // Inline rename works directly inside Grid view tile without opening a dialog
    await app.press(`label:${f1}`);
    await app.keyboard.press("f2");
    await app.waitFor("id:inline-rename-input");
    expect(app.shows("id:dialog-name-input")).toBe(false);
    await app.keyboard.press("mod+a");
    await app.keyboard.press("backspace");
    await app.type("id:inline-rename-input", "renamed-grid-pic.gif");
    await app.submit("id:inline-rename-input");
    await app.waitFor("id:inline-rename-input", { state: "gone" });
    await app.waitFor("label:renamed-grid-pic.gif");
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("remembers view mode and sort per folder while un-customized folders default to Details", async () => {
  const curDir = FileSystem.currentDir();
  const stamp = Date.now();
  const root = FileSystem.createDir(curDir + "\\.nsh", "per-folder-view-e2e-" + stamp);
  try {
    const dirA = FileSystem.createDir(root, "gallery");
    const dirB = FileSystem.createDir(root, "docs");
    FileSystem.createFile(dirA, "photo.txt");
    FileSystem.createFile(dirB, "notes.txt");

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");

    // 1. Open gallery (starts in default Details view), switch it to Grid view
    await enterFolder(app, dirA);
    await app.waitFor("id:pane-left-list");
    await app.press("label:Grid view >> nth=0");
    await app.waitFor("id:pane-left-grid");

    // 2. Navigate to docs -> remains in default Details view (unaffected by gallery)
    await enterFolder(app, dirB);
    await app.waitFor("id:pane-left-list");
    await app.waitFor("label:notes.txt");

    // 3. Return to gallery -> remembers Grid view automatically
    await enterFolder(app, dirA);
    await app.waitFor("id:pane-left-grid");
    await app.waitFor("label:photo.txt");
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("supports CommandBar View menu (icon sizes, compact view, show extensions) and Sort Group by per folder", async () => {
  const curDir = FileSystem.currentDir();
  const stamp = Date.now();
  const root = FileSystem.createDir(curDir + "\\.nsh", "sort-view-menus-e2e-" + stamp);
  try {
    const dirA = FileSystem.createDir(root, "workspace");
    const dirB = FileSystem.createDir(root, "plain");
    FileSystem.createDir(dirA, "SubFolder");
    FileSystem.createFile(dirA, "alpha.txt");
    FileSystem.createFile(dirA, "photo.png");
    FileSystem.createFile(dirB, "readme.txt");

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enterFolder(app, dirA);
    await app.waitFor("label:alpha.txt");

    // 1. Toggle Compact view from View menu and verify Details row height shrinks
    const normalRow = app.layout("label:alpha.txt");
    expect(normalRow).not.toBeNull();

    await app.press("id:view-menu-trigger");
    await app.waitFor("label:Compact view");
    await app.press("label:Compact view");

    const compactRow = app.layout("label:alpha.txt");
    expect(compactRow).not.toBeNull();
    expect(compactRow!.height).toBeLessThan(normalRow!.height);

    // Restore normal density
    await app.press("id:view-menu-trigger");
    await app.waitFor("label:Compact view");
    await app.press("label:Compact view");

    // 2. Toggle File name extensions off via View -> Show -> File name extensions
    await app.press("id:view-menu-trigger");
    await app.waitFor("Show");
    await app.press("Show");
    await app.waitFor("label:File name extensions");
    await app.press("label:File name extensions");
    await app.waitFor("text:alpha");
    expect(app.shows("text:alpha.txt")).toBe(false);

    // Turn extensions back on so later tests keep default state
    await app.press("id:view-menu-trigger");
    await app.waitFor("Show");
    await app.press("Show");
    await app.waitFor("label:File name extensions");
    await app.press("label:File name extensions");
    await app.waitFor("text:alpha.txt");

    // 3. Switch Grid icon sizes via View menu (Extra large vs Small) and check card widths
    await app.press("id:view-menu-trigger");
    await app.waitFor("label:Extra large icons");
    await app.press("label:Extra large icons");
    await app.waitFor("id:pane-left-grid");
    const xlCard = app.layout("label:alpha.txt");
    expect(xlCard).not.toBeNull();

    await app.press("id:view-menu-trigger");
    await app.waitFor("label:Small icons");
    await app.press("label:Small icons");
    await app.waitFor("label:alpha.txt");
    const smCard = app.layout("label:alpha.txt");
    expect(smCard).not.toBeNull();
    expect(smCard!.width).toBeLessThan(xlCard!.width);

    // Return to Details view before testing Group by
    await app.press("id:view-menu-trigger");
    await app.waitFor("label:Details");
    await app.press("label:Details");
    await app.waitFor("id:pane-left-list");

    // 4. Enable Sort -> Group by -> Type in dirA and verify group headers render
    await app.press("id:sort-menu-trigger");
    await app.waitFor("Group by");
    await app.press("Group by");
    await app.waitFor("label:Type >> nth=1");
    await app.press("label:Type >> nth=1");
    await app.waitFor("id:group-section-header >> nth=0");
    expect(app.texts()).toContain("Folder");
    expect(app.texts()).toContain("PNG File");
    expect(app.texts()).toContain("TXT File");

    // 4b. Clicking a group header collapses its rows while keeping the header & count; clicking again expands it
    await app.press("label:Toggle TXT File group");
    await app.waitFor("label:alpha.txt", { state: "gone" });
    expect(app.shows("label:photo.png")).toBe(true);
    await app.press("label:Toggle TXT File group");
    await app.waitFor("label:alpha.txt");

    // 4c. Right-clicking a group header offers Collapse all groups / Expand all groups
    await app.rightClick("label:Toggle Folder group");
    await app.waitFor("label:Collapse all groups");
    await app.press("label:Collapse all groups");
    await app.waitFor("label:alpha.txt", { state: "gone" });
    await app.waitFor("label:photo.png", { state: "gone" });
    await app.rightClick("label:Toggle Folder group");
    await app.waitFor("label:Expand all groups");
    await app.press("label:Expand all groups");
    await app.waitFor("label:alpha.txt");
    await app.waitFor("label:photo.png");

    // 5. Group by is remembered per folder: dirB has no group headers, returning to dirA restores them
    await enterFolder(app, dirB);
    await app.waitFor("label:readme.txt");
    expect(app.shows("id:group-section-header")).toBe(false);

    await enterFolder(app, dirA);
    await app.waitFor("id:group-section-header >> nth=0");

    // Clear grouping back to (None)
    await app.press("id:sort-menu-trigger");
    await app.waitFor("Group by");
    await app.press("Group by");
    await app.waitFor("label:(None)");
    await app.press("label:(None)");
    await app.waitFor("id:group-section-header", { state: "gone" });
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("supports independent Dual Pane navigation, inline path editing, per-pane views, sync, and swap", async () => {
  const curDir = FileSystem.currentDir();
  const stamp = Date.now();
  const root = FileSystem.createDir(curDir + "\\.nsh", "dual-pane-ux-e2e-" + stamp);
  try {
    const dirA = FileSystem.createDir(root, "left-side");
    const dirB = FileSystem.createDir(root, "right-side");
    FileSystem.createFile(dirA, "left-only.txt");
    FileSystem.createFile(dirB, "right-only.txt");

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enterFolder(app, dirA);
    await app.waitFor("label:left-only.txt");

    // 1. Open Dual Pane -> both independent headers appear
    await app.press("label:Dual pane >> nth=0");
    await app.waitFor("id:pane-left-header");
    await app.waitFor("id:pane-right-header");

    // 2. Edit right pane's inline path directly -> right moves to dirB while left stays at dirA
    await app.press("label:Edit right pane path");
    await app.waitFor("id:pane-right-path-input");
    await app.keyboard.press("backspace");
    await app.type("id:pane-right-path-input", dirB);
    await app.keyboard.press("enter");
    await app.waitFor("label:right-only.txt");
    expect(app.shows("label:left-only.txt")).toBe(true);

    // 3. Toggle left pane to Grid view independently while right pane remains in Details view
    await app.press("label:Toggle left pane view");
    await app.waitFor("id:pane-left-grid");
    await app.waitFor("id:pane-right-list");

    // 4. Swap panes -> dirA (Grid) moves to right, dirB (Details) moves to left
    await app.press("label:Swap panes");
    await app.waitFor("id:pane-right-grid");
    await app.waitFor("id:pane-left-list");

    // 5. Per-pane Up and Back work directly on right pane
    await app.press("label:right pane up");
    await app.waitFor("label:left-side");
    await app.press("label:right pane back");
    await app.waitFor("id:pane-right-grid");

    // 6. Sync left pane (dirB) to right -> right navigates to dirB (Details)
    await app.press("label:Sync left pane to right");
    await app.waitFor("id:pane-right-list");

    // Close Dual Pane cleanly
    await app.press("label:Close second pane");
    await app.waitFor("id:pane-right-header", { state: "gone" });
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("drags a top tab onto another tab or workspace half to split into Dual Pane and detaches back", async () => {
  const curDir = FileSystem.currentDir();
  const stamp = Date.now();
  const root = FileSystem.createDir(curDir + "\\.nsh", "tab-drag-split-e2e-" + stamp);
  try {
    const dirA = FileSystem.createDir(root, "tab-alpha");
    const dirB = FileSystem.createDir(root, "tab-beta");
    FileSystem.createFile(dirA, "alpha-item.txt");
    FileSystem.createFile(dirB, "beta-item.txt");

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");

    // Tab 1 -> tab-alpha
    await enterFolder(app, dirA);
    await app.waitFor("label:alpha-item.txt");

    // Tab 2 -> tab-beta
    await app.press("label:New tab");
    await app.waitFor("Recent locations");
    await enterFolder(app, dirB);
    await app.waitFor("label:beta-item.txt");

    // Switch back to Tab 1 (tab-alpha)
    await app.press("role:tab[tab-alpha]");
    await app.waitFor("label:alpha-item.txt");

    // 1. Drag Tab 2 (tab-beta) horizontally left onto the left half of Tab 1 (tab-alpha) -> reorders tabs
    const tabA = app.layout("role:tab[tab-alpha]")!;
    const tabB = app.layout("role:tab[tab-beta]")!;
    expect(tabA).not.toBeNull();
    expect(tabB).not.toBeNull();
    expect(tabA.x).toBeLessThan(tabB.x);
    await app.drag("role:tab[tab-beta]", {
      x: tabA.x + 12 - (tabB.x + tabB.width / 2),
      y: tabA.y + tabA.height / 2 - (tabB.y + tabB.height / 2),
    });

    await app.waitUntil(() => {
      const a = app.layout("role:tab[tab-alpha]");
      const b = app.layout("role:tab[tab-beta]");
      return Boolean(a && b && b.x < a.x);
    });

    // Drag tab-beta back to the right edge of tab-alpha -> restores original order
    const tabA2 = app.layout("role:tab[tab-alpha]")!;
    const tabBReordered = app.layout("role:tab[tab-beta]")!;
    await app.drag("role:tab[tab-beta]", {
      x: tabA2.x + tabA2.width - 8 - (tabBReordered.x + tabBReordered.width / 2),
      y: tabA2.y + tabA2.height / 2 - (tabBReordered.y + tabBReordered.height / 2),
    });
    await app.waitUntil(() => {
      const a = app.layout("role:tab[tab-alpha]");
      const b = app.layout("role:tab[tab-beta]");
      return Boolean(a && b && a.x < b.x);
    });

    // 1b. Drag Tab 2 (tab-beta) onto center of Tab 1 (tab-alpha) and dwell ~400ms -> merges into Dual Pane
    const tabA3 = app.layout("role:tab[tab-alpha]")!;
    const tabB3 = app.layout("role:tab[tab-beta]")!;
    await app.dragAndHold("role:tab[tab-beta]", {
      x: tabA3.x + tabA3.width / 2 - (tabB3.x + tabB3.width / 2),
      y: tabA3.y + tabA3.height / 2 - (tabB3.y + tabB3.height / 2),
    });
    await app.waitFor("Split with tab-alpha");
    await app.drop();

    await app.waitFor("id:pane-right-header");
    await app.waitFor("role:tab[tab-alpha | tab-beta]");
    await app.waitFor("label:alpha-item.txt");
    await app.waitFor("label:beta-item.txt");
    expect(app.shows("role:tab[tab-beta]")).toBe(false);

    // 2. Detach right pane back into its own standalone tab
    await app.press("label:Open right pane as new tab");
    await app.waitFor("id:pane-right-header", { state: "gone" });
    await app.waitFor("role:tab[tab-alpha]");
    await app.waitFor("role:tab[tab-beta]");
    await app.waitFor("label:beta-item.txt");

    // 3. Switch to tab-alpha and drag tab-beta down into the LEFT half of the workspace
    await app.press("role:tab[tab-alpha]");
    await app.waitFor("label:alpha-item.txt");
    const tabB2 = app.layout("role:tab[tab-beta]")!;
    const pane = app.layout("id:pane-left")!;
    expect(tabB2).not.toBeNull();
    expect(pane).not.toBeNull();

    await app.drag("role:tab[tab-beta]", {
      x: pane.x + pane.width * 0.25 - (tabB2.x + tabB2.width / 2),
      y: pane.y + pane.height * 0.5 - (tabB2.y + tabB2.height / 2),
    });

    await app.waitFor("id:pane-right-header");
    await app.waitFor("role:tab[tab-beta | tab-alpha]");
    await app.waitFor("label:alpha-item.txt");
    await app.waitFor("label:beta-item.txt");
    await app.waitFor("label:left pane: tab-beta");
    await app.waitFor("label:right pane: tab-alpha");

    // 4. Drag right pane header STRAIGHT UP into empty space of the top tab bar -> detaches tab-alpha
    const rightHeader = app.layout("id:pane-right-header")!;
    expect(rightHeader).not.toBeNull();
    await app.drag("id:pane-right-header", {
      x: 0,
      y: 20 - (rightHeader.y + rightHeader.height / 2),
    });

    await app.waitFor("id:pane-right-header", { state: "gone" });
    await app.waitFor("role:tab[tab-alpha]");
    await app.waitFor("role:tab[tab-beta]");
    await app.waitFor("label:alpha-item.txt");
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

/**
 * Labels the native Windows shell itself contributes for `paths`. Packaged `IExplorerCommand`
 * extensions (e.g. Windows Terminal's "Open in Terminal" on folder backgrounds) are promoted onto
 * the primary menu as soon as the async COM query resolves, so "VeloFiles has no built-in item"
 * assertions must skip labels the machine's own shell provides.
 */
async function nativeShellMenuLabels(paths: string[], background: boolean): Promise<Set<string>> {
  const menu = await OsShell.queryShellMenu(paths, background, false);
  try {
    const labels = new Set<string>();
    const walk = (items: unknown) => {
      if (!Array.isArray(items)) return;
      for (const item of items as { label?: string; children?: unknown }[]) {
        if (item.label) labels.add(item.label);
        walk(item.children);
      }
    };
    walk(JSON.parse(menu.itemsJson));
    return labels;
  } finally {
    if (menu.sessionId > 0) OsShell.releaseShellMenu(menu.sessionId);
  }
}

test("context menu shows quick-action bar, type-specific actions, and More options shell extensions", async () => {
  const root = FileSystem.createDir(
    FileSystem.currentDir() + "\\.nsh",
    "ctx-menu-test-" + Date.now(),
  );
  try {
    const imgPath = FileSystem.createFile(root, "wallpaper.png");
    FileSystem.createFile(root, "script.bat");
    FileSystem.createFile(root, "shortcut.lnk");
    FileSystem.createFile(root, "pack.zip");

    const fileShellLabels = await nativeShellMenuLabels([imgPath], false);
    const blankShellLabels = await nativeShellMenuLabels([root], true);

    const app = await open(APP_ENTRY, DESKTOP);
    const expectNoBuiltIn = (label: string, shellLabels: Set<string>) => {
      if (shellLabels.has(label)) return;
      expect(app.shows(`label:${label}`)).toBe(false);
    };
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:wallpaper.png");

    // 1. Image file context menu: top quick-action icon bar + Set as desktop background + More options
    await app.rightClick("label:wallpaper.png");
    await app.waitFor("label:Cut");
    await app.waitFor("label:Copy");
    await app.waitFor("label:Rename");
    await app.waitFor("label:Copy path");
    await app.waitFor("label:Move to Recycle Bin…");
    await app.waitFor("label:Set as desktop background");
    await app.waitFor("label:Properties");
    await app.waitFor("More options");
    expectNoBuiltIn("Open in VS Code", fileShellLabels);
    expectNoBuiltIn("Calculate size", fileShellLabels);
    expectNoBuiltIn("Open in Terminal", fileShellLabels);
    expectNoBuiltIn("Reveal in File Explorer", fileShellLabels);
    expectNoBuiltIn("Delete permanently…", fileShellLabels);
    const propsBox = app.layout("label:Properties")!;
    const moreBox = app.layout("More options")!;
    expect(propsBox).not.toBeNull();
    expect(moreBox).not.toBeNull();
    expect(propsBox.y).toBeLessThan(moreBox.y);
    await app.keyboard.press("Escape");
    await app.waitFor("label:Set as desktop background", { state: "gone" });

    // 2. Batch script context menu: Run as administrator
    await app.rightClick("label:script.bat");
    await app.waitFor("label:Run as administrator");
    await app.keyboard.press("Escape");
    await app.waitFor("label:Run as administrator", { state: "gone" });

    // 3. Shortcut file context menu: Open file location
    await app.rightClick("label:shortcut.lnk");
    await app.waitFor("label:Open file location");
    await app.keyboard.press("Escape");
    await app.waitFor("label:Open file location", { state: "gone" });

    // 3b. Archive file context menu: shows Extract actions only (no Compress actions)
    await app.rightClick("label:pack.zip");
    await app.waitFor("label:Extract to “pack\\”");
    await app.waitFor("label:Extract here");
    expect(app.shows("label:Compress to ZIP")).toBe(false);
    expect(app.shows("label:Compress as…")).toBe(false);
    await app.keyboard.press("Escape");
    await app.waitFor("label:Extract to “pack\\”", { state: "gone" });

    // 4. Compact Details columns leave right-side blank gutter & support drag-resizing columns
    const rowBox = app.layout("label:wallpaper.png")!;
    const gutterBox = app.layout("id:pane-left-row-gutter >> nth=0")!;
    expect(rowBox).not.toBeNull();
    expect(gutterBox).not.toBeNull();
    expect(rowBox.width).toBeLessThanOrEqual(645);
    expect(gutterBox.width).toBeGreaterThanOrEqual(100);

    // Drag Name column resize handle +80px and verify both header & rows grow together
    await app.drag("id:col-resize-name", { x: 80, y: 0 });
    await app.waitUntil(() => (app.layout("label:wallpaper.png")?.width ?? 0) > rowBox.width + 60);
    const resizedRowBox = app.layout("label:wallpaper.png")!;
    expect(resizedRowBox.width).toBeGreaterThanOrEqual(rowBox.width + 70);
    // Drag back -80px so persisted default stays clean
    await app.drag("id:col-resize-name", { x: -80, y: 0 });
    await app.waitUntil(() => (app.layout("label:wallpaper.png")?.width ?? 9999) <= rowBox.width + 10);

    await app.rightClick("id:pane-left-row-gutter >> nth=0");
    await app.waitFor("View");
    await app.waitFor("Sort by");
    await app.waitFor("Group by");
    await app.waitFor("New");
    await app.waitFor("label:Properties");
    await app.waitFor("More options");
    expectNoBuiltIn("Open in VS Code", blankShellLabels);
    expectNoBuiltIn("Calculate all folder sizes", blankShellLabels);
    expectNoBuiltIn("Open in Terminal", blankShellLabels);
    expectNoBuiltIn("Reveal in File Explorer", blankShellLabels);
    const blankPropsBox = app.layout("label:Properties")!;
    const blankMoreBox = app.layout("More options")!;
    expect(blankPropsBox.y).toBeLessThan(blankMoreBox.y);
    await app.keyboard.press("Escape");

    // 5. Native shell menu query & release round-trip through OsShell STA thread
    const shellMenu = await OsShell.queryShellMenu([imgPath], false, false);
    expect(shellMenu.sessionId).toBeGreaterThan(0);
    const items = JSON.parse(shellMenu.itemsJson) as unknown[];
    expect(Array.isArray(items)).toBe(true);
    OsShell.releaseShellMenu(shellMenu.sessionId);

    // 6. Custom reordering of pinned shell items (store logic + Settings UI card)
    clearPinnedShellVerbs();
    togglePinnedShellVerb("verb:alpha", "Alpha Ext");
    togglePinnedShellVerb("verb:beta", "Beta Ext");
    togglePinnedShellVerb("verb:gamma", "Gamma Ext");
    expect(pinnedShellVerbs().map((v) => v.key)).toEqual([
      "verb:alpha",
      "verb:beta",
      "verb:gamma",
    ]);

    movePinnedShellVerb("verb:gamma", "up");
    expect(pinnedShellVerbs().map((v) => v.key)).toEqual([
      "verb:alpha",
      "verb:gamma",
      "verb:beta",
    ]);

    // Visible-subset reorder (e.g. inside a context menu where gamma is absent)
    movePinnedShellVerb("verb:beta", "up", ["verb:alpha", "verb:beta"]);
    expect(pinnedShellVerbs().map((v) => v.key)).toEqual([
      "verb:beta",
      "verb:alpha",
      "verb:gamma",
    ]);
    // Direct drag-to-index reorder
    reorderPinnedShellVerb("verb:gamma", 0);
    expect(pinnedShellVerbs().map((v) => v.key)).toEqual([
      "verb:gamma",
      "verb:beta",
      "verb:alpha",
    ]);
    clearPinnedShellVerbs();
    expect(pinnedShellVerbs().length).toBe(0);

    // Settings UI card for pinned context menu items is searchable and rendered
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-view");
    await app.type("id:settings-search-input", "pinned context");
    await app.waitFor("Pinned context menu items");
  } finally {
    clearPinnedShellVerbs();
    FileSystem.deleteEntries([root]);
  }
});

test("Sidebar This PC rows fill full row height and never drop rapid back-and-forth edge clicks", async () => {
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");
  await app.waitFor("id:sidebar-this-pc");

  const home = FileSystem.homeDir();
  const homeName = home.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "Home";
  const driveList = drives();
  expect(driveList.length).toBeGreaterThan(0);

  const homeSel = `id:sidebar-this-pc >> label:${homeName}`;
  const firstDrive = driveList[0];
  const driveSel = `id:sidebar-this-pc >> label:${firstDrive.label}`;
  const driveTabTitle = firstDrive.path.replace(/[\\/]+$/, "");

  await app.waitFor(homeSel);
  await app.waitFor(driveSel);

  // Full-bleed hitbox check: non-drive row button must cover the full min-h-7 (28px) row height
  const homeLayout = app.layout(homeSel);
  const driveLayout = app.layout(driveSel);
  expect(homeLayout).not.toBeNull();
  expect(driveLayout).not.toBeNull();
  expect(homeLayout!.height).toBeGreaterThanOrEqual(26);
  expect(driveLayout!.height).toBeGreaterThanOrEqual(26);

  // Rapidly click back and forth on top edge, bottom edge, and right edge of the rows
  const homeEdgePoints = [
    { x: 40, y: 2 },
    { x: 40, y: Math.max(2, Math.floor(homeLayout!.height) - 2) },
    { x: Math.max(4, Math.floor(homeLayout!.width) - 2), y: Math.floor(homeLayout!.height / 2) },
  ];
  const driveEdgePoints = [
    { x: 40, y: 2 },
    { x: 40, y: Math.max(2, Math.floor(driveLayout!.height) - 2) },
    { x: Math.max(4, Math.floor(driveLayout!.width) - 2), y: Math.floor(driveLayout!.height / 2) },
  ];

  for (let i = 0; i < homeEdgePoints.length; i++) {
    await app.press(driveSel, { position: driveEdgePoints[i] });
    expect(app.texts()[0]).toBe(driveTabTitle);

    await app.press(homeSel, { position: homeEdgePoints[i] });
    expect(app.texts()[0]).toBe(homeName);
  }

  // Hovering a This PC drive shows free/total capacity tooltip
  if (firstDrive.totalBytes > 0) {
    const expectedCapacity = `${formatBytes(firstDrive.freeBytes)} free of ${formatBytes(firstDrive.totalBytes)}`;
    await app.hover(driveSel);
    await app.wait(700);
    expect(app.texts()).toContain(expectedCapacity);
  }

  // Clicking Recycle Bin after a This PC drive must clear the sidebar-tree keyboard zone focus
  await app.press(driveSel);
  expect(app.texts()[0]).toBe(driveTabTitle);
  await app.press("label:Recycle Bin");
  expect(app.texts()[0]).toBe("Recycle Bin");

  // Clicking the This PC title navigates to Home without collapsing the section;
  // clicking the chevron toggle collapses and re-expands the section.
  await app.press("id:sidebar-this-pc-header");
  expect(app.texts()[0]).toBe("Home");
  expect(app.shows("id:sidebar-this-pc")).toBe(true);

  await app.press("id:sidebar-this-pc-toggle");
  await app.waitFor("id:sidebar-this-pc", { state: "gone" });

  await app.press("id:sidebar-this-pc-toggle");
  await app.waitFor("id:sidebar-this-pc");
});

test("TruncatedText only shows hover tooltip when text is actually truncated", async () => {
  const dirName = `trunc-tooltip-${Date.now()}`;
  const root = FileSystem.createDir(`${FileSystem.currentDir()}\\.nsh`, dirName);
  const shortName = "short.txt";
  const longName =
    "VeryLongFilenameThatDefinitelyExceedsTheDefaultDetailsNameColumnWidthByALot_HalloweenSkullPotionBottleSpookyWitchDecor.txt";
  FileSystem.writeTextFile(`${root}\\${shortName}`, "a");
  FileSystem.writeTextFile(`${root}\\${longName}`, "b");

  try {
    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");

    await enterFolder(app, root);
    await app.waitFor(shortName);
    await app.waitFor(longName);

    // Hovering a short filename that fits completely must NOT spawn a duplicate tooltip
    await app.hover(`text:${shortName}`);
    await app.wait(700);
    expect(app.texts().filter((t) => t === shortName).length).toBe(1);

    // Hovering a long truncated filename MUST show its full name in a hover tooltip
    await app.hover(`text:${longName}`);
    await app.wait(700);
    expect(app.texts().filter((t) => t === longName).length).toBeGreaterThanOrEqual(2);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("long hyphenated and underscored filenames stay bounded and single-line in Details view", async () => {
  const dirName = `details-trunc-${Date.now()}`;
  const root = FileSystem.createDir(`${FileSystem.currentDir()}\\.nsh`, dirName);
  const fLong = "win-x64_250_1203_165b886_20261203071423_portable.zip";
  const fFeat = "win-x64_feat-u1c-entry-conversion_81fd2d9_20261127211559_portable.zip";
  const fUnder = "Snapmaker_Orca_Windows_V2.3.3_portable.zip";
  const fPersian = "جهانی که من می‌شناسم.pdf";
  const dPersian = FileSystem.createDir(root, "جهانی که من می‌شناسم");
  FileSystem.writeTextFile(`${root}\\${fLong}`, "a");
  FileSystem.writeTextFile(`${root}\\${fFeat}`, "b");
  FileSystem.writeTextFile(`${root}\\${fUnder}`, "c");
  FileSystem.writeTextFile(`${root}\\${fPersian}`, "d");
  FileSystem.writeTextFile(`${dPersian}\\notes.txt`, "e");

  try {
    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");

    await enterFolder(app, root);
    await app.waitFor(`label:${fLong}`);

    // Persian/Arabic RTL filename renders unmodified (no U+2060 / NBSP breaking cursive shaping)
    const renderedTexts = app.texts();
    expect(renderedTexts).toContain(fPersian);
    expect(renderedTexts.some((t) => t.includes("\u2060"))).toBe(false);
    const persianBox = app.layout(`text:${fPersian}`);
    expect(persianBox).not.toBeNull();
    expect(persianBox!.height).toBeLessThanOrEqual(24);

    // Narrow the Name column and verify filename text stays strictly within column bounds
    await app.drag("id:col-resize-name", { x: -100, y: 0 });
    const nameHeader = app.layout("label:Sort by Name");
    const modHeader = app.layout("label:Sort by Date modified");
    const longTextBox = app.layout(`text:${fLong}`);
    const featTextBox = app.layout(`text:${fFeat}`);
    const underBox = app.layout(`text:${fUnder}`);

    expect(nameHeader).not.toBeNull();
    expect(modHeader).not.toBeNull();
    expect(longTextBox).not.toBeNull();
    expect(featTextBox).not.toBeNull();
    expect(underBox).not.toBeNull();
    expect(longTextBox!.x + longTextBox!.width).toBeLessThanOrEqual(modHeader!.x + 0.5);
    expect(featTextBox!.x + featTextBox!.width).toBeLessThanOrEqual(modHeader!.x + 0.5);
    expect(underBox!.x + underBox!.width).toBeLessThanOrEqual(modHeader!.x + 0.5);
    expect(longTextBox!.height).toBeLessThanOrEqual(24);
    expect(featTextBox!.height).toBeLessThanOrEqual(24);

    // Hovering a long hyphenated filename shows the clean unmodified name in tooltip
    await app.hover(`text:${fLong}`);
    await app.wait(700);
    expect(app.texts()).toContain(fLong);

    // Persian RTL filename stays unmodified and single-line in Columns view too
    await app.press("label:Columns view >> nth=0");
    await app.waitFor("id:columns-view");
    await app.waitFor(`text:${fPersian}`);
    expect(app.texts().some((t) => t.includes("\u2060"))).toBe(false);
    await app.press("label:Details view >> nth=0");
    await app.waitFor("id:pane-left-list");

    // Navigating into the Persian folder shows its full path in the top tab hover tooltip
    await enterFolder(app, dPersian);
    await app.waitFor("role:tab[جهانی که من می‌شناسم]");
    await app.hover("role:tab[جهانی که من می‌شناسم]");
    await app.wait(700);
    expect(app.texts()).toContain(dPersian);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("formatBytes matches Windows Explorer truncation and Home/Sidebar localize & refresh drive capacities", async () => {
  const GiB = 1024 ** 3;
  expect(formatBytes(399.9375 * GiB)).toBe("399 GB");
  expect(formatBytes(930.4218 * GiB)).toBe("930 GB");
  expect(formatBytes(50.19 * GiB)).toBe("50.1 GB");
  expect(formatBytes(9.319 * GiB)).toBe("9.31 GB");

  // Mock OsShell.drivesAsync to verify Home view & app lifecycle refresh live drive capacities
  let freeBytes = 13.1 * GiB;
  const totalBytes = 399.9375 * GiB;
  const fakeDrive = () => [
    { label: "Local Disk (D:)", path: "D:\\", totalBytes, freeBytes },
  ];

  const app = await open(APP_ENTRY, {
    ...DESKTOP,
    locale: "zh-CN",
    modules: {
      nsh: {
        "Clipboard.readFiles": () => [],
      },
      "os-shell": {
        "OsShell.drives": () => fakeDrive(),
        "OsShell.drivesAsync": () => fakeDrive(),
      },
    },
  });
  await app.waitFor("App.tsx");
  await app.press("label:主页");
  await app.waitFor("本地磁盘 (D:)");
  expect(app.texts()).toContain("13.1 GB 可用，共 399 GB");

  // Simulate external free-space change (e.g. another app freed 37 GB) and returning from background
  freeBytes = 50.19 * GiB;
  await app.setLifecycle("background");
  await app.setLifecycle("active");
  await app.waitFor("50.1 GB 可用，共 399 GB");
});

test("AddressBar collapses overflowing ancestor breadcrumbs into a dropdown and caps overly long folder names", async () => {
  const longA = "fasdfafdsafffffffffffffffffffffffffffffffffffffffffasdfasdfasdfasdfas";
  const longB = "fasdffawefdsafe4faest_very_long_leaf_folder_name_example";
  const layout = computeBreadcrumbLayout(
    [
      { label: "D:", path: "D:\\" },
      { label: "3mf", path: "D:\\3mf" },
      { label: longA, path: `D:\\3mf\\${longA}` },
      { label: longB, path: `D:\\3mf\\${longA}\\${longB}` },
    ],
    460,
  );
  // Deepest segment is always visible, leading ancestors overflow into the dropdown, and each segment is width-capped
  expect(layout.visible.length).toBeGreaterThanOrEqual(1);
  expect(layout.visible[layout.visible.length - 1].segment.label).toBe(longB);
  expect(layout.hidden.length).toBeGreaterThanOrEqual(1);
  expect(layout.visible.every((v) => v.maxTextWidth <= 360)).toBe(true);

  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(`${curDir}\\.nsh`, `crumb-ovf-${Date.now()}`);
  const mid = FileSystem.createDir(root, "parent_segment_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  const leaf = FileSystem.createDir(mid, "child_segment_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  FileSystem.writeTextFile(`${leaf}\\hello.txt`, "ok");

  try {
    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enterFolder(app, leaf);
    await app.waitFor("hello.txt");

    // Overflow button appears for the deeply nested long path and navigates back to a collapsed ancestor
    await app.waitFor("id:addressbar-overflow-btn");
    await app.press("id:addressbar-overflow-btn");
    await app.waitFor("label:.nsh");
    await app.press("label:.nsh");
    const rootName = folderTitleFromPath(root);
    await app.waitFor(`label:${rootName}`);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("marquee drag-selection selects multiple items in Details and Grid views and supports modifier modes", async () => {
  // 1. Unit checks for pure marquee geometry & modifier merge helpers
  const mkEntry = (name: string) => ({
    name,
    path: `C:\\demo\\${name}`,
    isDir: false,
    isHidden: false,
    size: 10,
    modifiedMs: 1000,
    extension: "txt",
    kind: "document" as const,
  });
  const e1 = mkEntry("a.txt");
  const e2 = mkEntry("b.txt");
  const e3 = mkEntry("c.txt");
  const detailsRows = [
    { kind: "group" as const, id: "group:g1", groupId: "g1", label: "Text", count: 3, collapsed: false },
    { kind: "entry" as const, id: e1.path, entry: e1 },
    { kind: "entry" as const, id: e2.path, entry: e2 },
    { kind: "entry" as const, id: e3.path, entry: e3 },
  ];
  // Group header is y=[2..28], e1=[28..56], e2=[56..84], e3=[84..112]
  expect(
    hitTestDetailsRows(detailsRows, { left: 100, top: 30, right: 300, bottom: 80 }, { compact: false, rowWidth: 600 }),
  ).toEqual([e1.path, e2.path]);
  // Dragging exclusively inside right-hand empty gutter does not hit entry rows
  expect(
    hitTestDetailsRows(detailsRows, { left: 650, top: 30, right: 750, bottom: 100 }, { compact: false, rowWidth: 600 }),
  ).toEqual([]);

  const gridRows = [{ kind: "items" as const, id: "row:0", items: [e1, e2, e3] }];
  expect(
    hitTestGridRows(
      gridRows,
      { left: 10, top: 10, right: 260, bottom: 100 },
      { compact: false, cols: 3, viewportWidth: 400, estimatedRowHeight: 164 },
    ),
  ).toEqual([e1.path, e2.path]);

  expect(mergeMarqueeSelection([e1.path], [e2.path, e3.path], "replace")).toEqual([e2.path, e3.path]);
  expect(mergeMarqueeSelection([e1.path, e2.path], [e2.path, e3.path], "toggle")).toEqual([e1.path, e3.path]);
  expect(mergeMarqueeSelection([e1.path], [e1.path, e2.path], "add")).toEqual([e1.path, e2.path]);

  // 2. E2E checks in Details view and Grid view
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(`${curDir}\\.nsh`, `marquee-e2e-${Date.now()}`);
  try {
    FileSystem.createFile(root, "alpha.txt");
    FileSystem.createFile(root, "beta.txt");
    FileSystem.createFile(root, "gamma.txt");

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:alpha.txt");
    await app.waitFor("label:gamma.txt");

    // Drag from the empty area of Details list up-left across alpha.txt, beta.txt, gamma.txt
    const listBox = app.layout("id:pane-left-list")!;
    const alphaBox = app.layout("label:alpha.txt")!;
    expect(listBox).not.toBeNull();
    expect(alphaBox).not.toBeNull();
    const listCenterX = listBox.x + listBox.width / 2;
    const listCenterY = listBox.y + listBox.height / 2;
    await app.dragAndHold("id:pane-left-list", {
      x: alphaBox.x + 40 - listCenterX,
      y: alphaBox.y + 4 - listCenterY,
    });
    await app.waitFor("id:pane-left-marquee");
    await app.waitFor("3 selected");
    await app.drop();
    await app.waitFor("id:pane-left-marquee", { state: "gone" });
    // Selection must stay intact after releasing mouse (blank onPress suppressed)
    expect(app.shows("3 selected")).toBe(true);

    // Switch to Grid view and marquee-select cards from empty bottom area
    await app.press("label:Grid view >> nth=0");
    await app.waitFor("id:pane-left-grid");
    await app.press("id:pane-left-grid");
    await app.waitFor("3 selected", { state: "gone" });

    const gridBox = app.layout("id:pane-left-grid")!;
    const alphaCard = app.layout("label:alpha.txt")!;
    const betaCard = app.layout("label:beta.txt")!;
    expect(gridBox).not.toBeNull();
    expect(alphaCard).not.toBeNull();
    expect(betaCard).not.toBeNull();

    const gridCenterX = gridBox.x + gridBox.width / 2;
    const gridCenterY = gridBox.y + gridBox.height / 2;
    await app.dragAndHold("id:pane-left-grid", {
      x: alphaCard.x + 20 - gridCenterX,
      y: alphaCard.y + 20 - gridCenterY,
    });
    await app.waitFor("id:pane-left-marquee");
    await app.waitFor("3 selected");
    await app.drop();
    await app.waitFor("id:pane-left-marquee", { state: "gone" });
    expect(app.shows("3 selected")).toBe(true);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("tab context menu supports Pin, Duplicate, Close left/right/other/all unpinned tabs, and Ctrl+Shift+T reopen", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(`${curDir}\\.nsh`, `tab-ops-${Date.now()}`);
  const d1 = FileSystem.createDir(root, "TabAlpha");
  const d2 = FileSystem.createDir(root, "TabBeta");
  const d3 = FileSystem.createDir(root, "TabGamma");
  const d4 = FileSystem.createDir(root, "TabDelta");

  try {
    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");

    await enterFolder(app, d1);
    await app.waitFor("label:TabAlpha");

    await app.keyboard.press("mod+t");
    await enterFolder(app, d2);
    await app.waitFor("label:TabBeta");

    await app.keyboard.press("mod+t");
    await enterFolder(app, d3);
    await app.waitFor("label:TabGamma");

    await app.keyboard.press("mod+t");
    await enterFolder(app, d4);
    await app.waitFor("label:TabDelta");

    // Pin TabAlpha so batch close protects it
    await app.rightClick("label:TabAlpha");
    await app.press("label:Pin tab");
    await app.waitFor("label:Unpin TabAlpha tab");

    // Close tabs to the right of TabGamma -> closes TabDelta
    await app.rightClick("label:TabGamma");
    await app.press("label:Close tabs to the right");
    await app.waitFor("label:TabDelta", { state: "gone" });
    expect(app.shows("label:TabAlpha")).toBe(true);
    expect(app.shows("label:TabBeta")).toBe(true);
    expect(app.shows("label:TabGamma")).toBe(true);

    // Close tabs to the left of TabGamma -> closes TabBeta, keeps pinned TabAlpha
    await app.rightClick("label:TabGamma");
    await app.press("label:Close tabs to the left");
    await app.waitFor("label:TabBeta", { state: "gone" });
    expect(app.shows("label:TabAlpha")).toBe(true);
    expect(app.shows("label:TabGamma")).toBe(true);

    // Duplicate TabGamma, then Close other tabs from pinned TabAlpha -> keeps TabAlpha
    await app.rightClick("label:TabGamma");
    await app.press("label:Duplicate tab");
    await app.waitUntil(() => app.texts().filter((txt) => txt === "TabGamma").length >= 2);

    await app.rightClick("label:TabAlpha");
    await app.press("label:Close other tabs");
    await app.waitFor("label:TabGamma", { state: "gone" });
    expect(app.shows("label:TabAlpha")).toBe(true);

    // Ctrl+Shift+T restores the most recently closed tab
    await app.keyboard.press("mod+shift+t");
    await app.waitFor("label:TabGamma");
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("supports double-click close, middle-click close, and wheel tab switching in the tab bar", async () => {
  // 1. Unit checks for double-click close, middle-click close, and wheel tab stepping
  const dbl = createTabDoubleClickDetector(380);
  expect(
    dbl.recordPress({ tabId: "t1", clickCount: 1, hasModifier: false, pinned: false, now: 1000 }),
  ).toBe("select");
  expect(
    dbl.recordPress({ tabId: "t1", clickCount: 2, hasModifier: false, pinned: false, now: 1120 }),
  ).toBe("close");
  // Fast consecutive clicks on different tabs must not close
  expect(
    dbl.recordPress({ tabId: "t1", clickCount: 1, hasModifier: false, pinned: false, now: 2000 }),
  ).toBe("select");
  expect(
    dbl.recordPress({ tabId: "t2", clickCount: 1, hasModifier: false, pinned: false, now: 2080 }),
  ).toBe("select");
  // Keyboard activation (clickCount === 0) and pinned tabs never close
  expect(
    dbl.recordPress({ tabId: "t2", clickCount: 0, hasModifier: false, pinned: false, now: 2100 }),
  ).toBe("select");
  expect(
    dbl.recordPress({ tabId: "t2", clickCount: 2, hasModifier: false, pinned: true, now: 2200 }),
  ).toBe("select");

  expect(shouldMiddleClickCloseTab("middle", false)).toBe(true);
  expect(shouldMiddleClickCloseTab("middle", true)).toBe(false);
  expect(shouldMiddleClickCloseTab("left", false)).toBe(false);

  const wheel = createTabWheelStepper({ pointsThreshold: 28, resetIdleMs: 250, lineDebounceMs: 25 });
  expect(wheel.step({ delta: { x: 0, y: 3 }, deltaMode: "lines" }, 1000)).toBe(1);
  expect(wheel.step({ delta: { x: 0, y: 3 }, deltaMode: "lines" }, 1010)).toBe(0);
  expect(wheel.step({ delta: { x: 0, y: -3 }, deltaMode: "lines" }, 1050)).toBe(-1);
  // Smooth trackpad points accumulate until reaching threshold
  expect(wheel.step({ delta: { x: 0, y: 12 }, deltaMode: "points" }, 2000)).toBe(0);
  expect(wheel.step({ delta: { x: 0, y: 18 }, deltaMode: "points" }, 2020)).toBe(1);
  expect(wheel.step({ delta: { x: 0, y: -30 }, deltaMode: "points" }, 2040)).toBe(-1);

  expect(adjacentTabId(["t1", "t2", "t3"], "t1", 1)).toBe("t2");
  expect(adjacentTabId(["t1", "t2", "t3"], "t3", 1)).toBe("t1");
  expect(adjacentTabId(["t1", "t2", "t3"], "t1", -1)).toBe("t3");
  expect(adjacentTabId(["t1"], "t1", 1)).toBeNull();

  // 2. E2E check: double-clicking an unpinned tab closes it, pinned & sole tabs stay open
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(`${curDir}\\.nsh`, `tab-dblclick-${Date.now()}`);
  const d1 = FileSystem.createDir(root, "KeepTab");
  const d2 = FileSystem.createDir(root, "CloseByDbl");
  try {
    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");

    await enterFolder(app, d1);
    await app.waitFor("role:tab[KeepTab]");

    await app.keyboard.press("mod+t");
    await enterFolder(app, d2);
    await app.waitFor("role:tab[CloseByDbl]");

    // Pin CloseByDbl -> moves to the far left before KeepTab, then unpin -> returns right of pinned zone
    await app.rightClick("role:tab[CloseByDbl]");
    await app.press("label:Pin tab");
    await app.waitFor("label:Unpin CloseByDbl tab");
    await app.waitUntil(() => {
      const bClose = app.layout("role:tab[CloseByDbl]");
      const bKeep = app.layout("role:tab[KeepTab]");
      return Boolean(bClose && bKeep && bClose.x < bKeep.x);
    });
    await app.press("label:Unpin CloseByDbl tab");

    // Pin KeepTab and double-click it -> moves to left and remains open
    await app.rightClick("role:tab[KeepTab]");
    await app.press("label:Pin tab");
    await app.waitFor("label:Unpin KeepTab tab");
    await app.waitUntil(() => {
      const bKeep = app.layout("role:tab[KeepTab]");
      const bClose = app.layout("role:tab[CloseByDbl]");
      return Boolean(bKeep && bClose && bKeep.x < bClose.x);
    });
    await app.press("role:tab[KeepTab]");
    await app.press("role:tab[KeepTab]");
    expect(app.shows("role:tab[KeepTab]")).toBe(true);

    // Double-click unpinned CloseByDbl tab -> closes it cleanly
    await app.press("role:tab[CloseByDbl]");
    await app.press("role:tab[CloseByDbl]");
    await app.waitFor("role:tab[CloseByDbl]", { state: "gone" });
    expect(app.shows("role:tab[KeepTab]")).toBe(true);

    // Ctrl+Shift+T restores the double-click-closed tab while pinned KeepTab stays protected
    await app.keyboard.press("mod+shift+t");
    await app.waitFor("role:tab[CloseByDbl]");
    await app.press("label:Close CloseByDbl tab");
    await app.waitFor("role:tab[CloseByDbl]", { state: "gone" });

    // Unpin sole remaining tab -> shows close button and double-clicking closes the window / quits
    await app.press("label:Unpin KeepTab tab");
    await app.waitFor("label:Close KeepTab tab");
    await app.press("role:tab[KeepTab]");
    await app.press("role:tab[KeepTab]");
    await app.waitUntil(() => app.quit() === true);
    expect(app.quit()).toBe(true);
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("Columns view applies globally across folders and Remember view per folder toggles unified view scope", async () => {
  // 1. Store-level unit checks for global Columns & Remember view per folder toggle
  const unitA = "C:\\__test_view_scope__\\gallery";
  const unitB = "C:\\__test_view_scope__\\docs";
  const unitC = "C:\\__test_view_scope__\\fresh";
  try {
    expect(supportsColumnsViewForPath(unitA)).toBe(true);
    expect(supportsColumnsViewForPath("home://")).toBe(false);
    expect(supportsColumnsViewForPath("linux://")).toBe(false);
    expect(supportsColumnsViewForPath("tag://red")).toBe(false);
    expect(supportsColumnsViewForPath("archive://C:\\pack.zip")).toBe(false);

    setRememberFolderView(true);
    setFolderGridSize(unitA, "lg");
    expect(viewModeForPath(unitA)).toBe("grid");
    expect(gridSizeForPath(unitA)).toBe("lg");
    expect(viewModeForPath(unitB)).toBe("details");

    // Enabling Columns applies globally to every real folder without erasing per-folder Grid memory
    setFolderViewMode(unitA, "columns");
    expect(viewModeForPath(unitA)).toBe("columns");
    expect(viewModeForPath(unitB)).toBe("columns");
    expect(viewModeForPath(unitC)).toBe("columns");
    expect(viewModeForPath("archive://C:\\pack.zip")).toBe("details");
    expect(viewModeForPath("tag://red")).toBe("details");

    // Exiting Columns on unitB restores unitA's saved Grid view while keeping unitB in Details
    setFolderViewMode(unitB, "details");
    expect(viewModeForPath(unitB)).toBe("details");
    expect(viewModeForPath(unitA)).toBe("grid");
    expect(gridSizeForPath(unitA)).toBe("lg");

    // Turning OFF Remember view per folder syncs from active folder (unitA: grid + lg) to all folders
    setRememberFolderView(false, unitA);
    expect(rememberFolderView()).toBe(false);
    expect(viewModeForPath(unitA)).toBe("grid");
    expect(viewModeForPath(unitB)).toBe("grid");
    expect(gridSizeForPath(unitB)).toBe("lg");

    // Switching to Details in unified mode affects every folder
    setFolderViewMode(unitB, "details");
    expect(viewModeForPath(unitA)).toBe("details");
    expect(viewModeForPath(unitC)).toBe("details");
  } finally {
    setRememberFolderView(true);
    setFolderViewMode(unitB, "details");
  }

  // 2. E2E checks: Columns persists across subfolders, empty folders, and unrelated folders
  const curDir = FileSystem.currentDir();
  const stamp = Date.now();
  const root = FileSystem.createDir(`${curDir}\\.nsh`, `columns-global-e2e-${stamp}`);
  try {
    const dirA = FileSystem.createDir(root, "alpha");
    const subA = FileSystem.createDir(dirA, "nested");
    const emptySub = FileSystem.createDir(dirA, "empty_sub");
    const dirB = FileSystem.createDir(root, "beta");
    FileSystem.createFile(dirA, "top.txt");
    FileSystem.createFile(subA, "deep.txt");
    FileSystem.createFile(dirB, "beta_doc.txt");

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");

    // Save dirA as Grid view first
    await enterFolder(app, dirA);
    await app.waitFor("id:pane-left-list");
    await app.press("label:Grid view >> nth=0");
    await app.waitFor("id:pane-left-grid");

    // Switch to Columns view -> enters Columns view
    await app.press("label:Columns view >> nth=0");
    await app.waitFor("id:columns-view");
    await app.waitFor("label:nested");

    // Click subfolder inside Columns view -> stays in Columns view and shows deep.txt
    await app.press("label:nested >> nth=0");
    await app.waitFor("id:columns-view");
    await app.waitFor("label:deep.txt");

    // Navigate to an empty subfolder -> stays in Columns view instead of collapsing to EmptyState
    await enterFolder(app, emptySub);
    await app.waitFor("id:columns-view");

    // Navigate to an unrelated folder dirB -> still in Columns view
    await enterFolder(app, dirB);
    await app.waitFor("id:columns-view");
    await app.waitFor("label:beta_doc.txt");

    // Switch back to Details on dirB -> exits global Columns; returning to dirA restores saved Grid view
    await app.press("label:Details view >> nth=0");
    await app.waitFor("id:pane-left-list");
    await enterFolder(app, dirA);
    await app.waitFor("id:pane-left-grid");

    // Turn off "Remember view per folder" in Settings -> switching view now applies across all folders
    await app.press("label:Settings");
    await app.waitFor("id:settings-view");
    await app.type("id:settings-search-input", "remember view");
    await app.waitFor("Remember view per folder");
    await app.press("label:Remember view per folder");
    await app.press("label:Close Settings tab");
    await app.waitFor("id:settings-view", { state: "gone" });

    // Switching dirA to Grid view now applies to dirB as well
    await app.press("label:Grid view >> nth=0");
    await app.waitFor("id:pane-left-grid");
    await enterFolder(app, dirB);
    await app.waitFor("id:pane-left-grid");
    await app.waitFor("label:beta_doc.txt");

    // Switching to Details while unified -> dirA also becomes Details
    await app.press("label:Details view >> nth=0");
    await app.waitFor("id:pane-left-list");
    await enterFolder(app, dirA);
    await app.waitFor("id:pane-left-list");
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("List view lays out items top-to-bottom across horizontal columns, remembers per folder, and supports Group by", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(`${curDir}\\.nsh`, `list-view-e2e-${Date.now()}`);
  const dirA = FileSystem.createDir(root, "dirA");
  const dirB = FileSystem.createDir(root, "dirB");
  for (let i = 1; i <= 32; i++) {
    const idx = String(i).padStart(2, "0");
    FileSystem.writeTextFile(`${dirA}\\item_${idx}.txt`, `file ${idx}`);
  }
  FileSystem.writeTextFile(`${dirB}\\other.txt`, "other");

  try {
    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enterFolder(app, dirA);
    await app.waitFor("label:item_01.txt");

    // Switch to List view via CommandBar View menu
    await app.press("id:view-menu-trigger");
    await app.waitFor("label:List");
    await app.press("label:List");
    await app.waitFor("id:pane-left-compact-list");
    await app.waitFor("label:item_01.txt");
    await app.waitFor("label:item_02.txt");

    // Verify column-major flow: item_02 is directly below item_01 (same column X),
    // and item_32 wraps into a later column to the right (greater X).
    const box01 = app.layout("label:item_01.txt");
    const box02 = app.layout("label:item_02.txt");
    const box32 = app.layout("label:item_32.txt");
    expect(box01).not.toBeNull();
    expect(box02).not.toBeNull();
    expect(box32).not.toBeNull();
    expect(Math.abs(box02!.x - box01!.x)).toBeLessThanOrEqual(2);
    expect(box02!.y).toBeGreaterThan(box01!.y);
    expect(box32!.x).toBeGreaterThan(box01!.x + 150);

    // Per-folder memory: dirB stays Details, returning to dirA restores List view
    await enterFolder(app, dirB);
    await app.waitFor("id:pane-left-list");
    await enterFolder(app, dirA);
    await app.waitFor("id:pane-left-compact-list");

    // Enabling Group by switches to grouped compact multi-column list cleanly
    await app.press("id:sort-menu-trigger");
    await app.waitFor("Group by");
    await app.press("Group by");
    await app.waitFor("label:Type >> nth=1");
    await app.press("label:Type >> nth=1");
    await app.waitFor("id:pane-left-compact-list-grouped");

    // StatusBar Details button switches back to Details view
    await app.press("label:Details view >> nth=0");
    await app.waitFor("id:pane-left-list");
  } finally {
    FileSystem.deleteEntries([root]);
  }
});
