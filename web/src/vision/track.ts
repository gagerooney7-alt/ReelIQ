import type { Detection } from "./detect";
import { alignCorners, area, centroid, dist, iou, type Point, type Quad } from "./geometry";

export type Track = {
  id: number;
  quad: Quad;
  velocity: Point; // px per ms
  hits: number;
  confirmed: boolean;
  lastSeen: number;
  firstSeen: number;
};

const CONFIRM_HITS = 3;
const TENTATIVE_TTL = 200;
const CONFIRMED_TTL = 700;

/** Multi-object tracker: motion prediction, two-stage matching, jitter-free smoothing. */
export class Tracker {
  private tracks: Track[] = [];
  private nextId = 1;
  private lastTime = 0;

  update(detections: Detection[], now: number): Track[] {
    const dt = this.lastTime ? Math.min(now - this.lastTime, 200) : 0;
    this.lastTime = now;
    const predicted = this.tracks.map((t) => shift(t.quad, t.velocity.x * dt, t.velocity.y * dt));

    const freeT = new Set(this.tracks.keys());
    const freeD = new Set(detections.keys());
    const moves: Point[] = [];
    this.match(predicted, detections, freeT, freeD, (ti, di) => {
      const a = centroid(this.tracks[ti].quad), b = centroid(detections[di].quad);
      moves.push({ x: b.x - a.x, y: b.y - a.y });
      this.apply(this.tracks[ti], detections[di].quad, now, dt);
    });

    // Most motion is the camera's. Carry unmatched tracks along with the matched ones.
    const camera = { x: median(moves.map((m) => m.x)), y: median(moves.map((m) => m.y)) };
    for (const ti of freeT) {
      if (moves.length) predicted[ti] = shift(this.tracks[ti].quad, camera.x, camera.y);
    }
    this.match(predicted, detections, freeT, freeD, (ti, di) =>
      this.apply(this.tracks[ti], detections[di].quad, now, dt));

    for (const ti of freeT) {
      this.tracks[ti].quad = predicted[ti];
      this.tracks[ti].velocity = { x: this.tracks[ti].velocity.x * 0.7, y: this.tracks[ti].velocity.y * 0.7 };
    }
    for (const di of freeD) {
      const quad = detections[di].quad;
      if (this.tracks.some((t) => now - t.lastSeen <= CONFIRMED_TTL && iou(t.quad, quad) > 0.3)) continue;
      this.tracks.push({
        id: this.nextId++, quad, velocity: { x: 0, y: 0 }, hits: 1,
        confirmed: false, lastSeen: now, firstSeen: now,
      });
    }
    this.tracks = this.tracks.filter(
      (t) => now - t.lastSeen <= (t.confirmed ? CONFIRMED_TTL : TENTATIVE_TTL));
    return this.tracks.filter((t) => t.confirmed);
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
  private apply(t: Track, measured: Quad, now: number, dt: number) {
    const expected = shift(t.quad, t.velocity.x * dt, t.velocity.y * dt);
    const q = alignCorners(measured, expected);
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
  const s = [...v].sort((a, b) => a - b);
  return s[s.length >> 1];
}
