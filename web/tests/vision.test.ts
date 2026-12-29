import { createRequire } from "node:module";
import { beforeAll, describe, expect, it } from "vitest";
import { detectCards, resolveOverlaps } from "../src/vision/detect";
import { centroid, dist, iou, orderCorners, type Point, type Quad } from "../src/vision/geometry";
import { Tracker } from "../src/vision/track";

let cv: any;
beforeAll(async () => {
  cv = await createRequire(import.meta.url)("@techstark/opencv-js");
  if (!cv.Mat) await new Promise<void>((r) => (cv.onRuntimeInitialized = r));
}, 30000);

function box(cx: number, cy: number, w: number, h: number, deg: number): Quad {
  const t = (deg * Math.PI) / 180;
  return orderCorners([[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => ({
    x: cx + (u * w * Math.cos(t) - v * h * Math.sin(t)) / 2,
    y: cy + (u * w * Math.sin(t) + v * h * Math.cos(t)) / 2,
  })));
}

/** Draw card-like objects (border, art window, text box) on a noisy table. */
function scene(cards: { x: number; y: number; h: number; deg: number; color: number[] }[], W = 480, H = 360) {
  const m = new cv.Mat(H, W, cv.CV_8UC4, new cv.Scalar(96, 74, 58, 255));
  const fill = (q: Quad, c: number[]) => {
    const p = cv.matFromArray(4, 1, cv.CV_32SC2, q.flatMap((v: Point) => [Math.round(v.x), Math.round(v.y)]));
    cv.fillConvexPoly(m, p, new cv.Scalar(...c, 255), cv.LINE_AA);
    p.delete();
  };
  for (const c of cards) {
    const w = (c.h * 63) / 88, t = (c.deg * Math.PI) / 180;
    const at = (dy: number) => [c.x - dy * c.h * Math.sin(t), c.y + dy * c.h * Math.cos(t)] as const;
    fill(box(c.x, c.y, w, c.h, c.deg), c.color);
    fill(box(...at(-0.18), w * 0.84, c.h * 0.4, c.deg), [60, 120, 190]);
    fill(box(...at(0.25), w * 0.84, c.h * 0.36, c.deg), [235, 232, 220]);
  }
  let seed = 7;
  for (let i = 0; i < m.data.length; i++) {
    if (i % 4 === 3) continue;
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    m.data[i] = Math.max(0, Math.min(255, m.data[i] + (seed >> 16) % 13 - 6));
  }
  const out = { data: new Uint8ClampedArray(m.data), width: W, height: H } as ImageData;
  m.delete();
  return out;
}

/** A grading case: clear plastic outline, label at the top, card below it. `s` is pixels per mm. */
function cases(list: { x: number; y: number; s: number; deg: number }[], W = 270, H = 480) {
  const m = new cv.Mat(H, W, cv.CV_8UC4, new cv.Scalar(58, 50, 44, 255));
  for (const c of list) {
    const t = (c.deg * Math.PI) / 180;
    const part = (dy: number, w: number, h: number, color: number[]) => {
      const q = box(c.x - dy * c.s * Math.sin(t), c.y + dy * c.s * Math.cos(t), w * c.s, h * c.s, c.deg);
      const p = cv.matFromArray(4, 1, cv.CV_32SC2, q.flatMap((v: Point) => [Math.round(v.x), Math.round(v.y)]));
      cv.fillConvexPoly(m, p, new cv.Scalar(...color, 255), cv.LINE_AA);
      p.delete();
    };
    part(0, 80, 135, [205, 210, 214]);
    part(0, 77, 132, [96, 100, 104]);
    part(-52, 71, 21, [245, 245, 245]);
    part(17, 63, 88, YELLOW);
    part(9, 53, 36, [60, 120, 190]);
    part(40, 53, 30, [235, 232, 220]);
  }
  const out = { data: new Uint8ClampedArray(m.data), width: W, height: H } as ImageData;
  m.delete();
  return out;
}

const YELLOW = [240, 205, 60], BLACK = [22, 22, 24], WHITE = [240, 240, 240];

describe("detectCards", () => {
  it("finds each of several rotated cards once", () => {
    const cards = [
      { x: 80, y: 95, h: 130, deg: 8, color: YELLOW }, { x: 230, y: 90, h: 130, deg: -12, color: BLACK },
      { x: 390, y: 100, h: 130, deg: 25, color: WHITE }, { x: 90, y: 260, h: 130, deg: 90, color: YELLOW },
      { x: 250, y: 265, h: 130, deg: 0, color: WHITE }, { x: 400, y: 265, h: 130, deg: -30, color: BLACK },
    ];
    const found = detectCards(cv, scene(cards));
    expect(found).toHaveLength(6);
    for (const c of cards) {
      const truth = box(c.x, c.y, (c.h * 63) / 88, c.h, c.deg);
      expect(Math.max(...found.map((f) => iou(f.quad, truth)))).toBeGreaterThan(0.88);
    }
  });

  it("splits a binder page into nine cards", () => {
    const cards = [0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => (
      { x: 150 + c * 84, y: 64 + r * 115, h: 104, deg: 0, color: [YELLOW, BLACK, WHITE][(r + c) % 3] })));
    expect(detectCards(cv, scene(cards))).toHaveLength(9);
  });

  it("does not report a pair as one card when only one of them is clear", () => {
    const one = { quad: box(166, 200, 63, 88, 0), score: 1 }, pair = { quad: box(200, 200, 90, 134, 90), score: 1 };
    expect(resolveOverlaps([pair, one])).toEqual([one]);
    const art = { quad: box(200, 185, 35, 53, 90), score: 1 }, card = { quad: box(200, 200, 63, 88, 0), score: 1 };
    expect(resolveOverlaps([art, card])).toEqual([card]);
  });

  it("finds nothing on an empty table", () => {
    expect(detectCards(cv, scene([]))).toHaveLength(0);
  });

  it("is fast enough for live video", () => {
    const f = scene([{ x: 120, y: 180, h: 200, deg: 5, color: YELLOW }, { x: 340, y: 180, h: 200, deg: -5, color: BLACK }]);
    detectCards(cv, f);
    const t = performance.now();
    for (let i = 0; i < 20; i++) detectCards(cv, f);
    expect((performance.now() - t) / 20).toBeLessThan(40);
  });
});

describe("Tracker", () => {
  const det = (q: Quad) => ({ quad: q, score: 1 });
  const at = (x: number, y: number) => box(x, y, 63, 88, 5);

  it("keeps ids attached while the camera pans, with dropped detections", () => {
    const t = new Tracker();
    let ids = new Map<number, number>();
    for (let f = 0; f < 60; f++) {
      const dx = f * 4;
      const cards = [0, 1, 2].map((i) => at(60 + i * 90 + dx, 100));
      const seen = cards.filter((_, i) => !(i === 1 && f % 5 === 4)).map(det);
      const out = t.update(seen, 1000 + f * 66);
      if (f < 5) continue;
      expect(out).toHaveLength(3);
      cards.forEach((c, i) => {
        const near = out.reduce((a, b) => dist(centroid(a.quad), centroid(c)) < dist(centroid(b.quad), centroid(c)) ? a : b);
        expect(dist(centroid(near.quad), centroid(c))).toBeLessThan(12);
        if (ids.has(i)) expect(near.id).toBe(ids.get(i)); else ids.set(i, near.id);
      });
    }
  });

  it("does not shimmer on a still card", () => {
    const t = new Tracker();
    const xs: number[] = [];
    for (let f = 0; f < 60; f++) {
      const n = Math.sin(f * 12.9898) * 1.2;
      const out = t.update([det(at(100 + n, 100 - n))], 1000 + f * 66);
      if (f > 20) xs.push(centroid(out[0].quad).x);
    }
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(1.6);
  });

  it("does not trail behind a slow pan", () => {
    const t = new Tracker();
    for (let f = 0; f < 60; f++) {
      const x = 80 + f * 1.2;
      const out = t.update([det(at(x, 100))], 1000 + f * 66);
      if (f > 30) expect(Math.abs(centroid(out[0].quad).x - x)).toBeLessThan(1);
    }
  });

  it("keeps up when a handheld camera changes direction", () => {
    const t = new Tracker();
    for (let f = 0; f < 120; f++) {
      const dx = 24 * Math.sin((f * 2 * Math.PI) / 60);
      const cards = [0, 1, 2, 3].map((i) => at(70 + i * 90 + dx, 100));
      const out = t.update(cards.map(det), 1000 + f * 33);
      if (f < 10) continue;
      for (const c of cards) {
        expect(Math.min(...out.map((o) => dist(centroid(o.quad), centroid(c))))).toBeLessThan(1);
      }
    }
  });

  it("does not shimmer when several cards are still", () => {
    const t = new Tracker();
    const xs: number[] = [];
    for (let f = 0; f < 90; f++) {
      const n = (i: number) => Math.sin(f * 12.9898 + i * 78.233) * 1.2;
      const out = t.update([0, 1, 2, 3].map((i) => det(at(70 + i * 90 + n(i), 100 - n(i + 9)))), 1000 + f * 33);
      if (f > 20) xs.push(centroid(out[0].quad).x);
    }
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(1.6);
  });

  it("turns a card upright once all of it has slid into view", () => {
    const t = new Tracker();
    let out: ReturnType<Tracker["update"]> = [];
    for (let f = 0; f < 60; f++) {
      const bottom = 360, top = Math.max(200, 320 - f * 4), height = Math.min(110, bottom - top);
      const visible = orderCorners([{ x: 100, y: top }, { x: 179, y: top }, { x: 179, y: top + height }, { x: 100, y: top + height }]);
      out = t.update(height > 40 ? [det(visible)] : [], 1000 + f * 33);
    }
    expect(out).toHaveLength(1);
    const q = out[0].quad;
    expect(dist(q[0], q[1])).toBeCloseTo(79, 0);
    expect(dist(q[1], q[2])).toBeCloseTo(110, 0);
  });

  it("replaces a merged pair with the two real cards", () => {
    const t = new Tracker();
    const pair = det(box(200, 200, 88, 134, 90)), left = det(box(166, 200, 63, 88, 0)), right = det(box(234, 200, 63, 88, 0));
    for (let f = 0; f < 6; f++) t.update([pair], 1000 + f * 33);
    let out: ReturnType<Tracker["update"]> = [];
    for (let f = 6; f < 12; f++) out = t.update([left, right], 1000 + f * 33);
    expect(out).toHaveLength(2);
  });

  it("ignores one-frame blips and drops cards that leave", () => {
    const t = new Tracker();
    expect(t.update([det(at(50, 50))], 1000)).toHaveLength(0);
    expect(t.update([], 1300)).toHaveLength(0);
    for (let f = 0; f < 5; f++) t.update([det(at(200, 200))], 2000 + f * 66);
    expect(t.update([], 2500)).toHaveLength(1);
    expect(t.update([], 3200)).toHaveLength(0);
  });
});

describe("grading cases", () => {
  const card = (c: { x: number; y: number; s: number; deg: number }) => {
    const t = (c.deg * Math.PI) / 180;
    return box(c.x - 17 * c.s * Math.sin(t), c.y + 17 * c.s * Math.cos(t), 63 * c.s, 88 * c.s, c.deg);
  };

  it("finds the card inside each case and says it is cased", () => {
    const list = [{ x: 70, y: 110, s: 1.35, deg: 3 }, { x: 200, y: 115, s: 1.35, deg: -4 }, { x: 75, y: 340, s: 1.35, deg: 180 }];
    const found = detectCards(cv, cases(list));
    expect(found.map((f) => f.kind)).toEqual(["cased", "cased", "cased"]);
    for (const c of list) expect(Math.max(...found.map((f) => iou(f.quad, card(c))))).toBeGreaterThan(0.85);
  });

  it("does not merge two cases cut off by the top of the picture", () => {
    const list = [{ x: 72, y: 75, s: 1.35, deg: 0 }, { x: 188, y: 75, s: 1.35, deg: 0 }];
    const found = detectCards(cv, cases(list));
    expect(found).toHaveLength(2);
    for (const c of list) expect(Math.max(...found.map((f) => iou(f.quad, card(c))))).toBeGreaterThan(0.85);
  });

  it("does not call ordinary cards or sleeved cards cased", () => {
    const plain = detectCards(cv, scene([{ x: 100, y: 180, h: 150, deg: 4, color: YELLOW }, { x: 300, y: 180, h: 150, deg: -6, color: BLACK }]));
    expect(plain.every((f) => (f.kind ?? "card") === "card")).toBe(true);
    const inner = box(100, 102, 63, 88, 0);
    const sleeve = resolveOverlaps([{ quad: box(100, 100, 76, 102, 0), score: 1 }, { quad: inner, score: 1 }]);
    expect(sleeve).toHaveLength(1);
    expect(sleeve[0].kind).not.toBe("cased");
  });

  it("does not call a card cased because a loose outline once covered it and its neighbour", () => {
    const t = new Tracker(), pair = box(100, 100, 82, 136, 90), one = box(68, 100, 58, 81, 0);
    let out: ReturnType<Tracker["update"]> = [];
    for (let i = 0; i < 4; i++) out = t.update([{ quad: pair, kind: "case", score: 1 }], 1000 + i * 40);
    for (let i = 4; i < 12; i++) out = t.update([{ quad: one, score: 1 }], 1000 + i * 40);
    expect(out.filter((x) => x.kind === "cased")).toHaveLength(0);
    expect(out.some((x) => iou(x.quad, one) > 0.9)).toBe(true);
  });

  it("carries a card it has lost along with the camera, not over its neighbours", () => {
    const t = new Tracker(), at = (x: number, y: number) => box(x, y, 58, 81, 0);
    let out: ReturnType<Tracker["update"]> = [], worst = 0;
    for (let i = 0; i < 18; i++) { // about ten frames a second, as on a slow phone
      const y = 300 - 14 * i, seen = [at(60, y), at(130, y), at(60, y + 95), at(130, y + 95)];
      out = t.update((i < 12 ? seen : seen.slice(1)).map((quad) => ({ quad, score: 1 })), 1000 + i * 100);
      const lost = out.find((x) => x.id === 1);
      if (i >= 12 && lost) worst = Math.max(worst, Math.abs((lost.quad[0].y + lost.quad[2].y) / 2 - y));
    }
    expect(worst).toBeLessThan(6);
  });

  it("does not take a tilted card for a case because it looked tall for a few frames", () => {
    const t = new Tracker(), one = box(100, 100, 58, 84, 0);
    for (let i = 0; i < 30; i++) {
      const out = t.update([{ quad: one, kind: i % 6 < 3 ? "card" : "case", score: 1 }], 1000 + i * 40);
      expect(out.every((x) => x.kind === "card")).toBe(true);
    }
  });

  it("never averages a case with the card inside it", () => {
    const t = new Tracker(), card = box(100, 122, 80, 113, 0), whole = box(114, 108, 104, 150, 0); // an outline seen off-centre
    for (let i = 0; i < 30; i++) {
      const out = t.update([i % 3 === 1 ? { quad: whole, kind: "case", score: 1 } : { quad: card, kind: "cased", score: 1 }], 1000 + i * 40);
      for (const x of out) expect(iou(x.quad, card)).toBeGreaterThan(0.9);
    }
  });

  it("keeps one identity whether the detector sees the case, the card in it, or both", () => {
    const t = new Tracker(), whole = box(100, 150, 80, 135, 0), inner = box(100, 167, 63, 88, 0);
    const seen = [["case", whole], ["case", whole], ["case", whole], ["cased", inner], ["case", whole], ["cased", inner], ["card", inner]] as const;
    let out: ReturnType<Tracker["update"]> = [];
    seen.forEach(([kind, quad], i) => { out = t.update([{ quad, kind, score: 1 }], 1000 + i * 40); });
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe(1);
    expect(out[0].kind).toBe("cased");
    expect(iou(out[0].quad, inner)).toBeGreaterThan(0.95);
  });
});
