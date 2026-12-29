import type { CardResult } from "../types";

export type Look = { hash: Uint8Array; sharpness: number };

type State = {
  attempts: number; nextTry: number; inFlight: boolean; lastSent: number;
  look: Look | null; votes: Map<number, number>; result: CardResult | null; seen: number;
};

const SURE = 0.8; // one answer this confident is enough; otherwise two must agree
const SAME_HASH = 10; // of 256 bits
const CACHE_SIZE = 200;

export function hamming(a: Uint8Array, b: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < a.length; i++) {
    let v = a[i] ^ b[i];
    while (v) { v &= v - 1; n++; }
  }
  return n;
}

/**
 * Decides which tracked cards are worth sending for recognition, and when an
 * answer is trusted. Nothing here touches the network, so it is easy to test.
 */
export class RecognitionQueue {
  private states = new Map<number, State>();
  private cache: { hash: Uint8Array; result: CardResult }[] = [];

  result(id: number): CardResult | null {
    return this.states.get(id)?.result ?? null;
  }

  /** Tracks due for another look, least-tried first. */
  due(ids: number[], now: number, limit: number): number[] {
    for (const id of ids) this.state(id).seen = now;
    for (const [id, s] of this.states) if (now - s.seen > 5000 && !s.inFlight) this.states.delete(id);
    return ids
      .filter((id) => { const s = this.state(id); return !s.result && !s.inFlight && now >= s.nextTry; })
      .sort((a, b) => this.state(a).attempts - this.state(b).attempts)
      .slice(0, limit);
  }

  /** True if this crop should be sent. Reuses earlier answers and skips repeat views. */
  offer(id: number, look: Look, now: number): boolean {
    const s = this.state(id);
    const hit = this.cache.find((c) => hamming(c.hash, look.hash) <= SAME_HASH);
    if (hit) { s.result = hit.result; return false; }
    const repeat = s.look && hamming(s.look.hash, look.hash) <= 4
      && look.sharpness < s.look.sharpness * 1.15 && now - s.lastSent < 4000;
    if (repeat && s.votes.size === 0) { s.nextTry = now + 200; return false; }
    s.look = look;
    s.inFlight = true;
    s.lastSent = now;
    return true;
  }

  answer(id: number, result: CardResult | null, now: number) {
    const s = this.state(id);
    s.inFlight = false;
    s.attempts++;
    s.nextTry = now + Math.min(3000, 250 * 1.6 ** s.attempts);
    if (!result) return;
    const votes = (s.votes.get(result.card.id) ?? 0) + 1;
    s.votes.set(result.card.id, votes);
    if (result.confidence < SURE && votes < 2) { s.nextTry = now; return; }
    s.result = result;
    if (s.look) this.cache.unshift({ hash: s.look.hash, result });
    this.cache.length = Math.min(this.cache.length, CACHE_SIZE);
  }

  /** The request never got an answer: retry later without counting it against the card. */
  failed(id: number, now: number) {
    const s = this.state(id);
    s.inFlight = false;
    s.nextTry = now + 1500;
  }

  private state(id: number): State {
    let s = this.states.get(id);
    if (!s) {
      s = { attempts: 0, nextTry: 0, inFlight: false, lastSent: 0, look: null, votes: new Map(), result: null, seen: 0 };
      this.states.set(id, s);
    }
    return s;
  }
}
