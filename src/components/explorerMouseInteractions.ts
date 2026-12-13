// Pure interaction helpers for mouse side-button navigation (#6) and Ctrl+Wheel view zoom (#4).
import type { MouseEvent, WheelEvent } from "nsh";
import type { GridIconSize, ViewMode } from "../store";

export type MouseNavigationAction = "back" | "forward";

/**
 * Resolves a mouse button release into a browser-style history navigation action.
 * Ignores modified clicks (e.g. Ctrl/Alt/Shift + side button) and overlay states.
 */
export function resolveMouseNavigationAction(
  event: Pick<MouseEvent, "button" | "modifiers">,
  allowed: boolean = true,
): MouseNavigationAction | null {
  if (!allowed) return null;
  const { modifiers, button } = event;
  if (modifiers.control || modifiers.alt || modifiers.shift || modifiers.platform || modifiers.altGraph) {
    return null;
  }
  if (button === "back") return "back";
  if (button === "forward") return "forward";
  return null;
}

export type ViewZoomPreset =
  | { viewMode: "grid"; gridSize: GridIconSize }
  | { viewMode: "list" }
  | { viewMode: "details" }
  | { viewMode: "columns" };

/** Ordered from largest icons to most compact/structural view (matches CommandBar View menu). */
export const VIEW_ZOOM_PRESETS: readonly ViewZoomPreset[] = [
  { viewMode: "grid", gridSize: "xl" },
  { viewMode: "grid", gridSize: "lg" },
  { viewMode: "grid", gridSize: "md" },
  { viewMode: "grid", gridSize: "sm" },
  { viewMode: "list" },
  { viewMode: "details" },
  { viewMode: "columns" },
];

export const VIEW_ZOOM_POINTS_THRESHOLD = 36;
export const VIEW_ZOOM_RESET_IDLE_MS = 250;
export const VIEW_ZOOM_LINE_DEBOUNCE_MS = 60;

export function getViewZoomPresets(allowColumns: boolean): readonly ViewZoomPreset[] {
  return allowColumns ? VIEW_ZOOM_PRESETS : VIEW_ZOOM_PRESETS.slice(0, -1);
}

function findPresetIndex(viewMode: ViewMode, gridSize: GridIconSize): number {
  if (viewMode === "grid") {
    const idx = VIEW_ZOOM_PRESETS.findIndex(
      (p) => p.viewMode === "grid" && p.gridSize === gridSize,
    );
    return idx >= 0 ? idx : 2; // Fallback to "md"
  }
  if (viewMode === "list") return 4;
  if (viewMode === "details") return 5;
  return 6; // "columns"
}

/**
 * Steps one notch along the ordered view presets (clamped at both ends, like Windows Explorer):
 * - `delta = -1` (Ctrl + scroll up): zoom in toward larger icons (`columns -> details -> sm -> md -> lg -> xl`).
 * - `delta = +1` (Ctrl + scroll down): zoom out toward smaller icons / details / columns.
 * Returns `null` when already at the boundary and no change is needed.
 */
export function stepViewZoomPreset(
  currentMode: ViewMode,
  currentGridSize: GridIconSize,
  delta: -1 | 1,
  allowColumns: boolean,
): ViewZoomPreset | null {
  const presets = getViewZoomPresets(allowColumns);
  const currentIdx = findPresetIndex(currentMode, currentGridSize);
  const maxIdx = presets.length - 1;
  // If currently in columns while columns are disallowed:
  // zooming out further is a no-op; zooming in steps cleanly back to details.
  if (currentIdx > maxIdx && delta > 0) return null;
  const effectiveCurrent = Math.min(currentIdx, maxIdx + 1);
  const targetIdx = Math.max(0, Math.min(maxIdx, effectiveCurrent + delta));
  const target = presets[targetIdx];
  if (!target) return null;
  if (
    target.viewMode === currentMode &&
    (target.viewMode !== "grid" || target.gridSize === currentGridSize)
  ) {
    return null;
  }
  return target;
}

export interface ViewZoomWheelStepper {
  step: (
    event: Pick<WheelEvent, "delta" | "deltaMode" | "modifiers">,
    now?: number,
  ) => -1 | 0 | 1;
  reset: () => void;
}

/**
 * Converts `Ctrl + mouse wheel` notches (`lines`) and touchpad pinch/scroll deltas (`points`)
 * into single zoom steps (`-1` zoom in / larger icons, `+1` zoom out / smaller icons, `0` no step).
 */
export function createViewZoomWheelStepper(options?: {
  pointsThreshold?: number;
  resetIdleMs?: number;
  lineDebounceMs?: number;
}): ViewZoomWheelStepper {
  const threshold = options?.pointsThreshold ?? VIEW_ZOOM_POINTS_THRESHOLD;
  const resetIdleMs = options?.resetIdleMs ?? VIEW_ZOOM_RESET_IDLE_MS;
  const lineDebounceMs = options?.lineDebounceMs ?? VIEW_ZOOM_LINE_DEBOUNCE_MS;

  let accum = 0;
  let lastEventAt = -Infinity;
  let lastLineStepAt = -Infinity;

  const reset = () => {
    accum = 0;
    lastEventAt = -Infinity;
    lastLineStepAt = -Infinity;
  };

  return {
    step(event, now = Date.now()) {
      const { modifiers } = event;
      if (!modifiers.control || modifiers.alt || modifiers.shift || modifiers.altGraph) {
        accum = 0;
        return 0;
      }
      const dy = event.delta.y;
      if (dy === 0) return 0;

      if (now - lastEventAt > resetIdleMs) {
        accum = 0;
      }
      lastEventAt = now;

      if (event.deltaMode === "lines") {
        accum = 0;
        if (now - lastLineStepAt < lineDebounceMs) return 0;
        lastLineStepAt = now;
        return dy > 0 ? 1 : -1;
      }

      if ((accum > 0 && dy < 0) || (accum < 0 && dy > 0)) {
        accum = 0;
      }
      accum += dy;
      if (Math.abs(accum) < threshold) return 0;
      const dir: -1 | 1 = accum > 0 ? 1 : -1;
      accum -= dir * threshold;
      return dir;
    },
    reset,
  };
}
