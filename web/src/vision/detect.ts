import { area, dist, intersectionArea, orderCorners, type Point, type Quad } from "./geometry";

export type Detection = { quad: Quad; score: number };

const CARD_ASPECT = 63 / 88;
const MIN_ASPECT = 0.56; // allows for strong camera tilt
const MAX_ASPECT = 0.88;
const MIN_AREA = 0.006; // fraction of the frame
const MAX_AREA = 0.92;
const MIN_FILL = 0.85;

/**
 * Find every card-shaped quadrilateral in an RGBA frame.
 * Pass a frame already scaled to about 480px on its long side.
 */
export function detectCards(cv: any, frame: ImageData): Detection[] {
  const src = cv.matFromImageData(frame);
  const rgb = new cv.Mat(), blur = new cv.Mat(), edges = new cv.Mat();
  const channels = new cv.MatVector(), contours = new cv.MatVector(), hierarchy = new cv.Mat();
  const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
  const found: Detection[] = [];
  try {
    cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);
    cv.GaussianBlur(rgb, blur, new cv.Size(5, 5), 0);
    // Edges per colour channel: a red card on a green mat can vanish in greyscale.
    cv.split(blur, channels);
    const merged = cv.Mat.zeros(frame.height, frame.width, cv.CV_8UC1);
    for (let i = 0; i < 3; i++) {
      const ch = channels.get(i);
      cv.Canny(ch, edges, 30, 90);
      cv.bitwise_or(merged, edges, merged);
      ch.delete();
    }
    cv.dilate(merged, merged, kernel);
    cv.findContours(merged, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    merged.delete();

    const frameArea = frame.width * frame.height;
    for (let i = 0; i < contours.size(); i++) {
      const c = contours.get(i);
      const d = c.rows >= 4 ? toCard(cv, c, frameArea) : null;
      if (d) found.push(d);
      c.delete();
    }
  } finally {
    for (const m of [src, rgb, blur, edges, channels, contours, hierarchy, kernel]) m.delete();
  }
  return resolveOverlaps(found);
}

function toCard(cv: any, contour: any, frameArea: number): Detection | null {
  const hull = new cv.Mat(), poly = new cv.Mat();
  try {
    cv.convexHull(contour, hull);
    const hullArea = cv.contourArea(hull);
    if (hullArea < MIN_AREA * frameArea || hullArea > MAX_AREA * frameArea) return null;
    const rect = cv.minAreaRect(hull);
    const fill = hullArea / (rect.size.width * rect.size.height || 1);
    if (fill < MIN_FILL) return null;

    cv.approxPolyDP(hull, poly, 0.03 * cv.arcLength(hull, true), true);
    let pts: Point[];
    if (poly.rows === 4) {
      pts = [0, 1, 2, 3].map((i) => ({ x: poly.data32S[i * 2], y: poly.data32S[i * 2 + 1] }));
    } else {
      pts = rectCorners(rect);
    }
    const quad = orderCorners(pts);
    const short = (dist(quad[0], quad[1]) + dist(quad[2], quad[3])) / 2;
    const long = (dist(quad[1], quad[2]) + dist(quad[3], quad[0])) / 2;
    const aspect = short / long;
    if (aspect < MIN_ASPECT || aspect > MAX_ASPECT) return null;
    return { quad, score: fill * (1 - Math.abs(aspect - CARD_ASPECT)) };
  } finally {
    hull.delete();
    poly.delete();
  }
}

function rectCorners(r: { center: Point; size: { width: number; height: number }; angle: number }): Point[] {
  const t = (r.angle * Math.PI) / 180, c = Math.cos(t), s = Math.sin(t);
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => {
    const x = (u * r.size.width) / 2, y = (v * r.size.height) / 2;
    return { x: r.center.x + x * c - y * s, y: r.center.y + x * s + y * c };
  });
}

const longAxis = (q: Quad) => Math.atan2(q[2].y - q[1].y, q[2].x - q[1].x);
const parallel = (a: Quad, b: Quad) => Math.abs(Math.cos(longAxis(a) - longAxis(b))) > 0.9;

const longSide = (q: Quad) => (dist(q[1], q[2]) + dist(q[3], q[0])) / 2;
const shortSide = (q: Quad) => (dist(q[0], q[1]) + dist(q[2], q[3])) / 2;

/** Two cards side by side: one fills half the outline, edge to edge. Art windows are inset. */
function isHalfOfPair(c: { d: Detection; a: number }, pair: { d: Detection; a: number }): boolean {
  const ratio = c.a / pair.a;
  return ratio > 0.4 && ratio < 0.55 && !parallel(c.d.quad, pair.d.quad)
    && longSide(c.d.quad) > 0.93 * shortSide(pair.d.quad);
}

/**
 * Cards contain card-shaped boxes (art, text) and groups of cards form card-shaped
 * outlines (a 3x3 binder page has exactly a card's proportions). Keep the outer
 * outline of a single card, but split an outline that is really several cards.
 */
export function resolveOverlaps(found: Detection[]): Detection[] {
  const items = found
    .map((d) => ({ d, a: area(d.quad) }))
    .sort((p, q) => q.a - p.a);
  const kept: typeof items = [];
  const taken = new Set<number>();
  items.forEach((item, i) => {
    if (taken.has(i)) return;
    if (kept.some((k) => intersectionArea(k.d.quad, item.d.quad) > 0.3 * item.a)) return;
    const children: typeof items = [];
    for (let j = i + 1; j < items.length; j++) {
      const c = items[j];
      if (c.a > 0.8 * item.a || c.a < 0.05 * item.a) continue;
      if (intersectionArea(c.d.quad, item.d.quad) < 0.9 * c.a) continue;
      if (children.some((k) => intersectionArea(k.d.quad, c.d.quad) > 0.1 * c.a)) continue;
      children.push(c);
    }
    const peers = children.filter((c) => c.a > 0.6 * children[0].a);
    const covered = peers.reduce((s, c) => s + c.a, 0) / item.a;
    const upright = peers.filter((c) => parallel(c.d.quad, item.d.quad));
    const similar = peers.length >= 2;
    // Art plus text box can cover ~65% of one card; touching cards fill nearly all of their outline.
    if (similar && (covered > 0.8 || upright.length >= 3)) return; // a group: its members follow
    if (children.some((c) => isHalfOfPair(c, item))) return; // a pair where only one card was seen clearly
    kept.push(item);
  });
  return kept.map((k) => k.d);
}
