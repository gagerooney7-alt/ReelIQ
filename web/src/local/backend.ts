/** Runs the whole app on this device: no server, no account, and no picture ever leaves the phone. */
import { ApiError, type Ebay, type api as server, type Option, type Plan } from "../app/api";
import type { Graded, Market } from "../types";
import type { Progress } from "../app/backend";
import type { Entry } from "./match";
import type { Files } from "./recognizer";
import workerUrl from "./worker.ts?worker&url";

export type { Progress };
export const about = {
  chance: "That needs real sales data, which this version does not have.",
  start: "The first start downloads about 50 MB, so use Wi-Fi if you can.",
  offline: "The card library did not load. Check your connection, then reload the page.",
  games: "This version knows Pokémon cards only.",
  blocked: "If you just allowed the camera, tap Start scanning again. In the Claude app the camera is not available: open this page in Safari or Chrome, or scan a photo.",
};

type Manifest = Record<string, { size: number; hash: string }>;
type Catalog = { as_of: string; sets: [string, string | null, string | null][]; cards: [number, string, number, string | null, number | null][] };

let library: Promise<{ files: Files; worker: Blob }> | null = null;
let entries = new Map<number, Entry>(), date = "";
let watching: (p: Progress) => void = () => {};

/** Keeps downloads between visits where the browser allows it. */
async function get(name: string, { size, hash }: Manifest[string], url: string, tick: (bytes: number) => void): Promise<ArrayBuffer> {
  const key = `${new URL(url, document.baseURI)}?${hash}`;
  const kept = await caches.open("library").then((c) => c.match(key)).catch(() => undefined);
  if (kept) {
    const data = await kept.arrayBuffer();
    tick(size);
    return data;
  }
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`${name}: HTTP ${res.status}`);
  const parts: Uint8Array[] = [];
  for (const reader = res.body.getReader();;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    tick(value.length);
  }
  const whole = new Blob(parts as BlobPart[]), data = name.endsWith(".txt") ? decode(await whole.text()) : await whole.arrayBuffer();
  void caches.open("library").then((c) => c.put(key, new Response(data.slice(0)))).catch(() => {});
  return data;
}

/** Models and the artwork index travel as base64 text; see backend/reeliq/ondevice.py. */
function decode(text: string): ArrayBuffer {
  const out = new Uint8Array(Math.floor((text.length * 3) / 4) - (text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0)), step = 1 << 16;
  for (let i = 0, o = 0; i < text.length; i += step) {
    const part = atob(text.slice(i, i + step));
    for (let j = 0; j < part.length; j++) out[o++] = part.charCodeAt(j);
  }
  return out.buffer;
}

async function download() {
  const manifest: Manifest = await (await fetch("data/manifest.json", { cache: "no-cache" })).json();
  const total = Object.values(manifest).reduce((s, f) => s + f.size, 0);
  let loaded = 0;
  const tick = (n: number) => watching({ loaded: (loaded += n), total });
  const file = (name: string, url = `data/${name}`) => get(name, manifest[name], url, tick);
  const json = async (name: string) => JSON.parse(new TextDecoder().decode(await file(name)));
  const [cards, letters, index, projection, artwork, finder, reader, runtime, script] = await Promise.all([
    json("cards.json") as Promise<Catalog>, json("letters.json") as Promise<string[]>, file("index.txt"), file("projection.txt"),
    file("artwork.txt"), file("finder.txt"), file("reader.txt"), file("runtime.wasm"), file("worker", workerUrl)]);
  const list = cards.cards.map(([id, name, s, number, price]): Entry => ({ id, name, set: cards.sets[s][0], code: cards.sets[s][1], total: cards.sets[s][2], number, price }));
  entries = new Map(list.map((e) => [e.id, e]));
  date = cards.as_of;
  return { files: { artwork, projection, index, runtime, finder, reader, letters, cards: list, date }, worker: new Blob([script], { type: "text/javascript" }) };
}

const ready = () => (library ??= download().catch((e) => { library = null; throw e; }));

export async function boot(progress: (p: Progress) => void): Promise<Worker> {
  watching = progress;
  const { files, worker } = await ready(), url = URL.createObjectURL(worker);
  const scan = new Worker(url, { type: "module" }), recognize = new Worker(url, { type: "module" });
  const { port1, port2 } = new MessageChannel();
  scan.postMessage({ job: "scan", port: port1 }, [port1]);
  // Hand the files over rather than copying them: phones allow a page little memory.
  recognize.postMessage({ job: "recognize", port: port2, files }, [port2, ...Object.values(files).filter((f) => f instanceof ArrayBuffer)]);
  recognize.onmessage = ({ data }) => scan.dispatchEvent(new MessageEvent("message", { data: { type: "service", online: !data.failed } }));
  return scan;
}

const NONE: Market["sell_7d"] = { probability: null, low: null, high: null, kind: "model_prediction", listings: 0, sales: 0, reason: "no_validated_model" };

async function entry(id: number): Promise<Entry> {
  await ready().catch(() => { throw new ApiError(about.offline); });
  const e = entries.get(id);
  if (!e) throw new ApiError("This card is not in the library.");
  return e;
}

/** The same words as backend/reeliq/selling/plan.py. */
function words(c: Entry, grade: string): Pick<Plan, "title" | "description"> {
  let title = [c.name, c.number && c.total ? `${c.number}/${c.total}` : c.number, grade].filter(Boolean).join(" ");
  for (const extra of [c.set, "Pokemon"]) if (extra && !title.toLowerCase().includes(extra.toLowerCase()) && title.length + extra.length + 1 <= 80) title += ` ${extra}`;
  const about = [c.name, c.set, c.number && `number ${c.number}`].filter(Boolean).join(", ");
  return { title: title.slice(0, 80).trim(), description: `${about}. ${grade ? `Professionally graded ${grade}.` : "Ungraded."} You will receive the exact card in the photos.` };
}

const unavailable = async (): Promise<never> => { throw new ApiError("Posting to eBay needs the online version of this app."); };

export const api: typeof server = {
  async market(id, graded) {
    const value = graded ? null : (await entry(id)).price;
    return { price: { value, basis: value === null ? "none" : "market_reference", comps: 0, low: null, high: null, as_of: date }, sell_7d: NONE };
  },
  async plan(id, graded: Graded | null) {
    const c = await entry(id), price = graded ? null : c.price;
    const options: Option[] = price === null ? [] : [{ key: "fair", price, sell_7d: null }];
    return { ...words(c, graded?.grade ?? ""), basis: price === null ? "none" : "market_reference", comps: 0, as_of: date, options };
  },
  ebay: async (): Promise<Ebay> => ({ available: false, user: null, listings: [], problem: null }),
  unlink: unavailable, post: unavailable, reprice: unavailable, end: unavailable,
};

