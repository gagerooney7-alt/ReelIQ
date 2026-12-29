/// <reference lib="webworker" />
import cvModule from "@techstark/opencv-js";
import type { CardResult, FromWorker, ToWorker } from "../types";
import { detectCards } from "./detect";
import type { Quad } from "./geometry";
import { RecognitionQueue, type Look } from "./queue";
import { Tracker, type Track } from "./track";

const DETECT_SIDE = 480;
const CROP_W = 480, CROP_H = 670;
const MAX_REQUESTS = 2, CROPS_PER_REQUEST = 4;
const EDGE = 3; // px at detection size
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

async function init() {
  cv = await (cvModule as any);
  if (!cv.Mat) await new Promise<void>((r) => (cv.onRuntimeInitialized = () => r()));
  post({ type: "ready" });
}

self.onmessage = ({ data }: MessageEvent<ToWorker>) => {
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
  smallCtx.drawImage(bitmap, 0, 0, w, h);
  if (isRepeat() && tracks.length) tracks = tracker.hold(time);
  else tracks = tracker.update(detectCards(cv, smallCtx.getImageData(0, 0, w, h)), time);

  sendForRecognition(bitmap, 1 / scale);
  bitmap.close();
  post({
    type: "tracks", width, height, time, ms: performance.now() - started,
    tracks: tracks.map((t) => ({
      id: t.id, quad: t.quad.map((p) => ({ x: p.x / scale, y: p.y / scale })) as Quad,
      velocity: { x: t.velocity.x / scale, y: t.velocity.y / scale }, result: queue.result(t.id),
    })),
  });
};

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

function sendForRecognition(bitmap: ImageBitmap, up: number) {
  if (requests >= MAX_REQUESTS) return;
  const now = performance.now();
  const visible = tracks.filter((t) => t.lastSeen >= tracks.reduce((m, x) => Math.max(m, x.lastSeen), 0));
  // A card cut off by the edge of the frame cannot be read; wait until all of it is in view.
  const whole = visible.filter((t) => t.quad.every(
    (p) => p.x > EDGE && p.y > EDGE && p.x < small.width - EDGE && p.y < small.height - EDGE));
  const due = queue.due(whole.map((t) => t.id), now, CROPS_PER_REQUEST);
  if (!due.length) return;
  full.width = bitmap.width;
  full.height = bitmap.height;
  fullCtx.drawImage(bitmap, 0, 0);
  const batch: { id: number; image: ImageData }[] = [];
  for (const id of due) {
    const track = visible.find((t) => t.id === id)!;
    const crop = rectify(track.quad.map((p) => ({ x: p.x * up, y: p.y * up })) as Quad);
    if (crop && crop.look.sharpness >= MIN_SHARPNESS && queue.offer(id, crop.look, now)) {
      batch.push({ id, image: crop.image });
    }
  }
  if (batch.length) void request(batch);
}

/** Undo perspective so every card arrives flat, upright (or upside down) and the same size. */
function rectify(q: Quad): { image: ImageData; look: Look } | null {
  const xs = q.map((p) => p.x), ys = q.map((p) => p.y);
  const x0 = Math.max(0, Math.floor(Math.min(...xs))), y0 = Math.max(0, Math.floor(Math.min(...ys)));
  const x1 = Math.min(full.width, Math.ceil(Math.max(...xs))), y1 = Math.min(full.height, Math.ceil(Math.max(...ys)));
  if (x1 - x0 < 60 || y1 - y0 < 60) return null;
  const src = cv.matFromImageData(fullCtx.getImageData(x0, y0, x1 - x0, y1 - y0));
  const from = cv.matFromArray(4, 1, cv.CV_32FC2, q.flatMap((p) => [p.x - x0, p.y - y0]));
  const to = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, CROP_W, 0, CROP_W, CROP_H, 0, CROP_H]);
  const m = cv.getPerspectiveTransform(from, to);
  const out = new cv.Mat(), gray = new cv.Mat(), half = new cv.Mat(), lap = new cv.Mat(), mean = new cv.Mat(), std = new cv.Mat(), tiny = new cv.Mat();
  try {
    cv.warpPerspective(src, out, m, new cv.Size(CROP_W, CROP_H), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
    cv.cvtColor(out, gray, cv.COLOR_RGBA2GRAY);
    cv.resize(gray, half, new cv.Size(CROP_W / 2, CROP_H / 2), 0, 0, cv.INTER_AREA);
    cv.Laplacian(half, lap, cv.CV_64F);
    cv.meanStdDev(lap, mean, std);
    cv.resize(gray, tiny, new cv.Size(17, 16), 0, 0, cv.INTER_AREA);
    const hash = new Uint8Array(32);
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
      if (tiny.data[y * 17 + x] > tiny.data[y * 17 + x + 1]) hash[(y * 16 + x) >> 3] |= 1 << (x & 7);
    }
    return {
      image: new ImageData(new Uint8ClampedArray(out.data), CROP_W, CROP_H),
      look: { hash, sharpness: std.data64F[0] ** 2 },
    };
  } finally {
    for (const x of [src, from, to, m, out, gray, half, lap, mean, std, tiny]) x.delete();
  }
}

async function request(batch: { id: number; image: ImageData }[]) {
  requests++;
  try {
    const form = new FormData();
    await Promise.all(batch.map(async ({ image }) => {
      const c = new OffscreenCanvas(CROP_W, CROP_H);
      c.getContext("2d")!.putImageData(image, 0, 0);
      return c.convertToBlob({ type: "image/jpeg", quality: 0.85 });
    })).then((blobs) => blobs.forEach((b, i) => form.append("crops", b, `${i}.jpg`)));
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

void init();
