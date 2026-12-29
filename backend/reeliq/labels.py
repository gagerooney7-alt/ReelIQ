"""Read the label on a graded card's case: which service graded it, and what grade it gave.

A misread grade can change a price tenfold, so a grade counts as `sure` only when
the number and the printed wording agree ("GEM MT" with 10, "MINT" with 9). If they
contradict each other the grade is reported as unread. If only one was readable, the
scanner asks for a second matching look before showing it.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

COMPANIES = {
    "PSA": r"\bPSA\b|PROFESSIONAL SPORTS AUTH",
    "BGS": r"\bBGS\b|\bBVG\b|BECKETT",
    "CGC": r"\bCGC\b|\bCSG\b|CERTIFIED GUARANTY|CERTIFIED SPORTS GUARANTY",
    "SGC": r"\bSGC\b|SPORTSCARD GUARANTY",
    "TAG": r"^TAG$|TAG ?GRADING|TECHNICAL AUTHENTICATION",  # not "TAG TEAM"
    "ACE": r"^ACE$|ACE ?GRADING",                           # not "ACE SPEC" or Portgas D. Ace
    "HGA": r"\bHGA\b|HYBRID GRADING",
    "GMA": r"\bGMA\b",
}
HALF_TOP = {"BGS", "CGC", "SGC", "HGA", "GMA"}  # services that award 9.5

# Wording -> the grades it can stand for across services.
_WORDS: list[tuple[str, tuple[str, ...]]] = [
    (r"GEM ?MT", ("10",)), (r"GEM ?MINT", ("10", "9.5")), (r"PRISTINE|PERFECT", ("10",)), (r"GEM", ("10",)),
    (r"(?:NEAR ?MINT|NM) ?(?:MINT|MT) ?\+", ("8.5",)), (r"(?:NEAR ?MINT|NM) ?(?:MINT|MT)", ("8",)),
    (r"(?:NEAR ?MINT|NM) ?\+", ("7.5",)), (r"NEAR ?MINT|NM", ("7",)),
    (r"(?:MINT|MT) ?\+", ("9.5",)), (r"MINT|MT", ("9",)),
    (r"(?:EXCELLENT|EX) ?(?:MINT|MT|NM) ?\+", ("6.5",)), (r"(?:EXCELLENT|EX) ?(?:MINT|MT|NM)", ("6",)),
    (r"(?:VERY GOOD|VG) ?(?:EXCELLENT|EX) ?\+", ("4.5",)), (r"(?:VERY GOOD|VG) ?(?:EXCELLENT|EX)", ("4",)),
    (r"(?:EXCELLENT|EX) ?\+", ("5.5",)), (r"EXCELLENT|EX", ("5",)),
    (r"(?:VERY GOOD|VG) ?\+", ("3.5",)), (r"VERY GOOD|VG", ("3",)),
    (r"(?:GOOD|GD) ?\+", ("2.5",)), (r"GOOD|GD", ("2",)), (r"FAIR|FR", ("1.5", "1")), (r"POOR|PR", ("1",)),
]
_NUMBER = r"10|[1-9](?:[.,]5)?"
_SUBGRADE = re.compile(r"CENT(?:ER|RE)ING|CORNERS?|EDGES?|SURFACE|\bAUTO(?:GRAPH)?\b")  # an autograph has its own grade
_QUALIFIER = re.compile(rf"(?:(?P<rest>.*(?:{_NUMBER})) ?)?\(?(?P<q>OC|MC|MK|ST|PD|OF)\)?")  # PSA: "9 OC" is off-centre
_CERT = re.compile(r"(?<!\d)\d{7,10}(?!\d)")


@dataclass(frozen=True)
class Label:
    company: str
    grade: str | None  # "10", "9.5"; None if it could not be read safely
    tier: str = ""     # "Pristine", "Black Label" or a PSA defect mark: each sells for a different price
    sure: bool = False
    cert: str | None = None
    description: tuple[str, ...] = ()  # what is left: year, set, player or character, number

    @property
    def key(self) -> str | None:
        """How this grade is stored and shown, e.g. "PSA 10" or "CGC 10 Pristine"."""
        return None if self.grade is None else " ".join(filter(None, (self.company, self.grade, self.tier)))


def _clean(line: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[-/_|*•·]", " ", line.upper())).strip(" .:")


def _wording(line: str) -> tuple[tuple[str, ...], str | None] | None:
    """Grade wording that makes up a whole line, with the number beside it if there is one."""
    for words, grades in _WORDS:
        m = re.fullmatch(rf"(?:(?P<a>{_NUMBER}) ?)?(?:{words})(?: ?(?P<b>{_NUMBER}))?", line)
        if m:
            return grades, m["a"] or m["b"]
        # Long, unmistakable wording may share a line with the card's name.
        if len(words) > 6 and not words.startswith(("EXCELLENT|", "NEAR ?MINT|NM", "VERY GOOD|VG", "GOOD|", "FAIR|", "POOR|", "MINT|")):
            m = re.search(rf"\b(?:{words}) ?(?P<b>{_NUMBER})$", line)
            if m:
                return grades, m["b"]
    return None


def parse(lines: list[tuple[str, float]]) -> Label | None:
    """`lines` are (text, height) pairs from the label area. None if no grading service is named."""
    texts, defect = [], ""
    for t, h in ((_clean(t), h) for t, h in lines if t.strip()):
        m = _QUALIFIER.fullmatch(t)
        if m:
            defect, t = m["q"], m["rest"] or ""
        if t:
            texts.append((t, h))
    joined = [t for t, _ in texts]
    company = next((c for c, p in COMPANIES.items() if any(re.search(p, t) for t in joined)), None)
    cert = next((m[0] for t in joined if (m := _CERT.search(t.replace(" ", "")))), None)

    worded, beside, alone, used = None, None, [], set()
    for i, (t, h) in enumerate(texts):
        if _SUBGRADE.search(t):
            used.add(i)
            continue
        found = _wording(t)
        if found and worded is None:
            worded, beside = found
            used.add(i)
        elif re.fullmatch(_NUMBER, t):
            alone.append((h, t))
            used.add(i)
    if company is None:
        # "GEM MT" with a certificate number is PSA's own wording, for when the logo is not legible.
        if not (cert and any(re.search(r"\bGEM ?MT\b", t) for t in joined)):
            # Clearly a grade, from a service we cannot name: still a graded card.
            stated = any(re.fullmatch(rf"(?:{_NUMBER})? ?(?:GEM ?MI?N?T|PRISTINE|MINT|NM ?MT)\+? ?(?:{_NUMBER})?", t) for t in joined)
            return Label("", None, cert=cert) if stated and (beside or alone or cert) else None
        company, named = "PSA", False
    else:
        named = True

    if named and re.search(r"\bAUTHENTIC\b(?! ?AUTO)", " ".join(joined)) and not worded and not alone:
        return Label(company, "Authentic", "", True, cert)  # genuine, but not given a number

    number = beside or (max(alone)[1] if alone else None)
    number = number.replace(",", ".") if number else None
    allowed = tuple(g for g in worded or () if g != "9.5" or company in HALF_TOP)
    if number == "9.5" and company not in HALF_TOP:
        number = None
    if number and worded:
        grade, sure = (number, named) if number in allowed else (None, False)
    elif number:
        grade, sure = number, False
    else:
        grade, sure = (allowed[0] if len(allowed) == 1 else None), False

    everything = " ".join(joined)
    tier = ""
    if grade == "10" and company == "BGS" and re.search(r"BLACK LABEL", everything):
        tier = "Black Label"
    elif grade == "10" and company in {"CGC", "SGC", "TAG"} and re.search(r"PRISTINE|PERFECT", everything):
        tier = "Pristine"
    elif company == "PSA" and grade:
        tier = defect
    description = tuple(
        t for i, (t, _) in enumerate(texts)
        if i not in used and not (cert and cert in t.replace(" ", ""))
        and not any(re.search(p, t) for p in COMPANIES.values()) and len(re.sub(r"[^A-Z0-9]", "", t)) >= 2)
    return Label(company, grade, tier, sure, cert, description)


# How sellers write grades in listing titles: "PSA 10", "BGS 9.5 Gem Mint", "CGC Pristine 10".
_SELLER = re.compile(
    rf"\b(PSA|BGS|BVG|BECKETT|CGC|CSG|SGC|TAG|ACE|HGA|GMA)\b[\s:\-]*"
    rf"((?:GEM|MINT|MT|PRISTINE|PERFECT|BLACK LABEL|NM|EX|VG|GRADED?)[\s\-]*){{0,3}}({_NUMBER})(?![\d./])", re.I)
_HOPEFUL = re.compile(r"\b(?:READY|POSSIBLE|POTENTIAL|WORTHY|CANDIDATE|CONTENDER|LIKE|REGRADE|CROSSOVER)\b|\?", re.I)


def from_title(title: str) -> str | None:
    """The grade a listing title claims, as a Label.key, or None if it is missing, doubtful or inconsistent."""
    if _HOPEFUL.search(title):
        return None
    found = {(next(c for c, p in COMPANIES.items() if re.search(p, m[1].upper())), m[3].replace(",", "."))
             for m in _SELLER.finditer(title)}
    if len(found) != 1:
        return None
    company, grade = found.pop()
    upper, tier = title.upper(), ""
    if company == "BGS" and grade == "10" and "BLACK LABEL" in upper:
        tier = "Black Label"
    elif company in {"CGC", "SGC", "TAG"} and grade == "10" and re.search(r"PRISTINE|PERFECT", upper):
        tier = "Pristine"
    elif company == "PSA" and (m := re.search(r"\b(?:10|[1-9])\s*\(?(OC|MC|MK|ST|PD|OF)\b", upper)):
        tier = m[1]
    return " ".join(filter(None, (company, grade, tier)))
