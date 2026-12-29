import type { Market } from "../types";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export const money = (v: number | null) => (v === null ? "N/A" : usd.format(v));
export const percent = (p: number | null) => (p === null ? "N/A" : `${Math.round(p * 100)}%`);

export type Tier = "high" | "medium" | "low" | "none";
export const tier = (p: number | null): Tier =>
  p === null ? "none" : p >= 0.65 ? "high" : p >= 0.35 ? "medium" : "low";

export function priceSource(m: Market): string {
  if (m.price.basis === "sold_comps") return `Median of ${m.price.comps} recent sales`;
  if (m.price.basis === "market_reference") return "Published market price";
  return "No sales data";
}
