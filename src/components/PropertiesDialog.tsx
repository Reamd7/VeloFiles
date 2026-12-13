import { Clipboard, effect, resource, signal, View } from "nsh";
import { FileSystem } from "explorer-fs";
import { OsShell } from "os-shell";
import { isArchiveView } from "../archivePath";
import { formatBytes, formatDate, kindLabel } from "../format";
import { t } from "../i18n";
import { closeProperties, propertiesEntry, showNotice } from "../store";
import { Badge, Button, Dialog, Separator, Text } from "../ui";
import { FileEntryIcon } from "./FileEntryIcon";

function PropRow(props: { label: string; value: string; mono?: boolean }) {
  return (
    <View class="flex-row items-start justify-between gap-4">
      <Text class="w-24 shrink-0 text-xs text-muted-foreground">{props.label}</Text>
      <Text
        class={`flex-1 select-text text-right text-xs text-foreground ${
          props.mono ? "font-mono" : ""
        }`}
      >
        {props.value}
      </Text>
    </View>
  );
}

export function PropertiesDialog() {
  const sha256 = signal<string>("");
  const shaLoading = signal(false);
  const shaError = signal<string>("");
  const copiedLabel = signal<string>("");

  effect(() => {
    propertiesEntry()?.path;
    sha256.set("");
    shaLoading.set(false);
    shaError.set("");
    copiedLabel.set("");
  });

  const propsRes = resource(
    () => propertiesEntry()?.path,
    async (path) => FileSystem.inspectProperties(path),
  );

  const handleComputeSha = async () => {
    const entry = propertiesEntry();
    if (!entry || entry.isDir || shaLoading()) return;
    shaLoading.set(true);
    shaError.set("");
    try {
      const digest = await FileSystem.computeSha256(entry.path);
      if (propertiesEntry()?.path === entry.path) {
        sha256.set(digest);
      }
    } catch (err) {
      shaError.set(err instanceof Error ? err.message : String(err));
    } finally {
      shaLoading.set(false);
    }
  };

  const copyText = (value: string, label: string) => {
    void Clipboard.writeText(value);
    copiedLabel.set(label);
    setTimeout(() => {
      if (copiedLabel() === label) copiedLabel.set("");
    }, 1800);
  };

  const handleOpenSystemProperties = () => {
    const entry = propertiesEntry();
    if (!entry || isArchiveView(entry.path)) return;
    try {
      OsShell.showSystemProperties(entry.path);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : String(err), true);
    }
  };

  return (
    <Dialog
      open={propertiesEntry() !== null}
      onOpenChange={(open) => {
        if (!open) closeProperties();
      }}
      title={t("properties.title")}
      footer={
        <View class="flex-1 flex-row items-center justify-between gap-2">
          <If
            when={(() => {
              const e = propertiesEntry();
              return Boolean(e && !isArchiveView(e.path));
            })()}
            else={<View />}
          >
            <Button
              label={t("properties.systemProperties")}
              icon="external-link"
              variant="outline"
              size="md"
              accessibilityLabel={t("properties.openSystemProperties")}
              onPress={handleOpenSystemProperties}
            />
          </If>
          <Button label={t("common.close")} variant="primary" size="md" onPress={closeProperties} />
        </View>
      }
    >
      <If when={propertiesEntry()}>
        {(entry) => (
          <View testID="properties-dialog" class="gap-4">
            {/* Header */}
            <View class="flex-row items-center gap-3">
              <View class="size-12 items-center justify-center rounded-xl bg-muted/60">
                <FileEntryIcon entry={entry()} size={32} />
              </View>
              <View class="flex-1 min-w-0 gap-1">
                <Text class="select-text truncate text-sm font-semibold text-foreground">
                  {entry().name}
                </Text>
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <Badge label={kindLabel(entry())} />
                  <If when={propsRes()?.isReadonly}>
                    <Badge label={t("properties.readOnly")} />
                  </If>
                  <If when={propsRes()?.isHidden || entry().isHidden}>
                    <Badge label={t("properties.hidden")} />
                  </If>
                </View>
              </View>
            </View>

            <Separator class="my-0" />

            {/* Core metadata */}
            <View class="gap-2.5">
              <View class="gap-1">
                <View class="flex-row items-center justify-between">
                  <Text class="text-xs text-muted-foreground">{t("common.location")}</Text>
                  <Button
                    label={copiedLabel() === "path" ? t("common.copied") : t("common.copyPath")}
                    icon={copiedLabel() === "path" ? "check" : "copy"}
                    variant="ghost"
                    size="xs"
                    onPress={() => copyText(entry().path, "path")}
                  />
                </View>
                <Text class="select-text rounded-(--radius) border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground">
                  {entry().path}
                </Text>
              </View>

              <If
                when={propsRes.state() === "pending" && !propsRes()}
                else={
                  <>
                    <PropRow
                      label={t("common.size")}
                      value={t("properties.sizeBytes", {
                        formatted: formatBytes(propsRes()?.totalBytes ?? entry().size),
                        bytes: Math.round(propsRes()?.totalBytes ?? entry().size).toLocaleString(),
                      })}
                    />
                    <If when={entry().isDir}>
                      <PropRow
                        label={t("properties.contains")}
                        value={t("properties.containsValue", {
                          files: propsRes()?.fileCount ?? 0,
                          folders: propsRes()?.folderCount ?? 0,
                        })}
                      />
                    </If>
                    <If when={(propsRes()?.createdMs ?? 0) > 0}>
                      <PropRow
                        label={t("properties.created")}
                        value={formatDate(propsRes()!.createdMs)}
                      />
                    </If>
                    <PropRow
                      label={t("properties.modified")}
                      value={formatDate(propsRes()?.modifiedMs ?? entry().modifiedMs)}
                    />
                  </>
                }
              >
                <Text class="text-xs text-muted-foreground">{t("properties.calculatingStats")}</Text>
              </If>
            </View>

            {/* File SHA-256 checksum */}
            <If when={!entry().isDir}>
              <Separator class="my-0" />
              <View class="gap-2">
                <View class="flex-row items-center justify-between">
                  <Text class="text-xs font-medium text-muted-foreground">SHA-256</Text>
                  <If
                    when={sha256().length > 0}
                    else={
                      <Button
                        label={shaLoading() ? t("properties.calculating") : t("properties.calculateSha256")}
                        variant="outline"
                        size="xs"
                        disabled={shaLoading()}
                        onPress={() => void handleComputeSha()}
                      />
                    }
                  >
                    <Button
                      label={copiedLabel() === "sha" ? t("common.copied") : t("properties.copyHash")}
                      icon={copiedLabel() === "sha" ? "check" : "copy"}
                      variant="ghost"
                      size="xs"
                      onPress={() => copyText(sha256(), "sha")}
                    />
                  </If>
                </View>
                <If when={sha256().length > 0}>
                  <Text
                    testID="properties-sha256"
                    class="select-text rounded-(--radius) border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground"
                  >
                    {sha256()}
                  </Text>
                </If>
                <If when={shaError().length > 0}>
                  <Text class="text-xs text-destructive">{shaError()}</Text>
                </If>
              </View>
            </If>
          </View>
        )}
      </If>
    </Dialog>
  );
}
