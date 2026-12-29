import type { Card, Graded, Market } from "../types";

export type Option = { key: "quick" | "fair" | "patient"; price: number; sell_7d: number | null };
export type Plan = { title: string; description: string; basis: Market["price"]["basis"]; comps: number; as_of?: string; options: Option[] };
export type EbayListing = {
  id: string; status: "active" | "sold" | "unsold"; title: string; price: number | null; url: string; image: string | null;
  watchers: number; listed_at: string | null; ended_at: string | null; card: Card | null; grade: string | null; market: number | null;
};
export type Ebay = { available: boolean; user: string | null; listings: EbayListing[]; problem: string | null };

/** Message is written for the person using the app. */
export class ApiError extends Error {}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError("You seem to be offline. Check your connection and try again.");
  }
  if (res.ok) return res.json() as Promise<T>;
  const detail = await res.json().then((j) => j.detail, () => null);
  throw new ApiError(typeof detail === "string" ? detail : "Something went wrong. Try again.");
}

const query = (params: Record<string, string | number | null | undefined>) =>
  new URLSearchParams(Object.entries(params).flatMap(([k, v]) => (v ? [[k, String(v)]] : []))).toString();
const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export const api = {
  market: (id: number, graded: Graded | null, ask?: number) =>
    call<Market>(`/v1/cards/${id}/market?${query({ grade: graded?.grade, ask })}`),
  plan: (id: number, graded: Graded | null) =>
    call<Plan>(`/v1/cards/${id}/sell?${query({ grade: graded?.grade })}`),
  ebay: () => call<Ebay>("/v1/ebay"),
  unlink: () => call("/v1/ebay/unlink", { method: "POST" }),
  post: (form: FormData) => call<{ id: string; url: string }>("/v1/ebay/listings", { method: "POST", body: form }),
  reprice: (id: string, price: number) => call(`/v1/ebay/listings/${id}/price`, json({ price })),
  end: (id: string) => call(`/v1/ebay/listings/${id}/end`, { method: "POST" }),
};
