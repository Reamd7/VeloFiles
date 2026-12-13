// Customizable keyboard shortcuts settings section with key recording, conflict resolution, and reset controls.
import type { ViewRef } from "nsh";
import { cleanup, effect, keymap, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "../../i18n";
import {
  customizedShortcutCount,
  formatModifierPreview,
  formatShortcutLabel,
  getRecordableKeystrokes,
  getShortcutDefinition,
  isShortcutCustomized,
  parseKeyEventToShortcut,
  previewSpaceQuickLook,
  resetAllShortcuts,
  resetShortcut,
  setShortcutKey,
  setShortcutRecording,
  SHORTCUT_DEFINITIONS,
  SHORTCUT_GROUPS,
  shortcutKey,
  shortcutLabel,
  shortcutRecording,
  type ShortcutActionId,
  type ShortcutDefinition,
} from "../../store";
import { Badge, Icon, IconButton, Input, MOTION_CLASSES, Text } from "../../ui";
import { SETTINGS_KEYWORDS, type ShowCardFn } from "./settingsShared";

type ShortcutFeedback =
  | {
      kind: "conflict";
      actionId: ShortcutActionId;
      keystroke: string;
      label: string;
      conflictId: ShortcutActionId;
    }
  | {
      kind: "error";
      actionId: ShortcutActionId;
      message: string;
    };

const BUILTIN_SHORTCUT_ROWS: { keys: () => string; action: () => string }[] = [
  { keys: () => "↑ / ↓ / ← / → / Shift+↑↓", action: () => t("settings.shortcuts.builtinKeyboardNav") },
  { keys: () => "Home / End", action: () => t("settings.shortcuts.builtinHomeEnd") },
  { keys: () => "Enter / Backspace", action: () => t("settings.shortcuts.builtinOpenUp") },
  { keys: () => "Tab", action: () => t("settings.shortcuts.builtinSwitchPane") },
  { keys: () => "Esc", action: () => t("settings.shortcuts.builtinEscape") },
  { keys: () => "Ctrl+Click / Shift+Click", action: () => t("settings.shortcuts.builtinMultiSelect") },
  { keys: () => t("settings.shortcuts.builtinMouseSideKeys"), action: () => t("settings.shortcuts.builtinMouseSide") },
  { keys: () => t("settings.shortcuts.builtinCtrlWheelKeys"), action: () => t("settings.shortcuts.builtinCtrlWheel") },
  { keys: () => t("settings.shortcuts.builtinTabMouseKeys"), action: () => t("settings.shortcuts.builtinTabMouse") },
];

export function SettingsShortcutsSection(props: { showCard: ShowCardFn }) {
  const filterQuery = signal("");
  const modifierPreview = signal("");
  const feedback = signal<ShortcutFeedback | null>(null);

  cleanup(() => {
    setShortcutRecording(null);
  });

  const stopRecording = () => {
    setShortcutRecording(null);
    modifierPreview.set("");
  };

  const commitRecordedKeystroke = (id: ShortcutActionId, keystroke: string) => {
    modifierPreview.set("");
    if (keystroke === shortcutKey(id)) {
      feedback.set(null);
      stopRecording();
      return;
    }
    const res = setShortcutKey(id, keystroke);
    if (res.ok) {
      feedback.set(null);
      stopRecording();
    } else {
      stopRecording();
      feedback.set({
        kind: "conflict",
        actionId: id,
        keystroke,
        label: formatShortcutLabel(keystroke),
        conflictId: res.conflictId,
      });
    }
  };

  // Capture all valid keystrokes via NSH keymap while recording so Alt/Ctrl/Function combos
  // work reliably without system menu beeps or focus fragility (desktop + headless tests).
  effect(() => {
    const targetId = shortcutRecording();
    if (!targetId) return;

    const bindings: Record<string, (e: { keystroke: string }) => void> = {
      escape: () => {
        feedback.set(null);
        stopRecording();
      },
    };
    for (const stroke of getRecordableKeystrokes()) {
      bindings[stroke] = () => commitRecordedKeystroke(targetId, stroke);
    }

    const unbinds: (() => void)[] = [];
    try {
      unbinds.push(keymap.bind(bindings, { when: "always", overFocused: true }));
    } catch {
      for (const [stroke, handler] of Object.entries(bindings)) {
        try {
          unbinds.push(keymap.bind(stroke, handler, { when: "always", overFocused: true }));
        } catch {
          // Skip any platform-rejected keystroke safely.
        }
      }
    }
    cleanup(() => {
      for (const unbind of unbinds) {
        unbind();
      }
    });
  });

  const startRecording = (id: ShortcutActionId) => {
    feedback.set(null);
    modifierPreview.set("");
    setShortcutRecording(id);
  };

  const handleClear = (id: ShortcutActionId) => {
    if (shortcutRecording() === id) stopRecording();
    if (feedback()?.actionId === id) feedback.set(null);
    setShortcutKey(id, null);
  };

  const handleResetOne = (id: ShortcutActionId) => {
    if (shortcutRecording() === id) stopRecording();
    if (feedback()?.actionId === id) feedback.set(null);
    resetShortcut(id);
  };

  const handleResetAll = () => {
    stopRecording();
    feedback.set(null);
    resetAllShortcuts();
  };

  const matchesShortcutFilter = (def: ShortcutDefinition): boolean => {
    const q = filterQuery().trim().toLowerCase();
    if (!q) return true;
    const label = t(def.labelKey).toLowerCase();
    const desc = t(def.descKey).toLowerCase();
    const current = (shortcutLabel(def.id) ?? "").toLowerCase();
    const stroke = (shortcutKey(def.id) ?? "").toLowerCase();
    return label.includes(q) || desc.includes(q) || current.includes(q) || stroke.includes(q);
  };

  const visibleGroups = () =>
    SHORTCUT_GROUPS.map((group) => ({
      group,
      items: SHORTCUT_DEFINITIONS.filter((d) => d.group === group.id && matchesShortcutFilter(d)),
    })).filter((entry) => entry.items.length > 0);

  return (
    <If when={props.showCard("shortcuts", SETTINGS_KEYWORDS.shortcuts)}>
      <View testID="settings-shortcuts-section" class="gap-5">
        {/* Top Toolbar: Inline Filter + Customized Count + Reset All */}
        <View class="flex-row flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-background/50 px-4 py-3">
          <View class="h-8 min-w-[200px] flex-1 flex-row items-center gap-1.5 rounded-lg border border-input bg-card px-2.5">
            <Icon name="search" size={13} tone="muted" class="shrink-0" />
            <Input
              value={filterQuery()}
              onChange={(val) => {
                filterQuery.set(val);
                if (shortcutRecording()) stopRecording();
              }}
              placeholder={t("settings.shortcuts.filterPlaceholder")}
              accessibilityLabel={t("settings.shortcuts.filterPlaceholder")}
              testID="shortcuts-filter-input"
              class="h-6 flex-1 border-0 bg-transparent px-0 text-xs"
            />
            <If when={filterQuery().length > 0}>
              <IconButton
                icon="x"
                size="xs"
                accessibilityLabel={t("settings.shortcuts.clearFilter")}
                onPress={() => filterQuery.set("")}
                class="size-4 rounded-full"
              />
            </If>
          </View>

          <View class="flex-row items-center gap-2">
            <If when={customizedShortcutCount() > 0}>
              <Badge
                label={t("settings.shortcuts.modifiedCount", {
                  count: customizedShortcutCount(),
                })}
                tone="default"
              />
            </If>
            <BaseButton
              testID="shortcuts-reset-all-btn"
              accessibilityLabel={t("settings.shortcuts.resetAll")}
              disabled={customizedShortcutCount() === 0}
              onPress={handleResetAll}
              class={`h-8 flex-row items-center gap-1.5 rounded-(--radius) border border-border bg-card px-3 hover:bg-muted active:bg-accent disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
            >
              <Icon name="rotate-ccw" size={12} tone="muted" class="shrink-0" />
              <Text class="text-xs font-medium text-foreground">
                {t("settings.shortcuts.resetAll")}
              </Text>
            </BaseButton>
          </View>
        </View>

        {/* Recording Hint Banner */}
        <If when={shortcutRecording() !== null}>
          <View
            testID="shortcuts-recording-banner"
            class="flex-row items-center justify-between gap-3 rounded-lg border border-primary/40 bg-accent/70 px-3.5 py-2"
          >
            <View class="flex-1 flex-row items-center gap-2">
              <Icon name="keyboard" size={14} tone="primary" class="shrink-0" />
              <Text class="flex-1 text-xs text-foreground">
                {t("settings.shortcuts.recordingHint", {
                  action: t(getShortcutDefinition(shortcutRecording()!).labelKey),
                })}
              </Text>
            </View>
            <BaseButton
              accessibilityLabel={t("common.cancel")}
              onPress={stopRecording}
              class={`h-6 rounded-md border border-border bg-card px-2 hover:bg-muted ${MOTION_CLASSES.hoverWash}`}
            >
              <Text class="text-[11px] font-medium text-foreground">{t("common.cancel")}</Text>
            </BaseButton>
          </View>
        </If>

        {/* Grouped Editable Shortcut Rows */}
        <If
          when={visibleGroups().length > 0}
          else={
            <View class="items-center justify-center gap-1.5 rounded-xl border border-border bg-background/40 py-10 px-4">
              <Icon name="search" size={18} tone="muted" />
              <Text class="text-xs font-medium text-foreground">
                {t("settings.shortcuts.noMatching")}
              </Text>
            </View>
          }
        >
          <Each of={visibleGroups()} key={(g) => g.group.id}>
            {(entry) => (
              <View class="gap-2.5">
                <Text class="text-sm font-semibold text-foreground">
                  {t(entry().group.titleKey)}
                </Text>
                <View
                  testID={`shortcuts-group-${entry().group.id}`}
                  class="overflow-hidden rounded-xl border border-border bg-background/50"
                >
                  <Each of={entry().items} key={(item) => item.id}>
                    {(item, idx) => {
                      const def = item();
                      const isLast = () => idx() === entry().items.length - 1;
                      const isRecording = () => shortcutRecording() === def.id;
                      const currentStroke = () => shortcutKey(def.id);
                      const currentLabel = () => shortcutLabel(def.id);
                      const customized = () => isShortcutCustomized(def.id);
                      const rowFeedback = () => {
                        const fb = feedback();
                        return fb && fb.actionId === def.id ? fb : null;
                      };
                      const spacePreviewDisabledNote = () =>
                        def.id === "quickLook" &&
                        currentStroke() === "space" &&
                        !previewSpaceQuickLook();

                      return (
                        <View
                          testID={`shortcut-row-${def.id}`}
                          class={`px-4 py-3 ${isLast() ? "" : "border-b border-border/70"}`}
                        >
                          <View class="flex-row items-center justify-between gap-3">
                            {/* Left: Icon + Action Name + Description */}
                            <View class="min-w-0 flex-1 flex-row items-center gap-3">
                              <Icon name={def.icon} size={15} tone="muted" class="shrink-0" />
                              <View class="min-w-0 flex-1 gap-0.5">
                                <View class="flex-row items-center gap-1.5">
                                  <Text class="text-[13px] font-medium text-foreground">
                                    {t(def.labelKey)}
                                  </Text>
                                  <If when={customized()}>
                                    <Badge
                                      label={t("settings.shortcuts.modifiedBadge")}
                                      tone="default"
                                    />
                                  </If>
                                </View>
                                <Text class="text-xs leading-relaxed text-muted-foreground">
                                  {t(def.descKey)}
                                </Text>
                                <If when={spacePreviewDisabledNote()}>
                                  <Text class="text-[11px] text-warning">
                                    {t("settings.shortcuts.quickLookDisabledNote")}
                                  </Text>
                                </If>
                              </View>
                            </View>

                            {/* Right: Keycap Recorder + Reset / Clear Controls */}
                            <View class="shrink-0 flex-row items-center gap-1.5">
                              <If
                                when={isRecording()}
                                else={
                                  <BaseButton
                                    testID={`shortcut-edit-${def.id}`}
                                    accessibilityLabel={t("settings.shortcuts.editA11y", {
                                      action: t(def.labelKey),
                                      key: currentLabel() ?? t("settings.shortcuts.unbound"),
                                    })}
                                    onPress={() => startRecording(def.id)}
                                    class={`h-7 min-w-[84px] flex-row items-center justify-center rounded-md border px-2.5 focus-visible:outline-2 focus-visible:outline-ring ${
                                      currentLabel()
                                        ? "border-border bg-card hover:border-primary/60 hover:bg-muted/70"
                                        : "border-border/80 bg-muted/40 hover:border-primary/60 hover:bg-muted"
                                    } ${MOTION_CLASSES.hoverWash}`}
                                  >
                                    <Text
                                      class={`text-xs font-medium ${
                                        currentLabel()
                                          ? "text-foreground"
                                          : "text-muted-foreground"
                                      }`}
                                    >
                                      {currentLabel() ?? t("settings.shortcuts.unbound")}
                                    </Text>
                                  </BaseButton>
                                }
                              >
                                <View
                                  testID={`shortcut-capture-${def.id}`}
                                  focusable
                                  captureKeys="all"
                                  accessibilityLabel={t("settings.shortcuts.pressKeysA11y", {
                                    action: t(def.labelKey),
                                  })}
                                  ref={(r: ViewRef | undefined) => {
                                    if (r) {
                                      setTimeout(() => {
                                        if (shortcutRecording() === def.id) {
                                          r.focus();
                                        }
                                      }, 0);
                                    }
                                  }}
                                  onKeyUp={(e) => {
                                    if (shortcutRecording() === def.id) {
                                      modifierPreview.set(formatModifierPreview(e.modifiers));
                                    }
                                  }}
                                  onKeyDown={(e) => {
                                    if (shortcutRecording() !== def.id || e.repeat) return;
                                    const parsed = parseKeyEventToShortcut(e);
                                    if (parsed.kind === "cancel") {
                                      feedback.set(null);
                                      stopRecording();
                                      return;
                                    }
                                    if (parsed.kind === "modifier-only") {
                                      modifierPreview.set(parsed.preview);
                                      return;
                                    }
                                    modifierPreview.set("");
                                    if (parsed.kind === "reserved") {
                                      feedback.set({
                                        kind: "error",
                                        actionId: def.id,
                                        message: t("settings.shortcuts.errorReserved", {
                                          key: parsed.label,
                                        }),
                                      });
                                      return;
                                    }
                                    if (parsed.kind === "needs-modifier") {
                                      feedback.set({
                                        kind: "error",
                                        actionId: def.id,
                                        message: t("settings.shortcuts.errorNeedsModifier", {
                                          key: parsed.keyLabel,
                                        }),
                                      });
                                      return;
                                    }
                                    if (parsed.kind === "unsupported") {
                                      feedback.set({
                                        kind: "error",
                                        actionId: def.id,
                                        message: t("settings.shortcuts.errorUnsupported"),
                                      });
                                      return;
                                    }

                                    commitRecordedKeystroke(def.id, parsed.keystroke);
                                  }}
                                  class="h-7 min-w-[120px] flex-row items-center justify-center rounded-md border-2 border-primary bg-accent px-2.5"
                                >
                                  <Text class="text-xs font-semibold text-primary">
                                    {modifierPreview()
                                      ? `${modifierPreview()}+…`
                                      : t("settings.shortcuts.pressKeys")}
                                  </Text>
                                </View>
                              </If>

                              <If when={customized()}>
                                <IconButton
                                  icon="rotate-ccw"
                                  size="xs"
                                  testID={`shortcut-reset-${def.id}`}
                                  accessibilityLabel={t("settings.shortcuts.resetOneA11y", {
                                    action: t(def.labelKey),
                                  })}
                                  tooltip={t("settings.shortcuts.resetOne")}
                                  onPress={() => handleResetOne(def.id)}
                                  class="size-7 rounded-md"
                                />
                              </If>
                              <If when={currentStroke() !== null}>
                                <IconButton
                                  icon="x"
                                  size="xs"
                                  testID={`shortcut-clear-${def.id}`}
                                  accessibilityLabel={t("settings.shortcuts.clearOneA11y", {
                                    action: t(def.labelKey),
                                  })}
                                  tooltip={t("settings.shortcuts.clearOne")}
                                  onPress={() => handleClear(def.id)}
                                  class="size-7 rounded-md"
                                />
                              </If>
                            </View>
                          </View>

                          {/* Inline Conflict / Error Feedback Bar */}
                          <If when={rowFeedback() !== null}>
                            {() => {
                              const fb = () => rowFeedback()!;
                              return (
                                <If
                                  when={fb().kind === "conflict"}
                                  else={
                                    <View
                                      testID={`shortcut-error-${def.id}`}
                                      class="mt-2 flex-row items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-1.5"
                                    >
                                      <Icon
                                        name="alert-circle"
                                        size={13}
                                        tone="destructive"
                                        class="shrink-0"
                                      />
                                      <Text class="flex-1 text-xs text-destructive">
                                        {fb().kind === "error" ? (fb() as { message: string }).message : ""}
                                      </Text>
                                    </View>
                                  }
                                >
                                  <View
                                    testID={`shortcut-conflict-${def.id}`}
                                    class="mt-2 flex-row flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2"
                                  >
                                    <View class="min-w-0 flex-1 flex-row items-center gap-2">
                                      <Icon
                                        name="alert-circle"
                                        size={13}
                                        tone="warning"
                                        class="shrink-0"
                                      />
                                      <Text class="flex-1 text-xs text-foreground">
                                        {fb().kind === "conflict"
                                          ? t("settings.shortcuts.conflictMessage", {
                                              key: (fb() as { label: string }).label,
                                              action: t(
                                                getShortcutDefinition(
                                                  (fb() as { conflictId: ShortcutActionId }).conflictId,
                                                ).labelKey,
                                              ),
                                            })
                                          : ""}
                                      </Text>
                                    </View>
                                    <View class="shrink-0 flex-row items-center gap-1.5">
                                      <BaseButton
                                        testID={`shortcut-conflict-replace-${def.id}`}
                                        accessibilityLabel={t("settings.shortcuts.conflictReplace")}
                                        onPress={() => {
                                          const cur = rowFeedback();
                                          if (cur?.kind === "conflict") {
                                            setShortcutKey(def.id, cur.keystroke, {
                                              replaceConflict: true,
                                            });
                                            feedback.set(null);
                                          }
                                        }}
                                        class={`h-6 rounded-md bg-primary px-2.5 hover:opacity-90 ${MOTION_CLASSES.hoverWash}`}
                                      >
                                        <Text class="text-[11px] font-medium text-primary-foreground">
                                          {t("settings.shortcuts.conflictReplace")}
                                        </Text>
                                      </BaseButton>
                                      <BaseButton
                                        testID={`shortcut-conflict-cancel-${def.id}`}
                                        accessibilityLabel={t("common.cancel")}
                                        onPress={() => feedback.set(null)}
                                        class={`h-6 rounded-md border border-border bg-card px-2.5 hover:bg-muted ${MOTION_CLASSES.hoverWash}`}
                                      >
                                        <Text class="text-[11px] font-medium text-foreground">
                                          {t("common.cancel")}
                                        </Text>
                                      </BaseButton>
                                    </View>
                                  </View>
                                </If>
                              );
                            }}
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </View>
            )}
          </Each>
        </If>

        {/* Built-in Fixed Navigation & Pointer Interactions Reference */}
        <If when={filterQuery().trim().length === 0}>
          <View class="gap-2.5">
            <View class="gap-0.5">
              <Text class="text-sm font-semibold text-foreground">
                {t("settings.shortcuts.builtinTitle")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("settings.shortcuts.builtinDesc")}
              </Text>
            </View>
            <View
              testID="shortcuts-builtin-group"
              class="overflow-hidden rounded-xl border border-border bg-background/50 px-4 py-2"
            >
              <Each of={BUILTIN_SHORTCUT_ROWS} key={(row) => row.keys()}>
                {(row, idx) => (
                  <View
                    class={`flex-row items-center justify-between gap-4 py-2 ${
                      idx() === BUILTIN_SHORTCUT_ROWS.length - 1
                        ? ""
                        : "border-b border-border/50"
                    }`}
                  >
                    <Text class="flex-1 text-xs text-foreground">{row().action()}</Text>
                    <Badge label={row().keys()} />
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>
      </View>
    </If>
  );
}
