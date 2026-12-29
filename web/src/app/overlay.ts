import type { LiveTrack } from "../types";
import { caseAround, type Point, type Quad } from "../vision/geometry";
import { money, percent, tier, type Tier } from "./format";

export const COLORS: Record<Tier, string> = {
  high: "#3ddc84", medium: "#ffc933", low: "#ff5a52", none: "#dfe3ea",
};
const FONT = "-apple-system, 'SF Pro Display', Inter, system-ui, sans-serif";

/** `offset` is the leftover error from the last update; it fades out so corrections never look like jumps. */
type Shown = { quad: Quad; offset: Quad; opacity: number; track: LiveTrack; saved: boolean };

/** Draws boxes and labels every display frame, predicting motion between slower tracker updates. */
export class Overlay {
  private ctx: CanvasRenderingContext2D;
  private shown = new Map<number, Shown>();
  private live: LiveTrack[] = [];
  private captured = 0;
  private lastDraw = 0;
  private video = { width: 1, height: 1 };
  /** A camera picture fills the screen; a photo is shown whole. */
  whole = false;

  constructor(private canvas: HTMLCanvasElement, private controls: HTMLElement[]) {
    this.ctx = canvas.getContext("2d")!;
  }

  /** `captured` is when the camera frame behind these tracks was taken. */
  update(tracks: LiveTrack[], width: number, height: number, captured: number) {
    if (width !== this.video.width || height !== this.video.height) this.shown.clear();
    this.video = { width, height };
    this.live = tracks;
    this.captured = captured;
    const now = performance.now();
    for (const t of tracks) {
      const s = this.shown.get(t.id), target = this.predict(t, now);
      if (s) s.offset = s.quad.map((p, i) => ({ x: p.x - target[i].x, y: p.y - target[i].y })) as Quad;
    }
  }

  clear() {
    this.live = [];
    this.shown.clear();
  }

  markSaved(id: number) {
    const s = this.shown.get(id);
    if (s) s.saved = true;
  }

  /** The identified card under a tap, in CSS pixels. */
  hit(p: Point): LiveTrack | null {
    for (const s of this.shown.values()) {
      const q = this.outline(s);
      const inside = q.every((a, i) => {
        const b = q[(i + 1) % 4];
        return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x) >= 0;
      });
      if (inside && s.track.result) return s.track;
    }
    return null;
  }

  draw() {
    const { canvas, ctx } = this;
    const dpr = Math.min(devicePixelRatio || 1, 3);
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const now = performance.now();
    const fade = 0.6 ** ((now - this.lastDraw) / 16.7);
    this.lastDraw = now;
    const ids = new Set(this.live.map((t) => t.id));
    for (const t of this.live) {
      const target = this.predict(t, now);
      const s = this.shown.get(t.id);
      if (!s) {
        this.shown.set(t.id, { quad: target, offset: target.map(() => ({ x: 0, y: 0 })) as Quad, opacity: 0, track: t, saved: false });
        continue;
      }
      s.track = t;
      s.offset = s.offset.map((o) => ({ x: o.x * fade, y: o.y * fade })) as Quad;
      s.quad = target.map((p, i) => ({ x: p.x + s.offset[i].x, y: p.y + s.offset[i].y })) as Quad;
    }
    for (const [id, s] of this.shown) {
      s.opacity += ((ids.has(id) ? 1 : 0) - s.opacity) * 0.25;
      if (!ids.has(id) && s.opacity < 0.03) this.shown.delete(id);
    }
    const all = [...this.shown.values()];
    for (const s of all) this.box(s);
    for (const s of all) if (s.track.result) this.label(s, w, h);
    ctx.globalAlpha = 1;
  }

  private predict(t: LiveTrack, now: number): Quad {
    const lead = Math.min(now - this.captured, 150);
    return t.quad.map((p) => ({ x: p.x + t.velocity.x * lead, y: p.y + t.velocity.y * lead })) as Quad;
  }

  /** Outline to draw. A graded card is outlined around its whole case, label included. */
  private outline(s: Shown): Quad {
    const { kind, result: r } = s.track;
    return this.toView(kind !== "case" && r?.graded ? caseAround(s.quad, r.turned) : s.quad);
  }

  private toView(q: Quad): Quad {
    const { clientWidth: w, clientHeight: h } = this.canvas;
    const k = Math[this.whole ? "min" : "max"](w / this.video.width, h / this.video.height); // object-fit: contain or cover
    const dx = (w - this.video.width * k) / 2, dy = (h - this.video.height * k) / 2;
    return q.map((p) => ({ x: p.x * k + dx, y: p.y * k + dy })) as Quad;
  }

  private box(s: Shown) {
    const { ctx } = this, r = s.track.result;
    const q = this.outline(s);
    ctx.globalAlpha = s.opacity * (r ? 1 : 0.55);
    ctx.lineWidth = r?.graded ? 4.5 : r ? 3 : 1.5;
    ctx.strokeStyle = COLORS[r ? tier(r.sell_7d.probability) : "none"];
    ctx.lineJoin = "round";
    ctx.beginPath();
    const start = mid(q[3], q[0]);
    ctx.moveTo(start.x, start.y);
    for (let i = 0; i < 4; i++) {
      const next = mid(q[i], q[(i + 1) % 4]);
      ctx.arcTo(q[i].x, q[i].y, next.x, next.y, 8);
    }
    ctx.closePath();
    ctx.stroke();
  }

  private label(s: Shown, w: number, h: number) {
    const { ctx } = this, r = s.track.result!;
    const q = this.outline(s), badge = r.graded ? r.graded.grade ?? "" : null;
    const width = Math.max(...q.map((p) => p.x)) - Math.min(...q.map((p) => p.x));
    const k = Math.min(1.15, Math.max(0.72, width / 150));
    const reading = badge === ""; // in a grading case, but the label is not legible yet
    const price = reading ? "Move closer" : money(r.price.value);
    const chance = reading ? "" : percent(r.sell_7d.probability), rest = reading ? "TO READ THE GRADE" : " SELL IN 7 DAYS";
    const big = `700 ${(reading ? 17 : 24) * k}px ${FONT}`, bold = `700 ${12.5 * k}px ${FONT}`, thin = `500 ${10.5 * k}px ${FONT}`;
    ctx.font = big;
    const wPrice = ctx.measureText(price).width;
    ctx.font = bold;
    const wChance = ctx.measureText(chance).width;
    ctx.font = thin;
    const wRest = ctx.measureText(rest).width;
    const tick = s.saved ? 20 * k : 0; // room for the saved mark beside the price
    const small = `700 ${10 * k}px ${FONT}`, name = `800 ${15 * k}px ${FONT}`;
    ctx.font = small;
    const wGraded = badge === null ? 0 : ctx.measureText("GRADED").width;
    ctx.font = name;
    const wBadge = badge ? ctx.measureText(badge).width + 7 * k : 0;
    const band = badge === null ? 0 : 22 * k; // graded cards carry their grade in a white band
    const pad = 9 * k, bw = Math.max(wPrice + tick, wChance + wRest, wGraded + wBadge) + pad * 2, bh = 50 * k + band;
    const cx = (q[0].x + q[2].x) / 2, bottom = Math.max(...q.map((p) => p.y));
    const x = clamp(cx - bw / 2, 6, w - bw - 6);
    let y = clamp(bottom - bh - 8 * k, 6, h - bh - 6);
    for (const c of this.controls) { // never let a button hide a price
      const r = c.getBoundingClientRect();
      if (x > r.right + 6 || x + bw < r.left - 6 || y > r.bottom + 6 || y + bh < r.top - 6) continue;
      y = r.top > h / 2 ? r.top - bh - 8 : r.bottom + 8;
    }
    // A card leaving the screen loses its label, rather than having it land on a neighbour.
    const top = Math.min(...q.map((p) => p.y));
    if (y < top - bh / 2 || y + bh > bottom + bh / 2) return;

    ctx.globalAlpha = s.opacity;
    ctx.fillStyle = "rgba(10, 11, 14, 0.86)";
    ctx.beginPath();
    ctx.roundRect(x, y, bw, bh, 8 * k);
    ctx.fill();
    ctx.textBaseline = "alphabetic";
    if (badge !== null) {
      ctx.fillStyle = "#fff";
      ctx.beginPath();
      ctx.roundRect(x, y, bw, band, [8 * k, 8 * k, 0, 0]);
      ctx.fill();
      ctx.fillStyle = "#0a0b0e";
      ctx.font = name;
      ctx.fillText(badge, x + pad, y + 16.5 * k);
      ctx.font = small;
      ctx.fillText("GRADED", badge ? x + bw - pad - wGraded : x + pad, y + 15.5 * k);
      y += band;
    }
    ctx.fillStyle = "#fff";
    ctx.font = big;
    ctx.fillText(price, x + pad, y + 25 * k);
    const base = y + 41.5 * k;
    ctx.fillStyle = COLORS[tier(r.sell_7d.probability)];
    ctx.font = bold;
    ctx.fillText(chance, x + pad, base);
    ctx.fillStyle = "rgba(255, 255, 255, 0.78)";
    ctx.font = thin;
    ctx.fillText(rest, x + pad + wChance, base);
    if (s.saved) {
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 2.2 * k;
      ctx.beginPath();
      ctx.moveTo(x + bw - pad - 11 * k, y + 16 * k);
      ctx.lineTo(x + bw - pad - 7 * k, y + 20 * k);
      ctx.lineTo(x + bw - pad, y + 11 * k);
      ctx.stroke();
    }
  }
}

const mid = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
