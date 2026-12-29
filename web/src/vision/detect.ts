import type { Kind } from "../types";
import { area, centroid, dist, intersectionArea, orderCorners, type Point, type Quad } from "./geometry";

export type Detection = { quad: Quad; score: number; kind?: Kind };

const CARD_ASPECT = 63 / 88;
const MIN_ASPECT = 0.5; // a grading case is about 0.6, less when tilted
const MIN_CARD_ASPECT = 0.56; // allows for strong camera tilt
const CASE_ASPECT = 0.66; // narrower than this may be a grading case
const MAX_ASPECT = 0.88;
const MIN_AREA = 0.006; // fraction of the frame
const MAX_AREA = 0.92;
const MIN_FILL = 0.85;
const EDGE = 4; // px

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
  return resolveOverlaps(found, frame);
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
    const shape = short / long;
    if (shape < MIN_ASPECT || shape > MAX_ASPECT) return null;
    return { quad, score: fill * (1 - Math.abs(shape - CARD_ASPECT)) };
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

const aspect = (q: Quad) => shortSide(q) / longSide(q);

/** How far off-centre one box sits inside another, along its length (0-0.5). */
function offset(outer: Quad, inner: Quad): number {
  const p = centroid(outer), q = centroid(inner), axis = longAxis(outer);
  return Math.abs((q.x - p.x) * Math.cos(axis) + (q.y - p.y) * Math.sin(axis)) / longSide(outer);
}

/** How far off-centre one box sits inside another, across its width (0-0.5). */
function sideways(outer: Quad, inner: Quad): number {
  const p = centroid(outer), q = centroid(inner), axis = longAxis(outer);
  return Math.abs((q.x - p.x) * Math.sin(axis) - (q.y - p.y) * Math.cos(axis)) / shortSide(outer);
}

/**
 * A grading case: a tall outline with one card inside, pushed to one end by the label at the other.
 * Card sleeves and top loaders hold the card in the middle, so they do not match.
 */
export function isCaseAround(o: Quad, c: Quad, cut = false): boolean {
  const ratio = area(c) / area(o), width = shortSide(c) / shortSide(o);
  if (!parallel(o, c) || aspect(c) < 0.66 || aspect(c) > 0.78 || width < 0.7 || width > 0.86 || sideways(o, c) > 0.05) return false;
  if (cut) return ratio > 0.42; // it can have any length, but its width still gives it away
  // Compared with its card a case is taller, by the same factor however the camera is tilted.
  return aspect(o) < 0.67 && aspect(o) / aspect(c) < 0.92 && ratio > 0.42 && ratio < 0.6 && offset(o, c) > 0.07;
}

/** A card and its grading label caught in one outline: a true card shape inside, pushed to one end. */
function isCardWithLabel(outer: { d: Detection; a: number }, card: { d: Detection; a: number }): boolean {
  const o = outer.d.quad, c = card.d.quad, width = shortSide(c) / shortSide(o);
  return parallel(o, c) && aspect(c) > 0.68 && aspect(c) < 0.76 && width > 0.72 && width < 0.9
    && card.a / outer.a > 0.45 && offset(o, c) > 0.07;
}

/**
 * Two card-shaped boxes of one size, next to each other and together as wide as the outline:
 * the outline is a pair of cards (or cases), however much of it is cut off. The art and text
 * boxes of a single card are arranged the same way, but do not both have a card's proportions.
 */
function isRow(outer: Quad, inside: { d: Detection; a: number }[]): boolean {
  const cards = inside.map((c) => c.d.quad).filter((q) => aspect(q) > 0.67 && aspect(q) < 0.78);
  for (let i = 0; i < cards.length; i++) for (let j = i + 1; j < cards.length; j++) {
    const [a, b] = [cards[i], cards[j]], axis = longAxis(a), size = area(b) / area(a);
    if (!parallel(a, b) || size < 0.8 || size > 1.25) continue;
    const across = (p: Point) => p.x * Math.sin(axis) - p.y * Math.cos(axis);
    const p = centroid(a), q = centroid(b), gap = Math.abs(across(p) - across(q));
    if (gap < 0.95 * shortSide(a) || gap < 0.8 * dist(p, q)) continue;
    const reach = outer.map(across), width = Math.max(...reach) - Math.min(...reach);
    if (gap + shortSide(a) > 0.72 * width && longSide(a) > 0.4 * longSide(outer)) return true;
  }
  return false;
}

/**
 * Cards contain card-shaped boxes (art, text) and groups of cards form card-shaped
 * outlines (a 3x3 binder page has exactly a card's proportions). Keep the outer
 * outline of a single card, but split an outline that is really several cards.
 */
export function resolveOverlaps(found: Detection[], frame?: { width: number; height: number }): Detection[] {
  const clipped = (q: Quad) => !!frame && q.some(
    (p) => p.x < EDGE || p.y < EDGE || p.x > frame.width - EDGE || p.y > frame.height - EDGE);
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
    const within = items.slice(i + 1).filter((c) => c.a > 0.1 * item.a && intersectionArea(c.d.quad, item.d.quad) > 0.9 * c.a);
    const cut = clipped(item.d.quad);
    if (isRow(item.d.quad, within)) return;
    const inside = within.find((c) => isCaseAround(item.d.quad, c.d.quad, cut));
    if (inside) { // follow the card, which is seen most reliably, and remember that it is in a case
      kept.push({ ...inside, d: { ...inside.d, kind: cut ? "cut" : "cased" } });
      return;
    }
    const held = within.find((c) => isCardWithLabel(item, c));
    if (held) { // which service and grade is for the label reader to say
      kept.push(held);
      return;
    }
    const peers = children.filter((c) => c.a > 0.6 * children[0].a);
    const covered = peers.reduce((s, c) => s + c.a, 0) / item.a;
    const upright = peers.filter((c) => parallel(c.d.quad, item.d.quad));
    const similar = peers.length >= 2;
    // Art plus text box can cover ~65% of one card; touching cards fill nearly all of their outline.
    if (similar && (covered > 0.8 || upright.length >= 3)) return; // a group: its members follow
    if (children.some((c) => isHalfOfPair(c, item))) return; // a pair where only one card was seen clearly
    if (aspect(item.d.quad) < MIN_CARD_ASPECT && clipped(item.d.quad)) return; // part of a card
    kept.push(aspect(item.d.quad) < CASE_ASPECT ? { ...item, d: { ...item.d, kind: "case" } } : item);
  });
  return kept.map((k) => k.d);
}
