import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import {
  BAYER_4X4,
  BAYER_8X8,
  DITHER_TRIGGERS,
  DitherTransition,
  type Dither2DContext,
  DitherQueueScheduler,
  getThreshold,
  renderDitherFrame,
  resolveDitherPalette,
  resolveDitherTransitionAction,
  shouldReduceMotion,
} from "./index";

function makeRecordingDitherContext() {
  const fills: Array<{ x: number; y: number; w: number; h: number; fillStyle: string }> = [];
  let cleared = 0;

  const ctx: Dither2DContext = {
    fillStyle: "",
    clearRect() {
      cleared += 1;
    },
    fillRect(x, y, w, h) {
      fills.push({
        x,
        y,
        w,
        h,
        fillStyle: typeof this.fillStyle === "string" ? this.fillStyle : "",
      });
    },
  };

  return { ctx, fills, getCleared: () => cleared };
}

describe("Bayer ordered-dither threshold matrices", () => {
  it("builds a canonical 4x4 Bayer matrix containing every integer 0..15 once", () => {
    expect(BAYER_4X4).toHaveLength(4);
    const flat = BAYER_4X4.flat().toSorted((a, b) => a - b);
    expect(flat).toEqual(Array.from({ length: 16 }, (_, idx) => idx));
    expect(getThreshold("bayer4", 0, 0, 16, 16)).toBeCloseTo(0.5 / 16, 5);
  });

  it("builds a canonical 8x8 Bayer matrix containing every integer 0..63 once", () => {
    expect(BAYER_8X8).toHaveLength(8);
    const flat = BAYER_8X8.flat().toSorted((a, b) => a - b);
    expect(flat).toEqual(Array.from({ length: 64 }, (_, idx) => idx));
  });
});

describe("Bates transition trigger budget and chromatic fringe", () => {
  it("restricts dither triggers strictly to card.done, decision.approved, and release.shipped", () => {
    expect(DITHER_TRIGGERS).toEqual(["card.done", "decision.approved", "release.shipped"]);
  });

  it("maps Bates categories and triggers to non-empty 3-stop ramps", () => {
    expect(resolveDitherPalette("ui-designer", "card.done")).toHaveLength(3);
    expect(resolveDitherPalette("architect", "decision.approved")).toHaveLength(3);
    expect(resolveDitherPalette("docs-release", "release.shipped")).toHaveLength(3);
  });

  it("renders RGB chromatic fringe passes only when fringe is enabled", () => {
    const withFringe = makeRecordingDitherContext();
    renderDitherFrame(withFringe.ctx, 160, 80, 0.5, {
      pattern: "bayer4",
      trigger: "card.done",
      fringe: true,
      cellSize: 6,
    });

    const withoutFringe = makeRecordingDitherContext();
    renderDitherFrame(withoutFringe.ctx, 160, 80, 0.5, {
      pattern: "bayer4",
      trigger: "card.done",
      fringe: false,
      cellSize: 6,
    });

    expect(withFringe.getCleared()).toBe(1);
    expect(withFringe.fills.some((f) => f.fillStyle.includes("255, 62, 95"))).toBe(true);
    expect(withoutFringe.fills.some((f) => f.fillStyle.includes("255, 62, 95"))).toBe(false);
  });
});

describe("prefers-reduced-motion instant swap and scheduler", () => {
  it("detects prefers-reduced-motion: reduce from matchMedia", () => {
    expect(
      shouldReduceMotion({
        matchMedia: (query) => ({ matches: query === "(prefers-reduced-motion: reduce)" }),
      }),
    ).toBe(true);
    expect(
      shouldReduceMotion({
        matchMedia: () => ({ matches: false }),
      }),
    ).toBe(false);
  });

  it("resolves to instant_resolve without animation under reduced motion", () => {
    expect(
      resolveDitherTransitionAction({
        trigger: "card.done",
        prevKey: "card-1-review",
        nextKey: "card-1-done",
        reducedMotion: true,
      }),
    ).toEqual({ kind: "instant_resolve", shouldCallOnResolve: true });

    expect(
      resolveDitherTransitionAction({
        trigger: "release.shipped",
        prevKey: "v1",
        nextKey: "v2",
        reducedMotion: false,
      }),
    ).toEqual({ kind: "animate", trigger: "release.shipped" });
  });

  it("renders DitherTransition cleanly on SSR without canvas overlay when reducedMotion is true", () => {
    const html = renderToStaticMarkup(
      createElement(
        DitherTransition,
        {
          trigger: "card.done",
          activeKey: "card-done-1",
          reducedMotion: true,
          fringe: false,
        },
        createElement("span", null, "Card complete"),
      ),
    );
    expect(html).toContain("Card complete");
    expect(html).not.toContain("<canvas");
  });

  it("enforces max concurrent waves in DitherQueueScheduler", () => {
    let now = 0;
    const scheduler = new DitherQueueScheduler({
      maxConcurrent: 2,
      staggerMs: 0,
      now: () => now,
      setTimer: (cb) => {
        cb();
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
    });

    const releases: Array<() => void> = [];
    let started = 0;
    scheduler.enqueue((rel) => {
      started += 1;
      releases.push(rel);
    });
    scheduler.enqueue((rel) => {
      started += 1;
      releases.push(rel);
    });
    scheduler.enqueue((rel) => {
      started += 1;
      releases.push(rel);
    });

    expect(started).toBe(2);
    now = 200;
    releases[0]?.();
    expect(started).toBe(3);
    scheduler.cancelAll();
  });
});
