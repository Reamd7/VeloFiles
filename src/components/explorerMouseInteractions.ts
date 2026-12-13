// Pure interaction helpers for mouse side-button navigation (#6).
import type { MouseEvent } from "nsh";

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
