import { expect, test } from "nsh/test";
import type { Modifiers } from "nsh";
import {
  createViewZoomWheelStepper,
  resolveMouseNavigationAction,
  stepViewZoomPreset,
  type ViewZoomPreset,
} from "./explorerMouseInteractions";

const NO_MODS: Modifiers = {
  control: false,
  alt: false,
  shift: false,
  platform: false,
  altGraph: false,
};

const CTRL_ONLY: Modifiers = {
  control: true,
  alt: false,
  shift: false,
  platform: false,
  altGraph: false,
};

test("resolveMouseNavigationAction maps unmodified back/forward side buttons", () => {
  expect(resolveMouseNavigationAction({ button: "back", modifiers: NO_MODS })).toBe("back");
  expect(resolveMouseNavigationAction({ button: "forward", modifiers: NO_MODS })).toBe("forward");
  expect(resolveMouseNavigationAction({ button: "left", modifiers: NO_MODS })).toBeNull();
  expect(resolveMouseNavigationAction({ button: "right", modifiers: NO_MODS })).toBeNull();
  expect(resolveMouseNavigationAction({ button: "middle", modifiers: NO_MODS })).toBeNull();
  expect(resolveMouseNavigationAction({ button: null, modifiers: NO_MODS })).toBeNull();
});

test("resolveMouseNavigationAction ignores modified clicks and blocked overlay states", () => {
  expect(resolveMouseNavigationAction({ button: "back", modifiers: CTRL_ONLY })).toBeNull();
  expect(
    resolveMouseNavigationAction({
      button: "forward",
      modifiers: { ...NO_MODS, shift: true },
    }),
  ).toBeNull();
  expect(
    resolveMouseNavigationAction({
      button: "back",
      modifiers: { ...NO_MODS, alt: true },
    }),
  ).toBeNull();
  expect(resolveMouseNavigationAction({ button: "back", modifiers: NO_MODS }, false)).toBeNull();
  expect(resolveMouseNavigationAction({ button: "forward", modifiers: NO_MODS }, false)).toBeNull();
});

test("stepViewZoomPreset walks all 7 presets when columns view is allowed and clamps at ends", () => {
  const downSequence: ViewZoomPreset[] = [];
  let mode: "grid" | "list" | "details" | "columns" = "grid";
  let size: "xl" | "lg" | "md" | "sm" = "xl";

  for (let i = 0; i < 10; i++) {
    const next = stepViewZoomPreset(mode, size, 1, true);
    if (!next) break;
    downSequence.push(next);
    mode = next.viewMode;
    if (next.viewMode === "grid") size = next.gridSize;
  }

  expect(downSequence).toEqual([
    { viewMode: "grid", gridSize: "lg" },
    { viewMode: "grid", gridSize: "md" },
    { viewMode: "grid", gridSize: "sm" },
    { viewMode: "list" },
    { viewMode: "details" },
    { viewMode: "columns" },
  ]);
  // Clamped at columns
  expect(stepViewZoomPreset("columns", "sm", 1, true)).toBeNull();

  const upSequence: ViewZoomPreset[] = [];
  for (let i = 0; i < 10; i++) {
    const next = stepViewZoomPreset(mode, size, -1, true);
    if (!next) break;
    upSequence.push(next);
    mode = next.viewMode;
    if (next.viewMode === "grid") size = next.gridSize;
  }

  expect(upSequence).toEqual([
    { viewMode: "details" },
    { viewMode: "list" },
    { viewMode: "grid", gridSize: "sm" },
    { viewMode: "grid", gridSize: "md" },
    { viewMode: "grid", gridSize: "lg" },
    { viewMode: "grid", gridSize: "xl" },
  ]);
  // Clamped at extra-large icons
  expect(stepViewZoomPreset("grid", "xl", -1, true)).toBeNull();
});

test("stepViewZoomPreset excludes columns when disallowed and still steps out of columns cleanly", () => {
  expect(stepViewZoomPreset("details", "md", 1, false)).toBeNull();
  expect(stepViewZoomPreset("grid", "sm", 1, false)).toEqual({ viewMode: "list" });
  expect(stepViewZoomPreset("list", "md", 1, false)).toEqual({ viewMode: "details" });
  expect(stepViewZoomPreset("details", "md", -1, false)).toEqual({ viewMode: "list" });
  expect(stepViewZoomPreset("list", "md", -1, false)).toEqual({
    viewMode: "grid",
    gridSize: "sm",
  });
  // If somehow already in columns when disallowed, zooming in steps cleanly to details.
  expect(stepViewZoomPreset("columns", "md", -1, false)).toEqual({ viewMode: "details" });
  expect(stepViewZoomPreset("columns", "md", 1, false)).toBeNull();
});

test("createViewZoomWheelStepper requires Ctrl-only and handles discrete notches with debounce", () => {
  const stepper = createViewZoomWheelStepper({ lineDebounceMs: 60 });

  // Without Ctrl -> ignored
  expect(
    stepper.step({ delta: { x: 0, y: 3 }, deltaMode: "lines", modifiers: NO_MODS }, 100),
  ).toBe(0);
  // With Ctrl+Shift -> ignored
  expect(
    stepper.step(
      { delta: { x: 0, y: 3 }, deltaMode: "lines", modifiers: { ...CTRL_ONLY, shift: true } },
      120,
    ),
  ).toBe(0);

  // Ctrl + scroll down -> +1 (smaller icons / next preset)
  expect(
    stepper.step({ delta: { x: 0, y: 3 }, deltaMode: "lines", modifiers: CTRL_ONLY }, 200),
  ).toBe(1);
  // Rapid duplicate within debounce window -> suppressed
  expect(
    stepper.step({ delta: { x: 0, y: 3 }, deltaMode: "lines", modifiers: CTRL_ONLY }, 230),
  ).toBe(0);
  // After debounce window -> Ctrl + scroll up -> -1 (larger icons)
  expect(
    stepper.step({ delta: { x: 0, y: -3 }, deltaMode: "lines", modifiers: CTRL_ONLY }, 270),
  ).toBe(-1);
});

test("createViewZoomWheelStepper accumulates smooth touchpad points and resets on reverse or idle", () => {
  const stepper = createViewZoomWheelStepper({ pointsThreshold: 36, resetIdleMs: 250 });

  expect(
    stepper.step({ delta: { x: 0, y: 20 }, deltaMode: "points", modifiers: CTRL_ONLY }, 1000),
  ).toBe(0);
  expect(
    stepper.step({ delta: { x: 0, y: 20 }, deltaMode: "points", modifiers: CTRL_ONLY }, 1020),
  ).toBe(1);

  // Reversing direction clears leftover remainder immediately
  expect(
    stepper.step({ delta: { x: 0, y: -20 }, deltaMode: "points", modifiers: CTRL_ONLY }, 1040),
  ).toBe(0);
  expect(
    stepper.step({ delta: { x: 0, y: -20 }, deltaMode: "points", modifiers: CTRL_ONLY }, 1060),
  ).toBe(-1);

  // Idle reset drops stale accumulation
  expect(
    stepper.step({ delta: { x: 0, y: 30 }, deltaMode: "points", modifiers: CTRL_ONLY }, 1100),
  ).toBe(0);
  expect(
    stepper.step({ delta: { x: 0, y: 10 }, deltaMode: "points", modifiers: CTRL_ONLY }, 1500),
  ).toBe(0);

  // Non-Ctrl scroll clears accumulated zoom state
  expect(
    stepper.step({ delta: { x: 0, y: 30 }, deltaMode: "points", modifiers: CTRL_ONLY }, 2000),
  ).toBe(0);
  expect(
    stepper.step({ delta: { x: 0, y: 10 }, deltaMode: "points", modifiers: NO_MODS }, 2010),
  ).toBe(0);
  expect(
    stepper.step({ delta: { x: 0, y: 10 }, deltaMode: "points", modifiers: CTRL_ONLY }, 2020),
  ).toBe(0);
});
