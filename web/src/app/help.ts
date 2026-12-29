import { button, el, type Sheet } from "./dom";

/** What the colors and labels mean, in the order people meet them. */
export function helpSheet(sheet: Sheet) {
  const row = (cls: string, title: string, text: string) => el("li", "", el("i", `swatch ${cls}`), el("div", "", el("b", "", title), el("span", "", text)));
  sheet.show("How it works", [
    el("ol", "steps",
      el("li", "", "Lay your cards flat with a small gap between them, or open a binder page."),
      el("li", "", "Hold your phone above them. A price appears on each card."),
      el("li", "", "Tap a card to save it or sell it.")),
    el("h3", "", "What the outlines mean"),
    el("ul", "legend",
      row("high", "Green", "65% or better chance of selling within 7 days"),
      row("medium", "Yellow", "35% to 64%"),
      row("low", "Red", "Less than 35%"),
      row("none", "White", "Price only. We don't have enough real sales to predict the chance yet"),
      row("thin", "Thin outline", "Still working out which card it is"),
      row("graded", "White label", "A graded card, with its grade. The price is for that grade")),
    el("h3", "", "If a card isn't recognized"),
    el("ul", "tips", el("li", "", "Move closer, so it fills more of the screen."), el("li", "", "Tilt it away from lights to avoid glare."),
      el("li", "", "Use a background that is a different color from the card's edge."), el("li", "", "Pokémon, Magic and Yu-Gi-Oh! cards are supported so far.")),
    el("div", "actions", button("Got it", "primary", () => sheet.close())),
  ]);
}
