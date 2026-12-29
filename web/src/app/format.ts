import { about } from "#backend";
import type { Card, Graded, Market } from "../types";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export const money = (v: number | null) => (v === null ? "N/A" : usd.format(v));
export const percent = (p: number | null) => (p === null ? "N/A" : `${Math.round(p * 100)}%`);

export type Tier = "high" | "medium" | "low" | "none";
export const tier = (p: number | null): Tier =>
  p === null ? "none" : p >= 0.65 ? "high" : p >= 0.35 ? "medium" : "low";

/** "2026-12-29" as "December 29". The date is the same wherever the reader is. */
export const day = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });

/** Where a price comes from, for someone who has never sold a card. */
export function priceSource(price: { basis: Market["price"]["basis"]; comps: number; as_of?: string }, graded: boolean): string {
  if (price.basis === "sold_comps") return `The middle price of ${price.comps} recent sales`;
  if (price.basis === "market_reference") return `${graded ? "Price guide value for this grade" : "Published market price for an ungraded card"}${price.as_of ? `, from ${day(price.as_of)}` : ""}`;
  if (price.basis === "any_service_reference") return "Price guide value for this grade number from any grading service, so treat it as rough";
  return graded ? "We have no sales or price guide value for this grade yet" : "We have no sales or published price for this card yet";
}

/** The 7-day figure is always the model's prediction, and says so. */
export function chanceText(p: number | null): string {
  if (p === null) return `We can't say yet how fast it sells. ${about.chance}`;
  return `We predict a ${percent(p)} chance it sells within 7 days at this price.`;
}

export const cardLine = (c: Card) => [c.set, c.number && `#${c.number}`].filter(Boolean).join(" · ");
export const cardKey = (id: number, graded: Graded | null | undefined) => `${id} ${graded?.grade ?? ""}`;

export function daysSince(time: number | string | null, now = Date.now()): number | null {
  if (time === null) return null;
  const t = typeof time === "number" ? time : Date.parse(time);
  return Number.isNaN(t) ? null : Math.max(0, Math.floor((now - t) / 86_400_000));
}

export function ago(days: number | null): string {
  return days === null ? "" : days === 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`;
}
