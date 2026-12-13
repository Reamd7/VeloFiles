import { effect, Image, platform, resource, Scroll, signal, View } from "nsh";
import { Dialog as BaseDialog, Editor, TextView } from "nsh/base";
import { FilePreview } from "file-preview";
import { is3mfPath } from "../archivePath";
import { formatBytes, formatDate, kindLabel } from "../format";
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
import { FileEntryIcon } from "./FileEntryIcon";
import { Model3dViewer } from "./Model3dViewer";
import { TablePreviewBody } from "./preview/TablePreview";
import { PdfPreviewBody } from "./preview/PdfPreview";
import { AudioPreviewBody, VideoPreviewBody } from "./preview/MediaPreview";

export function QuickLookModal() {
  const imageDims = signal<Record<string, { width: number; height: number }>>({});
  const imageFailed = signal<Record<string, boolean>>({});
  const svgViewMode = signal<"rendered" | "source">("rendered");
  const svgCanvasTone = signal<"light" | "dark">("light");

  effect(() => {
    void quickLookEntry()?.path;
    svgViewMode.set("rendered");
  });

  const previewRes = resource(
    () => {
      const path = quickLookEntry()?.path;
      if (!path) return undefined;
      const inner = parseArchiveViewPath(path);
      const pwVer = inner && inner.innerPath ? archivePasswordsVersion() : 0;
      const limitBytes = previewTextMaxKb() * 1024;
      return `${path}\0${pwVer}\0${limitBytes}`;
    },
    async (key) => {
      const parts = key.split("\0");
      const path = parts[0] ?? "";
      const limitBytes = Number(parts[2]) || 512 * 1024;
      const inner = parseArchiveViewPath(path);
      if (inner && inner.innerPath) {
        return FilePreview.inspectArchiveEntry(
          inner.archivePath,
          inner.innerPath,
          limitBytes,
          getArchivePassword(inner.archivePath),
        );
      }
      return FilePreview.inspect(path, limitBytes);
    },
  );

  const showMarkdownSource = () =>
    previewRes()?.mode === "markdown" && previewMarkdownMode() === "source";

  const showSvgRendered = () => {
    const res = previewRes();
    const entry = quickLookEntry();
    return Boolean(
      res &&
        entry &&
        res.mode === "svg" &&
        svgViewMode() === "rendered" &&
        res.fileUrl.length > 0 &&
        !imageFailed()[entry.path],
    );
  };

  const showSvgSource = () => {
    const res = previewRes();
    const entry = quickLookEntry();
    return Boolean(
      res &&
        entry &&
        res.mode === "svg" &&
        (svgViewMode() === "source" || imageFailed()[entry.path] || !res.fileUrl),
    );
  };

  const canStep = () => visibleEntries().length > 1;

  return (
    <BaseDialog
      open={quickLookEntry() !== null}
      onOpenChange={(e) => {
        if (!e.open) closeQuickLook();
      }}
      accessibilityLabel={quickLookEntry()?.name ?? t("common.quickLook")}
      animation="fade"
      backdropClass={platform.desktop ? "bg-black/35" : "bg-black/55"}
      class="m-auto w-[860px] max-w-[92%] h-[620px] max-h-[88%] overflow-hidden rounded-xl border border-border bg-popover shadow-2xl"
    >
      <If when={quickLookEntry()}>
        {(entry) => (
          <View
            testID="quick-look-modal"
            focusable
            class="flex-1 min-h-0 focus-visible:outline-none"
          >
            {/* Header bar */}
            <View class="h-12 flex-row items-center justify-between gap-3 border-b border-border bg-card px-4">
              <View class="flex-1 min-w-0 flex-row items-center gap-2 overflow-hidden">
                <View class="shrink-0">
                  <FileEntryIcon entry={entry()} size={18} />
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
                  <If when={previewRes()?.mode === "directory"}>
                    <Text class="text-xs text-muted-foreground tabular-nums">
                      {t("statusBar.countMany", { count: previewRes()?.childCount ?? 0 })}
                    </Text>
                  </If>
                  <If when={previewRes()?.mode === "pdf" && (previewRes()?.pdfPageCount ?? 1) === 1}>
                    <Text class="text-xs text-muted-foreground tabular-nums">
                      {t("quickLook.onePage")}
                    </Text>
                  </If>
                  <If
                    when={
                      (previewRes()?.lineCount ?? 0) > 0 &&
                      previewRes()?.mode !== "table" &&
                      !showSvgRendered()
                    }
                  >
                    <Text class="text-xs text-muted-foreground tabular-nums">
                      {t("quickLook.lines", { count: previewRes()?.lineCount ?? 0 })}
                    </Text>
                  </If>
                  <If
                    when={
                      previewRes()?.mode === "svg" &&
                      (previewRes()?.svgWidth ?? 0) > 0 &&
                      (previewRes()?.svgHeight ?? 0) > 0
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
                      {previewRes()?.svgWidth} × {previewRes()?.svgHeight} px
                    </Text>
                  </If>
                </View>
              </View>

              <View class="shrink-0 flex-row items-center gap-1">
                <If when={canStep()}>
                  <IconButton
                    icon="arrow-left"
                    size="sm"
                    accessibilityLabel={t("quickLook.prevItem")}
                    tooltip={t("quickLook.prevItem")}
                    shortcut="Left"
                    onPress={() => stepQuickLook(-1)}
                  />
                  <IconButton
                    icon="arrow-right"
                    size="sm"
                    accessibilityLabel={t("quickLook.nextItem")}
                    tooltip={t("quickLook.nextItem")}
                    shortcut="Right"
                    onPress={() => stepQuickLook(1)}
                  />
                </If>
                  <If when={previewRes()?.mode === "svg"}>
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
                    <If when={(previewRes()?.content.length ?? 0) > 0}>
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
                  <If when={previewRes()?.mode === "markdown"}>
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
                      previewRes()?.mode === "code" ||
                      previewRes()?.mode === "text" ||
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
                        const target = entry();
                        closeQuickLook();
                        openArchiveInExplorer(target.path);
                      }}
                    />
                  </If>
                  <Button
                    label={t("common.open")}
                  icon={entry().isDir ? "folder" : "external-link"}
                  variant="outline"
                  size="sm"
                  onPress={() => {
                    const target = entry();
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
                when={
                  Boolean(
                    classifyArchivePasswordError(previewRes.error()) &&
                      parseArchiveViewPath(entry().path),
                  )
                }
                else={
                  <If
                    when={previewRes.state() === "pending" && !previewRes()}
                else={
                  <If
                    when={
                      (previewRes()?.mode === "image" && !imageFailed()[entry().path]) ||
                      showSvgRendered()
                    }
                    else={
                      <If
                        when={previewRes()?.mode === "video"}
                        else={
                          <If
                            when={previewRes()?.mode === "audio"}
                            else={
                              <If
                                when={previewRes()?.mode === "pdf"}
                                else={
                                    <If
                                      when={previewRes()?.mode === "model3d" && previewRes()?.model3d !== null}
                                      else={
                                        <If
                                          when={
                                            previewRes()?.mode === "table" &&
                                            previewRes()?.table !== null
                                          }
                                          else={
                                            <If
                                              when={
                                                previewRes()?.mode === "markdown" ||
                                                previewRes()?.mode === "code" ||
                                                previewRes()?.mode === "text" ||
                                                showSvgSource()
                                              }
                                              else={
                                                /* Folder / Binary summary card */
                                                <View class="flex-1 items-center justify-center gap-4 p-8">
                                                  <View class="size-24 items-center justify-center rounded-2xl bg-card border border-border">
                                                    <FileEntryIcon entry={entry()} size={52} />
                                                  </View>
                                                  <View class="items-center gap-1">
                                                    <Text class="text-base font-semibold text-foreground">
                                                      {entry().name}
                                                    </Text>
                                                    <Text class="text-xs text-muted-foreground">
                                                      {kindLabel(entry())}
                                                      {entry().isDir
                                                        ? ` • ${t("statusBar.countMany", { count: previewRes()?.childCount ?? 0 })}`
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
                                                  previewRes()?.mode === "markdown" &&
                                                  previewMarkdownMode() === "rendered"
                                                }
                                                else={
                                                  <View class="flex-1 min-h-0">
                                                    <If when={previewRes()?.truncated}>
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
                                                      value={previewRes()?.content ?? ""}
                                                      language={previewRes()?.language || entry().name}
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
                                                    markdown={previewRes()?.content ?? ""}
                                                    selectable
                                                    class="text-foreground"
                                                  />
                                                </Scroll>
                                              </If>
                                            </If>
                                          }
                                        >
                                          <TablePreviewBody table={previewRes()!.table!} />
                                        </If>
                                      }
                                    >
                                      <Model3dViewer model={previewRes()!.model3d!} />
                                    </If>
                                }
                              >
                                <PdfPreviewBody
                                  path={entry().path}
                                  initialUrl={previewRes()?.fileUrl ?? ""}
                                  pageCount={previewRes()?.pdfPageCount ?? 1}
                                />
                              </If>
                            }
                          >
                            <AudioPreviewBody
                              path={entry().path}
                              name={entry().name}
                              size={entry().size}
                              kind={kindLabel(entry())}
                              fileUrl={previewRes()?.fileUrl ?? ""}
                              onOpenExternal={() => {
                                const target = entry();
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
                          fileUrl={previewRes()?.fileUrl ?? ""}
                          onOpenExternal={() => {
                            const target = entry();
                            closeQuickLook();
                            openEntry(target);
                          }}
                        />
                      </If>
                    }
                  >
                    {/* Full-size Image or Rendered SVG Preview */}
                    <View class="flex-1 items-center justify-center p-4">
                      <View
                        testID={previewRes()?.mode === "svg" ? "quick-look-svg-preview" : "quick-look-image-preview"}
                        class={
                          previewRes()?.mode === "svg"
                            ? `size-full items-center justify-center overflow-hidden rounded-lg border border-border p-4 ${
                                svgCanvasTone() === "light" ? "bg-white" : "bg-[#18181b]"
                              }`
                            : "size-full items-center justify-center"
                        }
                      >
                        <Image
                          src={previewRes()?.fileUrl ?? ""}
                          onLoad={({ size }) => {
                            if (previewRes()?.mode === "svg") return;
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
                      const inner = parseArchiveViewPath(entry().path);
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
        )}
      </If>
    </BaseDialog>
  );
}
