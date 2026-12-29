/// <reference lib="webworker" />
import cvModule from "@techstark/opencv-js";
import type { CardResult, FromWorker, Kind, ToWorker } from "../types";
import { detectCards } from "./detect";
import { centroid, dist, project, type Point, type Quad } from "./geometry";
import { RecognitionQueue, type Look } from "./queue";
import type { Answer, Ask } from "../local/recognizer";
import { Tracker, type Track } from "./track";

const DETECT_SIDE = 480;
const CROP_W = 480, CROP_H = 670;
const MARGIN_X = 53, MARGIN_Y = 308; // room for a grading label above or below; keep in step with graded.py
const CASE_H = 810; // height of a crop that shows a whole grading case
const MAX_REQUESTS = 2, CROPS_PER_REQUEST = 4;
const MAX_WAITING = 6; // crops queued for a recognizer on this device, which answers them one by one
const EDGE = 6; // px at detection size
const MIN_SHARPNESS = 20; // at half size: soft but readable cards score 50+, out-of-focus ones about 6
const STILL = 0.6; // mean change per thumbnail pixel (0-255) below which a frame is a repeat

const post = (m: FromWorker) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);
const tracker = new Tracker();
const queue = new RecognitionQueue();
const small = new OffscreenCanvas(1, 1);
const smallCtx = small.getContext("2d", { willReadFrequently: true })!;
const thumb = new OffscreenCanvas(32, 32);
const thumbCtx = thumb.getContext("2d", { willReadFrequently: true })!;
const full = new OffscreenCanvas(1, 1);
const fullCtx = full.getContext("2d", { willReadFrequently: true })!;

thumbCtx.imageSmoothingQuality = "high"; // average out sensor noise

let cv: any;
let lastThumb: Uint8ClampedArray | null = null;
let tracks: Track[] = [];
let requests = 0;
let online = true;
let device: MessagePort | null = null; // a recognizer on this device; without one, the server is asked

/** Begin scanning the frames sent to this worker. */
export async function start(recognizer: MessagePort | null = null) {
  device = recognizer;
  if (device) device.onmessage = ({ data }: MessageEvent<Answer>) => {
    requests--;
    if (data.failed) queue.failed(data.id, performance.now()); else queue.answer(data.id, data.result, performance.now());
  };
  self.onmessage = receive;
  cv = await (cvModule as any);
  if (!cv.Mat) await new Promise<void>((r) => (cv.onRuntimeInitialized = () => r()));
  post({ type: "ready" });
}

function receive({ data }: MessageEvent<ToWorker>) {
  if (data.type === "reset") {
    tracker.reset();
    tracks = [];
    lastThumb = null;
    return;
  }
  const started = performance.now();
  const { bitmap, time } = data;
  const { width, height } = bitmap;
  const scale = DETECT_SIDE / Math.max(width, height);
  const w = Math.round(width * scale), h = Math.round(height * scale);
  if (small.width !== w || small.height !== h) {
    small.width = w; small.height = h; // camera rotated or changed resolution
    tracker.reset();
    lastThumb = null;
  }
  // Shrinking without averaging leaves jagged edges, which the detector then mistakes for outlines.
  smallCtx.imageSmoothingQuality = "high"; // resizing a canvas resets this
  smallCtx.drawImage(bitmap, 0, 0, w, h);
  if (isRepeat() && tracks.length) tracks = tracker.hold(time);
  else tracks = tracker.update(detectCards(cv, smallCtx.getImageData(0, 0, w, h)), time);

  const at = performance.now();
  for (const t of tracks) {
    if (t.kind === "cut") continue;
    queue.checkCase(t.id, t.kind !== "card", at);
    if (t.kind === "card" && labelInView(t.quad)) queue.labelInView(t.id, at);
  }
  sendForRecognition(bitmap, 1 / scale);
  bitmap.close();
  post({
    type: "tracks", width, height, time, ms: performance.now() - started,
    tracks: tracks.map((t) => ({
      id: t.id, kind: t.kind, quad: t.quad.map((p) => ({ x: p.x / scale, y: p.y / scale })) as Quad,
      velocity: { x: t.velocity.x / scale, y: t.velocity.y / scale }, result: queue.result(t.id),
    })),
  });
}

/** Compares with the last frame actually processed, so slow drift still triggers an update. */
function isRepeat(): boolean {
  thumbCtx.drawImage(small, 0, 0, 32, 32);
  const now = thumbCtx.getImageData(0, 0, 32, 32).data;
  if (lastThumb) {
    let sum = 0;
    for (let i = 0; i < now.length; i += 4) {
      sum += Math.abs(now[i] - lastThumb[i]) + Math.abs(now[i + 1] - lastThumb[i + 1]) + Math.abs(now[i + 2] - lastThumb[i + 2]);
    }
    if (sum / (32 * 32 * 3) < STILL) return true;
  }
  lastThumb = now;
  return false;
}

/** Whether a grading label would be in the picture, whichever way up the card is. */
function labelInView(q: Quad): boolean {
  return [-0.4, 1.4].every((v) => {
    const p = project(q, 0.5, v);
    return p.x > 0 && p.y > 0 && p.x < small.width && p.y < small.height;
  });
}

function sendForRecognition(bitmap: ImageBitmap, up: number) {
  if (requests >= (device ? MAX_WAITING : MAX_REQUESTS)) return;
  const now = performance.now();
  const visible = tracks.filter((t) => t.lastSeen >= tracks.reduce((m, x) => Math.max(m, x.lastSeen), 0));
  // A card cut off by the edge of the frame cannot be read; wait until all of it is in view.
  const whole = visible.filter((t) => t.kind !== "cut" && t.quad.every(
    (p) => p.x > EDGE && p.y > EDGE && p.x < small.width - EDGE && p.y < small.height - EDGE));
  const due = queue.due(whole.map((t) => t.id), now, CROPS_PER_REQUEST);
  if (!due.length) return;
  full.width = bitmap.width;
  full.height = bitmap.height;
  fullCtx.drawImage(bitmap, 0, 0);
  const batch: Crop[] = [];
  for (const id of due) {
    const track = visible.find((t) => t.id === id)!;
    const large = (q: Quad) => q.map((p) => ({ x: p.x * up, y: p.y * up })) as Quad;
    const crop = rectify(large(track.quad), track.kind, neighbours(track, visible).map((t) => large(t.quad)));
    if (!crop) continue;
    const look = { ...crop.look, labelInView: labelInView(track.quad) };
    if (look.sharpness >= MIN_SHARPNESS && queue.offer(id, look, now)) batch.push({ id, image: crop.image, kind: track.kind });
  }
  if (!device) { if (batch.length) void request(batch); return; }
  for (const { id, kind, image } of batch) {
    requests++;
    const pixels = image.data.buffer as ArrayBuffer;
    device.postMessage({ id, kind, width: image.width, height: image.height, pixels } satisfies Ask, [pixels]);
  }
}

/** Other cards lying next to this one. Only a whole card's length away, so never the label or case of this card. */
function neighbours(card: Track, visible: Track[]): Track[] {
  const size = (q: Quad) => dist(q[0], q[3]), own = size(card.quad), middle = centroid(card.quad);
  return visible.filter((t) => t !== card && (t.kind === "card" || t.kind === "cased")
    && Math.abs(size(t.quad) / own - 1) < 0.25 && dist(centroid(t.quad), middle) > 0.68 * own);
}

type Crop = { id: number; image: ImageData; kind: Kind };

/**
 * Undo perspective so every card arrives flat, upright (or upside down) and the same size.
 * A card comes with a margin around it, because a grading label sits outside the card. Neighbouring
 * cards in that margin are painted over, which saves reading their text to find out it is no label.
 */
function rectify(q: Quad, kind: Kind, others: Quad[]): { image: ImageData; look: Omit<Look, "labelInView"> } | null {
  const mx = kind === "case" ? 0 : MARGIN_X, my = kind === "case" ? 0 : MARGIN_Y;
  const cardH = kind === "case" ? CASE_H : CROP_H, w = CROP_W + 2 * mx, h = cardH + 2 * my;
  const corners = [[-mx, -my], [CROP_W + mx, -my], [CROP_W + mx, cardH + my], [-mx, cardH + my]]
    .map(([x, y]) => project(q, x / CROP_W, y / cardH));
  const xs = corners.map((p) => p.x), ys = corners.map((p) => p.y);
  const x0 = Math.max(0, Math.floor(Math.min(...xs))), y0 = Math.max(0, Math.floor(Math.min(...ys)));
  const x1 = Math.min(full.width, Math.ceil(Math.max(...xs))), y1 = Math.min(full.height, Math.ceil(Math.max(...ys)));
  if (x1 - x0 < 60 || y1 - y0 < 60) return null;
  const src = cv.matFromImageData(fullCtx.getImageData(x0, y0, x1 - x0, y1 - y0));
  const from = cv.matFromArray(4, 1, cv.CV_32FC2, q.flatMap((p) => [p.x - x0, p.y - y0]));
  const to = cv.matFromArray(4, 1, cv.CV_32FC2,
    [mx, my, mx + CROP_W, my, mx + CROP_W, my + cardH, mx, my + cardH]);
  const m = cv.getPerspectiveTransform(from, to);
  const out = new cv.Mat(), all = new cv.Mat(), half = new cv.Mat(), lap = new cv.Mat(), mean = new cv.Mat(), std = new cv.Mat();
  const inner = new cv.Rect(mx, my, CROP_W, cardH);
  let gray: any;
  try {
    cv.warpPerspective(src, out, m, new cv.Size(w, h), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
    if (my && others.length) paintOver(out, others.map((o) => o.map((p) => ({ x: p.x - x0, y: p.y - y0 }))), m.data64F, inner);
    cv.cvtColor(out, all, cv.COLOR_RGBA2GRAY);
    gray = all.roi(inner);
    cv.resize(gray, half, new cv.Size(CROP_W / 2, cardH / 2), 0, 0, cv.INTER_AREA);
    cv.Laplacian(half, lap, cv.CV_64F);
    cv.meanStdDev(lap, mean, std);
    return {
      image: new ImageData(new Uint8ClampedArray(out.data), w, h),
      look: { hash: fingerprint(gray, 0), surroundings: fingerprint(all, 4), sharpness: std.data64F[0] ** 2 },
    };
  } finally {
    for (const x of [src, from, to, m, out, all, gray, half, lap, mean, std]) x?.delete();
  }
}

/** Covers other cards in the margin with the margin's average colour. `m` maps their corners into the picture. */
function paintOver(out: any, others: Point[][], m: Float64Array, inner: any) {
  const cards = cv.Mat.zeros(out.rows, out.cols, cv.CV_8UC1), rest = new cv.Mat();
  for (const o of others) {
    const c = centroid(o as Quad), points = o.flatMap((p) => { // a little larger, to cover the edges as well
      const x = c.x + (p.x - c.x) * 1.05, y = c.y + (p.y - c.y) * 1.05, k = m[6] * x + m[7] * y + m[8];
      return [Math.round((m[0] * x + m[1] * y + m[2]) / k), Math.round((m[3] * x + m[4] * y + m[5]) / k)];
    });
    const poly = cv.matFromArray(4, 1, cv.CV_32SC2, points);
    cv.fillConvexPoly(cards, poly, new cv.Scalar(255));
    poly.delete();
  }
  const own = cards.roi(inner);
  own.setTo(new cv.Scalar(0));
  cv.bitwise_not(cards, rest);
  const hole = rest.roi(inner);
  hole.setTo(new cv.Scalar(0));
  out.setTo(cv.mean(out, rest), cards);
  for (const x of [cards, rest, own, hole]) x.delete();
}

/** 256 bits saying where brightness falls from left to right. `least` ignores changes too small to matter. */
function fingerprint(gray: any, least: number): Uint8Array {
  const tiny = new cv.Mat(), hash = new Uint8Array(32);
  cv.resize(gray, tiny, new cv.Size(17, 16), 0, 0, cv.INTER_AREA);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
    if (tiny.data[y * 17 + x] > tiny.data[y * 17 + x + 1] + least) hash[(y * 16 + x) >> 3] |= 1 << (x & 7);
  }
  tiny.delete();
  return hash;
}

async function request(batch: Crop[]) {
  requests++;
  try {
    const form = new FormData();
    await Promise.all(batch.map(async ({ image }) => {
      const c = new OffscreenCanvas(image.width, image.height);
      c.getContext("2d")!.putImageData(image, 0, 0);
      return c.convertToBlob({ type: "image/jpeg", quality: 0.85 });
    })).then((blobs) => blobs.forEach((b, i) => form.append("crops", b, `${i}.jpg`)));
    batch.forEach(({ kind }) => form.append("kinds", kind));
    const res = await fetch("/v1/recognize", { method: "POST", body: form, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { results } = (await res.json()) as { results: (CardResult | null)[] };
    batch.forEach(({ id }, i) => queue.answer(id, results[i], performance.now()));
    setOnline(true);
  } catch {
    batch.forEach(({ id }) => queue.failed(id, performance.now()));
    setOnline(false);
  } finally {
    requests--;
  }
}

function setOnline(v: boolean) {
  if (v !== online) post({ type: "service", online: (online = v) });
}
