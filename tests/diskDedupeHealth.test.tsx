// E2E tests for DiskTree Stage 1: Funnel Duplicate Detection, Safe NTFS Hardlink Merge, and Smart Space Health.
import { expect, open, test } from "nsh/test";
import { DiskTree } from "disk-tree";
import { FileSystem } from "explorer-fs";
import { APP_ENTRY, DESKTOP, enterFolder } from "./testHelpers";

async function enableDiskTreeInSettings(app: Awaited<ReturnType<typeof open>>) {
  await app.press("label:Settings");
  await app.waitFor("id:settings-view");
  await app.press("label:Disk Space Analyzer settings");
  await app.waitFor("Disk Space Analyzer (DiskTree)");
  await app.press("label:Enable Disk Space Analyzer");
  await app.press("label:Close Settings tab");
  await app.waitFor("id:settings-view", { state: "gone" });
  await app.waitFor("label:Analyze folder space");
}

test("detects duplicate files via funnel scan and safely merges them with NTFS hardlinks", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(curDir + "\\.nsh", "dedupe-e2e-" + Date.now());
  try {
    const dirA = FileSystem.createDir(root, "dir_a");
    const dirB = FileSystem.createDir(root, "dir_b");

    // 70 KB identical payloads (exceeds default 64 KB threshold)
    const payload1 = "A".repeat(35_000) + "M".repeat(2_000) + "Z".repeat(33_000);
    const payloadDiffMid = "A".repeat(35_000) + "X".repeat(2_000) + "Z".repeat(33_000);
    const payload2 = "B".repeat(70_000);

    const a1 = FileSystem.createFile(dirA, "asset_one.bin");
    const b1 = FileSystem.createFile(dirB, "asset_one_copy.bin");
    const bDiff = FileSystem.createFile(dirB, "asset_same_size_diff.bin");
    const a2 = FileSystem.createFile(dirA, "backup_two.bin");
    const b2 = FileSystem.createFile(dirB, "backup_two_copy.bin");

    FileSystem.writeTextFile(a1, payload1);
    FileSystem.writeTextFile(b1, payload1);
    FileSystem.writeTextFile(bDiff, payloadDiffMid);
    FileSystem.writeTextFile(a2, payload2);
    FileSystem.writeTextFile(b2, payload2);

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enableDiskTreeInSettings(app);

    await enterFolder(app, root);
    await app.waitFor("label:dir_a");
    await app.press("label:Analyze folder space");
    await app.waitFor("id:disk-tree-view");
    await app.waitFor("label:Drill into dir_a");

    // Switch to Duplicates workspace mode (default 10 MB threshold skips 70 KB fixtures cleanly)
    await app.press("id:disk-tree-mode-duplicates");
    await app.waitFor("id:dedupe-panel");
    await app.waitFor("Size ≥ 10 MB");
    await app.waitFor("No duplicate files found");

    // Lower threshold to ≥ 64 KB -> immediately detects the 2 duplicate groups
    await app.press("id:dedupe-min-size-btn");
    await app.press("≥ 64 KB");
    await app.waitUntil(() => app.texts().some((txt) => txt.includes("2 groups")));
    expect(app.texts().some((txt) => txt.includes("asset_same_size_diff.bin"))).toBe(false);

    // Smart select -> Keep oldest selects 1 duplicate per group (2 total) while locking Masters
    await app.press("id:dedupe-smart-select");
    await app.press("Keep oldest (Recommended)");
    await app.waitUntil(() => app.texts().some((txt) => txt.includes("2 selected")));

    // Open NTFS Hardlink confirmation dialog and verify shared-inode warning
    await app.press("id:dedupe-hardlink-btn");
    await app.waitFor("id:dedupe-hardlink-dialog");
    await app.waitUntil(() =>
      app.texts().some((txt) => txt.includes("share the same disk blocks")),
    );
    await app.press("id:dedupe-confirm-hardlink-btn");
    await app.waitFor("id:dedupe-hardlink-dialog", { state: "gone" });

    // Post-merge state shows Already linked + Deduplicated and updates summary to 0 groups
    await app.waitFor("Already linked");
    await app.waitFor("Deduplicated");
    await app.waitUntil(() => app.texts().some((txt) => txt.includes("0 groups")));

    // Switch back to Analyzer and return to Duplicates -> session retains state
    await app.press("id:disk-tree-mode-analyzer");
    await app.waitFor("id:disk-tree-treemap");
    await app.press("id:disk-tree-mode-duplicates");
    await app.waitFor("Deduplicated");

    await app.press("label:Close DiskTree tab");
    await app.waitFor("id:disk-tree-view", { state: "gone" });
  } finally {
    DiskTree.cancelAll();
    FileSystem.deleteEntries([root]);
  }
});

test("Smart Space Health identifies dev build caches and extracted archives and cleans safely", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(curDir + "\\.nsh", "health-e2e-" + Date.now());
  try {
    // 1) Rust project with 1.1 MB target/ folder (Safe dev_cache)
    const rustProj = FileSystem.createDir(root, "rust_demo");
    const cargoToml = FileSystem.createFile(rustProj, "Cargo.toml");
    FileSystem.writeTextFile(cargoToml, '[package]\nname = "demo"\n');
    const targetDir = FileSystem.createDir(rustProj, "target");
    const binFile = FileSystem.createFile(targetDir, "demo.bin");
    FileSystem.writeTextFile(binFile, "R".repeat(1_100_000));

    // 2) Extracted archive: 5.4 MB (> 5 MiB) bundle.zip + non-empty sibling bundle/ (5.5 MB)
    const downloads = FileSystem.createDir(root, "Downloads");
    const zipFile = FileSystem.createFile(downloads, "bundle.zip");
    FileSystem.writeTextFile(zipFile, "Z".repeat(5_400_000));
    const extractedDir = FileSystem.createDir(downloads, "bundle");
    const extractedFile = FileSystem.createFile(extractedDir, "data.bin");
    FileSystem.writeTextFile(extractedFile, "D".repeat(5_500_000));

    // 3) False-positive guard: photos/build WITHOUT project markers must NOT appear
    const photos = FileSystem.createDir(root, "photos");
    const photoBuild = FileSystem.createDir(photos, "build");
    const photoFile = FileSystem.createFile(photoBuild, "house.bin");
    FileSystem.writeTextFile(photoFile, "P".repeat(1_500_000));

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enableDiskTreeInSettings(app);

    await enterFolder(app, root);
    await app.waitFor("label:rust_demo");
    await app.press("label:Analyze folder space");
    await app.waitFor("id:disk-tree-view");
    await app.waitFor("label:Drill into rust_demo");

    // Switch to Space Health mode
    await app.press("id:disk-tree-mode-health");
    await app.waitFor("id:health-panel");
    await app.waitFor("Rust target");
    await app.waitFor("Already extracted");
    expect(app.texts().some((txt) => txt === "build")).toBe(false);

    // Category filter narrows to Dev Build Caches
    await app.press("id:health-cat-dev_cache");
    await app.waitFor("Rust target");
    await app.waitFor("Already extracted", { state: "gone" });

    // Back to All -> Select safe checkbox toggles safe selection on, off, and back on
    await app.press("id:health-cat-all");
    await app.waitFor("Already extracted");
    await app.press("id:health-select-safe-btn");
    await app.waitUntil(() => app.texts().some((txt) => txt.includes("1 selected")));
    await app.press("id:health-select-safe-btn");
    await app.waitUntil(() => !app.texts().some((txt) => txt.includes("1 selected")));
    await app.press("id:health-select-safe-btn");
    await app.waitUntil(() => app.texts().some((txt) => txt.includes("1 selected")));

    // Permanently delete selected safe build cache (`target`) and verify instant arena refresh
    let sawPermDialog = false;
    app.onDialog((dialog) => {
      if (dialog.title?.includes("Permanently delete 1 selected items?")) {
        sawPermDialog = true;
        return "Delete permanently";
      }
      return "Cancel";
    });
    await app.press("id:health-perm-delete-btn");
    await app.waitFor("Rust target", { state: "gone" });
    expect(sawPermDialog).toBe(true);
    await app.waitFor("Already extracted");

    await app.press("label:Close DiskTree tab");
    await app.waitFor("id:disk-tree-view", { state: "gone" });
  } finally {
    DiskTree.cancelAll();
    FileSystem.deleteEntries([root]);
  }
});

test("DiskTree shows external-change banner on out-of-band file writes and clears on Rescan", async () => {
  const curDir = FileSystem.currentDir();
  const root = FileSystem.createDir(curDir + "\\.nsh", "disktree-watch-e2e-" + Date.now());
  try {
    const initFile = FileSystem.createFile(root, "initial.bin");
    FileSystem.writeTextFile(initFile, "I".repeat(16_384));

    const app = await open(APP_ENTRY, DESKTOP);
    await app.waitFor("App.tsx");
    await enableDiskTreeInSettings(app);

    await enterFolder(app, root);
    await app.waitFor("label:initial.bin");
    await app.press("label:Analyze folder space");
    await app.waitFor("id:disk-tree-view");
    await app.waitFor("id:disk-tree-treemap");

    // Banner is hidden immediately after a fresh scan.
    expect(app.shows("id:disk-tree-external-changes-banner")).toBe(false);

    // Simulate an external program deleting a folder while the user is away on another tab.
    const toDeleteDir = FileSystem.createDir(root, "temp_folder");
    const toDeleteFile = FileSystem.createFile(toDeleteDir, "inside.bin");
    FileSystem.writeTextFile(toDeleteFile, "T".repeat(32_768));

    // Rescan so `temp_folder` is part of the baseline, then switch away to Home tab.
    await app.waitFor("id:disk-tree-external-changes-banner");
    await app.press("id:disk-tree-external-rescan-btn");
    await app.waitFor("id:disk-tree-external-changes-banner", { state: "gone" });
    await app.waitFor("label:Drill into temp_folder");

    // Switch away to a new tab, delete `temp_folder`, then switch back to the DiskTree tab.
    await app.press("label:New tab");
    await app.waitFor("id:disk-tree-view", { state: "gone" });
    FileSystem.deleteEntries([toDeleteDir]);
    await new Promise((r) => setTimeout(r, 150));

    // Return to the DiskTree tab directly -> banner appears immediately!
    await app.press(`DiskTree · ${root.split("\\").pop()}`);
    await app.waitFor("id:disk-tree-view");
    await app.waitFor("id:disk-tree-external-changes-banner");

    // Clicking Rescan refreshes the tree (removing `temp_folder`) and clears the banner.
    await app.press("id:disk-tree-external-rescan-btn");
    await app.waitFor("id:disk-tree-external-changes-banner", { state: "gone" });
    expect(app.shows("label:Drill into temp_folder")).toBe(false);

    await app.press("label:Close DiskTree tab");
    await app.waitFor("id:disk-tree-view", { state: "gone" });
  } finally {
    DiskTree.cancelAll();
    FileSystem.deleteEntries([root]);
  }
});
