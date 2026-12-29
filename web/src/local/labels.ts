/**
 * Reads the label on a grading case. The same rules as backend/reeliq/labels.py; tests/labels.test.ts
 * checks that both give the same answers, so change them together.
 */
const COMPANIES: [string, RegExp][] = [
  ["PSA", /\bPSA\b|PROFESSIONAL SPORTS AUTH/],
  ["BGS", /\bBGS\b|\bBVG\b|BECKETT/],
  ["CGC", /\bCGC\b|\bCSG\b|CERTIFIED GUARANTY|CERTIFIED SPORTS GUARANTY/],
  ["SGC", /\bSGC\b|SPORTSCARD GUARANTY/],
  ["TAG", /^TAG$|TAG ?GRADING|TECHNICAL AUTHENTICATION/],
  ["ACE", /^ACE$|ACE ?GRADING/],
  ["HGA", /\bHGA\b|HYBRID GRADING/],
  ["GMA", /\bGMA\b/],
];
const HALF_TOP = new Set(["BGS", "CGC", "SGC", "HGA", "GMA"]);
const WORDS: [string, string[]][] = [
  ["GEM ?MT", ["10"]], ["GEM ?MINT", ["10", "9.5"]], ["PRISTINE|PERFECT", ["10"]], ["GEM", ["10"]],
  ["(?:NEAR ?MINT|NM) ?(?:MINT|MT) ?\\+", ["8.5"]], ["(?:NEAR ?MINT|NM) ?(?:MINT|MT)", ["8"]],
  ["(?:NEAR ?MINT|NM) ?\\+", ["7.5"]], ["NEAR ?MINT|NM", ["7"]],
  ["(?:MINT|MT) ?\\+", ["9.5"]], ["MINT|MT", ["9"]],
  ["(?:EXCELLENT|EX) ?(?:MINT|MT|NM) ?\\+", ["6.5"]], ["(?:EXCELLENT|EX) ?(?:MINT|MT|NM)", ["6"]],
  ["(?:VERY GOOD|VG) ?(?:EXCELLENT|EX) ?\\+", ["4.5"]], ["(?:VERY GOOD|VG) ?(?:EXCELLENT|EX)", ["4"]],
  ["(?:EXCELLENT|EX) ?\\+", ["5.5"]], ["EXCELLENT|EX", ["5"]],
  ["(?:VERY GOOD|VG) ?\\+", ["3.5"]], ["VERY GOOD|VG", ["3"]],
  ["(?:GOOD|GD) ?\\+", ["2.5"]], ["GOOD|GD", ["2"]], ["FAIR|FR", ["1.5", "1"]], ["POOR|PR", ["1"]],
];
const NUMBER = "10|[1-9](?:[.,]5)?";
const SHORT_WORDS = ["EXCELLENT|", "NEAR ?MINT|NM", "VERY GOOD|VG", "GOOD|", "FAIR|", "POOR|", "MINT|"];
const WORDING = WORDS.map(([words, grades]) => ({
  grades, whole: new RegExp(`^(?:(?<a>${NUMBER}) ?)?(?:${words})(?: ?(?<b>${NUMBER}))?$`),
  end: words.length > 6 && !SHORT_WORDS.some((s) => words.startsWith(s)) ? new RegExp(`\\b(?:${words}) ?(?<b>${NUMBER})$`) : null,
}));
const SUBGRADE = /CENT(?:ER|RE)ING|CORNERS?|EDGES?|SURFACE|\bAUTO(?:GRAPH)?\b/;
const QUALIFIER = new RegExp(`^(?:(?<rest>.*(?:${NUMBER})) ?)?\\(?(?<q>OC|MC|MK|ST|PD|OF)\\)?$`);
const CERT = /(?<!\d)\d{7,10}(?!\d)/;
const ALONE = new RegExp(`^(?:${NUMBER})$`);
const STATED = new RegExp(`^(?:${NUMBER})? ?(?:GEM ?MI?N?T|PRISTINE|MINT|NM ?MT)\\+? ?(?:${NUMBER})?$`);

export type Label = { company: string; grade: string | null; tier: string; sure: boolean; cert: string | null; description: string[] };

/** How a grade is stored and shown, e.g. "PSA 10" or "CGC 10 Pristine". */
export const labelKey = (l: Label | null) => (l && l.grade !== null ? [l.company, l.grade, l.tier].filter(Boolean).join(" ") : null);

const clean = (s: string) => s.toUpperCase().replace(/[-/_|*•·]/g, " ").replace(/\s+/g, " ").replace(/^[ .:]+|[ .:]+$/g, "");

function wording(line: string): { grades: string[]; beside: string | null } | null {
  for (const w of WORDING) {
    const m = w.whole.exec(line);
    if (m) return { grades: w.grades, beside: m.groups!.a ?? m.groups!.b ?? null };
    const e = w.end?.exec(line);
    if (e) return { grades: w.grades, beside: e.groups!.b };
  }
  return null;
}

/** Whether a line could come from a grading label. Settles most pictures without one after a few short lines. */
export function hint(raw: string): boolean {
  const t = clean(raw);
  return COMPANIES.some(([, p]) => p.test(t)) || ALONE.test(t) || CERT.test(t.replaceAll(" ", "")) || STATED.test(t) || wording(t) !== null;
}

/** `lines` are [text, height] pairs from the label area. Null if no grading service is named. */
export function parseLabel(lines: [string, number][]): Label | null {
  const texts: [string, number][] = [];
  let defect = "";
  for (const [raw, h] of lines) {
    if (!raw.trim()) continue;
    let t = clean(raw);
    const m = QUALIFIER.exec(t);
    if (m) { defect = m.groups!.q; t = m.groups!.rest ?? ""; }
    if (t) texts.push([t, h]);
  }
  const joined = texts.map(([t]) => t);
  let company = COMPANIES.find(([, p]) => joined.some((t) => p.test(t)))?.[0] ?? null;
  const cert = joined.map((t) => CERT.exec(t.replaceAll(" ", ""))?.[0]).find(Boolean) ?? null;

  let worded: string[] | null = null, beside: string | null = null;
  const alone: [number, string][] = [], used = new Set<number>();
  texts.forEach(([t, h], i) => {
    if (SUBGRADE.test(t)) { used.add(i); return; }
    const found = wording(t);
    if (found && worded === null) { worded = found.grades; beside = found.beside; used.add(i); }
    else if (ALONE.test(t)) { alone.push([h, t]); used.add(i); }
  });
  let named = true;
  if (company === null) {
    if (!(cert && joined.some((t) => /\bGEM ?MT\b/.test(t)))) {
      const stated = joined.some((t) => STATED.test(t));
      return stated && (beside || alone.length || cert) ? { company: "", grade: null, tier: "", sure: false, cert, description: [] } : null;
    }
    company = "PSA";
    named = false;
  }
  const everything = joined.join(" ");
  if (named && /\bAUTHENTIC\b(?! ?AUTO)/.test(everything) && !worded && !alone.length) {
    return { company, grade: "Authentic", tier: "", sure: true, cert, description: [] };
  }
  const tallest = alone.length ? alone.reduce((a, b) => (b[0] > a[0] || (b[0] === a[0] && b[1] > a[1]) ? b : a))[1] : null;
  let number = (beside ?? tallest)?.replace(",", ".") ?? null;
  const allowed = ((worded ?? []) as string[]).filter((g) => g !== "9.5" || HALF_TOP.has(company!));
  if (number === "9.5" && !HALF_TOP.has(company)) number = null;
  let grade: string | null, sure = false;
  if (number && worded) {
    if (allowed.includes(number)) { grade = number; sure = named; } else grade = null;
  } else grade = number ?? (allowed.length === 1 ? allowed[0] : null);

  let tier = "";
  if (grade === "10" && company === "BGS" && /BLACK LABEL/.test(everything)) tier = "Black Label";
  else if (grade === "10" && ["CGC", "SGC", "TAG"].includes(company) && /PRISTINE|PERFECT/.test(everything)) tier = "Pristine";
  else if (company === "PSA" && grade) tier = defect;
  const description = texts.map(([t]) => t).filter((t, i) => !used.has(i) && !(cert && t.replaceAll(" ", "").includes(cert))
    && !COMPANIES.some(([, p]) => p.test(t)) && t.replace(/[^A-Z0-9]/g, "").length >= 2);
  return { company, grade, tier, sure, cert, description };
}
