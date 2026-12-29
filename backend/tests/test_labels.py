import pytest

from reeliq.labels import from_title, parse


def read(*lines):
    return parse([(t, 0.05) if isinstance(t, str) else t for t in lines])


@pytest.mark.parametrize("lines, key", [
    (["1999 POKEMON GAME", "#4", "CHARIZARD-HOLO", "GEM MT", ("10", 0.12), "PSA", "45678901"], "PSA 10"),
    (["2003 TOPPS CHROME", "LEBRON JAMES", "#111", "MINT 9", "PSA", "12345678"], "PSA 9"),
    (["1986 FLEER", "MICHAEL JORDAN", "NM-MT", ("8", 0.12), "PSA", "12345678"], "PSA 8"),
    (["BECKETT", "GEM MINT", ("9.5", 0.2), "CENTERING 9.5", "CORNERS 9", "EDGES 9.5", "SURFACE 10", "0012345678"], "BGS 9.5"),
    (["BGS", "PRISTINE", ("10", 0.2), "BLACK LABEL", "0012345678"], "BGS 10 Black Label"),
    (["CGC", "Umbreon VMAX", "GEM MINT 10", "4123456012"], "CGC 10"),
    (["CGC", "Umbreon VMAX", "PRISTINE 10", "4123456012"], "CGC 10 Pristine"),
    (["CGC", "Pikachu", "NM/Mint+ 8.5"], "CGC 8.5"),
    (["SGC", "1952 TOPPS", "MICKEY MANTLE", "EX/NM", ("6", 0.1)], "SGC 6"),
    (["TAG", "GEM MINT", ("10", 0.1), "CHARIZARD"], "TAG 10"),
    (["ACE GRADING", "PIKACHU", "MINT 9"], "ACE 9"),
    (["ACEGRADING", "PIKACHU", "9", "MINT"], "ACE 9"),
    (["CSG", "SHOHEI OHTANI", "MINT+ 9.5"], "CGC 9.5"),
])
def test_reads_each_service(lines, key):
    label = read(*lines)
    assert label.key == key and label.sure


def test_number_that_contradicts_the_wording_is_not_trusted():
    assert read("PSA", "MINT", ("10", 0.1)).key is None
    assert read("PSA", "GEM MT", ("9", 0.1)).key is None


def test_number_or_wording_alone_needs_a_second_look():
    assert read("PSA", "CHARIZARD", ("9", 0.1)).key == "PSA 9" and not read("PSA", "CHARIZARD", ("9", 0.1)).sure
    assert read("PSA", "GEM MT").key == "PSA 10" and not read("PSA", "GEM MT").sure
    assert read("BGS", "GEM MINT").key is None  # could be 9.5 or 10


def test_subgrades_are_not_the_grade():
    assert read("BGS", ("9", 0.2), "MINT", "CENTERING 10", "CORNERS 8.5").key == "BGS 9"


def test_psa_never_reads_as_nine_and_a_half():
    assert read("PSA", ("9.5", 0.1)).key is None


def test_ordinary_card_text_is_not_a_grade():
    assert read("Charizard", "120 HP", "Energy Burn", "Fire Spin", "100", "4/102") is None
    assert read("TAG TEAM", "Pikachu & Zekrom GX", "HP 240") is None
    assert read("Portgas D. Ace", "10") is None and read("ACE SPEC", "Master Ball") is None


def test_logo_missing_but_psa_wording_present_is_unsure():
    label = read("1999 POKEMON GAME", "GEM MT", ("10", 0.1), "45678901")
    assert label.key == "PSA 10" and not label.sure


def test_keeps_the_description_and_certificate():
    label = read("2003 TOPPS CHROME", "LEBRON JAMES", "#111", "GEM MT 10", "PSA", "12345678")
    assert label.cert == "12345678"
    assert label.description == ("2003 TOPPS CHROME", "LEBRON JAMES", "#111")


def test_defect_marks_and_authentic_are_not_plain_grades():
    assert read("PSA", "MINT 9 (OC)", "12345678").key == "PSA 9 OC"
    assert read("PSA", "MINT 9", "OC").key == "PSA 9 OC"
    assert read("PSA", "AUTHENTIC", "BABE RUTH", "12345678").key == "PSA Authentic"


def test_autograph_grade_is_not_the_card_grade():
    assert read("PSA", "TOM BRADY", "MINT 9", "AUTO 10", "12345678").key == "PSA 9"


@pytest.mark.parametrize("title, key", [
    ("1999 Pokemon Base Set Charizard 4/102 PSA 10 GEM MINT", "PSA 10"),
    ("Lugia Neo Genesis BGS 9.5 Gem Mint", "BGS 9.5"), ("Umbreon VMAX CGC Pristine 10", "CGC 10 Pristine"),
    ("Charizard BGS Black Label 10", "BGS 10 Black Label"), ("Jordan Fleer PSA NM-MT 8", "PSA 8"),
    ("Mantle PSA 5 (OC)", "PSA 5 OC"),
    ("Charizard PSA 10?", None), ("Mint, PSA 10 ready", None), ("Charizard 4/102 holo", None),
    ("PSA 9 or PSA 10 you choose", None), ("Pikachu PSA graded", None),
])
def test_grade_in_a_listing_title(title, key):
    assert from_title(title) == key


def test_a_grade_from_an_unknown_service_still_counts_as_graded():
    label = read("XYZ COLLECTIBLES", "PIKACHU", ("9", 0.1), "MINT")
    assert label is not None and label.key is None
