import { describe, expect, it } from "vitest";
import { DELETE_FRACTION, SWIPE_ACTION_WIDTH, SWIPE_SLOP, settleSwipe, swipeAxis } from "../swipe";

describe("settleSwipe", () => {
  it("snaps back from a short pull", () => {
    expect(settleSwipe(0)).toBe("closed");
    expect(settleSwipe(-SWIPE_ACTION_WIDTH / 2 + 1)).toBe("closed");
  });

  it("stays open once half the action is revealed", () => {
    expect(settleSwipe(-SWIPE_ACTION_WIDTH / 2)).toBe("open");
    expect(settleSwipe(-SWIPE_ACTION_WIDTH)).toBe("open");
  });

  it("deletes on a long swipe across most of the row", () => {
    const row = 360;
    expect(settleSwipe(-(row * DELETE_FRACTION - 1), SWIPE_ACTION_WIDTH, row)).toBe("open");
    expect(settleSwipe(-(row * DELETE_FRACTION), SWIPE_ACTION_WIDTH, row)).toBe("delete");
  });

  it("never deletes or opens on a rightward drag", () => {
    expect(settleSwipe(400)).toBe("closed");
  });

  it("with an unknown row width, only the action threshold applies", () => {
    expect(settleSwipe(-1000, SWIPE_ACTION_WIDTH, 0)).toBe("open");
  });
});

describe("swipeAxis", () => {
  it("is undecided inside the slop (a tap)", () => {
    expect(swipeAxis(SWIPE_SLOP - 1, SWIPE_SLOP - 1)).toBeNull();
  });
  it("commits to the dominant axis", () => {
    expect(swipeAxis(-30, 4)).toBe("h");
    expect(swipeAxis(3, 40)).toBe("v");
    expect(swipeAxis(-SWIPE_SLOP, 0)).toBe("h");
  });
});
