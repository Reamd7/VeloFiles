// Listary-style Quick Launcher & ultra-fast NTFS MFT file search panel/window.
import type { InputRef, ListRef } from "nsh";
import { cleanup, effect, Image, keymap, List, platform, View } from "nsh";
import { Button as BaseButton, Dialog as BaseDialog } from "nsh/base";
import { isAvailable as desktopAvailable } from "nsh/desktop";
import { resolveSystemIconByPathAsync } from "./FileEntryIcon";
import { t } from "../i18n";
import {
  activateLauncherItem,
  closeLauncher,
  cycleLauncherScope,
  floatingLauncher,
  iconStyle,
  indexStatus,
  installIndexService,
  launcherFocusSeq,
  launcherNotice,
  launcherOpen,
  launcherQuery,
  launcherResults,
  launcherScope,
  launcherSearchMeta,
  launcherAwaitingFirstFileResult,
  launcherSelectedIndex,
  moveLauncherSelection,
  setLauncherQuery,
  setLauncherScope,
  setLauncherSelectedIndex,
  type LauncherItem,
  type LauncherScope,
} from "../store";
import {
  Badge,
  Icon,
  IconButton,
  Input,
  MOTION_CLASSES,
  Text,
  type IconTone,
} from "../ui";

const SCOPES: { id: LauncherScope; label: () => string }[] = [
  { id: "all", label: () => t("launcher.scopeAll") },
  { id: "apps", label: () => t("launcher.scopeApps") },
  { id: "files", label: () => t("launcher.scopeFiles") },
];

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function itemIconTone(item: LauncherItem): IconTone {
  switch (item.kind) {
    case "calc":
      return "success";
    case "app":
      return "primary";
    case "folder":
    case "favorite":
      return "folder";
    case "file": {
      const ext = (item.extension ?? "").toLowerCase();
      if (["zip", "7z", "rar", "tar", "gz", "3mf"].includes(ext)) return "archive";
      if (["ts", "tsx", "js", "jsx", "rs", "py", "json", "toml"].includes(ext)) return "code";
      if (["png", "jpg", "jpeg", "webp", "mp4", "mp3", "stl", "obj", "glb"].includes(ext)) {
        return "media";
      }
      return "muted";
    }
  }
}

const LAUNCHER_PER_FILE_EXTS = new Set(["exe", "ico", "lnk", "url", "cur", "scr", "appref-ms"]);

function LauncherItemIcon(props: { item: LauncherItem }) {
  const nativeIcon = () => {
    const it = props.item;
    if (!it.path) return null;
    const ext = (it.extension ?? "").toLowerCase();
    if (it.kind === "app" && (it.path.includes("\\") || it.path.includes("/"))) {
      return resolveSystemIconByPathAsync(it.path, false, ext, false, 24);
    }
    if (
      (iconStyle() === "system" || (it.kind === "file" && LAUNCHER_PER_FILE_EXTS.has(ext))) &&
      (it.kind === "file" || it.kind === "folder")
    ) {
      return resolveSystemIconByPathAsync(it.path, it.kind === "folder", ext, false, 24);
    }
    return null;
  };

  return (
    <View class="size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60">
      <If
        when={nativeIcon()}
        else={<Icon name={props.item.icon} size={16} tone={itemIconTone(props.item)} />}
      >
        {(src) => (
          <Image
            src={src()}
            accessibilityElementsHidden
            class="size-5 object-contain"
          />
        )}
      </If>
    </View>
  );
}

const NAV_REPEAT_THROTTLE_MS = 75;

/** Active only while the Launcher modal is mounted; auto-unbinds on close. */
function LauncherKeys() {
  let lastMoveAt = 0;
  const stepSelection = (delta: number) => {
    const now = Date.now();
    if (now - lastMoveAt < NAV_REPEAT_THROTTLE_MS) return;
    lastMoveAt = now;
    moveLauncherSelection(delta);
  };

  keymap.bind(
    {
      up: () => stepSelection(-1),
      down: () => stepSelection(1),
    },
    { when: "always", repeat: true, forFocus: true, overFocused: true },
  );
  keymap.bind(
    {
      tab: () => cycleLauncherScope(),
      escape: () => closeLauncher(),
      "mod+enter": () => activateLauncherItem(true),
    },
    { when: "always", forFocus: true, overFocused: true },
  );
  return null;
}

const ROW_HEIGHT = 46;
const ROW_STEP = 48; // 46px row + 2px gap-0.5
const LIST_PAD = 6;

export function QuickLauncherPanel(props: { standalone?: boolean }) {
  let queryInput: InputRef | undefined;
  let resultsList: ListRef | undefined;
  let scrollTop = 0;
  let viewportHeight = 380;
  let focusTimers: ReturnType<typeof setTimeout>[] = [];

  const clearFocusTimers = () => {
    for (const id of focusTimers) clearTimeout(id);
    focusTimers = [];
  };

  const focusInputNow = () => {
    if (!launcherOpen()) return;
    queryInput?.focus();
  };

  cleanup(clearFocusTimers);

  effect(() => {
    const open = launcherOpen();
    void launcherFocusSeq();
    clearFocusTimers();
    if (!open) return;

    scrollTop = 0;
    // Focus immediately plus two short retries to survive Windows Alt+Space popup activation timing.
    focusInputNow();
    for (const delay of [0, 24, 75]) {
      const id = setTimeout(focusInputNow, delay);
      focusTimers.push(id);
    }
  });

  // Keep the keyboard-selected row visible inside the virtualized list viewport.
  effect(() => {
    if (!launcherOpen()) return;
    const idx = launcherSelectedIndex();
    const len = launcherResults().length;
    if (len === 0 || !resultsList) return;

    if (idx === 0) {
      if (scrollTop !== 0) {
        scrollTop = 0;
        resultsList.scrollToOffset({ offset: 0, animated: false });
      }
      return;
    }

    const itemTop = LIST_PAD + idx * ROW_STEP;
    const itemBottom = itemTop + ROW_HEIGHT;
    const viewH = viewportHeight > 0 ? viewportHeight : 380;

    if (itemTop < scrollTop) {
      resultsList.scrollToIndex({ index: idx, viewPosition: 0, animated: false });
    } else if (itemBottom > scrollTop + viewH) {
      resultsList.scrollToIndex({ index: idx, viewPosition: 1, animated: false });
    }
  });

  const statusLine = () => {
    const st = indexStatus();
    if (st.state === "indexing") {
      return st.serviceConnected
        ? t("launcher.statusServiceIndexing")
        : t("launcher.statusIndexing");
    }
    if (st.mode === "service" || st.mode === "ntfs-mft") {
      const prefix =
        st.mode === "service" ? t("launcher.statusService") : t("launcher.statusMft");
      const vols = st.indexedVolumes.map((v) => v.replace(/\\$/, "")).join(" ");
      return `${prefix} · ${t("launcher.statusFiles", { count: formatCompactCount(st.indexedFiles) })}${
        vols ? ` (${vols})` : ""
      }${st.usnWatching ? ` · ${t("launcher.statusLive")}` : ""}`;
    }
    if (st.mode === "fallback") {
      return t("launcher.statusUserFolders", { count: formatCompactCount(st.indexedFiles) });
    }
    return t("launcher.statusIdle");
  };

  const panel = (
    <View
      testID="quick-launcher-modal"
      class={
        props.standalone
          ? "flex-1 flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-xl"
          : "flex-col"
      }
    >
      <LauncherKeys />
        {/* Top Omnibox Input */}
        <View
          desktop={props.standalone ? { windowDrag: true } : undefined}
          class="flex-row items-center gap-2.5 border-b border-border px-3.5 py-3"
        >
          <Icon name="zap" size={18} tone="primary" />
          <Input
            ref={(r) => (queryInput = r)}
            autoFocus
            value={launcherQuery()}
            onChange={setLauncherQuery}
            onSubmit={() => activateLauncherItem(false)}
            placeholder={t("launcher.placeholder")}
            accessibilityLabel={t("launcher.inputA11y")}
            returnKeyType="search"
            testID="launcher-search-input"
            class="h-8 flex-1 border-0 bg-transparent px-0 text-sm text-foreground"
          />
          <If when={launcherQuery().length > 0}>
            <IconButton
              icon="x"
              size="xs"
              accessibilityLabel={t("launcher.clearQueryA11y")}
              onPress={() => {
                setLauncherQuery("");
                queryInput?.focus();
              }}
              class="size-6 rounded-full"
            />
          </If>
        </View>

        {/* Scope Chips & Engine Status Strip */}
        <View
          desktop={props.standalone ? { windowDrag: true } : undefined}
          class="flex-row items-center justify-between gap-2 border-b border-border bg-card/60 px-3.5 py-2"
        >
          <View
            desktop={props.standalone ? { windowDrag: false } : undefined}
            class="flex-row items-center gap-1"
          >
            <Each of={SCOPES} key={(s) => s.id}>
              {(scope) => {
                const active = () => launcherScope() === scope().id;
                return (
                  <BaseButton
                    selected={active()}
                    accessibilityLabel={t("launcher.scopeA11y", { label: scope().label() })}
                    onPress={() => {
                      setLauncherScope(scope().id);
                      queryInput?.focus();
                    }}
                    class={`h-6 items-center justify-center rounded-full px-2.5 focus-visible:outline-2 focus-visible:outline-ring ${
                      active()
                        ? "bg-primary text-primary-foreground"
                        : "bg-transparent hover:bg-muted"
                    } ${MOTION_CLASSES.hoverWash}`}
                  >
                    <Text
                      class={`text-xs ${
                        active() ? "font-semibold text-primary-foreground" : "text-muted-foreground"
                      }`}
                    >
                      {scope().label()}
                    </Text>
                  </BaseButton>
                );
              }}
            </Each>
          </View>

          <View class="flex-row items-center gap-2">
            <Text class="text-xs text-muted-foreground">{statusLine()}</Text>
            <If when={!indexStatus().serviceConnected && !indexStatus().isElevated}>
              <BaseButton
                accessibilityLabel={t("launcher.installServiceA11y")}
                onPress={installIndexService}
                class={`h-6 flex-row items-center gap-1 rounded-full border border-primary/40 bg-accent px-2 hover:bg-primary/15 focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
              >
                <Icon name="shield" size={11} tone="primary" />
                <Text class="text-xs font-medium text-primary">{t("launcher.installService")}</Text>
              </BaseButton>
            </If>
          </View>
        </View>

        {/* Optional Status Notice Banner */}
        <If when={launcherNotice()}>
          {(notice) => (
            <View class="border-b border-border bg-accent/60 px-3.5 py-1.5">
              <Text class="text-xs text-foreground">{notice()}</Text>
            </View>
          )}
        </If>

        {/* Ranked Results List (virtualized so icon loading only runs for visible rows) */}
        <List
          ref={(r) => (resultsList = r)}
          each={launcherResults()}
          keyExtractor={(item) => item.id}
          estimatedItemSize={ROW_STEP}
          onScroll={(e) => {
            scrollTop = e.offset.y;
            if (e.size.height > 0) viewportHeight = e.size.height;
          }}
          empty={
            <If when={!launcherAwaitingFirstFileResult()}>
              <View class="items-center justify-center gap-1.5 py-12 px-4">
                <Icon name="search" size={22} tone="muted" />
                <Text class="text-sm font-medium text-foreground">
                  {indexStatus().state === "indexing"
                    ? t("launcher.buildingIndex")
                    : t("launcher.noResults")}
                </Text>
                <Text class="text-center text-xs text-muted-foreground">
                  {indexStatus().mode === "fallback"
                    ? t("launcher.fallbackHint")
                    : t("launcher.searchHint")}
                </Text>
              </View>
            </If>
          }
          class={props.standalone ? "flex-1 min-h-0" : "h-[380px]"}
          contentClass="p-1.5 gap-0.5"
        >
          {(item, idx) => {
            const isSelected = () => idx() === launcherSelectedIndex();
            const canReveal = () =>
              item().kind === "file" ||
              (item().kind === "app" &&
                Boolean(item().path?.includes("\\") || item().path?.includes("/")));

            return (
              <View
                class={`h-[46px] flex-row items-center gap-2.5 rounded-lg border px-2.5 ${
                  isSelected()
                    ? "border-primary/35 bg-accent"
                    : "border-transparent bg-transparent hover:bg-muted/70"
                } ${MOTION_CLASSES.hoverWash}`}
              >
                <BaseButton
                  selected={isSelected()}
                  accessibilityLabel={`${item().title}, ${item().badge}`}
                  onPress={() => {
                    setLauncherSelectedIndex(idx());
                    item().run(false);
                  }}
                  class="flex-1 min-w-0 flex-row items-center gap-2.5 focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <LauncherItemIcon item={item()} />
                  <View class="flex-1 min-w-0 overflow-hidden gap-0.5">
                    <Text
                      class={`min-w-0 overflow-hidden truncate text-sm ${
                        isSelected()
                          ? "font-semibold text-foreground"
                          : "font-medium text-foreground"
                      }`}
                    >
                      {item().title}
                    </Text>
                    <Text class="min-w-0 overflow-hidden truncate text-xs text-muted-foreground">
                      {item().subtitle}
                    </Text>
                  </View>
                </BaseButton>

                <View class="shrink-0 flex-row items-center gap-1.5">
                  <If when={canReveal()}>
                    <IconButton
                      icon="folder-open"
                      size="xs"
                      accessibilityLabel={t("launcher.revealNamed", { title: item().title })}
                      tooltip={t("launcher.revealTooltip")}
                      onPress={() => item().run(true)}
                    />
                  </If>
                  <Badge label={item().badge} />
                </View>
              </View>
            );
          }}
        </List>

        {/* Keyboard Hints & Query Timing Footer */}
        <View
          desktop={props.standalone ? { windowDrag: true } : undefined}
          class="flex-row items-center justify-between gap-2 border-t border-border bg-card/70 px-3.5 py-2"
        >
          <Text class="truncate text-xs text-muted-foreground">
            {t("launcher.footerHints")}
          </Text>
          <Text class="shrink-0 font-mono text-xs text-muted-foreground">
            {t("launcher.hitsMeta", {
              count: launcherResults().length,
              ms: launcherSearchMeta().elapsedMs.toFixed(1),
            })}
          </Text>
        </View>
      </View>
  );

  if (props.standalone) {
    return <View class="flex-1 bg-transparent p-4">{panel}</View>;
  }
  return panel;
}

/** In-window modal fallback used when floating popup window mode is turned off. */
export function QuickLauncherModal() {
  const showModal = () => (!desktopAvailable || !floatingLauncher()) && launcherOpen();
  return (
    <BaseDialog
      open={showModal()}
      onOpenChange={(e) => {
        if (!e.open) closeLauncher();
      }}
      accessibilityLabel={t("launcher.modalA11y")}
      animation="fade"
      backdropClass={platform.desktop ? "bg-black/30" : "bg-black/45"}
      class="m-auto w-[680px] max-w-[92%] overflow-hidden rounded-xl border border-border bg-popover shadow-2xl"
    >
      <If when={showModal()}>
        <QuickLauncherPanel />
      </If>
    </BaseDialog>
  );
}
