import { expect, test } from "nsh/test";
import type { Modifiers } from "nsh";
import { resolveMouseNavigationAction } from "./explorerMouseInteractions";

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
