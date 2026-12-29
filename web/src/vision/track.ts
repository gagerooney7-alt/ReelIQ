import type { Kind } from "../types";
import { isCaseAround, type Detection } from "./detect";
import { alignCorners, area, centroid, dist, intersectionArea, iou, nearest, type Point, type Quad } from "./geometry";

export type Track = {
  id: number;
  quad: Quad; // the card itself, or the whole case when kind is "case"
  kind: Kind;
  casedScore: number;
  outlineScore: number;
  velocity: Point; // px per ms
  hits: number;
  confirmed: boolean;
  lastSeen: number;
  firstSeen: number;
};

const CONFIRM_HITS = 3;
const CAMERA_GAIN = 0.75;
const TENTATIVE_TTL = 200;
const CONFIRMED_TTL = 700;
const CASED = 4, CASED_MAX = 12; // evidence for a case: +2 per sighting, -1 per sighting of the card without one
const OUTLINE = 6; // a tilted card can look as tall as a case for a few frames, so it takes this many in a row

/** Multi-object tracker: motion prediction, two-stage matching, jitter-free smoothing. */
export class Tracker {
  private tracks: Track[] = [];
  private nextId = 1;
  private lastTime = 0;

  update(all: Detection[], now: number): Track[] {
    const dt = this.lastTime ? Math.min(now - this.lastTime, 200) : 0;
    this.lastTime = now;
    const predicted = this.tracks.map((t) => shift(t.quad, t.velocity.x * dt, t.velocity.y * dt));

    const detections = all.filter((d) => !this.sameCase(d, predicted, now));

    const freeT = new Set(this.tracks.keys());
    const freeD = new Set(detections.keys());
    const pairs: [number, number][] = [];
    this.match(predicted, detections, freeT, freeD, (ti, di) => pairs.push([ti, di]));

    // Error shared by every card is the camera speeding up or turning, not noise. The
    // median over cards is steady enough to trust at once, so boxes keep up with the hand.
    if (pairs.length >= 2) {
      const errors = pairs.map(([ti, di]) => {
        const a = centroid(predicted[ti]), b = centroid(detections[di].quad);
        return { x: b.x - a.x, y: b.y - a.y };
      });
      const x = CAMERA_GAIN * median(errors.map((e) => e.x)), y = CAMERA_GAIN * median(errors.map((e) => e.y));
      this.tracks.forEach((t, i) => {
        predicted[i] = shift(predicted[i], x, y);
        if (dt > 0) t.velocity = { x: t.velocity.x + (CAMERA_GAIN * x) / dt, y: t.velocity.y + (CAMERA_GAIN * y) / dt };
      });
    }
    this.match(predicted, detections, freeT, freeD, (ti, di) => pairs.push([ti, di]));
    for (const [ti, di] of pairs) {
      const t = this.tracks[ti], seen = detections[di].kind ?? "card";
      t.outlineScore = seen === "case" ? t.outlineScore + 1 : 0;
      const kind = seen === "case" && t.kind !== "case" && t.outlineScore < OUTLINE ? "card" : seen;
      this.apply(t, predicted[ti], detections[di].quad, now, dt);
      if (kind === "cased") this.sawCase(t);
      else if (kind === "card") t.casedScore = Math.max(0, t.casedScore - 1);
      if (t.kind !== "cased" || t.casedScore === 0) t.kind = kind === "cased" ? "card" : kind;
    }

    // A card lost from sight still moves with the camera, like the cards that can be seen.
    // Slowing it down would leave its price hanging over whichever card comes next.
    const moving = pairs.map(([ti]) => this.tracks[ti].velocity);
    const camera = moving.length >= 2 ? { x: median(moving.map((v) => v.x)), y: median(moving.map((v) => v.y)) } : null;
    for (const ti of freeT) {
      const t = this.tracks[ti];
      t.quad = predicted[ti];
      t.velocity = camera ? { ...camera } : { x: t.velocity.x * 0.7, y: t.velocity.y * 0.7 };
    }
    for (const di of freeD) {
      const quad = detections[di].quad;
      // An unmatched track that already covers this spot is probably the same card, seen badly.
      // One twice the size is not: it was several cards merged, and must not block the real ones.
      if (this.tracks.some((t) => iou(t.quad, quad) > 0.3 && area(quad) > 0.6 * area(t.quad))) continue;
      this.tracks.push({
        id: this.nextId++, quad, kind: detections[di].kind === "cased" ? "card" : detections[di].kind ?? "card",
        casedScore: detections[di].kind === "cased" ? 2 : 0, outlineScore: 0, velocity: { x: 0, y: 0 }, hits: 1,
        confirmed: false, lastSeen: now, firstSeen: now,
      });
    }
    this.tracks = this.tracks.filter(
      (t) => now - t.lastSeen <= (t.confirmed ? CONFIRMED_TTL : TENTATIVE_TTL) && !this.isMerger(t));
    return this.tracks.filter((t) => t.confirmed);
  }

  /**
   * From one frame to the next the detector may see a case's outline, the card in it, or both.
   * All are the same item, so an outline only refreshes a card already being followed, and a
   * card found inside a followed outline takes over from it.
   */
  private sameCase(d: Detection, predicted: Quad[], now: number): boolean {
    for (const [i, t] of this.tracks.entries()) {
      const p = predicted[i];
      if (t.kind !== "case" && d.kind !== "cased" && isCaseAround(d.quad, p)) {
        t.lastSeen = now;
        this.sawCase(t);
        return true;
      }
      if (t.kind === "case" && d.kind !== "case" && isCaseAround(p, d.quad)) {
        predicted[i] = nearest(d.quad, p, [0, 2]);
        t.quad = predicted[i];
        t.casedScore = CASED;
        t.kind = "cased";
      }
    }
    return false;
  }

  private sawCase(t: Track) {
    t.casedScore = Math.min(CASED_MAX, t.casedScore + 2);
    if (t.casedScore >= CASED) t.kind = "cased";
  }

  /** Two or more confirmed cards now sit inside this box, so it was never one card. */
  private isMerger(t: Track): boolean {
    const a = area(t.quad);
    return this.tracks.filter((o) => o !== t && o.confirmed && area(o.quad) < 0.6 * a
      && intersectionArea(o.quad, t.quad) > 0.85 * area(o.quad)).length >= 2;
  }

  /** The frame has not changed: everything visible last time is still there. */
  hold(now: number): Track[] {
    for (const t of this.tracks) {
      if (t.lastSeen === this.lastTime) t.lastSeen = now;
      t.velocity = { x: 0, y: 0 };
    }
    this.lastTime = now;
    this.tracks = this.tracks.filter(
      (t) => now - t.lastSeen <= (t.confirmed ? CONFIRMED_TTL : TENTATIVE_TTL));
    return this.tracks.filter((t) => t.confirmed);
  }

  reset() {
    this.tracks = [];
    this.lastTime = 0;
  }

  private match(
    predicted: Quad[], detections: Detection[], freeT: Set<number>, freeD: Set<number>,
    onMatch: (t: number, d: number) => void,
  ) {
    const pairs: { t: number; d: number; cost: number }[] = [];
    for (const t of freeT) for (const d of freeD) {
      const p = predicted[t], q = detections[d].quad;
      const size = Math.sqrt(area(p)), ratio = area(q) / area(p);
      const gap = dist(centroid(p), centroid(q)) / size;
      if (gap > 0.6 || ratio < 0.5 || ratio > 2) continue;
      // A whole case and the card in it overlap a lot. Averaging the two would give a box that is neither.
      if ((detections[d].kind === "case") !== (this.tracks[t].kind === "case") && Math.abs(Math.log(ratio)) > 0.25) continue;
      pairs.push({ t, d, cost: gap + (1 - iou(p, q)) + 0.3 * Math.abs(Math.log(ratio)) });
    }
    pairs.sort((a, b) => a.cost - b.cost);
    for (const { t, d } of pairs) {
      if (!freeT.has(t) || !freeD.has(d)) continue;
      freeT.delete(t);
      freeD.delete(d);
      onMatch(t, d);
    }
  }

  /**
   * Alpha-beta filter. Smoothing is applied around the *predicted* position, so a
   * steady pan has no lag, while small errors on a still card are averaged away.
   */
  private apply(t: Track, predicted: Quad, detected: Quad, now: number, dt: number) {
    const { measured: q, tracked: expected } = alignCorners(detected, predicted);
    const from = centroid(expected), to = centroid(q);
    const error = dist(from, to) / Math.sqrt(area(q));
    const alpha = Math.min(0.9, 0.18 + Math.max(0, error - 0.03) * 20);
    t.quad = expected.map((p, i) => ({
      x: p.x + alpha * (q[i].x - p.x), y: p.y + alpha * (q[i].y - p.y),
    })) as Quad;
    if (dt > 0) {
      const beta = (alpha * alpha) / (2 - alpha);
      t.velocity = {
        x: t.velocity.x + (beta * (to.x - from.x)) / dt,
        y: t.velocity.y + (beta * (to.y - from.y)) / dt,
      };
    }
    t.hits++;
    t.lastSeen = now;
    t.confirmed ||= t.hits >= CONFIRM_HITS;
  }
}

const shift = (q: Quad, x: number, y: number) => q.map((p) => ({ x: p.x + x, y: p.y + y })) as Quad;

function median(v: number[]): number {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
