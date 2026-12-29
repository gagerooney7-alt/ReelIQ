/**
 * Decides which card a view shows, from its artwork and its printed text. The same method and weights
 * as backend/reeliq/recognize.py, over a catalog that fits in the phone's memory.
 */
import fitted from "../../../backend/reeliq/weights.json";

export const ACCEPT = 0.9;
const CANDIDATES = 40;
const DIMS = 512;
const NAMES = ["visual", "lead", "no_visual", "name", "name_exact", "number_exact", "number_loose", "number_conflict", "name_and_number"] as const;

export type Line = { text: string; y: number; height: number }; // centre and height, as fractions of the picture
export type CardText = { lines: Line[]; numbers: [string, string][]; names: string[]; codes: Set<string>; tokens: Set<string>; loose: Set<string> };
export type Entry = { id: number; name: string; set: string; code: string | null; number: string | null; total: string | null; price: number | null };
export type Found = Map<number, number | null>; // catalog position -> artwork similarity

export const noText = (): CardText => ({ lines: [], numbers: [], names: [], codes: new Set(), tokens: new Set(), loose: new Set() });
export const stripZeros = (n: string) => n.replace(/^([A-Za-z]*)0+(?=\d)/, "$1");
const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Set codes and bare numbers count only at the bottom edge, or at both if the crop may be upside down. */
export function parseText(lines: Line[], upright = true): CardText {
  const out = noText();
  out.lines = lines;
  for (const { text, y } of lines) {
    for (const m of text.matchAll(/([A-Z]{0,4}\d{1,3}[a-z]?)\s*[/|]\s*([A-Z]{0,4}\d{2,3})/g)) out.numbers.push([stripZeros(m[1]), stripZeros(m[2])]);
    for (const m of text.matchAll(/\b([A-Z0-9]{2,5}-[A-Z]{0,2}\d{2,3})\b/g)) out.codes.add(m[1]);
    if (y > 0.85 || (!upright && y < 0.15)) {
      for (const m of text.matchAll(/\b([A-Z0-9]{3,4})(?:\W*EN)?\b/g)) out.tokens.add(m[1]);
      for (const m of text.matchAll(/(?<![\d/])(\d{1,4})(?![\d/])/g)) out.loose.add(stripZeros(m[1]));
    }
  }
  for (const { text } of [...lines].sort((a, b) => b.height - a.height).slice(0, 6)) {
    const name = text.replace(/\b(HP\s*\d+|\d+\s*HP|BASIC|STAGE\s*\d)\b|[LlwW][Vv]?\.\s*\d+$/gi, "").replace(/^[ .:-]+|[ .:-]+$/g, "");
    if (name.replace(/[^A-Za-z]/g, "").length >= 3) out.names.push(name);
  }
  return out;
}

/** Share of two strings that lies in common runs of letters (Ratcliff/Obershelp, as in Python's difflib). */
export function ratio(a: string, b: string): number {
  if (!a.length && !b.length) return 1;
  let same = 0;
  const todo = [[0, a.length, 0, b.length]];
  while (todo.length) {
    const [a0, a1, b0, b1] = todo.pop()!;
    let best = 0, ai = 0, bi = 0, before = new Uint16Array(b.length + 1);
    for (let i = a0; i < a1; i++) {
      const now = new Uint16Array(b.length + 1);
      for (let j = b0; j < b1; j++) {
        if (a[i] !== b[j]) continue;
        const k = now[j + 1] = (j > b0 ? before[j] : 0) + 1;
        if (k > best) { best = k; ai = i - k + 1; bi = j - k + 1; }
      }
      before = now;
    }
    if (!best) continue;
    same += best;
    todo.push([a0, ai, b0, bi], [ai + best, a1, bi + best, b1]);
  }
  return (2 * same) / (a.length + b.length);
}

function trigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const p = `  ${w} `;
    for (let i = 0; i + 3 <= p.length; i++) out.add(p.slice(i, i + 3));
  }
  return out;
}

export class Catalog {
  private norms: Float32Array;
  private byNumber = new Map<string, number[]>();
  private names: { cards: number[]; size: number }[] = [];
  private grams = new Map<string, number[]>();
  private positions = new Map<number, number>();

  /** `index` holds the artwork of the first cards, 512 signed bytes each; the rest can be found by text only. */
  constructor(readonly cards: Entry[], private index: Int8Array) {
    const rows = index.length / DIMS;
    this.norms = new Float32Array(rows);
    for (let r = 0; r < rows; r++) {
      let n = 0;
      for (let i = r * DIMS; i < (r + 1) * DIMS; i++) n += index[i] * index[i];
      this.norms[r] = Math.sqrt(n) || 1;
    }
    const seen = new Map<string, number>();
    cards.forEach((c, i) => {
      this.positions.set(c.id, i);
      if (c.number) (this.byNumber.get(c.number) ?? this.byNumber.set(c.number, []).get(c.number)!).push(i);
      const key = c.name.toLowerCase();
      let n = seen.get(key);
      if (n === undefined) {
        const g = trigrams(key);
        seen.set(key, (n = this.names.push({ cards: [], size: g.size }) - 1));
        for (const t of g) (this.grams.get(t) ?? this.grams.set(t, []).get(t)!).push(n);
      }
      this.names[n].cards.push(i);
    });
  }

  find(id: number): Entry | undefined { return this.cards[this.positions.get(id) ?? -1]; }

  private similarity(row: number, q: Int32Array, norm: number): number {
    const v = this.index;
    let s = 0;
    for (let i = 0, o = row * DIMS; i < DIMS; i++, o++) s = (s + Math.imul(v[o], q[i])) | 0;
    return s / (this.norms[row] * norm);
  }

  private whole(v: Float32Array): [Int32Array, number] { // whole numbers add up faster, and 4096 steps lose nothing
    const q = Int32Array.from(v, (x) => Math.round(x * 4096));
    return [q, Math.hypot(...q)];
  }

  byArtwork(v: Float32Array): Found {
    const [q, norm] = this.whole(v), n = this.norms.length, all = new Float32Array(n);
    for (let r = 0; r < n; r++) all[r] = this.similarity(r, q, norm);
    const cut = Float32Array.from(all).sort()[Math.max(0, n - CANDIDATES)], top: [number, number][] = [];
    for (let r = 0; r < n; r++) if (all[r] >= cut) top.push([r, all[r]]);
    return new Map(top.sort((a, b) => b[1] - a[1]).slice(0, CANDIDATES));
  }

  /** Cards matching the printed text, with their artwork similarity where known. */
  byText(text: CardText, v: Float32Array): Found {
    const ids = new Set<number>(), numbers = new Set([...text.numbers.map(([n]) => n), ...text.loose]);
    for (const [number, total] of text.numbers) for (const i of (this.byNumber.get(number) ?? []).filter((i) => this.cards[i].total === total).slice(0, CANDIDATES)) ids.add(i);
    for (const code of text.codes) for (const i of (this.byNumber.get(code) ?? []).slice(0, CANDIDATES)) ids.add(i);
    for (const name of text.names.slice(0, 3)) {
      const grams = trigrams(name), shared = new Map<number, number>();
      for (const g of grams) for (const n of this.grams.get(g) ?? []) shared.set(n, (shared.get(n) ?? 0) + 1);
      const hits: [number, boolean, number][] = [];
      for (const [n, k] of shared) {
        const alike = k / (grams.size + this.names[n].size - k);
        if (alike >= 0.3) for (const i of this.names[n].cards) hits.push([i, numbers.has(this.cards[i].number ?? ""), alike]);
      }
      hits.sort((a, b) => Number(b[1]) - Number(a[1]) || b[2] - a[2]);
      for (const [i] of hits.slice(0, CANDIDATES)) ids.add(i);
    }
    const [q, norm] = this.whole(v);
    return new Map([...ids].map((i) => [i, i < this.norms.length ? this.similarity(i, q, norm) : null]));
  }

  private features(i: number, visual: number | null, t: CardText): number[] {
    const c = this.cards[i], target = plain(c.name), number = c.number ?? "";
    const name = target ? Math.max(0, ...t.names.map((n) => ratio(plain(n), target))) : 0;
    let exact = t.codes.has(number) || t.numbers.some(([a, b]) => a === number && b === c.total);
    const alone = t.loose.has(number) || t.numbers.some(([a]) => a === number);
    if (alone && c.total === null && c.code && t.tokens.has(c.code)) exact = true;
    const conflict = !exact && (t.codes.size > 0 || t.numbers.length > 0);
    return [visual === null ? 0 : (visual - 0.3) * 10, 0, +(visual === null), name, +(name > 0.95), +exact, +(alone && !exact), +conflict, +(exact && name > 0.8)];
  }

  /** The likeliest card and how sure that is; the remaining probability belongs to "none of these". */
  best(found: Found, text: CardText, stage: "artwork" | "full"): { card: Entry; probability: number } | null {
    if (!found.size) return null;
    const { weights, none } = fitted[stage], w = NAMES.map((n) => weights[n]), ids = [...found.keys()];
    const x = ids.map((i) => this.features(i, found.get(i)!, text));
    const seen = x.filter((r) => !r[2]).sort((a, b) => b[0] - a[0]);
    if (seen.length) seen[0][1] = Math.min(seen[0][0] - (seen[1]?.[0] ?? 0), 2.5);
    const u = x.map((r) => r.reduce((s, v, k) => s + v * w[k], 0)), top = Math.max(...u, none);
    const sum = u.reduce((s, v) => s + Math.exp(v - top), Math.exp(none - top));
    const i = u.indexOf(Math.max(...u)), probability = Math.exp(u[i] - top) / sum;
    return probability >= ACCEPT ? { card: this.cards[ids[i]], probability } : null;
  }
}
