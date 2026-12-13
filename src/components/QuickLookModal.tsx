import { batch, cleanup, computed, effect, Image, platform, resource, Scroll, signal, View } from "nsh";
import { Dialog as BaseDialog, Editor, TextView } from "nsh/base";
import type { FileEntry } from "explorer-fs";
import { FilePreview, type FilePreviewResult } from "file-preview";
import { is3mfPath } from "../archivePath";
import { formatBytes, formatDate, isSvgEntry, kindLabel } from "../format";
import { t } from "../i18n";
import {
  archivePasswordsVersion,
  classifyArchivePasswordError,
  closeQuickLook,
  getArchivePassword,
  openArchiveInExplorer,
  openEntry,
  parseArchiveViewPath,
  previewCodeWrap,
  previewMarkdownMode,
  previewTextMaxKb,
  quickLookEntry,
  setPreviewCodeWrap,
  setPreviewMarkdownMode,
  stepQuickLook,
  unlockArchiveAndRefresh,
  visibleEntries,
} from "../store";
import { Badge, Button, Icon, IconButton, Text } from "../ui";
import { FileEntryIcon, prewarmSystemIconPaths } from "./FileEntryIcon";
import { Model3dViewer } from "./Model3dViewer";
import { TablePreviewBody } from "./preview/TablePreview";
import { PdfPreviewBody } from "./preview/PdfPreview";
import { AudioPreviewBody, VideoPreviewBody } from "./preview/MediaPreview";

interface QuickLookSnapshot {
  entry: FileEntry;
  data: FilePreviewResult;
}

export function QuickLookModal() {
  const imageDims = signal<Record<string, { width: number; height: number }>>({});
  const imageFailed = signal<Record<string, boolean>>({});
  const svgViewMode = signal<"rendered" | "source">("rendered");
  const svgCanvasTone = signal<"light" | "dark">("light");
  const committed = signal<QuickLookSnapshot | null>(null);
  const loadedImageUrl = signal("");
  const showSlowLoading = signal(false);

  const previewRes = resource(
    () => {
      const target = quickLookEntry();
      if (!target) return undefined;
      const inner = parseArchiveViewPath(target.path);
      const pwVer = inner && inner.innerPath ? archivePasswordsVersion() : 0;
      const limitBytes = previewTextMaxKb() * 1024;
      return { entry: target, pwVer, limitBytes };
    },
    async ({ entry: target, limitBytes }): Promise<QuickLookSnapshot> => {
      const inner = parseArchiveViewPath(target.path);
      const data =
        inner && inner.innerPath
          ? await FilePreview.inspectArchiveEntry(
              inner.archivePath,
              inner.innerPath,
              limitBytes,
              getArchivePassword(inner.archivePath),
            )
          : await FilePreview.inspect(target.path, limitBytes);
      return { entry: target, data };
    },
  );

  // Atomically commit new entry + preview payload together so header metadata and body swap in one frame.
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  const clearSlowTimer = () => {
    if (slowTimer !== undefined) {
      clearTimeout(slowTimer);
      slowTimer = undefined;
    }
  };
  cleanup(clearSlowTimer);

  effect(() => {
    const target = quickLookEntry();
    if (!target) {
      clearSlowTimer();
      batch(() => {
        committed.set(null);
        loadedImageUrl.set("");
        svgViewMode.set("rendered");
        showSlowLoading.set(false);
      });
      return;
    }

    const snap = previewRes();
    const state = previewRes.state();
    if (snap && snap.entry.path === target.path) {
      clearSlowTimer();
      const prev = committed();
      const switchedFile = !prev || prev.entry.path !== snap.entry.path;
      batch(() => {
        if (switchedFile) {
          svgViewMode.set("rendered");
        }
        if (snap.data.mode !== "image" && snap.data.mode !== "svg") {
          loadedImageUrl.set("");
        }
        committed.set(snap);
        showSlowLoading.set(false);
      });
      return;
    }

    if (state === "pending") {
      clearSlowTimer();
      // Only show a loading placeholder for genuinely slow files (>150ms) or initial open.
      if (!committed()) {
        showSlowLoading.set(true);
      } else {
        slowTimer = setTimeout(() => {
          if (previewRes.state() === "pending" && quickLookEntry()?.path === target.path) {
            showSlowLoading.set(true);
          }
        }, 150);
      }
    } else if (state === "errored") {
      clearSlowTimer();
      showSlowLoading.set(false);
    }
  });

  // Pre-warm adjacent entries' SVG raster cache and native OS icons so arrow-stepping feels instant.
  effect(() => {
    const current = quickLookEntry();
    if (!current) return;
    const list = visibleEntries();
    if (list.length <= 1) return;
    const idx = list.findIndex((e) => e.path === current.path);
    if (idx === -1) return;
    const neighbors: FileEntry[] = [];
    for (const delta of [1, -1]) {
      const candidate = list[((idx + delta) % list.length + list.length) % list.length];
      if (candidate && candidate.path !== current.path) {
        neighbors.push(candidate);
      }
    }
    if (neighbors.length === 0) return;
    const localNeighbors = neighbors.filter((n) => !parseArchiveViewPath(n.path));
    prewarmSystemIconPaths(localNeighbors, 16);
    prewarmSystemIconPaths(localNeighbors, 48);
    for (const n of neighbors) {
      if (isSvgEntry(n) && !parseArchiveViewPath(n.path)) {
        void FilePreview.renderSvg(n.path, 1600).catch(() => {});
      }
    }
  });

  const isPasswordBlocked = () => {
    const target = quickLookEntry();
    return Boolean(
      target &&
        classifyArchivePasswordError(previewRes.error()) &&
        parseArchiveViewPath(target.path),
    );
  };

  const isOpen = computed(() => quickLookEntry() !== null);

  let lastKnownEntry: FileEntry | null = null;
  const displayEntry = (): FileEntry | null => {
    const target = quickLookEntry();
    if (!target) return null;
    const resolved = isPasswordBlocked() || showSlowLoading() ? target : (committed()?.entry ?? target);
    lastKnownEntry = resolved;
    return resolved;
  };

  const entry = (): FileEntry => displayEntry() ?? lastKnownEntry!;

  const activeData = (): FilePreviewResult | undefined => {
    if (isPasswordBlocked() || showSlowLoading()) return undefined;
    return committed()?.data;
  };

  const showMarkdownSource = () =>
    activeData()?.mode === "markdown" && previewMarkdownMode() === "source";

  const showSvgRendered = () => {
    const data = activeData();
    const entry = displayEntry();
    return Boolean(
      data &&
        entry &&
        data.mode === "svg" &&
        svgViewMode() === "rendered" &&
        data.fileUrl.length > 0 &&
        !imageFailed()[entry.path],
    );
  };

  const showSvgSource = () => {
    const data = activeData();
    const entry = displayEntry();
    return Boolean(
      data &&
        entry &&
        data.mode === "svg" &&
        (svgViewMode() === "source" || imageFailed()[entry.path] || !data.fileUrl),
    );
  };

  const canStep = () => visibleEntries().length > 1;

  return (
    <BaseDialog
      open={isOpen()}
      onOpenChange={(e) => {
        if (!e.open) closeQuickLook();
      }}
      accessibilityLabel={t("common.quickLook")}
      animation="fade"
      backdropClass={platform.desktop ? "bg-black/35" : "bg-black/55"}
      class="m-auto w-[860px] max-w-[92%] h-[620px] max-h-[88%] overflow-hidden rounded-xl border border-border bg-popover shadow-2xl"
    >
      <If when={isOpen()}>
        <View
          testID="quick-look-modal"
          focusable
          class="flex-1 min-h-0 focus-visible:outline-none"
        >
            {/* Header Bar */}
            <View class="h-12 flex-row items-center justify-between gap-3 border-b border-border bg-card px-4">
              <View class="flex-1 min-w-0 flex-row items-center gap-2 overflow-hidden">
                <View class="shrink-0">
                  <FileEntryIcon entry={entry()} size={16} />
                </View>
                <Text class="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
                  {entry().name}
                </Text>
                <View class="shrink-0 flex-row items-center gap-2">
                  <Badge label={kindLabel(entry())} />
                  <If when={!entry().isDir}>
                    <Text class="text-xs text-muted-foreground tabular-nums">
                      {formatBytes(entry().size)}
                    </Text>
                  </If>
                  <If when={activeData()?.mode === "directory"}>
                    <Text class="text-xs text-muted-foreground tabular-nums">
                      {t("statusBar.countMany", { count: activeData()?.childCount ?? 0 })}
                    </Text>
                  </If>
                  <If when={activeData()?.mode === "pdf" && (activeData()?.pdfPageCount ?? 1) === 1}>
                    <Text class="text-xs text-muted-foreground tabular-nums">
                      {t("quickLook.onePage")}
                    </Text>
                  </If>
                  <If
                    when={
                      (activeData()?.lineCount ?? 0) > 0 &&
                      activeData()?.mode !== "table" &&
                      !showSvgRendered()
                    }
                  >
                    <Text class="text-xs text-muted-foreground tabular-nums">
                      {t("quickLook.lines", { count: activeData()?.lineCount ?? 0 })}
                    </Text>
                  </If>
                  <If
                    when={
                      activeData()?.mode === "svg" &&
                      (activeData()?.svgWidth ?? 0) > 0 &&
                      (activeData()?.svgHeight ?? 0) > 0
                    }
                    else={
                      <If when={imageDims()[entry().path]}>
                        {(dims) => (
                          <Text class="text-xs text-muted-foreground tabular-nums">
                            {dims().width} × {dims().height} px
                          </Text>
                        )}
                      </If>
                    }
                  >
                    <Text class="text-xs text-muted-foreground tabular-nums">
                      {activeData()?.svgWidth} × {activeData()?.svgHeight} px
                    </Text>
                  </If>
                </View>
              </View>

              <View class="shrink-0 flex-row items-center gap-1">
                {/* File-type-specific actions stay to the left so prev/next buttons never shift horizontally */}
                <If when={activeData()?.mode === "svg"}>
                  <If when={showSvgRendered()}>
                    <IconButton
                      testID="quick-look-svg-bg-btn"
                      icon={svgCanvasTone() === "light" ? "moon" : "sun"}
                      size="sm"
                      accessibilityLabel={
                        svgCanvasTone() === "light"
                          ? t("quickLook.svgDarkCanvas")
                          : t("quickLook.svgLightCanvas")
                      }
                      tooltip={
                        svgCanvasTone() === "light"
                          ? t("quickLook.svgDarkCanvas")
                          : t("quickLook.svgLightCanvas")
                      }
                      onPress={() =>
                        svgCanvasTone.set(svgCanvasTone() === "light" ? "dark" : "light")
                      }
                    />
                  </If>
                  <If when={(activeData()?.content.length ?? 0) > 0}>
                    <Button
                      testID="quick-look-svg-mode-btn"
                      label={
                        svgViewMode() === "source"
                          ? t("quickLook.svgRendered")
                          : t("quickLook.svgSource")
                      }
                      variant="outline"
                      size="xs"
                      selected={svgViewMode() === "source"}
                      onPress={() =>
                        svgViewMode.set(svgViewMode() === "source" ? "rendered" : "source")
                      }
                    />
                  </If>
                </If>
                <If when={activeData()?.mode === "markdown"}>
                  <Button
                    testID="quick-look-md-mode-btn"
                    label={
                      previewMarkdownMode() === "source"
                        ? t("quickLook.markdownRendered")
                        : t("quickLook.markdownSource")
                    }
                    variant="outline"
                    size="xs"
                    selected={previewMarkdownMode() === "source"}
                    onPress={() =>
                      setPreviewMarkdownMode(
                        previewMarkdownMode() === "source" ? "rendered" : "source",
                      )
                    }
                  />
                </If>
                <If
                  when={
                    activeData()?.mode === "code" ||
                    activeData()?.mode === "text" ||
                    showMarkdownSource() ||
                    showSvgSource()
                  }
                >
                  <Button
                    label={t("quickLook.wrap")}
                    variant="outline"
                    size="xs"
                    selected={previewCodeWrap()}
                    onPress={() => setPreviewCodeWrap(!previewCodeWrap())}
                  />
                </If>
                <If when={!entry().isDir && is3mfPath(entry().path) && !parseArchiveViewPath(entry().path)}>
                  <Button
                    testID="quick-look-browse-3mf-btn"
                    label={t("detailsPane.browse")}
                    icon="folder-open"
                    variant="outline"
                    size="sm"
                    onPress={() => {
                      const target = quickLookEntry() ?? entry();
                      closeQuickLook();
                      openArchiveInExplorer(target.path);
                    }}
                  />
                </If>
                <If when={canStep()}>
                  <IconButton
                    testID="quick-look-prev-btn"
                    icon="arrow-left"
                    size="sm"
                    accessibilityLabel={t("quickLook.prevItem")}
                    tooltip={t("quickLook.prevItem")}
                    shortcut="Left"
                    onPress={() => stepQuickLook(-1)}
                  />
                  <IconButton
                    testID="quick-look-next-btn"
                    icon="arrow-right"
                    size="sm"
                    accessibilityLabel={t("quickLook.nextItem")}
                    tooltip={t("quickLook.nextItem")}
                    shortcut="Right"
                    onPress={() => stepQuickLook(1)}
                  />
                </If>
                <Button
                  label={t("common.open")}
                  icon={entry().isDir ? "folder" : "external-link"}
                  variant="outline"
                  size="sm"
                  onPress={() => {
                    const target = quickLookEntry() ?? entry();
                    closeQuickLook();
                    openEntry(target);
                  }}
                />
                <IconButton
                  icon="x"
                  size="sm"
                  accessibilityLabel={t("quickLook.closeQuickLook")}
                  tooltip={t("common.close")}
                  shortcut="Esc"
                  onPress={closeQuickLook}
                />
              </View>
            </View>

            {/* Preview Body */}
            <View class="flex-1 min-h-0 bg-background">
              <If
                when={isPasswordBlocked()}
                else={
                  <If
                    when={showSlowLoading() || !activeData()}
                    else={
                      <If
                        when={
                          (activeData()?.mode === "image" && !imageFailed()[entry().path]) ||
                          showSvgRendered()
                        }
                        else={
                          <If
                            when={activeData()?.mode === "video"}
                            else={
                              <If
                                when={activeData()?.mode === "audio"}
                                else={
                                  <If
                                    when={activeData()?.mode === "pdf"}
                                    else={
                                      <If
                                        when={activeData()?.mode === "model3d" && activeData()?.model3d !== null}
                                        else={
                                          <If
                                            when={
                                              activeData()?.mode === "table" &&
                                              activeData()?.table !== null
                                            }
                                            else={
                                              <If
                                                when={
                                                  activeData()?.mode === "markdown" ||
                                                  activeData()?.mode === "code" ||
                                                  activeData()?.mode === "text" ||
                                                  showSvgSource()
                                                }
                                                else={
                                                  /* Folder / Binary summary card */
                                                  <View class="flex-1 items-center justify-center gap-4 p-8">
                                                    <View class="size-24 items-center justify-center rounded-2xl bg-card border border-border">
                                                      <FileEntryIcon entry={entry()} size={48} />
                                                    </View>
                                                    <View class="items-center gap-1">
                                                      <Text class="text-base font-semibold text-foreground">
                                                        {entry().name}
                                                      </Text>
                                                      <Text class="text-xs text-muted-foreground">
                                                        {kindLabel(entry())}
                                                        {entry().isDir
                                                          ? ` • ${t("statusBar.countMany", { count: activeData()?.childCount ?? 0 })}`
                                                          : ` • ${formatBytes(entry().size)}`}
                                                        {` • ${t("quickLook.modified", { date: formatDate(entry().modifiedMs) })}`}
                                                      </Text>
                                                      <Text class="select-text pt-1 font-mono text-xs text-muted-foreground">
                                                        {entry().path}
                                                      </Text>
                                                    </View>
                                                  </View>
                                                }
                                              >
                                                {/* Markdown or Syntax-Highlighted Code / Text with Line Numbers */}
                                                <If
                                                  when={
                                                    activeData()?.mode === "markdown" &&
                                                    previewMarkdownMode() === "rendered"
                                                  }
                                                  else={
                                                    <View class="flex-1 min-h-0">
                                                      <If when={activeData()?.truncated}>
                                                        <View class="h-7 flex-row items-center border-b border-border bg-card px-4">
                                                          <Text class="text-xs text-muted-foreground">
                                                            {t("quickLook.truncatedNotice", {
                                                              limit: formatBytes(previewTextMaxKb() * 1024),
                                                              size: formatBytes(entry().size),
                                                            })}
                                                          </Text>
                                                        </View>
                                                      </If>
                                                      <Editor
                                                        value={activeData()?.content ?? ""}
                                                        language={activeData()?.language || entry().name}
                                                        readOnly
                                                        lineNumbers
                                                        softWrap={previewCodeWrap()}
                                                        folding
                                                        indentGuides
                                                        activeLine={false}
                                                        scrollBeyondLastLine={false}
                                                        fontSize={12.5}
                                                        lineHeight={19}
                                                        class="flex-1"
                                                      />
                                                    </View>
                                                  }
                                                >
                                                  <Scroll class="flex-1" contentClass="p-5">
                                                    <TextView
                                                      markdown={activeData()?.content ?? ""}
                                                      selectable
                                                      class="text-foreground"
                                                    />
                                                  </Scroll>
                                                </If>
                                              </If>
                                            }
                                          >
                                            <TablePreviewBody table={activeData()!.table!} />
                                          </If>
                                        }
                                      >
                                        <Model3dViewer model={activeData()!.model3d!} />
                                      </If>
                                    }
                                  >
                                    <PdfPreviewBody
                                      path={entry().path}
                                      initialUrl={activeData()?.fileUrl ?? ""}
                                      pageCount={activeData()?.pdfPageCount ?? 1}
                                    />
                                  </If>
                                }
                              >
                                <AudioPreviewBody
                                  path={entry().path}
                                  name={entry().name}
                                  size={entry().size}
                                  kind={kindLabel(entry())}
                                  fileUrl={activeData()?.fileUrl ?? ""}
                                  onOpenExternal={() => {
                                    const target = quickLookEntry() ?? entry();
                                    closeQuickLook();
                                    openEntry(target);
                                  }}
                                />
                              </If>
                            }
                          >
                            <VideoPreviewBody
                              path={entry().path}
                              name={entry().name}
                              fileUrl={activeData()?.fileUrl ?? ""}
                              onOpenExternal={() => {
                                const target = quickLookEntry() ?? entry();
                                closeQuickLook();
                                openEntry(target);
                              }}
                            />
                          </If>
                        }
                      >
                        {/* Full-size Image or Rendered SVG Preview with double-buffered swap to eliminate white flash */}
                        <View class="flex-1 items-center justify-center p-4">
                          <View
                            testID={activeData()?.mode === "svg" ? "quick-look-svg-preview" : "quick-look-image-preview"}
                            class={
                              activeData()?.mode === "svg"
                                ? `relative size-full items-center justify-center overflow-hidden rounded-lg border border-border p-4 ${
                                    svgCanvasTone() === "light" ? "bg-white" : "bg-[#18181b]"
                                  }`
                                : "relative size-full items-center justify-center"
                            }
                          >
                            <If
                              when={
                                loadedImageUrl().length > 0 &&
                                loadedImageUrl() !== (activeData()?.fileUrl ?? "")
                              }
                            >
                              <Image
                                src={loadedImageUrl()}
                                fadeDuration={0}
                                style={{ pointerEvents: "none" }}
                                class={
                                  activeData()?.mode === "svg"
                                    ? "absolute inset-4 object-contain"
                                    : "absolute inset-0 object-contain"
                                }
                              />
                            </If>
                            <Image
                              src={activeData()?.fileUrl ?? ""}
                              fadeDuration={0}
                              onLoad={({ size }) => {
                                const url = activeData()?.fileUrl ?? "";
                                if (url) loadedImageUrl.set(url);
                                if (activeData()?.mode === "svg") return;
                                const p = entry().path;
                                if (size.width > 0 && size.height > 0) {
                                  imageDims.update((m) => ({ ...m, [p]: size }));
                                }
                              }}
                              onError={() => {
                                const p = entry().path;
                                imageFailed.update((m) => ({ ...m, [p]: true }));
                              }}
                              class="size-full object-contain"
                            />
                          </View>
                        </View>
                      </If>
                    }
                  >
                    <View class="flex-1 items-center justify-center">
                      <Text class="text-sm text-muted-foreground">{t("quickLook.loading")}</Text>
                    </View>
                  </If>
                }
              >
                <View class="flex-1 items-center justify-center gap-4 p-8">
                  <View class="size-16 items-center justify-center rounded-2xl border border-border bg-card">
                    <Icon name="lock" size={28} tone="muted" />
                  </View>
                  <View class="items-center gap-1">
                    <Text class="text-base font-semibold text-foreground">
                      {classifyArchivePasswordError(previewRes.error()) === "invalid"
                        ? t("dialogs.wrongPasswordTitle")
                        : t("dialogs.encryptedArchiveTitle")}
                    </Text>
                    <Text class="text-xs text-muted-foreground">{entry().name}</Text>
                  </View>
                  <Button
                    label={t("dialogs.enterPasswordAction")}
                    variant="primary"
                    size="sm"
                    onPress={() => {
                      const target = quickLookEntry() ?? entry();
                      const inner = parseArchiveViewPath(target.path);
                      if (inner) {
                        void unlockArchiveAndRefresh(
                          inner.archivePath,
                          classifyArchivePasswordError(previewRes.error()) === "invalid",
                        );
                      }
                    }}
                  />
                </View>
              </If>
            </View>
          </View>
      </If>
    </BaseDialog>
  );
}
