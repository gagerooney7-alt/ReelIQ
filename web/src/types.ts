import type { Point, Quad } from "./vision/geometry";

export type Market = {
  price: { value: number | null; basis: "sold_comps" | "market_reference" | "none"; comps: number;
           low: number | null; high: number | null };
  sell_7d: { probability: number | null; low: number | null; high: number | null;
             kind: "model_prediction"; listings: number; sales: number; reason: string | null };
};

export type CardResult = Market & {
  card: { id: number; name: string; game: string; set: string | null; number: string | null; image: string | null };
  confidence: number;
};

/** Coordinates are in full-resolution video pixels. */
export type LiveTrack = { id: number; quad: Quad; velocity: Point; result: CardResult | null };

export type ToWorker =
  | { type: "frame"; bitmap: ImageBitmap; time: number }
  | { type: "reset" };

export type FromWorker =
  | { type: "ready" }
  | { type: "tracks"; tracks: LiveTrack[]; width: number; height: number; time: number; ms: number }
  | { type: "service"; online: boolean };
