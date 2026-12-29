import { beforeEach, describe, expect, it, vi } from "vitest";
import { advise } from "../src/app/advice";
import { parseMoney } from "../src/app/dom";
import { ago, chanceText, daysSince, priceSource } from "../src/app/format";
import { keeps, SITES } from "../src/app/sites";
import { Store } from "../src/app/store";
import type { Card, CardResult, Graded } from "../src/types";

const card: Card = { id: 7, name: "Charizard", game: "pokemon", set: "Base Set", number: "4", image: null };
const psa: Graded = { grade: "PSA 10", company: "PSA", sure: true, cert: null };
const result = (graded: Graded | null, value = 100): CardResult => ({
  card, graded, turned: false, confidence: 1,
  price: { value, basis: "market_reference", comps: 0, low: null, high: null },
  sell_7d: { probability: null, low: null, high: null, kind: "model_prediction", listings: 0, sales: 0, reason: null },
});

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) });
});

describe("price advice", () => {
  it("compares an asking price with the market, and says nothing without one", () => {
    expect(advise(100, 105)).toMatchObject({ state: "right", suggest: null });
    expect(advise(150, 100)).toMatchObject({ state: "high", suggest: 100 });
    expect(advise(70, 100)).toMatchObject({ state: "low", suggest: 100 });
    expect(advise(70, null)).toMatchObject({ state: "unknown", suggest: null });
  });
});

describe("what the seller keeps", () => {
  it("applies each site's fees", () => {
    expect(keeps("ebay", 100)).toBe(86.35);
    expect(keeps("ebay", 10)).toBe(8.38);
    expect(keeps("ebay", 10_000)).toBeCloseTo(10_000 - 993.75 - 58.75 - 0.4, 2);
    expect(keeps("tcgplayer", 100)).toBe(86.45);
    expect(keeps("tcgplayer", 2000)).toBe(1874.7); // commission is capped
    expect(keeps("facebook", 100)).toBe(100);
    expect(keeps("whatnot", 0.2)).toBe(0);
  });
  it("offers TCGplayer only for ungraded game cards", () => {
    const tcg = SITES.find((s) => s.key === "tcgplayer")!;
    expect(tcg.accepts(card, null)).toBe(true);
    expect(tcg.accepts(card, psa)).toBe(false);
    expect(tcg.accepts({ ...card, game: "sports" }, null)).toBe(false);
  });
});

describe("typed prices", () => {
  it("reads what people type and refuses anything unclear", () => {
    expect([parseMoney("$1,250.50"), parseMoney("40"), parseMoney(".99")]).toEqual([1250.5, 40, 0.99]);
    expect([parseMoney(""), parseMoney("12.345"), parseMoney("ten"), parseMoney("-5")]).toEqual([null, null, null, null]);
  });
});

describe("saved cards and listings", () => {
  it("keeps graded and ungraded copies apart and remembers what was paid", () => {
    const s = new Store();
    s.save(result(null, 50));
    s.save(result(psa, 900))!.paid = 300;
    s.save(result(psa, 950));
    expect(s.cards).toHaveLength(2);
    expect(s.find(7, psa)).toMatchObject({ paid: 300, price: { value: 950 } });
  });

  it("opens collections saved by earlier versions", () => {
    localStorage.setItem("reeliq.collection.v1", JSON.stringify([{ ...result(null), graded: undefined, savedAt: 1 }]));
    expect(new Store().find(7, null)).toMatchObject({ graded: null, paid: null });
  });

  it("moves a sold card out of My cards once, and keeps its cost for the profit", () => {
    const s = new Store(), later = Date.now() + 1000;
    s.save(result(psa))!.paid = 40;
    expect(s.settle("a", 7, psa, later, "sold")).toBe(40);
    expect(s.cards).toHaveLength(0);
    s.save(result(psa)); // another copy, bought afterwards
    expect(s.settle("a", 7, psa, later, "sold")).toBe(40);
    expect(s.cards).toHaveLength(1);
    expect(new Store().settle("a", 7, psa, later, "sold")).toBe(40);
  });

  it("does not take a card that was saved after the sale", () => {
    const s = new Store();
    s.save(result(psa));
    expect(s.settle("old", 7, psa, Date.now() - 86_400_000, "sold")).toBeNull();
    expect(s.cards).toHaveLength(1);
  });

  it("keeps a card whose listing ended without a sale", () => {
    const s = new Store();
    s.save(result(psa));
    s.settle("b", 7, psa, Date.now() + 1000, "ended");
    expect(s.cards).toHaveLength(1);
  });
});

describe("wording", () => {
  it("never presents a missing number as a number", () => {
    expect(chanceText(null)).not.toMatch(/\d+%/);
    expect(chanceText(0.72)).toMatch(/predict a 72%/);
    expect(priceSource({ basis: "none", comps: 0 }, true)).toMatch(/no sales/);
    expect(priceSource({ basis: "any_service_reference", comps: 0 }, true)).toMatch(/rough/);
  });
  it("counts days", () => {
    const now = Date.parse("2026-12-29T12:00:00Z");
    expect([daysSince("2026-12-28T10:00:00Z", now), daysSince(null, now), daysSince("bad", now)]).toEqual([1, null, null]);
    expect([ago(0), ago(1), ago(5)]).toEqual(["today", "1 day ago", "5 days ago"]);
  });
});
