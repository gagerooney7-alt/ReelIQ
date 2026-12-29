import type { CardResult, Market } from "../types";
import { money, percent, priceSource, tier } from "./format";

type Saved = Market & { card: CardResult["card"]; savedAt: number };
const KEY = "reeliq.collection.v1";

export class Collection {
  private items: Saved[] = load();

  constructor(private root: HTMLElement) {}

  add(r: CardResult) {
    this.items = [{ card: r.card, price: r.price, sell_7d: r.sell_7d, savedAt: Date.now() },
      ...this.items.filter((i) => i.card.id !== r.card.id)];
    this.persist();
  }

  async open() {
    this.render();
    await Promise.all(this.items.map(async (item) => {
      try {
        const res = await fetch(`/v1/cards/${item.card.id}/market`);
        if (res.ok) Object.assign(item, (await res.json()) as Market);
      } catch { /* offline: keep showing the saved price */ }
    }));
    this.persist();
    this.render();
  }

  private remove(id: number) {
    this.items = this.items.filter((i) => i.card.id !== id);
    this.persist();
    this.render();
  }

  private persist() {
    localStorage.setItem(KEY, JSON.stringify(this.items));
  }

  private render() {
    const priced = this.items.filter((i) => i.price.value !== null);
    const total = priced.reduce((s, i) => s + i.price.value!, 0);
    const summary = el("div", "total", el("strong", "", money(this.items.length && !priced.length ? null : total)),
      el("span", "", `${this.items.length} ${this.items.length === 1 ? "card" : "cards"}`));
    if (!this.items.length) {
      this.root.replaceChildren(el("p", "empty", "No saved cards yet. Tap a priced card in the scanner to save it here."));
      return;
    }
    this.root.replaceChildren(summary, el("ul", "cards", ...this.items.map((i) => this.row(i))));
  }

  private row(i: Saved): HTMLElement {
    const art = el("div", "art");
    if (i.card.image) {
      const img = document.createElement("img");
      img.src = i.card.image;
      img.alt = "";
      img.loading = "lazy";
      img.onerror = () => img.remove();
      art.append(img);
    }
    const chance = el("span", `chance ${tier(i.sell_7d.probability)}`, `${percent(i.sell_7d.probability)} predicted to sell in 7 days`);
    const remove = el("button", "remove", "Remove") as HTMLButtonElement;
    remove.setAttribute("aria-label", `Remove ${i.card.name}`);
    remove.onclick = () => this.remove(i.card.id);
    return el("li", "", art,
      el("div", "info", el("b", "", i.card.name),
        el("span", "", [i.card.set, i.card.number && `#${i.card.number}`].filter(Boolean).join(" · ")), remove),
      el("div", "value", el("strong", "", money(i.price.value)), el("span", "", priceSource(i)), chance));
  }
}

function load(): Saved[] {
  try { return JSON.parse(localStorage.getItem(KEY) ?? "[]"); } catch { return []; }
}

function el(tag: string, cls: string, ...children: (string | Node)[]): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.append(...children);
  return e;
}
