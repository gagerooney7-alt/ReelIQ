import cvModule from "@techstark/opencv-js";
import * as ort from "onnxruntime-web/wasm";
import type { CardResult, Kind } from "../types";
import { hint, labelKey, parseLabel, type Label } from "./labels";
import { Catalog, noText, parseText, stripZeros, type CardText, type Entry, type Found } from "./match";
import { Reader, type Net } from "./ocr";

/** Everything the recognizer needs, already downloaded. */
export type Files = { artwork: ArrayBuffer; projection: ArrayBuffer; index: ArrayBuffer; runtime: ArrayBuffer; finder: ArrayBuffer; reader: ArrayBuffer; letters: string[]; cards: Entry[]; date: string };
export type Ask = { id: number; kind: Kind; width: number; height: number; pixels: ArrayBuffer };
export type Answer = { id: number; result: CardResult | null; failed?: boolean };

const CARD_W = 480, CARD_H = 670, MARGIN_X = 53, MARGIN_Y = 308; // keep in step with vision/worker.ts
const CASE_CARD = [0.112, 0.305, 0.888, 0.952], CASE_LABEL = 0.27; // where card and label usually sit in a case
const FLAT = 9; // contrast below which a margin is bare table and not worth reading
const STOCK = 1024, DIMS = 512;

type View = { found: Found; img: any; v: Float32Array; turned: boolean };
type Seen = { card: Entry | null; probability: number; label: Label | null; cased: boolean; turned: boolean; img: any };

/** Identifies card pictures on this device. The same steps as backend/reeliq/recognize.py and graded.py. */
export class Recognizer {
  private constructor(private cv: any, private net: any, private mean: Float32Array, private matrix: Float32Array, private catalog: Catalog, private reader: Reader, private date: string) {}

  /** Called while reading the text of a hard card, to let easier cards go first. */
  set onPause(f: () => Promise<void>) { this.reader.pause = f; }

  static async load(f: Files): Promise<Recognizer> {
    const cv: any = await (cvModule as any);
    if (!cv.Mat) await new Promise<void>((r) => (cv.onRuntimeInitialized = () => r()));
    const half = new Uint16Array(f.projection, STOCK * 4);
    const [finder, reader] = await textModels(cv, f);
    return new Recognizer(cv, cv.readNetFromTFLite1(new Uint8Array(f.artwork)), new Float32Array(f.projection, 0, STOCK), Float32Array.from(half, fromHalf),
      new Catalog(f.cards, new Int8Array(f.index)), new Reader(cv, finder, reader, f.letters), f.date);
  }

  /** Settles easy cards from their artwork at once. Otherwise returns the slower rest of the work, to do when nothing easy is waiting. */
  async look(ask: Ask): Promise<CardResult | null | (() => Promise<CardResult | null>)> {
    const { cv } = this, src = cv.matFromImageData({ data: new Uint8ClampedArray(ask.pixels), width: ask.width, height: ask.height }), img = new cv.Mat();
    cv.cvtColor(src, img, cv.COLOR_RGBA2BGR);
    src.delete();
    const mats: any[] = [img], own = (m: any) => { mats.push(m); return m; }, done = () => mats.splice(0).forEach((m) => m.delete());
    try {
      const { seen, rest } = await (ask.kind === "case" ? this.inCase(img, own) : this.inMargin(img, ask.kind, own));
      if (seen) { const r = await this.result(seen); done(); return r; }
      return async () => { try { return await this.result(await rest!()); } finally { done(); } };
    } catch (e) { done(); throw e; }
  }

  private async inMargin(img: any, kind: Kind, own: (m: any) => any) {
    const view = this.view(own(img.roi(new this.cv.Rect(MARGIN_X, MARGIN_Y, CARD_W, CARD_H))), own);
    let { turned } = view, label: Label | null = null;
    // The label belongs above the card's own top edge. A label on the other side is a neighbour's.
    for (const t of best(view) >= 0.5 ? [turned] : [false, true]) {
      const side = t ? own(this.turn(img)) : img;
      label = await this.label(own(side.roi(new this.cv.Rect(0, 0, img.cols, MARGIN_Y))));
      if (label) { turned = t; break; }
    }
    return this.decide(view, label, (m) => ({ ...m, label, cased: label !== null || kind === "cased", turned, img: view.img }), own);
  }

  /** Only a tall outline was seen: a graded card, or an ordinary card tilted sideways. */
  private async inCase(img: any, own: (m: any) => any) {
    const { cv } = this, flat = own(new cv.Mat());
    cv.resize(img, flat, new cv.Size(CARD_W, CARD_H), 0, 0, cv.INTER_AREA);
    const whole = this.view(flat, own), inside: View[] = [];
    for (const turned of [false, true]) {
      const side = turned ? own(this.turn(img)) : img;
      const label = await this.label(own(side.roi(new cv.Rect(0, 0, img.cols, Math.trunc(CASE_LABEL * img.rows)))));
      const view = this.view(own(this.cardIn(side)), own);
      if (label) return this.decide(view, label, (m) => ({ ...m, label, cased: true, turned, img: view.img }), own);
      inside.push(view);
    }
    const inner = best(inside[1]) > best(inside[0]) ? inside[1] : inside[0];
    if (best(inner) > best(whole)) return this.decide(inner, null, (m) => ({ ...m, label: null, cased: true, turned: inner === inside[1], img: inner.img }), own);
    return this.decide(whole, null, (m) => ({ ...m, label: null, cased: false, turned: false, img: whole.img }), own);
  }

  private decide(view: View, label: Label | null, seen: (m: { card: Entry | null; probability: number }) => Seen, own: (m: any) => any) {
    const wrap = (m: { card: Entry; probability: number } | null) => seen(m ?? { card: null, probability: 0 });
    const quick = this.catalog.best(view.found, noText(), "artwork");
    if (quick) return { seen: wrap(quick) };
    return { rest: async () => {
      const text = await this.text(view, own);
      let found = merge(view.found, this.catalog.byText(text, view.v));
      if (label) {
        const extra = labelText(label);
        if (extra.names.length) {
          text.names.push(...extra.names);
          for (const n of extra.loose) text.loose.add(n);
          found = merge(found, this.catalog.byText(extra, view.v));
        }
      }
      return wrap(this.catalog.best(found, text, "full"));
    } };
  }

  /** Text evidence. If the best orientation reads as nothing, try the other one. */
  private async text(view: View, own: (m: any) => any): Promise<CardText> {
    const upright = best(view) >= 0.5, text = parseText(await this.reader.lines(view.img), upright);
    if (text.names.length >= 2 || text.numbers.length || text.codes.size) return text;
    const other = parseText(await this.reader.lines(own(this.turn(view.img))), upright);
    return other.lines.length > text.lines.length ? other : text;
  }

  /** Artwork candidates, plus the picture and its embedding turned the right way up. */
  private view(img: any, own: (m: any) => any): View {
    const [a, b] = [img, own(this.turn(img))].map((m, i): View => {
      const v = this.embed(m);
      return { found: this.catalog.byArtwork(v), img: m, v, turned: i === 1 };
    });
    return best(b) > best(a) ? b : a;
  }

  private embed(bgr: any): Float32Array {
    const { cv } = this, small = new cv.Mat();
    cv.resize(bgr, small, new cv.Size(224, 224), 0, 0, cv.INTER_AREA);
    const blob = cv.blobFromImage(small, 1 / 255, new cv.Size(224, 224), new cv.Scalar(0, 0, 0, 0), true, false);
    this.net.setInput(blob);
    const out = this.net.forward(), raw = Float32Array.from(out.data32F as Float32Array);
    for (const m of [small, blob, out]) m.delete();
    const size = Math.hypot(...raw) || 1, v = new Float32Array(DIMS);
    for (let i = 0; i < STOCK; i++) {
      const x = raw[i] / size - this.mean[i], row = i * DIMS;
      for (let j = 0; j < DIMS; j++) v[j] += x * this.matrix[row + j];
    }
    const n = Math.hypot(...v) || 1;
    return v.map((x) => x / n);
  }

  private async label(strip: any): Promise<Label | null> {
    const { cv } = this, gray = new cv.Mat(), mean = new cv.Mat(), std = new cv.Mat();
    cv.cvtColor(strip, gray, cv.COLOR_BGR2GRAY);
    cv.meanStdDev(gray, mean, std);
    const contrast = std.data64F[0];
    for (const m of [gray, mean, std]) m.delete();
    if (contrast < FLAT) return null;
    return parseLabel((await this.reader.lines(strip, hint)).map((l) => [l.text, l.height]));
  }

  /** The card inside an upright, flattened case. Falls back to where cards usually sit. */
  private cardIn(img: any): any {
    const { cv } = this, w = img.cols, h = img.rows, blur = new cv.Mat(), edges = new cv.Mat(), kernel = cv.Mat.ones(3, 3, cv.CV_8U), contours = new cv.MatVector(), tree = new cv.Mat();
    cv.GaussianBlur(img, blur, new cv.Size(5, 5), 0);
    cv.Canny(blur, edges, 30, 90);
    cv.dilate(edges, edges, kernel);
    cv.findContours(edges, contours, tree, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    let most = 0.9, box = CASE_CARD.map((f, i) => Math.trunc(f * (i % 2 ? h : w)));
    for (let i = 0; i < contours.size(); i++) {
      const c = contours.get(i), r = cv.boundingRect(c), middle = (r.y + r.height / 2) / h;
      if (r.width / w > 0.66 && r.width / w < 0.9 && r.height / h > 0.55 && r.height / h < 0.74 && middle > 0.52 && middle < 0.74) {
        const hull = new cv.Mat();
        cv.convexHull(c, hull);
        const filled = cv.contourArea(hull) / (r.width * r.height);
        hull.delete();
        if (filled > most) { most = filled; box = [r.x, r.y, r.x + r.width, r.y + r.height]; }
      }
      c.delete();
    }
    const part = img.roi(new cv.Rect(box[0], box[1], box[2] - box[0], box[3] - box[1])), out = new cv.Mat();
    cv.resize(part, out, new cv.Size(CARD_W, CARD_H), 0, 0, cv.INTER_AREA);
    for (const m of [blur, edges, kernel, contours, tree, part]) m.delete();
    return out;
  }

  private turn(m: any): any {
    const out = new this.cv.Mat();
    this.cv.rotate(m, out, this.cv.ROTATE_180);
    return out;
  }

  private async result(s: Seen): Promise<CardResult | null> {
    const grade = labelKey(s.label), { card } = s;
    if (!card && !s.cased) return null;
    // Never price a graded card without its grade: the ungraded price could be far off. No published prices by grade are free to bundle.
    const value = s.cased ? null : card!.price;
    return {
      card: card && { id: card.id, name: card.name, game: "pokemon", set: card.set, number: card.number, image: await this.picture(s.img) },
      graded: s.cased ? { grade, company: s.label?.company || null, sure: !!grade && s.label!.sure, cert: grade ? s.label!.cert : null } : null,
      turned: s.turned, confidence: s.probability,
      price: { value, basis: value === null ? "none" : "market_reference", comps: 0, low: null, high: null, as_of: this.date },
      sell_7d: { probability: null, low: null, high: null, kind: "model_prediction", listings: 0, sales: 0, reason: value === null ? "no_price" : "no_validated_model" },
    };
  }

  /** The user's own card, small enough to keep in My cards. */
  private async picture(bgr: any): Promise<string | null> {
    const { cv } = this, small = new cv.Mat();
    cv.resize(bgr, small, new cv.Size(168, 234), 0, 0, cv.INTER_AREA);
    cv.cvtColor(small, small, cv.COLOR_BGR2RGBA);
    const canvas = new OffscreenCanvas(small.cols, small.rows);
    canvas.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(small.data), small.cols, small.rows), 0, 0);
    small.delete();
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 })).arrayBuffer());
    return `data:image/jpeg;base64,${btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))}`;
  }
}

const best = (v: View) => Math.max(0, ...[...v.found.values()].map((x) => x ?? 0));
const merge = (a: Found, b: Found): Found => new Map([...a, ...b]);

/** The label also names the card, which helps when glare hides the card itself. */
function labelText(label: Label): CardText {
  const out = noText();
  for (const line of label.description) {
    const words = line.split(/\s+/).filter((w) => !/^\d{4}$/.test(w));
    out.names.push(words.filter((w) => !w.startsWith("#")).join(" "));
    for (const w of words) if (w.startsWith("#") && w.length > 1) out.loose.add(stripZeros(w.slice(1)));
  }
  out.names = out.names.filter((n) => n.length >= 3);
  return out;
}

function fromHalf(h: number): number {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, f = h & 1023;
  return e === 0 ? s * f * 2 ** -24 : s * (1 + f / 1024) * 2 ** (e - 15);
}

/** The two models that find and read text. If the fast runner cannot start on this device, OpenCV runs them more slowly. */
async function textModels(cv: any, f: Files): Promise<[Net, Net]> {
  try {
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmBinary = f.runtime;
    ort.env.logLevel = "error";
    const open = async (model: ArrayBuffer): Promise<Net> => {
      const session = await ort.InferenceSession.create(new Uint8Array(model));
      return async (bgr) => {
        const n = bgr.rows * bgr.cols, x = new Float32Array(3 * n), px = bgr.data as Uint8Array;
        for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) x[c * n + i] = px[3 * i + c] / 127.5 - 1;
        const out = (await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", x, [1, 3, bgr.rows, bgr.cols]) }))[session.outputNames[0]];
        return { data: out.data as Float32Array, dims: out.dims };
      };
    };
    return [await open(f.finder), await open(f.reader)];
  } catch (e) {
    console.warn("Reading text the slower way:", e);
    const open = (model: ArrayBuffer, classes: number): Net => {
      const net = cv.readNetFromONNX1(new Uint8Array(model));
      return async (bgr) => {
        const blob = cv.blobFromImage(bgr, 1 / 127.5, new cv.Size(bgr.cols, bgr.rows), new cv.Scalar(127.5, 127.5, 127.5, 0), false, false);
        net.setInput(blob);
        const out = net.forward(), data = Float32Array.from(out.data32F as Float32Array);
        blob.delete();
        out.delete();
        return { data, dims: [1, data.length / classes, classes] };
      };
    };
    return [open(f.finder, 1), open(f.reader, f.letters.length + 2)];
  }
}

/** Answers one picture at a time: everything easy first, then the cards whose text has to be read. */
export async function serve(files: Files, port: MessagePort): Promise<void> {
  const quick: Ask[] = [], slow: { id: number; work: () => Promise<CardResult | null> }[] = [];
  let wake = () => {};
  port.onmessage = ({ data }: MessageEvent<Ask>) => { quick.push(data); wake(); };
  const recognizer = await Recognizer.load(files);
  const reply = (a: Answer) => port.postMessage(a);
  const finish = async (id: number, work: () => ReturnType<Recognizer["look"]>) => {
    try {
      const r = await work();
      if (typeof r === "function") slow.push({ id, work: r }); else reply({ id, result: r });
    } catch (e) {
      console.error(typeof e === "number" ? "OpenCV error" : e);
      reply({ id, result: null, failed: true });
    }
  };
  const easy = async () => {
    await new Promise((r) => setTimeout(r)); // let newly arrived pictures in
    for (let ask = quick.shift(); ask; ask = quick.shift()) {
      const a = ask;
      await finish(a.id, () => recognizer.look(a));
    }
  };
  recognizer.onPause = easy;
  for (;;) {
    await easy();
    const next = slow.shift();
    if (next) await finish(next.id, next.work); else if (!quick.length) await new Promise<void>((r) => { wake = r; });
  }
}
