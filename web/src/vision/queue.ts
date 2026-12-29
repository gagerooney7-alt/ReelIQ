import type { CardResult } from "../types";

/** `surroundings` is a hash of the margin around the card, where a grading label would be. */
export type Look = { hash: Uint8Array; surroundings: Uint8Array; sharpness: number; labelInView: boolean };

type State = {
  attempts: number; nextTry: number; inFlight: boolean; lastSent: number;
  look: Look | null; votes: Map<string, number>; seen: number;
  result: CardResult | null;
  final: boolean; // nothing left to find out; otherwise `result` is shown while looking continues
  labelChecked: boolean; // the place where a grading label would be has been in view
};

const SURE = 0.8; // one answer this confident is enough; otherwise two must agree
const SAME_HASH = 10; // of 256 bits
const SAME_SURROUNDINGS = 24;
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
  private cache: { look: Look; result: CardResult }[] = [];

  result(id: number): CardResult | null {
    return this.states.get(id)?.result ?? null;
  }

  /** Tracks due for another look, least-tried first. */
  due(ids: number[], now: number, limit: number): number[] {
    for (const id of ids) this.state(id).seen = now;
    for (const [id, s] of this.states) if (now - s.seen > 5000 && !s.inFlight) this.states.delete(id);
    return ids
      .filter((id) => { const s = this.state(id); return !s.final && !s.inFlight && now >= s.nextTry; })
      .sort((a, b) => this.state(a).attempts - this.state(b).attempts)
      .slice(0, limit);
  }

  /**
   * Look again when the picture disagrees with the answer: a case has come into view around a
   * card priced as ungraded, or what looked like a case turned out not to be one.
   */
  checkCase(id: number, cased: boolean, now: number) {
    const s = this.state(id);
    if (!s.result || s.inFlight || (cased ? s.result.graded : s.result.graded?.grade !== null)) return;
    Object.assign(s, { result: null, final: false, look: null, nextTry: now, attempts: 0 });
    s.votes.clear();
  }

  /** The place for a grading label was out of the picture when this card was priced, and is now in it. */
  labelInView(id: number, now: number) {
    const s = this.state(id);
    if (!s.final || s.result?.graded || s.labelChecked) return;
    s.final = false;
    s.look = null;
    s.nextTry = now;
  }

  /** True if this crop should be sent. Reuses earlier answers and skips repeat views. */
  offer(id: number, look: Look, now: number): boolean {
    const s = this.state(id);
    const hit = this.cache.find((c) => hamming(c.look.hash, look.hash) <= SAME_HASH
      && hamming(c.look.surroundings, look.surroundings) <= SAME_SURROUNDINGS);
    if (hit) {
      Object.assign(s, { result: hit.result, final: true, labelChecked: hit.look.labelInView });
      return false;
    }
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
    const { card, graded } = result;
    if (!card || (graded && !graded.grade)) {
      // Known to be graded, but the grade or the card is still missing: say so, show no price, keep looking.
      if (!s.result?.graded?.grade) s.result = result;
      return;
    }
    const key = `${card.id} ${graded?.grade ?? ""}`;
    const votes = (s.votes.get(key) ?? 0) + 1;
    s.votes.set(key, votes);
    const sure = result.confidence >= SURE && (!graded || graded.sure);
    if (!sure && votes < 2) { s.nextTry = now; return; }
    s.result = result;
    s.final = true;
    s.labelChecked = s.look?.labelInView ?? false;
    // Two copies in cases can differ only by a digit on the label, so graded cards are always read afresh.
    if (s.look && !graded) this.cache.unshift({ look: s.look, result });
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
      s = {
        attempts: 0, nextTry: 0, inFlight: false, lastSent: 0, look: null, votes: new Map(), seen: 0,
        result: null, final: false, labelChecked: false,
      };
      this.states.set(id, s);
    }
    return s;
  }
}
