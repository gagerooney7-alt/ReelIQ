/** Is an asking price in line with the market? Says nothing when there is no real price to compare with. */
export type Advice = { state: "right" | "high" | "low" | "unknown"; label: string; suggest: number | null };

const MARGIN = 0.1; // within 10% of the market counts as priced right

export function advise(ask: number | null, market: number | null): Advice {
  if (!ask || !market) return { state: "unknown", label: "No market price yet", suggest: null };
  if (ask > market * (1 + MARGIN)) return { state: "high", label: "Priced high", suggest: market };
  if (ask < market * (1 - MARGIN)) return { state: "low", label: "Priced low", suggest: market };
  return { state: "right", label: "Priced right", suggest: null };
}
