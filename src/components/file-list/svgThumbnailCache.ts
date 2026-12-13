// Bounded, concurrency-limited async thumbnail cache for `.svg` entries in Grid view.
import { signal } from "nsh";
import { FilePreview } from "file-preview";

const MAX_CACHE_ENTRIES = 400;
const MAX_CONCURRENCY = 2;

export type SvgThumbnailState =
  | { status: "ready"; url: string }
  | { status: "failed" };

interface PendingJob {
  key: string;
  path: string;
  maxEdge: number;
}

const cache = new Map<string, SvgThumbnailState>();
const inFlight = new Set<string>();
const queue: PendingJob[] = [];
let activeCount = 0;

const _version = signal(0);

/** Reactive signal incremented whenever any queued SVG thumbnail settles. */
export const svgThumbCacheVersion = () => _version();

export function svgThumbCacheKey(path: string, modifiedMs: number, size: number): string {
  return `${path.toLowerCase()}\0${modifiedMs}\0${size}`;
}

export function getCachedSvgThumbnail(key: string): SvgThumbnailState | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  // Refresh LRU recency
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function storeResult(key: string, value: SvgThumbnailState) {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
  _version.update((n) => n + 1);
}

function pumpQueue() {
  while (activeCount < MAX_CONCURRENCY && queue.length > 0) {
    const job = queue.shift()!;
    activeCount += 1;
    void FilePreview.renderSvg(job.path, job.maxEdge)
      .then((res) => {
        if (res.imageUrl) {
          storeResult(job.key, { status: "ready", url: res.imageUrl });
        } else {
          storeResult(job.key, { status: "failed" });
        }
      })
      .catch(() => {
        storeResult(job.key, { status: "failed" });
      })
      .finally(() => {
        inFlight.delete(job.key);
        activeCount -= 1;
        pumpQueue();
      });
  }
}

/**
 * Queues a background `resvg` rasterization for a local `.svg` file if not already cached or queued.
 */
export function requestSvgThumbnail(
  path: string,
  modifiedMs: number,
  size: number,
  maxEdge: number = 256,
): void {
  const key = svgThumbCacheKey(path, modifiedMs, size);
  if (cache.has(key) || inFlight.has(key)) return;
  inFlight.add(key);
  queue.push({ key, path, maxEdge });
  pumpQueue();
}

export function markSvgThumbnailFailed(path: string, modifiedMs: number, size: number): void {
  const key = svgThumbCacheKey(path, modifiedMs, size);
  storeResult(key, { status: "failed" });
}
