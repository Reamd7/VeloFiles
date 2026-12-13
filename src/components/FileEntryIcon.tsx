import type { Signal } from "nsh";
import { batch, Image, signal, View } from "nsh";
import type { FileEntry } from "explorer-fs";
import { OsShell, type SystemIconRequest, type SystemIconResult } from "os-shell";
import { isArchiveView } from "../archivePath";
import { fileIconForEntry } from "../format";
import { iconStyle } from "../store";
import { Icon, type IconName, type IconTone } from "../ui";
import { GitStatusBadgeOverlay } from "./GitStatusBadge";

// Client-side cache so repeated rows of the same extension never cross FFI twice.
const jsIconCache = new Map<string, string | null>();
const MAX_PER_FILE_JS_ICON_CACHE = 384;
let perFileCachedCount = 0;
// Per-key reactive signals only for icons currently being fetched asynchronously;
// removed once resolved so warm rows pay zero signal/subscription overhead.
const pendingSignals = new Map<string, Signal<number>>();
const queuedRequests = new Map<string, SystemIconRequest>();
const inFlightKeys = new Set<string>();

type IconSizeTier = "sm" | "md" | "lg" | "xl";

/**
 * Maps a logical dp icon size to the matching Windows `SHGetImageList` tier:
 * - `sm` (<= 22dp): `SHIL_SMALL` (16dp * DPI — 1:1 pixel-aligned for 16dp rows & sidebar)
 * - `md` (23..36dp): `SHIL_LARGE` (32dp * DPI — 1:1 pixel-aligned for 32dp icons)
 * - `lg` (37..56dp): `SHIL_EXTRALARGE` (48dp * DPI — 1:1 pixel-aligned for 48dp icons)
 * - `xl` (> 56dp): `SHIL_JUMBO` (256px — crisp high-res for large/extra-large grid icons)
 */
function iconTierForSize(size: number): IconSizeTier {
  if (size <= 22) return "sm";
  if (size <= 36) return "md";
  if (size <= 56) return "lg";
  return "xl";
}

function stripIconTierPrefix(key: string): string {
  if (
    key.startsWith("sm:") ||
    key.startsWith("md:") ||
    key.startsWith("lg:") ||
    key.startsWith("xl:")
  ) {
    return key.slice(3);
  }
  return key;
}

function isPerEntryJsIconKey(key: string): boolean {
  const base = stripIconTierPrefix(key);
  return base.startsWith("file:") || base.startsWith("dir:") || base.startsWith("dir-sm:");
}

function setJsIconCache(key: string, uri: string | null) {
  if (isPerEntryJsIconKey(key)) {
    if (!jsIconCache.has(key)) {
      if (perFileCachedCount >= MAX_PER_FILE_JS_ICON_CACHE) {
        trimSystemIconCache();
      }
      perFileCachedCount += 1;
    }
  }
  jsIconCache.set(key, uri);
}

/** Drops cached per-file & custom-folder icons while keeping generic folder & extension icons warm. */
export function trimSystemIconCache() {
  for (const key of jsIconCache.keys()) {
    if (isPerEntryJsIconKey(key)) {
      jsIconCache.delete(key);
    }
  }
  perFileCachedCount = 0;
}

let flushScheduled = false;
let workerRunning = false;
const BATCH_CHUNK_SIZE = 24;

const PER_FILE_EXTS = new Set(["exe", "ico", "lnk", "url", "cur", "scr", "appref-ms"]);

function iconCacheKeyForParts(
  path: string,
  isDir: boolean,
  extension: string,
  hasCustomIcon?: boolean | null,
  size = 16,
): { key: string; isPerFile: boolean } | null {
  const ext = extension.toLowerCase();
  const isPerFile = !isDir && PER_FILE_EXTS.has(ext);
  if (isPerFile && isArchiveView(path)) {
    return null;
  }
  const isCustomDir =
    isDir &&
    Boolean(hasCustomIcon) &&
    path.length > 0 &&
    !isArchiveView(path) &&
    !path.startsWith("\\\\") &&
    !path.startsWith("//");
  const tier = iconTierForSize(size);
  const baseKey = isCustomDir
    ? `dir:${path.toLowerCase()}`
    : isDir
      ? "__dir__"
      : isPerFile
        ? `file:${path.toLowerCase()}`
        : ext
          ? `ext:${ext}`
          : "__file__";
  return { key: `${tier}:${baseKey}`, isPerFile: isPerFile || isCustomDir };
}

function scheduleBatchFlush() {
  if (flushScheduled) return;
  flushScheduled = true;
  setTimeout(() => {
    flushScheduled = false;
    void pumpIconQueue();
  }, 0);
}

async function pumpIconQueue() {
  if (workerRunning || queuedRequests.size === 0) return;
  workerRunning = true;
  try {
    while (queuedRequests.size > 0) {
      const chunk: SystemIconRequest[] = [];
      for (const [k, req] of queuedRequests) {
        queuedRequests.delete(k);
        if (jsIconCache.has(k)) continue;
        inFlightKeys.add(k);
        chunk.push(req);
        if (chunk.length >= BATCH_CHUNK_SIZE) break;
      }
      if (chunk.length === 0) continue;

      let results: SystemIconResult[] = [];
      try {
        results = await OsShell.systemIconsBatch(chunk);
      } catch {
        results = chunk.map((r) => ({ key: r.key, uri: null }));
      }

      batch(() => {
        for (const r of results) {
          setJsIconCache(r.key, r.uri ?? null);
          inFlightKeys.delete(r.key);
          const sig = pendingSignals.get(r.key);
          if (sig) {
            sig.update((n) => n + 1);
            pendingSignals.delete(r.key);
          }
        }
        // Clean up any request that wasn't echoed back so it never stays stuck in-flight.
        for (const req of chunk) {
          if (inFlightKeys.delete(req.key)) {
            if (!jsIconCache.has(req.key)) setJsIconCache(req.key, null);
            const sig = pendingSignals.get(req.key);
            if (sig) {
              sig.update((n) => n + 1);
              pendingSignals.delete(req.key);
            }
          }
        }
      });
    }
  } finally {
    workerRunning = false;
    if (queuedRequests.size > 0) {
      scheduleBatchFlush();
    }
  }
}

function enqueueIconRequest(key: string, path: string, isDir: boolean, extension: string) {
  if (jsIconCache.has(key) || inFlightKeys.has(key) || queuedRequests.has(key)) return;
  queuedRequests.set(key, { key, path, isDir, extension });
  scheduleBatchFlush();
}

/** Background-warms folder & common extension icons on startup so initial folders render instantly. */
export function prewarmCommonSystemIcons() {
  const commonExts = [
    "txt",
    "pdf",
    "zip",
    "7z",
    "rar",
    "png",
    "jpg",
    "mp4",
    "mp3",
    "docx",
    "xlsx",
    "pptx",
    "msi",
    "3mf",
    "json",
    "md",
  ];
  enqueueIconRequest("sm:__dir__", "", true, "");
  enqueueIconRequest("sm:__file__", "", false, "");
  for (const ext of commonExts) {
    enqueueIconRequest(`sm:ext:${ext}`, "", false, ext);
  }
}

/** Background-warms a list of file/app paths (e.g. top Quick Launcher apps) without blocking UI. */
export function prewarmSystemIconPaths(
  items: { path: string; isDir?: boolean; extension: string; hasCustomIcon?: boolean | null }[],
  size = 16,
) {
  for (const it of items) {
    if (!it.path) continue;
    const isDir = Boolean(it.isDir);
    const info = iconCacheKeyForParts(it.path, isDir, it.extension, it.hasCustomIcon, size);
    if (!info) continue;
    enqueueIconRequest(info.key, it.path, isDir, it.extension);
  }
}

/**
 * Resolves a Windows shell icon asynchronously using the shared batched worker queue.
 * Never blocks the UI thread: returns `null` on cache miss and reactively updates only the caller
 * once background extraction completes.
 */
export function resolveSystemIconByPathAsync(
  path: string,
  isDir: boolean,
  extension: string,
  hasCustomIcon?: boolean | null,
  size = 16,
): string | null {
  const info = iconCacheKeyForParts(path, isDir, extension, hasCustomIcon, size);
  if (!info) return null;
  const { key } = info;
  if (jsIconCache.has(key)) {
    return jsIconCache.get(key) ?? null;
  }
  let sig = pendingSignals.get(key);
  if (!sig) {
    sig = signal(0);
    pendingSignals.set(key, sig);
  }
  // Track this key's pending signal so only rows waiting on this exact icon update on arrival.
  sig();
  enqueueIconRequest(key, path, isDir, extension);
  return null;
}

function resolveSystemIconAsync(entry: FileEntry, size: number): string | null {
  return resolveSystemIconByPathAsync(
    entry.path,
    entry.isDir,
    entry.extension,
    entry.hasCustomIcon,
    size,
  );
}

/**
 * Renders a file/folder icon using either the OS native shell icon (default) or Lucide vectors.
 * Never blocks the UI thread during virtualized scrolling: cache misses show a crisp Lucide
 * placeholder immediately and swap to the Windows native shell icon once background extraction finishes.
 */
export function FileEntryIcon(props: {
  entry: FileEntry;
  size?: number;
  showGitBadge?: boolean;
}) {
  const size = () => props.size ?? 16;
  const lucide = () => fileIconForEntry(props.entry);
  const sysUri = () => {
    const entry = props.entry;
    const isPerFile = !entry.isDir && PER_FILE_EXTS.has(entry.extension.toLowerCase());
    if (iconStyle() === "system" || isPerFile) {
      return resolveSystemIconAsync(entry, size());
    }
    return null;
  };

  return (
    <View
      class="relative shrink-0 items-center justify-center"
      style={{ width: size(), height: size() }}
    >
      <View
        class={`size-full items-center justify-center ${props.entry.isHidden ? "opacity-50" : ""}`}
      >
        <If
          when={sysUri()}
          else={<Icon name={lucide().name} size={size()} tone={lucide().tone} />}
        >
          {(uri) => (
            <Image
              src={uri()}
              accessibilityElementsHidden
              class="object-contain"
              style={{ width: size(), height: size() }}
            />
          )}
        </If>
      </View>
      <If when={props.showGitBadge !== false}>
        <GitStatusBadgeOverlay path={props.entry.path} iconSize={size()} />
      </If>
    </View>
  );
}

/**
 * Renders a Sidebar / Home folder shortcut icon synced with the "File Icons" setting:
 * - `"system"` (default): extracts the native Windows Shell folder icon (Known Folders, OneDrive, custom icons).
 * - `"lucide"`: renders the crisp Lucide vector fallback icon.
 */
export function FolderShortcutIcon(props: {
  path: string;
  size?: number;
  systemSize?: number;
  fallbackIcon: IconName;
  fallbackTone?: IconTone;
}) {
  const lucideSize = () => props.size ?? 16;
  const boxSize = () => props.systemSize ?? lucideSize();
  const sysUri = () => {
    if (iconStyle() !== "system" || !props.path) return null;
    return resolveSystemIconByPathAsync(props.path, true, "", true, boxSize());
  };

  return (
    <View
      class="shrink-0 items-center justify-center"
      style={{ width: boxSize(), height: boxSize() }}
    >
      <If
        when={sysUri()}
        else={<Icon name={props.fallbackIcon} size={lucideSize()} tone={props.fallbackTone} />}
      >
        {(uri) => (
          <Image
            src={uri()}
            accessibilityElementsHidden
            class="object-contain"
            style={{ width: boxSize(), height: boxSize() }}
          />
        )}
      </If>
    </View>
  );
}
