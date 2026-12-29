import type { Point, Quad } from "./vision/geometry";

export type Market = {
  price: { value: number | null; basis: "sold_comps" | "market_reference" | "any_service_reference" | "none"; comps: number;
           low: number | null; high: number | null; as_of?: string };
  sell_7d: { probability: number | null; low: number | null; high: number | null;
             kind: "model_prediction"; listings: number; sales: number; reason: string | null };
};

export type Card = { id: number; name: string; game: string; set: string | null; number: string | null; image: string | null };

/** A card in a grading case. `grade` ("PSA 10") is null until its label has been read. */
export type Graded = { grade: string | null; company: string | null; sure: boolean; cert: string | null };

export type CardResult = Market & {
  card: Card | null; // null when the case was read but the card inside is not in any catalog
  graded: Graded | null;
  turned: boolean; // upside down in the picture
  confidence: number;
};

/**
 * What the detector saw: a card, a card inside a grading case, only the outline of a case,
 * or what may be a case cut off by the edge of the picture.
 */
export type Kind = "card" | "cased" | "case" | "cut";

/** Coordinates are in full-resolution video pixels. */
export type LiveTrack = { id: number; quad: Quad; kind: Kind; velocity: Point; result: CardResult | null };

export type ToWorker =
  | { type: "frame"; bitmap: ImageBitmap; time: number }
  | { type: "reset" };

export type FromWorker =
  | { type: "ready" }
  | { type: "tracks"; tracks: LiveTrack[]; width: number; height: number; time: number; ms: number }
  | { type: "service"; online: boolean };
