/**
 * Swipe-to-delete geometry for list rows (Automations screen). Pure so the
 * thresholds are testable; the pointer handling lives in the component.
 *
 * A row drags left only. On release it settles one of three ways:
 * - "delete": dragged past DELETE_FRACTION of the row — the long swipe that
 *   means "get rid of it", same as iOS Mail.
 * - "open": dragged at least half the action's width — the red Delete stays
 *   revealed for a deliberate tap.
 * - "closed": anything shorter snaps back.
 */

/** Pointer travel before a drag counts as a swipe (and not a tap). */
export const SWIPE_SLOP = 8;
/** Width of the revealed Delete action, in px. */
export const SWIPE_ACTION_WIDTH = 88;
/** Share of the row width that a long swipe must cross to delete outright. */
export const DELETE_FRACTION = 0.55;

export type SwipeSettle = "closed" | "open" | "delete";

export function settleSwipe(dx: number, actionWidth = SWIPE_ACTION_WIDTH, rowWidth = 320): SwipeSettle {
  const pulled = Math.max(0, -dx);
  if (rowWidth > 0 && pulled >= rowWidth * DELETE_FRACTION) return "delete";
  if (pulled >= actionWidth / 2) return "open";
  return "closed";
}

/** Which axis a pointer movement has committed to, or null while it is
 *  still inside the slop (a tap, or undecided). */
export function swipeAxis(dx: number, dy: number, slop = SWIPE_SLOP): "h" | "v" | null {
  if (Math.abs(dx) < slop && Math.abs(dy) < slop) return null;
  return Math.abs(dx) > Math.abs(dy) ? "h" : "v";
}
