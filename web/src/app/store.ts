import type { Card, CardResult, Graded, Market } from "../types";
import { cardKey } from "./format";

/** A card on the user's own list. Kept on this device. */
export type Saved = Market & { card: Card; graded: Graded | null; savedAt: number; paid: number | null };

/** A listing made by copy and paste on a site that apps cannot post to. Kept on this device. */
export type Listing = {
  id: string; card: Card; graded: Graded | null; site: string; place: string | null; price: number;
  listedAt: number; status: "active" | "sold" | "traded" | "ended"; endedAt: number | null; url: string | null;
};

const CARDS = "reeliq.collection.v1", LISTINGS = "reeliq.listings.v1", SALES = "reeliq.sales.v1";

function read<T>(key: string): T[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

export class Store {
  // Cards saved by earlier versions have no grade or purchase price.
  cards: Saved[] = read<Saved>(CARDS).filter((c) => c.card).map((c) => ({ ...c, graded: c.graded ?? null, paid: c.paid ?? null }));
  listings: Listing[] = read<Listing>(LISTINGS);
  /** What the seller paid for each card they have sold, by listing. */
  private sales = new Map<string, number | null>(read<[string, number | null]>(SALES));

  find(id: number, graded: Graded | null | undefined): Saved | undefined {
    return this.cards.find((c) => cardKey(c.card.id, c.graded) === cardKey(id, graded));
  }

  /** Save a card, or refresh its price if it is already saved. */
  save(r: Pick<CardResult, "card" | "graded" | "price" | "sell_7d">): Saved | null {
    if (!r.card) return null;
    const old = this.find(r.card.id, r.graded);
    const item: Saved = { card: r.card, graded: r.graded, price: r.price, sell_7d: r.sell_7d, savedAt: old?.savedAt ?? Date.now(), paid: old?.paid ?? null };
    this.cards = old ? this.cards.map((c) => (c === old ? item : c)) : [item, ...this.cards];
    this.persist();
    return item;
  }

  remove(item: Saved) {
    this.cards = this.cards.filter((c) => c !== item);
    this.persist();
  }

  addListing(l: Omit<Listing, "id" | "listedAt" | "status" | "endedAt">): void {
    this.listings = [{ ...l, id: crypto.randomUUID?.() ?? `${Date.now()}${Math.random()}`, listedAt: Date.now(), status: "active", endedAt: null }, ...this.listings];
    this.persist();
  }

  /**
   * A listing has ended. If the card was sold or traded it leaves My cards, and what was paid
   * for it is kept for the profit sum. Happens once per listing. Returns what was paid.
   */
  settle(id: string, cardId: number, graded: Graded | null, ended: number | null, status: "sold" | "traded" | "ended"): number | null {
    if (status === "ended") return null;
    if (!this.sales.has(id)) {
      const card = this.find(cardId, graded), owned = card && card.savedAt < (ended ?? 0); // not a copy bought since
      this.sales.set(id, owned ? card.paid : null);
      if (owned) this.cards = this.cards.filter((c) => c !== card);
      this.persist();
    }
    return this.sales.get(id) ?? null;
  }

  setPaid(id: string, paid: number | null) {
    this.sales.set(id, paid);
    this.persist();
  }

  removeListing(l: Listing) {
    this.listings = this.listings.filter((x) => x !== l);
    this.persist();
  }

  persist() {
    localStorage.setItem(CARDS, JSON.stringify(this.cards));
    localStorage.setItem(LISTINGS, JSON.stringify(this.listings));
    localStorage.setItem(SALES, JSON.stringify([...this.sales]));
  }
}
