import type { ListRef, ScrollRef } from "nsh";
import { cleanup, computed, effect, List, resource, Scroll, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { FileSystem, type FileEntry } from "explorer-fs";
import { displayEntryName, sortEntries } from "../format";
import { t } from "../i18n";
import {
  activePane,
  cancelGitStatusChannel,
  clearSelection,
  clipboard,
  compactView,
  currentWindowId,
  detailsOpen,
  gitLocalDrivesOnly,
  gitMaxChildRepos,
  gitMaxConcurrency,
  gitRefreshSeq,
  gitScanChildRepos,
  gitShowIgnoredBadge,
  gitStatusEnabled,
  gitTimeoutSecs,
  isInlineRenaming,
  isNonDirectoryPath,
  navigate,
  openEntry,
  paneState,
  paneVisibleEntries,
  pathsEqual,
  requestGitStatusForDir,
  selectionScrollSeq,
  selectOnly,
  showFileExtensions,
  showHidden,
  sidebarOpen,
  sortDirForPath,
  sortKeyForPath,
  type PaneId,
} from "../store";
import { Icon, MOTION_CLASSES, Text, TruncatedText } from "../ui";
import { createArrayListSource } from "./file-list/listSources";
import { FileEntryIcon } from "./FileEntryIcon";
import { InlineRenameInput } from "./InlineRenameInput";

let lastColPress = { path: "", at: 0 };

function normalize(p: string): string {
  return p.replace(/[\\/]+$/, "").toLowerCase();
}

function AncestorColumn(props: {
  pane: PaneId;
  dirPath: string;
  label: string;
  activeChildPath: string;
}) {
  const listing = resource(
    () => `${props.dirPath}\0${showHidden() ? 1 : 0}`,
    async (key) => {
      const [dirPath, hiddenFlag] = key.split("\0");
      return FileSystem.listDir(dirPath, hiddenFlag === "1");
    },
  );

  const sorted = computed<FileEntry[]>(() =>
    sortEntries(
      listing()?.entries ?? [],
      sortKeyForPath(props.dirPath),
      sortDirForPath(props.dirPath),
    ),
  );
  const sortedSource = computed(() => createArrayListSource(sorted()));

  const ownerWin = currentWindowId();
  const colGitChannel = () => `git-col:${ownerWin}:${props.pane}:${props.dirPath}`;
  effect(() => {
    const enabled = gitStatusEnabled();
    void gitShowIgnoredBadge();
    void gitScanChildRepos();
    void gitLocalDrivesOnly();
    void gitTimeoutSecs();
    void gitMaxChildRepos();
    void gitMaxConcurrency();
    void gitRefreshSeq();
    const list = sorted();
    if (enabled && !isNonDirectoryPath(props.dirPath) && list.length > 0) {
      requestGitStatusForDir(props.dirPath, list, { channel: colGitChannel(), force: false });
    } else {
      cancelGitStatusChannel(colGitChannel());
    }
  });
  cleanup(() => cancelGitStatusChannel(colGitChannel()));

  const isHighlighted = (entryPath: string) =>
    normalize(entryPath) === normalize(props.activeChildPath);

  return (
    <View class="flex-1 min-w-56 border-r border-border bg-card">
      <View class="h-8 flex-row items-center border-b border-border px-3">
        <Text class="flex-1 truncate text-xs font-medium text-muted-foreground">
          {props.label}
        </Text>
      </View>
      <If
        when={listing.state() === "pending" && sorted().length === 0}
        else={
          <List
            each={sortedSource()}
            keyExtractor={(e) => e.path}
            estimatedItemSize={compactView() ? 26 : 32}
            class="flex-1"
            contentClass={compactView() ? "p-1 gap-0" : "p-1.5 gap-0.5"}
          >
            {(entry) => (
              <BaseButton
                selected={isHighlighted(entry().path)}
                accessibilityLabel={entry().name}
                onPress={() => {
                  const item = entry();
                  if (item.isDir) {
                    navigate(item.path, props.pane);
                  } else {
                    navigate(props.dirPath, props.pane);
                    selectOnly(item.path, props.pane);
                  }
                }}
                class={`${
                  compactView() ? "h-6" : "h-7"
                } flex-row items-center gap-2 rounded-(--radius) px-2 hover:bg-muted active:bg-accent selected:bg-accent focus-visible:outline-2 focus-visible:outline-ring ${MOTION_CLASSES.hoverWash}`}
              >
                <FileEntryIcon entry={entry()} size={16} />
                <TruncatedText
                  text={displayEntryName(entry(), showFileExtensions())}
                  tooltipText={entry().name}
                  class={`min-w-0 flex-1 overflow-hidden truncate text-xs ${
                    isHighlighted(entry().path)
                      ? "font-medium text-foreground"
                      : "text-foreground"
                  }`}
                />
                <If when={entry().isDir}>
                  <Icon name="chevron-right" size={12} tone="muted" />
                </If>
              </BaseButton>
            )}
          </List>
        }
      >
        <View class="flex-1 items-center justify-center p-4">
          <Text class="text-xs text-muted-foreground">{t("common.loading")}</Text>
        </View>
      </If>
    </View>
  );
}

function ActiveColumn(props: { pane: PaneId; label: string }) {
  const entries = () => paneVisibleEntries(props.pane);
  const entriesSource = computed(() => createArrayListSource(entries()));
  const selectedSet = computed(() => {
    const set = new Set<string>();
    for (const p of paneState(props.pane).selectedPaths) {
      set.add(normalize(p));
    }
    return set;
  });
  const cutSet = computed(() => {
    const clip = clipboard();
    if (!clip || clip.mode !== "cut") return null;
    const set = new Set<string>();
    for (const p of clip.paths) {
      set.add(normalize(p));
    }
    return set;
  });
  const isSelected = (path: string) => selectedSet().has(normalize(path));
  const isCut = (path: string) => {
    const set = cutSet();
    return set !== null && set.has(normalize(path));
  };
  const listRef = signal<ListRef | undefined>(undefined);
  let lastHandledScrollSeq = 0;
  let pendingScrollSeq = 0;
  let pendingScrollTarget = "";

  effect(() => {
    const seq = selectionScrollSeq();
    const ref = listRef();
    if (seq === 0 || seq === lastHandledScrollSeq || activePane() !== props.pane || !ref) return;
    const focusPath = paneState(props.pane).selectionFocus;
    if (!focusPath) {
      lastHandledScrollSeq = seq;
      return;
    }
    const focusKey = normalize(focusPath);
    if (pendingScrollSeq !== seq) {
      pendingScrollSeq = seq;
      pendingScrollTarget = focusKey;
    } else if (pendingScrollTarget !== focusKey) {
      lastHandledScrollSeq = seq;
      return;
    }
    const idx = entries().findIndex((e) => pathsEqual(e.path, focusPath));
    if (idx !== -1) {
      lastHandledScrollSeq = seq;
      ref.scrollToIndex({ index: idx, animated: false });
    }
  });

  const handlePress = (entry: FileEntry) => {
    if (entry.isDir) {
      navigate(entry.path, props.pane);
      return;
    }
    const now = Date.now();
    if (lastColPress.path === entry.path && now - lastColPress.at < 420) {
      lastColPress = { path: "", at: 0 };
      openEntry(entry, props.pane);
    } else {
      lastColPress = { path: entry.path, at: now };
      selectOnly(entry.path, props.pane);
    }
  };

  return (
    <View class="flex-1 min-w-56 bg-card">
      <View class="h-8 flex-row items-center justify-between border-b border-border px-3">
        <Text class="flex-1 truncate text-xs font-semibold text-foreground">
          {props.label}
        </Text>
        <Text class="text-xs text-muted-foreground tabular-nums">
          {entries().length}
        </Text>
      </View>
      <If
        when={entries().length > 0}
        else={
          <View class="flex-1 items-center justify-center p-6">
            <Text class="text-xs text-muted-foreground">{t("fileList.emptyFolderShort")}</Text>
          </View>
        }
      >
        <List
          ref={(r) => listRef.set(r)}
          each={entriesSource()}
          keyExtractor={(e) => e.path}
          estimatedItemSize={compactView() ? 26 : 32}
          onPress={() => clearSelection(props.pane)}
          class="flex-1"
          contentClass={compactView() ? "p-1 gap-0" : "p-1.5 gap-0.5"}
        >
          {(entry) => {
            const renaming = () => isInlineRenaming(props.pane, entry().path);
            return (
              <BaseButton
                selected={isSelected(entry().path)}
                accessibilityLabel={entry().name}
                onPress={() => {
                  if (!renaming()) handlePress(entry());
                }}
                class={`${
                  compactView() ? "h-6" : "h-7"
                } flex-row items-center gap-2 rounded-(--radius) px-2 hover:bg-muted active:bg-accent selected:bg-accent focus-visible:outline-2 focus-visible:outline-ring ${
                  isCut(entry().path) ? "opacity-50" : ""
                } ${MOTION_CLASSES.hoverWash}`}
              >
                <FileEntryIcon entry={entry()} size={16} />
                <If
                  when={renaming()}
                  else={
                    <TruncatedText
                      text={displayEntryName(entry(), showFileExtensions())}
                      tooltipText={entry().name}
                      class="min-w-0 flex-1 overflow-hidden truncate text-xs text-foreground"
                    />
                  }
                >
                  <InlineRenameInput entry={entry()} variant="columns" />
                </If>
                <If when={entry().isDir}>
                  <Icon name="chevron-right" size={12} tone="muted" />
                </If>
              </BaseButton>
            );
          }}
        </List>
      </If>
    </View>
  );
}

/** Miller Columns view showing equal-width columns with auto-scroll to the active leaf column. */
export function FileColumnsView(props: { pane: PaneId }) {
  let scrollRef: ScrollRef | undefined;

  const segments = computed(() => FileSystem.pathSegments(paneState(props.pane).path));

  const visibleSegments = computed(() => {
    const all = segments();
    const limit = 8;
    return all.length > limit ? all.slice(all.length - limit) : all;
  });

  const ancestorColumns = computed(() => {
    const segs = visibleSegments();
    if (segs.length <= 1) return [];
    return segs.slice(0, segs.length - 1).map((seg, i) => ({
      path: seg.path,
      label: seg.label,
      nextPath: segs[i + 1].path,
    }));
  });

  const currentLabel = () => {
    const segs = visibleSegments();
    return segs.length > 0 ? segs[segs.length - 1].label : paneState(props.pane).path;
  };

  effect(() => {
    paneState(props.pane).path;
    detailsOpen();
    sidebarOpen();
    const scrollToEnd = () => {
      scrollRef?.scrollTo({ x: 99999, y: 0, animated: false });
    };
    const t1 = setTimeout(scrollToEnd, 0);
    const t2 = setTimeout(scrollToEnd, 60);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  });

  return (
    <View class="flex-1 min-w-0 overflow-hidden bg-card">
      <Scroll
        ref={(r) => (scrollRef = r)}
        horizontal
        testID="columns-view"
        class="flex-1"
        contentClass="flex-row min-h-full min-w-full"
      >
        <Each of={ancestorColumns()} key={(col) => col.path}>
          {(col) => (
            <AncestorColumn
              pane={props.pane}
              dirPath={col().path}
              label={col().label}
              activeChildPath={col().nextPath}
            />
          )}
        </Each>

        <ActiveColumn pane={props.pane} label={currentLabel()} />
      </Scroll>
    </View>
  );
}
