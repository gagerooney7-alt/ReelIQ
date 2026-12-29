import type { CardResult } from "../types";
import { api } from "#backend";
import { button, el, field, gradeBadge, moneyInput, thumb, toast, type Sheet } from "./dom";
import { cardLine, chanceText, money, priceSource, tier } from "./format";
import type { Saved, Store } from "./store";

export type Go = { sell(card: Saved): void; tab(name: "scan" | "cards" | "selling"): void };

/** What a tap on a card opens, both in the scanner and in My cards. */
export function cardSheet(sheet: Sheet, store: Store, r: CardResult | Saved, go: Go, changed: () => void) {
  const { card, graded } = r;
  if (!card || (graded && !graded.grade)) return unread(sheet, r);
  const saved = store.find(card.id, graded);
  const p = r.sell_7d.probability;
  sheet.show(card.name, [
    el("div", "hero", thumb(card.image), el("div", "",
      gradeBadge(graded?.grade), el("span", "muted", cardLine(card)),
      el("strong", "price", money(r.price.value)), el("span", "muted", `${priceSource(r.price, !!graded)}.`))),
    el("p", `chance ${tier(p)}`, chanceText(p)),
    saved ? field("What you paid", moneyInput(saved.paid, (v) => { saved.paid = v; store.persist(); changed(); }), "Used to work out your profit when it sells.") : null,
    el("div", "actions",
      button("Sell this card", "primary", () => go.sell(store.save(r)!)),
      saved
        ? button("Remove from My cards", "danger", () => { store.remove(saved); sheet.close(); changed(); toast(`${card.name} removed`); })
        : button("Save to My cards", "secondary", () => { store.save(r); sheet.close(); changed(); toast("Saved to My cards"); })),
  ]);
}

function unread(sheet: Sheet, r: CardResult | Saved) {
  const grade = r.graded?.grade;
  sheet.show(grade ? `Graded card, ${grade}` : "Graded card", [
    el("p", "", grade
      ? "We read the grade, but not which card is inside. Hold the camera straight above it so the whole case is in view, and tilt it away from any glare."
      : "This card is in a grading case, but its label is too small or shiny to read from here. Move closer until the label is sharp. We show no price until then, because graded and ungraded prices can be very different."),
    el("div", "actions", button("Keep scanning", "primary", () => sheet.close())),
  ]);
}

export class CardsTab {
  constructor(private root: HTMLElement, private store: Store, private sheet: Sheet, private go: Go, private listed: (c: Saved) => boolean) {}

  async open() {
    this.render();
    await Promise.all(this.store.cards.map(async (c) => {
      try { Object.assign(c, await api.market(c.card.id, c.graded)); } catch { /* offline: keep the last known price */ }
    }));
    this.store.persist();
    this.render();
  }

  render() {
    const { cards } = this.store;
    if (!cards.length) {
      this.root.replaceChildren(el("div", "empty", el("h2", "", "No cards saved yet"),
        el("p", "", "Scan your cards, then tap one to save it here."),
        button("Scan cards", "primary", () => this.go.tab("scan"))));
      return;
    }
    const priced = cards.filter((c) => c.price.value !== null), missing = cards.length - priced.length;
    this.root.replaceChildren(
      el("div", "total", el("span", "", "Your cards are worth about"),
        el("strong", "", money(priced.length ? priced.reduce((s, c) => s + c.price.value!, 0) : null)),
        el("span", "", `${cards.length} ${cards.length === 1 ? "card" : "cards"}${missing ? `, ${missing} without a price` : ""}`)),
      el("ul", "rows", ...cards.map((c) => this.row(c))));
  }

  private row(c: Saved) {
    const listed = this.listed(c);
    const open = button("", "row", () => cardSheet(this.sheet, this.store, c, this.go, () => this.render()));
    open.append(thumb(c.card.image),
      el("span", "info", el("b", "", c.card.name), gradeBadge(c.graded?.grade), el("span", "", cardLine(c.card)), listed && el("span", "chip", "For sale")),
      el("span", "value", el("strong", "", money(c.price.value)),
        c.sell_7d.probability !== null && el("span", `chance ${tier(c.sell_7d.probability)}`, `${Math.round(c.sell_7d.probability * 100)}% in 7 days`)));
    return el("li", "", open);
  }
}
