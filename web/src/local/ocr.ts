import type { Line } from "./match";

/** Runs a model on a BGR picture whose values are scaled to -1..1. */
export type Net = (bgr: any) => Promise<{ data: Float32Array; dims: readonly number[] }>;

const EDGE_LINES = 0.18; // names and collector numbers sit in the top and bottom of a card
const TALLEST = 8; // and the name may be the tallest print elsewhere

const NARROWEST = 160; // the model was made for 320 and up, but reads short lines as well in half the time
const SHORT = 10, FIRST = 6; // a grading label names the service and grade in short lines, among its largest

type Box = { quad: number[][]; y: number; height: number; ratio: number; text?: [string, number] };

/** Finds and reads lines of text, with the same models and steps as RapidOCR on the server. */
export class Reader {
  /** Awaited between lines when reading a card, so that quicker work can go first. */
  pause: () => Promise<void> = async () => {};

  constructor(private cv: any, private detect: Net, private recognize: Net, private letters: string[]) {}

  /**
   * For a card, skips the rules text in the middle, which says little and takes longest. With `hint`, reads
   * the large short lines first and goes on only if one of them is a hint of what is being looked for.
   */
  async lines(bgr: any, hint: ((text: string) => boolean) | null = null): Promise<Line[]> {
    const H = bgr.rows;
    let boxes = this.sorted(await this.boxes(bgr));
    if (hint) {
      const first = new Set(boxes.filter((b) => b.ratio <= SHORT).sort((a, b) => b.height - a.height).slice(0, FIRST));
      for (const b of first) b.text = await this.read(bgr, b.quad);
      if (![...first].some((b) => hint(b.text![0]))) return [];
    } else {
      const tall = new Set([...boxes].sort((a, b) => b.height - a.height).slice(0, TALLEST));
      boxes = boxes.filter((b) => b.y < EDGE_LINES * H || b.y > (1 - EDGE_LINES) * H || tall.has(b));
    }
    const out: Line[] = [];
    for (const b of boxes) {
      if (!hint) await this.pause();
      const [text, confidence] = b.text ?? await this.read(bgr, b.quad);
      if (confidence >= 0.5) out.push({ text: text.trim(), y: b.y / H, height: b.height / H });
    }
    return out;
  }

  private async boxes(bgr: any): Promise<Box[]> {
    const { cv } = this, W = bgr.cols, H = bgr.rows;
    const w = Math.max(32, Math.round(W / 32) * 32), h = Math.max(32, Math.round(H / 32) * 32);
    const sized = new cv.Mat();
    cv.resize(bgr, sized, new cv.Size(w, h));
    const { data } = await this.detect(sized);
    sized.delete();
    const map = cv.matFromArray(h, w, cv.CV_32FC1, data), mask = new cv.Mat(h, w, cv.CV_8UC1);
    const kernel = cv.Mat.ones(2, 2, cv.CV_8U), contours = new cv.MatVector(), tree = new cv.Mat(), out: Box[] = [];
    for (let i = 0; i < data.length; i++) mask.data[i] = data[i] > 0.3 ? 255 : 0;
    try {
      cv.dilate(mask, mask, kernel);
      cv.findContours(mask, contours, tree, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
      for (let i = 0; i < Math.min(contours.size(), 1000); i++) {
        const c = contours.get(i), r = cv.minAreaRect(c);
        c.delete();
        const { width: rw, height: rh } = r.size;
        if (Math.min(rw, rh) < 3 || this.score(map, corners(r, 0)) < 0.5) continue;
        const grow = (rw * rh * 1.6) / (2 * (rw + rh)); // the model marks the core of each line; grow it back
        if (Math.min(rw, rh) + 2 * grow < 5) continue;
        const quad = corners(r, grow).map(([x, y]) => [clamp(Math.round((x / w) * W), W), clamp(Math.round((y / h) * H), H)]);
        if (Math.hypot(quad[1][0] - quad[0][0], quad[1][1] - quad[0][1]) <= 3 || Math.hypot(quad[3][0] - quad[0][0], quad[3][1] - quad[0][1]) <= 3) continue;
        const ys = quad.map((p) => p[1]);
        out.push({ quad, y: (ys[0] + ys[1] + ys[2] + ys[3]) / 4, height: Math.max(...ys) - Math.min(...ys), ratio: Math.max(rw, rh) / Math.min(rw, rh) });
      }
    } finally {
      for (const m of [map, mask, kernel, contours, tree]) m.delete();
    }
    return out;
  }

  /** How sure the model is, averaged over the box. */
  private score(map: any, quad: number[][]): number {
    const { cv } = this, xs = quad.map((p) => p[0]), ys = quad.map((p) => p[1]);
    const x0 = clamp(Math.floor(Math.min(...xs)), map.cols - 1), x1 = clamp(Math.ceil(Math.max(...xs)), map.cols - 1);
    const y0 = clamp(Math.floor(Math.min(...ys)), map.rows - 1), y1 = clamp(Math.ceil(Math.max(...ys)), map.rows - 1);
    const mask = cv.Mat.zeros(y1 - y0 + 1, x1 - x0 + 1, cv.CV_8UC1);
    const poly = cv.matFromArray(4, 1, cv.CV_32SC2, quad.flatMap(([x, y]) => [Math.trunc(x - x0), Math.trunc(y - y0)]));
    const part = map.roi(new cv.Rect(x0, y0, x1 - x0 + 1, y1 - y0 + 1));
    cv.fillConvexPoly(mask, poly, new cv.Scalar(1));
    const mean = cv.mean(part, mask)[0];
    for (const m of [mask, poly, part]) m.delete();
    return mean;
  }

  /** Top to bottom, and left to right within a line. */
  private sorted(boxes: Box[]): Box[] {
    const b = [...boxes].sort((p, q) => p.quad[0][1] - q.quad[0][1] || p.quad[0][0] - q.quad[0][0]);
    for (let i = 0; i < b.length - 1; i++) {
      for (let j = i; j >= 0 && Math.abs(b[j + 1].quad[0][1] - b[j].quad[0][1]) < 10 && b[j + 1].quad[0][0] < b[j].quad[0][0]; j--) [b[j], b[j + 1]] = [b[j + 1], b[j]];
    }
    return b;
  }

  private async read(bgr: any, q: number[][]): Promise<[string, number]> {
    const { cv } = this, d = (a: number, b: number) => Math.hypot(q[a][0] - q[b][0], q[a][1] - q[b][1]);
    const w = Math.max(1, Math.trunc(Math.max(d(0, 1), d(2, 3)))), h = Math.max(1, Math.trunc(Math.max(d(0, 3), d(1, 2))));
    const from = cv.matFromArray(4, 1, cv.CV_32FC2, q.flat()), to = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, w, 0, w, h, 0, h]);
    const m = cv.getPerspectiveTransform(from, to), line = new cv.Mat(), sized = new cv.Mat();
    cv.warpPerspective(bgr, line, m, new cv.Size(w, h), cv.INTER_CUBIC, cv.BORDER_REPLICATE);
    if (h / w >= 1.5) cv.rotate(line, line, cv.ROTATE_90_COUNTERCLOCKWISE);
    const wide = Math.max(8, Math.ceil((48 * line.cols) / line.rows)), full = Math.max(NARROWEST, wide);
    cv.resize(line, sized, new cv.Size(wide, 48));
    cv.copyMakeBorder(sized, sized, 0, 0, 0, full - wide, cv.BORDER_CONSTANT, new cv.Scalar(127.5, 127.5, 127.5));
    try {
      const { data, dims } = await this.recognize(sized);
      return this.decode(data, dims[dims.length - 1]);
    } finally {
      for (const x of [from, to, m, line, sized]) x.delete();
    }
  }

  private decode(data: Float32Array, classes: number): [string, number] {
    let text = "", sum = 0, n = 0, last = 0;
    for (let o = 0; o < data.length; o += classes) {
      let best = 0;
      for (let i = 1; i < classes; i++) if (data[o + i] > data[o + best]) best = i;
      if (best && best !== last) { text += this.letters[best - 1] ?? " "; sum += data[o + best]; n++; }
      last = best;
    }
    return [text, n ? sum / n : 0];
  }
}

const clamp = (v: number, most: number) => Math.max(0, Math.min(most, v));

/** Corners of a rotated box, grown on every side: top left, top right, bottom right, bottom left. */
function corners(r: { center: { x: number; y: number }; size: { width: number; height: number }; angle: number }, grow: number): number[][] {
  const t = (r.angle * Math.PI) / 180, c = Math.cos(t), s = Math.sin(t), u = r.size.width / 2 + grow, v = r.size.height / 2 + grow;
  const p = [[-u, -v], [u, -v], [u, v], [-u, v]].map(([x, y]) => [r.center.x + x * c - y * s, r.center.y + x * s + y * c]).sort((a, b) => a[0] - b[0]);
  const [tl, bl] = p[1][1] > p[0][1] ? [p[0], p[1]] : [p[1], p[0]], [tr, br] = p[3][1] > p[2][1] ? [p[2], p[3]] : [p[3], p[2]];
  return [tl, tr, br, bl];
}
