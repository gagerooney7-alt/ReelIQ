import type { Card, Graded } from "../types";

/**
 * Places to sell. Only eBay lets apps like this one post for a seller, so the others are
 * copy and paste. Seller fees are the published standard rates as of December 2026; they
 * vary by account and change, so the app always calls the result an estimate.
 */
export type Site = {
  key: string;
  name: string;
  url: string | null;
  fee(price: number): number;
  note: string;
  accepts(card: Card, graded: Graded | null): boolean;
};

const cents = (v: number) => Math.round(v * 100) / 100;
const any = () => true;

export const SITES: Site[] = [
  { key: "ebay", name: "eBay", url: "https://www.ebay.com/sl/sell", note: "Buy It Now listing", accepts: any,
    fee: (p) => 0.1325 * Math.min(p, 7500) + 0.0235 * Math.max(0, p - 7500) + (p <= 10 ? 0.3 : 0.4) },
  { key: "tcgplayer", name: "TCGplayer", url: "https://www.tcgplayer.com/", note: "Ungraded game cards",
    accepts: (c, g) => !g && ["pokemon", "mtg", "yugioh"].includes(c.game),
    fee: (p) => Math.min(75, 0.1075 * p) + 0.025 * p + 0.3 },
  { key: "whatnot", name: "Whatnot", url: "https://www.whatnot.com/", note: "Live auctions and shops", accepts: any,
    fee: (p) => 0.08 * p + 0.029 * p + 0.3 },
  { key: "mercari", name: "Mercari", url: "https://www.mercari.com/sell/", note: "Simple listings", accepts: any,
    fee: (p) => 0.1 * p },
  { key: "facebook", name: "Facebook Marketplace", url: "https://www.facebook.com/marketplace/create/item",
    note: "Meet a local buyer", accepts: any, fee: () => 0 },
  { key: "other", name: "Trade or somewhere else", url: null, note: "Card shows, trades, other apps", accepts: any, fee: () => 0 },
];

export const site = (key: string): Site => SITES.find((s) => s.key === key) ?? SITES[SITES.length - 1];

/** Roughly what the seller keeps, before their own postage and packing. */
export const keeps = (key: string, price: number) => Math.max(0, cents(price - site(key).fee(price)));
