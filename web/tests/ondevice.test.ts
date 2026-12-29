import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hint, labelKey, parseLabel } from "../src/local/labels";
import { Catalog, noText, parseText, ratio, type Entry, type Line } from "../src/local/match";

type Lines = (string | [string, number])[];
const read = (...lines: Lines) => parseLabel(lines.map((l) => (typeof l === "string" ? [l, 0.05] : l)));

/** The label cases the server is tested with, read from its own test file so that the two cannot drift apart. */
function serverCases(): [Lines, string][] {
  const source = readFileSync("../backend/tests/test_labels.py", "utf8");
  const table = /"lines, key", \[\n([\s\S]*?)\n\]\)/.exec(source)![1];
  return table.trim().split("\n").map((row) => JSON.parse(row.trim().replace(/,$/, "").replaceAll("(", "[").replaceAll(")", "]")));
}

describe("reading a grading label", () => {
  const cases = serverCases();
  it("covers the same services as the server", () => expect(cases.length).toBeGreaterThan(12));
  it.each(cases)("%j is %s", (lines, key) => {
    const label = read(...lines);
    expect(labelKey(label)).toBe(key);
    expect(label!.sure).toBe(true);
    // The quick first look must not dismiss a real label.
    expect(lines.some((l) => hint(typeof l === "string" ? l : l[0]))).toBe(true);
  });

  it("does not trust a number that contradicts the wording", () => {
    expect(labelKey(read("PSA", "MINT", ["10", 0.1]))).toBeNull();
    expect(labelKey(read("BGS", "GEM MINT"))).toBeNull(); // could be 9.5 or 10
    expect(labelKey(read("PSA", ["9.5", 0.1]))).toBeNull();
  });

  it("wants a second look at a number or wording alone, or a missing logo", () => {
    expect(read("PSA", "CHARIZARD", ["9", 0.1])).toMatchObject({ grade: "9", sure: false });
    expect(read("1999 POKEMON GAME", "GEM MT", ["10", 0.1], "45678901")).toMatchObject({ company: "PSA", grade: "10", sure: false });
  });

  it("keeps subgrades, defect marks and authentic apart from plain grades", () => {
    expect(labelKey(read("BGS", ["9", 0.2], "MINT", "CENTERING 10", "CORNERS 8.5"))).toBe("BGS 9");
    expect(labelKey(read("PSA", "MINT 9 (OC)", "12345678"))).toBe("PSA 9 OC");
    expect(labelKey(read("PSA", "AUTHENTIC", "BABE RUTH", "12345678"))).toBe("PSA Authentic");
  });

  it("ignores ordinary card text", () => {
    expect(read("Charizard", "120 HP", "Energy Burn", "Fire Spin", "100", "4/102")).toBeNull();
    expect(read("TAG TEAM", "Pikachu & Zekrom GX", "HP 240")).toBeNull();
    expect(["Energy Burn", "Weakness", "120 HP"].some(hint)).toBe(false);
  });

  it("keeps the certificate and description", () => {
    expect(read("2003 TOPPS CHROME", "LEBRON JAMES", "#111", "GEM MT 10", "PSA", "12345678"))
      .toMatchObject({ cert: "12345678", description: ["2003 TOPPS CHROME", "LEBRON JAMES", "#111"] });
  });
});

const line = (text: string, y: number, height = 0.03): Line => ({ text, y, height });

describe("matching a card", () => {
  const cards: Entry[] = [
    { id: 11, name: "Charizard", set: "Base", code: "BS", number: "4", total: "102", price: 400 },
    { id: 12, name: "Charizard", set: "Base Set 2", code: "B2", number: "4", total: "130", price: 200 },
    { id: 13, name: "Pikachu", set: "Base", code: "BS", number: "58", total: "102", price: 5 },
    { id: 14, name: "Mewtwo", set: "Base", code: "BS", number: "10", total: "102", price: null },
  ];
  const art = (k: number) => Float32Array.from({ length: 512 }, (_, i) => (i % 4 === k ? 1 : 0));
  // Both Charizards share their artwork.
  const index = new Int8Array([0, 0, 1, 2].flatMap((k) => [...art(k)].map((x) => x * 100)));
  const catalog = new Catalog(cards, index);

  it("settles distinct artwork at once", () => {
    const found = catalog.byArtwork(art(1));
    expect(found.get(2)).toBeCloseTo(1, 3);
    expect(catalog.best(found, noText(), "artwork")!.card.id).toBe(13);
  });

  it("reads the text to tell two printings of the same artwork apart, and says nothing without it", () => {
    const found = catalog.byArtwork(art(0));
    expect(catalog.best(found, noText(), "artwork")).toBeNull();
    const text = parseText([line("Charizard", 0.06, 0.05), line("4/130", 0.95)]);
    const all = new Map([...found, ...catalog.byText(text, art(0))]);
    expect(catalog.best(all, text, "full")!.card.id).toBe(12);
  });

  it("does not name a card that matches nothing", () => {
    const found = catalog.byArtwork(art(3));
    expect(catalog.best(found, noText(), "artwork")).toBeNull();
    expect(catalog.best(found, parseText([line("Energy Burn", 0.5)]), "full")).toBeNull();
  });

  it("finds names despite misread letters", () => {
    expect([...catalog.byText(parseText([line("Charizerd", 0.06)]), art(3)).keys()].sort()).toEqual([0, 1]);
    expect(ratio("charizard", "charizerd")).toBeCloseTo(16 / 18, 5);
    expect(ratio("", "abc")).toBe(0);
  });

  it("takes collector numbers from anywhere, but bare numbers only from the bottom edge", () => {
    const text = parseText([line("004/102", 0.5), line("120", 0.5), line("58", 0.95), line("PAL EN", 0.95)]);
    expect(text.numbers).toEqual([["4", "102"]]);
    expect([...text.loose]).toEqual(["58"]);
    expect(text.tokens.has("PAL")).toBe(true);
  });
});
