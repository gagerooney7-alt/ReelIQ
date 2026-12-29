export type Point = { x: number; y: number };
/** Four corners, clockwise. Corner 0-1 is a short edge. */
export type Quad = [Point, Point, Point, Point];

export const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

export const centroid = (q: Quad): Point => ({
  x: (q[0].x + q[1].x + q[2].x + q[3].x) / 4,
  y: (q[0].y + q[1].y + q[2].y + q[3].y) / 4,
});

export function area(p: Point[]): number {
  let s = 0;
  for (let i = 0; i < p.length; i++) {
    const a = p[i], b = p[(i + 1) % p.length];
    s += a.x * b.y - b.x * a.y;
  }
  return Math.abs(s) / 2;
}

/** Intersection area of two convex, clockwise (y-down) polygons. */
export function intersectionArea(a: Point[], b: Point[]): number {
  let out = a;
  for (let i = 0; i < b.length && out.length; i++) {
    const p = b[i], q = b[(i + 1) % b.length];
    const side = (v: Point) => (q.x - p.x) * (v.y - p.y) - (q.y - p.y) * (v.x - p.x);
    const next: Point[] = [];
    for (let j = 0; j < out.length; j++) {
      const c = out[j], d = out[(j + 1) % out.length];
      const sc = side(c), sd = side(d);
      if (sc >= 0) next.push(c);
      if (sc >= 0 !== sd >= 0) {
        const t = sc / (sc - sd);
        next.push({ x: c.x + t * (d.x - c.x), y: c.y + t * (d.y - c.y) });
      }
    }
    out = next;
  }
  return out.length < 3 ? 0 : area(out);
}

export function iou(a: Quad, b: Quad): number {
  const i = intersectionArea(a, b);
  return i / (area(a) + area(b) - i || 1);
}

/** Order corners clockwise, starting at the short edge nearest the top. */
export function orderCorners(pts: Point[]): Quad {
  const cx = pts.reduce((s, p) => s + p.x, 0) / 4;
  const cy = pts.reduce((s, p) => s + p.y, 0) / 4;
  const p = [...pts].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  const evenShort = dist(p[0], p[1]) + dist(p[2], p[3]) <= dist(p[1], p[2]) + dist(p[3], p[0]);
  let start = evenShort ? 0 : 1;
  const midY = (i: number) => p[i % 4].y + p[(i + 1) % 4].y;
  if (midY(start + 2) < midY(start)) start += 2;
  return [0, 1, 2, 3].map((i) => p[(start + i) % 4]) as Quad;
}

/** Rotate the corner order of `q` to line up with `ref`, so corners never swap between frames. */
export function alignCorners(q: Quad, ref: Quad): Quad {
  const c = centroid(q), r = centroid(ref);
  let best = 0, bestCost = Infinity;
  for (let s = 0; s < 4; s++) {
    let cost = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[(i + s) % 4];
      cost += Math.hypot(a.x - c.x - (ref[i].x - r.x), a.y - c.y - (ref[i].y - r.y));
    }
    if (cost < bestCost) { bestCost = cost; best = s; }
  }
  return [0, 1, 2, 3].map((i) => q[(i + best) % 4]) as Quad;
}
