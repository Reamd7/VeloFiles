// E2E tests for Quick Look previews, DiskTree storage analyzer, and multi-format archive operations.
import { expect, open, test } from "nsh/test";
import { DiskTree } from "disk-tree";
import { FileSystem } from "explorer-fs";
import { FilePreview } from "file-preview";
import { APP_ENTRY, DESKTOP, enterFolder } from "./testHelpers";

test("opens Quick Look preview via Spacebar on Markdown and Code files with Wrap toggle", async () => {
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("README.md");

  await app.press("README.md");
  await app.keyboard.press("space");
  await app.waitFor("id:quick-look-modal");
  await app.keyboard.press("escape");
  await app.waitFor("id:quick-look-modal", { state: "gone" });

  // Open a TSX code file in Quick Look and verify the new Editor softWrap toggle
  await app.press("App.tsx");
  await app.keyboard.press("space");
  await app.waitFor("id:quick-look-modal");
  await app.waitFor("role:button[Wrap]");
  await app.press("role:button[Wrap]");
  await app.keyboard.press("escape");
  await app.waitFor("id:quick-look-modal", { state: "gone" });
});

test("previews audio and video files in Quick Look with native players", async () => {
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");

  const tempBase = `${FileSystem.currentDir()}\\.nsh`;
  const mediaDir = FileSystem.createDir(tempBase, `media-ql-${Date.now()}`);
  FileSystem.createFile(mediaDir, "demo.mp3");
  FileSystem.createFile(mediaDir, "demo.mp4");

  try {
    await enterFolder(app, mediaDir);
    await app.waitFor("demo.mp3");

    // Preview audio via Spacebar
    await app.press("label:demo.mp3");
    await app.keyboard.press("space");
    await app.waitFor("id:audio-preview");
    await app.waitFor("id:audio-play-toggle");

    // Step right to demo.mp4 -> switches cleanly to Video player
    await app.keyboard.press("right");
    await app.waitFor("id:video-preview");
    await app.waitFor("1×");

    // Escape closes Quick Look cleanly
    await app.keyboard.press("escape");
    await app.waitFor("id:quick-look-modal", { state: "gone" });
  } finally {
    try {
      FileSystem.deleteEntries([mediaDir]);
    } catch {
      // Ignore cleanup errors
    }
  }
});

test("analyzes folder disk space in a DiskTree tab, drills into subfolders, and lists largest files", async () => {
  const app = await open(APP_ENTRY, DESKTOP);
  await app.waitFor("App.tsx");
  // Feature is disabled by default until opted-in via Settings.
  await app.waitFor("label:Analyze folder space", { state: "gone" });

  await app.press("label:Settings");
  await app.waitFor("id:settings-view");
  await app.press("label:Disk Space Analyzer settings");
  await app.waitFor("Disk Space Analyzer (DiskTree)");
  await app.press("label:Enable Disk Space Analyzer");
  await app.waitFor("Depth 3");
  await app.waitFor("Drain My Battery");
  await app.waitFor("label:DiskTree apparent size");
  await app.press("label:Close Settings tab");
  await app.waitFor("id:settings-view", { state: "gone" });
  await app.waitFor("label:Analyze folder space");

  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(curDir + "\\.nsh", "disktree-e2e-" + Date.now());
  try {
    const alpha = FileSystem.createDir(root, "alpha");
    const beta = FileSystem.createDir(root, "beta");
    FileSystem.transferEntries([curDir + "\\App.tsx", curDir + "\\nsh.json"], alpha, "copy");
    FileSystem.transferEntries([curDir + "\\README.md"], beta, "copy");

    await enterFolder(app, root);
    await app.waitFor("label:alpha");

    await app.press("label:Analyze folder space");
    await app.waitFor("id:disk-tree-view");
    await app.waitFor("id:disk-tree-treemap");
    await app.waitFor("label:Drill into alpha");
    await app.waitFor("label:Drill into beta");
    await app.waitFor("Depth 2");

    // Switch metric modes (Size / Files), Most files tab, Age sort menu, and Treemap depth cleanly
    await app.waitFor("label:DiskTree Age mode", { state: "gone" });
    await app.press("label:DiskTree Files mode");
    await app.waitFor("2 files");
    await app.press("label:DiskTree Most files tab");
    await app.waitFor("label:alpha");
    await app.press("label:DiskTree Items tab");
    await app.press("label:DiskTree sort order");
    await app.press("label:Oldest first (Age)");
    await app.waitFor("< 7d");
    await app.press("label:DiskTree sort order");
    await app.press("label:Most files (Default)");
    await app.press("label:DiskTree Size mode");
    await app.press("label:Increase Treemap depth");
    await app.waitFor("Depth 3");

    // Drill down into `alpha` -> see App.tsx and nsh.json
    await app.press("label:Drill into alpha");
    await app.waitFor("label:App.tsx");
    await app.waitFor("label:nsh.json");

    // Open a second DiskTree tab on `beta`, then switch back and confirm the first tab retains its drilled state
    const rootName = root.split("\\").pop() ?? root;
    await app.press(`label:${rootName}`);
    await app.waitFor("label:alpha");
    await enterFolder(app, beta);
    await app.waitFor("label:README.md");
    await app.press("label:Analyze folder space");
    await app.waitFor("id:disk-tree-view");
    await app.waitFor("label:README.md");

    await app.press(`label:DiskTree · ${rootName}`);
    await app.waitFor("label:App.tsx");
    await app.waitFor("label:nsh.json");

    await app.press("label:DiskTree · beta");
    await app.waitFor("label:README.md");
    await app.press("label:Close DiskTree · beta tab");

    await app.press(`label:DiskTree · ${rootName}`);
    await app.waitFor("label:App.tsx");

    // Verify DiskTree keyboard shortcuts: Backspace / Alt+Up return to parent folder, F5 rescans
    await app.keyboard.press("backspace");
    await app.waitFor("label:Drill into beta");
    await app.press("label:Drill into alpha");
    await app.waitFor("label:App.tsx");
    await app.keyboard.press("alt+up");
    await app.waitFor("label:Drill into beta");
    await app.keyboard.press("f5");
    await app.waitFor("label:Drill into alpha");
    await app.waitFor("label:Drill into beta");

    // Verify category pill filtering & subtree file search
    await app.press("label:Filter Documents category");
    await app.waitFor("label:README.md");
    await app.waitUntil(() => app.texts().some((t) => /^1 match · \d/.test(t)));
    await app.press("label:Filter Documents category");
    await app.waitFor("label:Drill into alpha");

    await app.type("id:disk-tree-filter-input", ".json");
    await app.waitFor("label:nsh.json");
    await app.waitFor("1 match · 4.00 KB");
    await app.press("label:Clear DiskTree filter");
    await app.waitFor("label:Drill into alpha");
    await app.waitFor("label:Drill into beta");

    // Switch to Largest files tab -> App.tsx must lead
    await app.press("label:DiskTree Largest files tab");
    await app.waitFor("label:App.tsx");

    await app.press("label:Close DiskTree tab");
    await app.waitFor("id:disk-tree-view", { state: "gone" });
  } finally {
    DiskTree.cancelAll();
    FileSystem.deleteEntries([root]);
  }
});

test("compresses and extracts archives asynchronously and supports progress banner cancellation", async () => {
  const curDir = FileSystem.currentDir();
  const stamp = Date.now();
  const root = FileSystem.createDir(curDir + "\\.nsh", "archive-progress-e2e-" + stamp);
  try {
    const bundle = FileSystem.createDir(root, "bundle");
    FileSystem.copyEntries([curDir + "\\App.tsx", curDir + "\\README.md"], bundle);

    const corpus = FileSystem.createDir(root, "corpus");
    for (let i = 0; i < 24; i++) {
      const part = FileSystem.createDir(corpus, `part_${i}`);
      FileSystem.copyEntries(
        [
          curDir + "\\App.tsx",
          curDir + "\\ext\\explorer-fs\\src",
          curDir + "\\ext\\file-preview\\src",
          curDir + "\\ext\\quick-search\\src",
        ],
        part,
      );
    }

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:bundle");
    await app.waitFor("label:corpus");

    // 1. Async compress to ZIP via context menu -> auto-selects bundle.zip and shows CommandBar Extract all
    expect(app.shows("id:commandbar-extract-all-btn")).toBe(false);
    await app.rightClick("label:bundle");
    await app.press("label:Compress to ZIP");
    await app.waitFor("label:bundle.zip");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Created “bundle.zip”")));

    FileSystem.deleteEntries([bundle]);
    await app.waitFor("id:commandbar-extract-all-btn");
    await app.press("id:commandbar-extract-all-btn");
    await app.waitFor("Extract Compressed Folder");
    await app.waitFor("id:dialog-extract-dest-input");
    await app.waitFor("id:dialog-extract-browse-btn");
    await app.waitFor("id:dialog-extract-show-switch");
    // Uncheck "Show extracted files when complete" to stay in root and verify custom path extraction
    await app.press("id:dialog-extract-show-switch");
    await app.press("id:dialog-submit");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Extracted to “bundle”")));
    expect((await FileSystem.listDir(bundle + "\\bundle", true)).entries.map((e) => e.name)).toContain(
      "App.tsx",
    );
    await app.press("label:corpus");
    await app.waitFor("id:commandbar-extract-all-btn", { state: "gone" });

    // 2. Async compress large Rust corpus as 7z, verify live progress banner & cancel cleanup
    await app.rightClick("label:corpus");
    await app.press("label:Compress as…");
    await app.waitFor("id:dialog-name-input");
    await app.press("label:7z format");
    await app.press("id:dialog-submit");
    await app.waitFor("id:dialog-name-input", { state: "gone" });

    await app.waitFor("id:transfer-progress-banner");
    await app.press("id:transfer-cancel-btn");
    await app.waitFor("id:transfer-progress-banner", { state: "gone" });

    await app.waitUntil(() =>
      app
        .texts()
        .some(
          (t) =>
            t.includes("Compression cancelled") || t.includes("Created “corpus.7z”"),
        ),
    );
    if (app.texts().some((t) => t.includes("Compression cancelled"))) {
      expect((await FileSystem.listDir(root, true)).entries.map((e) => e.name)).not.toContain(
        "corpus.7z",
      );
    }
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("browses .zip, .7z, and .3mf archives as virtual folders with Quick Look and selective extract", async () => {
  const curDir = FileSystem.currentDir();
  const stamp = Date.now();
  const root = FileSystem.createDir(curDir + "\\.nsh", "archive-browse-e2e-" + stamp);
  const stage = FileSystem.createDir(root, "_stage");
  try {
    // Stage sample files & folders for .zip / .7z
    const sub = FileSystem.createDir(stage, "docs");
    const insideMd = FileSystem.createFile(sub, "inside.md");
    FileSystem.writeTextFile(insideMd, "# Virtual Browse\nHello from inside archive!");
    const topTxt = FileSystem.createFile(stage, "top.txt");
    FileSystem.writeTextFile(topTxt, "top level archive file");

    const zipOut = await FileSystem.compressEntries([sub, topTxt], root, "zip", "sample");
    const szOut = await FileSystem.compressEntries([sub, topTxt], root, "sevenZ", "sample7");
    expect(zipOut.endsWith("sample.zip")).toBe(true);
    expect(szOut.endsWith("sample7.7z")).toBe(true);

    // Stage a synthetic .3mf package with top-level 3D/ and Metadata/ directories
    const stage3mf = FileSystem.createDir(root, "_stage_3mf");
    const dir3d = FileSystem.createDir(stage3mf, "3D");
    const dirMeta = FileSystem.createDir(stage3mf, "Metadata");
    FileSystem.writeTextFile(
      FileSystem.createFile(dir3d, "3dmodel.model"),
      `<?xml version="1.0"?>
<model unit="millimeter">
  <metadata name="Title">Bambu Calibration</metadata>
  <metadata name="Designer">Lovelace</metadata>
  <metadata name="Application">BambuStudio-01.09</metadata>
  <resources/>
</model>`,
    );
    FileSystem.copyEntries([curDir + "\\assets\\icon.png"], dirMeta);
    FileSystem.renameEntry(dirMeta + "\\icon.png", "plate_1.png");
    FileSystem.writeTextFile(FileSystem.createFile(dirMeta, "slice_info.config"), "printer_model=X1C");

    const tmpZip3mf = await FileSystem.compressEntries(
      [dir3d, dirMeta],
      root,
      "zip",
      "cal_temp",
    );
    const threeMfOut = FileSystem.renameEntry(tmpZip3mf, "calibration.3mf");
    expect(threeMfOut.endsWith("calibration.3mf")).toBe(true);

    FileSystem.deleteEntries([stage, stage3mf]);

    const openedExternal: string[] = [];
    const app = await open(APP_ENTRY, {
      ...DESKTOP,
      modules: {
        "os-shell": {
          "OsShell.openExternal": (p: string) => {
            openedExternal.push(p);
          },
        },
      },
    });
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:sample.zip");
    await app.waitFor("label:sample7.7z");
    await app.waitFor("label:calibration.3mf");

    // Quick Look is disabled for browsable archive files themselves
    await app.press("label:sample.zip");
    await app.keyboard.press("space");
    await app.waitFor("id:quick-look-modal", { state: "gone" });
    expect(app.texts()).not.toContain("Quick Look");

    // 1. Open sample.zip as virtual folder, enter docs/, Quick Look inside.md, extract single file
    await app.rightClick("label:sample.zip");
    await app.press("label:Browse archive");
    await app.waitFor("id:archive-view-banner");
    await app.waitFor("label:docs");
    await app.waitFor("label:top.txt");

    await app.press("label:docs");
    await app.keyboard.press("enter");
    await app.waitFor("label:inside.md");

    await app.press("label:inside.md");
    await app.keyboard.press("space");
    await app.waitFor("id:quick-look-modal");
    await app.waitFor("Hello from inside archive!");
    await app.keyboard.press("escape");
    await app.waitFor("id:quick-look-modal", { state: "gone" });

    await app.press("id:archive-extract-selected-btn");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Extracted “inside.md”")));
    expect((await FileSystem.listDir(root, true)).entries.map((e) => e.name)).toContain(
      "inside.md",
    );

    await app.press("id:archive-exit-btn");
    await app.waitFor("id:archive-view-banner", { state: "gone" });
    await app.waitFor("label:sample7.7z");

    // 2. Browse sample7.7z virtual directory and Quick Look inner file
    await app.rightClick("label:sample7.7z");
    await app.press("label:Browse archive");
    await app.waitFor("id:archive-view-banner");
    await app.press("label:docs");
    await app.keyboard.press("enter");
    await app.waitFor("label:inside.md");
    await app.press("label:inside.md");
    await app.keyboard.press("space");
    await app.waitFor("id:quick-look-modal");
    await app.waitFor("Hello from inside archive!");
    await app.keyboard.press("escape");
    await app.waitFor("id:quick-look-modal", { state: "gone" });

    await app.press("id:archive-exit-btn");
    await app.waitFor("label:calibration.3mf");

    // 3. .3mf opens with system default app on Enter/double-click, supports Space Quick Look,
    //    and can still be opened as a virtual archive folder via Quick Look / context menu.
    await app.press("label:calibration.3mf");
    await app.keyboard.press("enter");
    await app.waitUntil(() => openedExternal.length === 1);
    expect(openedExternal[0].toLowerCase()).toBe(threeMfOut.toLowerCase());
    expect(app.accessibility("id:threemf-archive-banner")).toBeNull();

    await app.keyboard.press("space");
    await app.waitFor("id:quick-look-modal");
    await app.waitFor("id:quick-look-browse-3mf-btn");
    await app.keyboard.press("escape");
    await app.waitFor("id:quick-look-modal", { state: "gone" });

    // Browse .3mf archive via context menu and verify dedicated metadata banner + Metadata/ quick jump
    await app.rightClick("label:calibration.3mf");
    await app.press("label:Browse 3MF contents");
    await app.waitFor("id:threemf-archive-banner");
    await app.waitFor("Bambu Calibration");
    await app.waitFor("BambuStudio-01.09");
    await app.waitFor("id:threemf-jump-3d");
    await app.waitFor("id:threemf-jump-metadata");

    // Info column and action buttons must never overlap horizontally or vertically
    const infoBox = app.layout("id:threemf-banner-info");
    const actionsBox = app.layout("id:threemf-banner-actions");
    expect(infoBox).not.toBeNull();
    expect(actionsBox).not.toBeNull();
    const separatedHorizontally = infoBox!.x + infoBox!.width <= actionsBox!.x + 1;
    const separatedVertically = infoBox!.y + infoBox!.height <= actionsBox!.y + 1;
    expect(separatedHorizontally || separatedVertically).toBe(true);

    await app.press("id:threemf-jump-metadata");
    await app.waitFor("label:plate_1.png");
    await app.waitFor("label:slice_info.config");

    await app.press("label:slice_info.config");
    await app.keyboard.press("space");
    await app.waitFor("id:quick-look-modal");
    await app.waitFor("printer_model=X1C");
    await app.keyboard.press("escape");
    await app.waitFor("id:quick-look-modal", { state: "gone" });
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("browses .tar.gz and .tar.xz archives as read-only virtual folders with Quick Look and selective extract", async () => {
  const curDir = FileSystem.currentDir();
  const stamp = Date.now();
  const root = FileSystem.createDir(curDir + "\\.nsh", "archive-tar-e2e-" + stamp);
  const stage = FileSystem.createDir(root, "_stage");
  try {
    const docs = FileSystem.createDir(stage, "docs");
    const guide = FileSystem.createFile(docs, "guide.md");
    FileSystem.writeTextFile(guide, "# Tar Guide\nInside compressed tar archive");

    const tgzOut = await FileSystem.compressEntries([docs], root, "tarGz", "docs-pack");
    const txzOut = await FileSystem.compressEntries([docs], root, "tarXz", "docs-xz");
    expect(tgzOut.endsWith("docs-pack.tar.gz")).toBe(true);
    expect(txzOut.endsWith("docs-xz.tar.xz")).toBe(true);

    FileSystem.deleteEntries([stage]);

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:docs-pack.tar.gz");
    await app.waitFor("label:docs-xz.tar.xz");

    // 1. Browse .tar.gz as read-only virtual folder, Quick Look inner Markdown, and selectively extract
    await app.rightClick("label:docs-pack.tar.gz");
    await app.press("label:Browse archive");
    await app.waitFor("id:archive-view-banner");
    await app.waitFor("Archive root (read-only virtual folder)");
    await app.waitFor("label:docs");

    await app.press("label:docs");
    await app.keyboard.press("enter");
    await app.waitFor("label:guide.md");

    await app.press("label:guide.md");
    await app.keyboard.press("space");
    await app.waitFor("id:quick-look-modal");
    await app.waitFor("Inside compressed tar archive");
    await app.keyboard.press("escape");
    await app.waitFor("id:quick-look-modal", { state: "gone" });

    await app.press("id:archive-extract-selected-btn");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Extracted “guide.md”")));
    expect((await FileSystem.listDir(root, true)).entries.map((e) => e.name)).toContain(
      "guide.md",
    );

    await app.press("id:archive-exit-btn");
    await app.waitFor("label:docs-xz.tar.xz");

    // 2. Browse .tar.xz as read-only virtual folder and Quick Look inner file
    await app.rightClick("label:docs-xz.tar.xz");
    await app.press("label:Browse archive");
    await app.waitFor("id:archive-view-banner");
    await app.waitFor("Archive root (read-only virtual folder)");
    await app.press("label:docs");
    await app.keyboard.press("enter");
    await app.waitFor("label:guide.md");
    await app.press("label:guide.md");
    await app.keyboard.press("space");
    await app.waitFor("id:quick-look-modal");
    await app.waitFor("Inside compressed tar archive");
    await app.keyboard.press("escape");
    await app.waitFor("id:quick-look-modal", { state: "gone" });
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("extracting here prompts on destination conflicts with Cancel, Skip, Keep both, and Overwrite", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(`${curDir}\\.nsh`, `extract-conflict-e2e-${Date.now()}`);
  const stage = FileSystem.createDir(root, "_stage");
  try {
    const aSrc = FileSystem.createFile(stage, "alpha.txt");
    const bSrc = FileSystem.createFile(stage, "beta.txt");
    const cSrc = FileSystem.createFile(stage, "fresh.txt");
    FileSystem.writeTextFile(aSrc, "FROM-ARCHIVE-ALPHA");
    FileSystem.writeTextFile(bSrc, "FROM-ARCHIVE-BETA");
    FileSystem.writeTextFile(cSrc, "FROM-ARCHIVE-FRESH");

    const zipOut = await FileSystem.compressEntries([aSrc, bSrc, cSrc], root, "zip", "bundle");
    expect(zipOut.endsWith("bundle.zip")).toBe(true);
    FileSystem.deleteEntries([stage]);

    // Pre-create colliding files in the extraction directory
    const aDst = FileSystem.createFile(root, "alpha.txt");
    const bDst = FileSystem.createFile(root, "beta.txt");
    FileSystem.writeTextFile(aDst, "ORIGINAL-ALPHA");
    FileSystem.writeTextFile(bDst, "ORIGINAL-BETA");

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:bundle.zip");

    // 1. Extract here -> Conflict dialog appears -> Cancel leaves originals untouched and does not extract fresh.txt
    await app.rightClick("label:bundle.zip");
    await app.press("label:Extract here");
    await app.waitFor("id:transfer-conflict-dialog");
    expect(app.texts()).toContain("Extract");
    expect(app.texts()).toContain("Conflict 1 of 2");
    await app.press("id:conflict-cancel");
    await app.waitFor("id:transfer-conflict-dialog", { state: "gone" });
    await app.waitUntil(() => app.texts().some((t) => t.includes("Extraction cancelled")));
    expect((await FileSystem.listDir(root, true)).entries.map((e) => e.name)).not.toContain(
      "fresh.txt",
    );

    // 2. Extract here -> Skip alpha.txt, Keep both beta.txt -> originals preserved, copy created, fresh.txt extracted
    await app.rightClick("label:bundle.zip");
    await app.press("label:Extract here");
    await app.waitFor("id:transfer-conflict-dialog");
    await app.press("id:conflict-skip");
    await app.waitFor("Conflict 2 of 2");
    await app.press("id:conflict-keep-both");
    await app.waitFor("id:transfer-conflict-dialog", { state: "gone" });
    await app.waitFor("label:fresh.txt");
    await app.waitFor("label:beta - Copy.txt");
    expect((await FilePreview.readText(aDst, 1024)).content).toBe("ORIGINAL-ALPHA");
    expect((await FilePreview.readText(bDst, 1024)).content).toBe("ORIGINAL-BETA");
    expect((await FilePreview.readText(`${root}\\beta - Copy.txt`, 1024)).content).toBe(
      "FROM-ARCHIVE-BETA",
    );

    // 3. Extract here again -> Apply to all + Overwrite -> replaces alpha.txt and beta.txt
    await app.rightClick("label:bundle.zip");
    await app.press("label:Extract here");
    await app.waitFor("id:transfer-conflict-dialog");
    await app.press("label:Apply to all remaining conflicts");
    await app.press("id:conflict-overwrite");
    await app.waitFor("id:transfer-conflict-dialog", { state: "gone" });
    await app.waitUntil(
      () => app.texts().filter((txt) => txt === "18 B").length >= 2,
    );
    expect((await FilePreview.readText(aDst, 1024)).content).toBe("FROM-ARCHIVE-ALPHA");
    expect((await FilePreview.readText(bDst, 1024)).content).toBe("FROM-ARCHIVE-BETA");
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("supports password-protected ZIP and 7z archives for compression, browsing, and extraction", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(`${curDir}\\.nsh`, `archive-password-e2e-${Date.now()}`);
  const stage = FileSystem.createDir(root, "vault");
  try {
    const secretFile = FileSystem.createFile(stage, "secret.txt");
    FileSystem.writeTextFile(secretFile, "TOP-SECRET-CONTENT");

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:vault");

    // 1. Compress folder into a password-protected 7z archive via the Compress dialog
    await app.rightClick("label:vault");
    await app.press("label:Compress as…");
    await app.waitFor("id:dialog-name-input");
    await app.press("label:7z format");
    await app.type("id:dialog-compress-password-input", "pass7z");
    await app.press("id:dialog-submit");
    await app.waitFor("id:dialog-name-input", { state: "gone" });
    await app.waitFor("label:vault.7z");

    // 2. Also create a password-protected ZIP via FileSystem API
    const encZip = await FileSystem.compressEntries([stage], root, "zip", "locked", "passzip");
    expect(encZip.endsWith("locked.zip")).toBe(true);
    FileSystem.deleteEntries([stage]);
    await app.keyboard.press("f5");
    await app.waitFor("label:locked.zip");

    // 3. Extract password-protected ZIP -> wrong password retries -> right password succeeds
    await app.rightClick("label:locked.zip");
    await app.press("label:Extract to “locked\\”");
    await app.waitFor("id:dialog-password-input");
    await app.type("id:dialog-password-input", "wrong");
    await app.press("id:dialog-submit");
    await app.waitFor("Incorrect password. Try again.");
    await app.type("id:dialog-password-input", "passzip");
    await app.press("id:dialog-submit");
    await app.waitFor("id:dialog-password-input", { state: "gone" });
    await app.waitUntil(() => app.texts().some((txt) => txt.includes("Extracted to “locked”")));
    expect(
      (await FilePreview.readText(`${root}\\locked\\vault\\secret.txt`, 1024)).content,
    ).toBe("TOP-SECRET-CONTENT");

    // 4. Browse header-encrypted 7z archive -> unlock button -> enter password -> lists inner file
    await app.rightClick("label:vault.7z");
    await app.press("label:Browse archive");
    await app.waitFor("id:archive-unlock-btn");
    await app.press("id:archive-unlock-btn");
    await app.waitFor("id:dialog-password-input");
    await app.type("id:dialog-password-input", "pass7z");
    await app.press("id:dialog-submit");
    await app.waitFor("id:dialog-password-input", { state: "gone" });
    await app.waitFor("label:vault");
  } finally {
    FileSystem.deleteEntries([root]);
  }
});

test("renders SVG files in Details pane, Quick Look (with source & canvas toggles), and Grid thumbnails", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(`${curDir}\\.nsh`, `svg-preview-e2e-${Date.now()}`);
  try {
    const validSvg = FileSystem.createFile(root, "badge.svg");
    FileSystem.writeTextFile(
      validSvg,
      [
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 80">`,
        `  <rect width="160" height="80" rx="12" fill="#2563eb"/>`,
        `  <circle cx="80" cy="40" r="22" fill="#ffffff"/>`,
        `</svg>`,
      ].join("\n"),
    );

    const brokenSvg = FileSystem.createFile(root, "broken.svg");
    FileSystem.writeTextFile(brokenSvg, "<svg><unclosed-tag>");

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enterFolder(app, root);
    await app.waitFor("label:badge.svg");
    await app.waitFor("label:broken.svg");

    // 1. Details pane renders valid SVG via resvg and displays intrinsic vector dimensions
    await app.press("label:Show details pane");
    await app.press("label:badge.svg");
    await app.waitFor("id:details-image-preview");
    await app.waitFor("160 × 80 px");

    // 2. Quick Look renders valid SVG with canvas tone toggle and Source/Preview toggle
    await app.keyboard.press("space");
    await app.waitFor("id:quick-look-modal");
    await app.waitFor("id:quick-look-svg-preview");
    await app.waitFor("id:quick-look-svg-bg-btn");
    await app.waitFor("id:quick-look-svg-mode-btn");
    await app.press("id:quick-look-svg-bg-btn");

    // Switch to XML source view and back to rendered SVG preview
    await app.press("id:quick-look-svg-mode-btn");
    await app.waitFor("id:quick-look-svg-preview", { state: "gone" });
    await app.waitUntil(() => app.texts().some((txt) => txt.includes("viewBox")));
    await app.press("id:quick-look-svg-mode-btn");
    await app.waitFor("id:quick-look-svg-preview");

    // Stepping to the next file (SVG -> broken XML code) keeps Next button fixed in place
    const nextBtnBefore = app.layout("id:quick-look-next-btn");
    expect(nextBtnBefore).not.toBeNull();
    await app.press("id:quick-look-next-btn");
    await app.waitUntil(() => app.texts().some((txt) => txt.includes("<unclosed-tag>")));
    expect(app.accessibility("id:quick-look-svg-preview")).toBeNull();
    const nextBtnAfter = app.layout("id:quick-look-next-btn");
    expect(nextBtnAfter).not.toBeNull();
    expect(Math.abs(nextBtnAfter!.x - nextBtnBefore!.x)).toBeLessThanOrEqual(1);
    await app.keyboard.press("escape");
    await app.waitFor("id:quick-look-modal", { state: "gone" });

    // 3. Re-opening broken.svg directly also falls back to XML source preview cleanly
    await app.press("label:broken.svg");
    await app.keyboard.press("space");
    await app.waitFor("id:quick-look-modal");
    await app.waitUntil(() => app.texts().some((txt) => txt.includes("<unclosed-tag>")));
    expect(app.accessibility("id:quick-look-svg-preview")).toBeNull();
    await app.keyboard.press("escape");
    await app.waitFor("id:quick-look-modal", { state: "gone" });

    // 4. Grid Large icons view renders async SVG thumbnail card
    await app.press("id:view-menu-trigger");
    await app.press("label:Large icons");
    await app.waitFor("id:grid-svg-thumbnail");
  } finally {
    FileSystem.deleteEntries([root]);
  }
});
