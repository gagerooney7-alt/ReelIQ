import type { Card, Graded } from "../types";
import { advise, type Advice } from "./advice";
import { api } from "#backend";
import { ApiError, type Ebay } from "./api";
import type { Go } from "./cards";
import { button, el, field, gradeBadge, moneyInput, thumb, toast, type Sheet } from "./dom";
import { ago, cardKey, cardLine, daysSince, money } from "./format";
import { keeps, site } from "./sites";
import type { Listing, Store } from "./store";

type Status = "active" | "sold" | "traded" | "ended";

/** One listing, wherever it is. */
type Item = {
  id: string; name: string; image: string | null; card: Card | null; graded: Graded | null; site: string; place: string;
  price: number | null; status: Status; since: number | null; ended: number | null; url: string | null; watchers: number | null;
  paid: number | null; advice: Advice; elsewhere: string | null; local: Listing | null;
};

export class SellingTab {
  private account: Ebay | null = null;
  private market = new Map<string, number | null>();
  private loading = false;

  constructor(private root: HTMLElement, private store: Store, private sheet: Sheet, private go: Go) {}

  /** The seller's eBay account. Fetched again only when something may have changed. */
  async ebay(fresh = false): Promise<Ebay> {
    if (!this.account || fresh) this.account = await api.ebay();
    return this.account;
  }

  async open() {
    this.loading = true;
    this.render();
    const active = this.store.listings.filter((l) => l.status === "active");
    await Promise.all([
      this.ebay(true).catch(() => {}),
      ...active.map(async (l) => {
        try {
          const { price } = await api.market(l.card.id, l.graded);
          // A guide value that ignores who graded the card is too rough to judge someone's price by.
          this.market.set(cardKey(l.card.id, l.graded), price.basis === "any_service_reference" ? null : price.value);
        } catch { /* offline: show the listing without advice */ }
      }),
    ]);
    this.loading = false;
    this.render();
  }

  /** Is this card for sale anywhere? */
  selling(id: number, graded: Graded | null): boolean {
    const key = cardKey(id, graded);
    return this.store.listings.some((l) => l.status === "active" && cardKey(l.card.id, l.graded) === key)
      || !!this.account?.listings.some((l) => l.status === "active" && l.card && `${l.card.id} ${l.grade ?? ""}` === key);
  }

  private items(): Item[] {
    const local = this.store.listings.map((l): Item => ({
      id: l.id, name: l.card.name, image: l.card.image, card: l.card, graded: l.graded, site: l.site, place: l.place ?? site(l.site).name,
      price: l.price, status: l.status, since: daysSince(l.listedAt), ended: l.endedAt, url: l.url, watchers: null,
      paid: l.status === "active" ? null : this.store.settle(l.id, l.card.id, l.graded, l.endedAt, l.status),
      advice: advise(l.price, this.market.get(cardKey(l.card.id, l.graded)) ?? null), elsewhere: null, local: l,
    }));
    const ebay = (this.account?.listings ?? []).map((l): Item => {
      const graded: Graded | null = l.grade ? { grade: l.grade, company: null, sure: true, cert: null } : null;
      const status = l.status === "unsold" ? "ended" : l.status, ended = l.ended_at ? Date.parse(l.ended_at) : null;
      return {
        id: l.id, name: l.card?.name ?? l.title, image: l.card?.image ?? l.image, card: l.card, graded, site: "ebay", place: "eBay",
        price: l.price, status, since: daysSince(l.listed_at), ended, url: l.url, watchers: l.watchers,
        paid: l.card && status === "sold" ? this.store.settle(l.id, l.card.id, graded, ended, status) : null,
        advice: advise(l.price, l.market), elsewhere: null, local: null,
      };
    });
    const all = [...ebay, ...local];
    for (const i of all) {
      if (i.status !== "active" || !i.card) continue;
      const gone = all.find((o) => o !== i && (o.status === "sold" || o.status === "traded") && o.card && cardKey(o.card.id, o.graded) === cardKey(i.card!.id, i.graded)
        && o.since !== null && i.since !== null && (o.ended ?? 0) > Date.now() - (i.since + 1) * 86_400_000);
      if (gone) i.elsewhere = gone.place;
    }
    return all;
  }

  render() {
    const items = this.items(), of = (...s: Status[]) => items.filter((i) => s.includes(i.status));
    const active = of("active").sort((a, b) => urgency(b) - urgency(a)), sold = of("sold", "traded").sort((a, b) => (b.ended ?? 0) - (a.ended ?? 0));
    const cash = sold.filter((i) => i.status === "sold"), known = cash.filter((i) => i.paid !== null && i.price !== null);
    const sum = (list: Item[]) => list.reduce((s, i) => s + (i.price ?? 0), 0);
    const stat = (label: string, value: string, note: string) => el("div", "", el("span", "", label), el("strong", "", value), el("small", "", note));
    const profit = known.reduce((s, i) => s + keeps(i.site, i.price!) - i.paid!, 0);
    const section = (title: string, list: Item[]) => list.length ? el("section", "", el("h3", "", title), el("ul", "rows", ...list.map((i) => this.row(i)))) : null;
    this.root.replaceChildren(...[
      this.accountBar(),
      items.length ? el("div", "stats",
        stat("For sale", money(sum(active)), count(active.length)),
        stat("Sold", money(sum(cash)), count(cash.length)),
        stat("Profit", known.length ? money(profit) : "N/A", !known.length ? "Add what you paid" : known.length < cash.length ? `From ${known.length} of ${cash.length} sales` : "After typical fees")) : null,
      section("For sale", active), section("Sold", sold), section("Not sold", of("ended")),
      items.length ? null : this.loading ? el("p", "muted pad", "Checking your listings") : this.empty(),
    ].filter((n): n is HTMLElement => n !== null));
  }

  private empty() {
    const has = this.store.cards.length > 0;
    return el("div", "empty", el("h2", "", "Nothing for sale yet"),
      el("ol", "steps", el("li", "", "Pick a card"), el("li", "", "Choose a realistic price"), el("li", "", "Post it, then follow it here")),
      button(has ? "Pick a card to sell" : "Scan a card first", "primary", () => this.go.tab(has ? "cards" : "scan")));
  }

  private accountBar() {
    const a = this.account;
    if (!a?.available) return null;
    if (!a.user) {
      const link = el("a", "button secondary", "Link eBay");
      link.href = "/v1/ebay/link";
      return el("div", "account", el("div", "", el("b", "", "Sell on eBay from here"), el("span", "", "Post, track and change prices in one place")), link);
    }
    return el("div", "account", el("div", "", el("b", "", `eBay linked: ${a.user}`), el("span", a.problem ? "problem" : "", a.problem ?? "Includes sales from the last 60 days")),
      button("Unlink", "text", () => this.unlink()));
  }

  private unlink() {
    this.sheet.show("Unlink eBay?", [
      el("p", "", "Your listings stay on eBay. They won't show here until you link again."),
      el("div", "actions", button("Unlink eBay", "danger", async () => {
        try { await api.unlink(); this.sheet.close(); void this.open(); } catch (e) { toast((e as ApiError).message); }
      }), button("Keep it linked", "secondary", () => this.sheet.close()))]);
  }

  private row(i: Item) {
    const b = button("", "row", () => (i.status === "active" ? this.manage(i) : this.past(i)));
    const active = i.status === "active";
    const when = active ? `Listed ${ago(i.since) || "recently"}` : i.status === "traded" ? "Traded" : i.status === "sold" ? `Sold ${ago(daysSince(i.ended))}` : "Not sold";
    const made = i.status === "sold" && i.paid !== null && i.price !== null ? keeps(i.site, i.price) - i.paid : null;
    b.append(thumb(i.image),
      el("span", "info", el("b", "", i.name), gradeBadge(i.graded?.grade), el("span", "", `${i.place} · ${when.toLowerCase()}`),
        !!i.watchers && active && el("span", "", `${i.watchers} ${i.watchers === 1 ? "person" : "people"} watching`),
        i.elsewhere !== null && el("span", "warn", `Sold on ${i.elsewhere}. If it's the same card, take this one down.`)),
      el("span", "value", el("strong", "", money(i.price)),
        active && el("span", `chip ${i.advice.state}`, i.advice.label),
        active && i.advice.suggest !== null && el("span", "", `Sells for about ${money(i.advice.suggest)}`),
        made !== null && el("span", made >= 0 ? "chance high" : "chance low", `${made >= 0 ? "Made" : "Lost"} about ${money(Math.abs(made))}`)));
    return el("li", "", b);
  }

  private head(i: Item) {
    return el("div", "mini", thumb(i.image), el("div", "", i.card && el("span", "muted", cardLine(i.card)), gradeBadge(i.graded?.grade),
      el("span", "", `${i.place}, ${money(i.price)}`)));
  }

  private manage(i: Item) {
    let price = i.advice.suggest ?? i.price;
    const ebay = !i.local, error = el("p", "problem");
    error.setAttribute("role", "alert");
    const run = async (b: HTMLButtonElement, action: () => Promise<unknown>, said: string) => {
      b.disabled = true;
      try { await action(); this.sheet.close(); toast(said); void this.open(); } catch (e) { b.disabled = false; error.textContent = e instanceof ApiError ? e.message : "Something went wrong. Try again."; }
    };
    const advice = i.advice.suggest === null ? (i.advice.state === "right" ? "Your price is in line with what this card sells for." : "There is no market price to compare with yet.")
      : `${i.advice.label}. This card sells for about ${money(i.advice.suggest)}.`;
    const change = button(ebay ? "Change price on eBay" : "Save new price", "primary", (b) => {
      if (!price) { error.textContent = "Enter a price."; return; }
      void run(b, async () => { if (ebay) await api.reprice(i.id, price!); else { i.local!.price = price!; this.store.persist(); } }, `Price changed to ${money(price)}`);
    });
    const open = i.url && el("a", "button secondary", `View on ${i.place}`);
    if (open) Object.assign(open, { href: i.url, target: "_blank", rel: "noopener" });
    const finish = (status: "sold" | "traded" | "ended", said: string) => (b: HTMLButtonElement) =>
      void run(b, async () => { Object.assign(i.local!, { status, endedAt: Date.now() }); this.store.persist(); }, said);
    this.sheet.show(i.name, [
      this.head(i), el("p", "", advice),
      field("Asking price", moneyInput(price, (v) => { price = v; }), ebay ? "" : `Change it on ${i.place} first, then save it here.`),
      error, el("div", "actions", change, open || null),
      el("div", "actions split", ...(ebay
        ? [button("Take it down", "danger", () => this.confirmEnd(i))]
        : [button("It sold", "secondary", () => this.sold(i)), button("I traded it", "secondary", finish("traded", "Moved to Sold")), button("I took it down", "secondary", finish("ended", "Moved to Not sold"))])),
    ]);
  }

  private confirmEnd(i: Item) {
    const error = el("p", "problem");
    this.sheet.show("Take it down from eBay?", [
      el("p", "", `${i.name} will no longer be for sale. You can list it again later.`), error,
      el("div", "actions", button("Take it down", "danger", async (b) => {
        b.disabled = true;
        try { await api.end(i.id); this.sheet.close(); toast("Taken down from eBay"); void this.open(); } catch (e) { b.disabled = false; error.textContent = (e as ApiError).message; }
      })),
    ], { back: () => this.manage(i) });
  }

  private sold(i: Item) {
    let price = i.price;
    this.sheet.show("Nice, it sold", [
      field("What did it sell for?", moneyInput(price, (v) => { price = v; })),
      el("div", "actions", button("Save sale", "primary", () => {
        if (!price) return toast("Enter the sale price");
        Object.assign(i.local!, { status: "sold", price, endedAt: Date.now() });
        this.store.persist();
        this.sheet.close();
        this.render();
        toast("Moved to Sold");
      })),
    ], { back: () => this.manage(i) });
  }

  private past(i: Item) {
    const sold = i.status === "sold", kept = sold && i.price !== null ? keeps(i.site, i.price) : null;
    const again = i.card && button("List again", "primary", () => {
      const c = this.store.find(i.card!.id, i.graded);
      const blank = { price: { value: null, basis: "none" as const, comps: 0, low: null, high: null }, sell_7d: { probability: null, low: null, high: null, kind: "model_prediction" as const, listings: 0, sales: 0, reason: null } };
      this.go.sell(c ?? this.store.save({ card: i.card, graded: i.graded, ...blank })!);
    });
    this.sheet.show(i.name, [
      this.head(i),
      kept !== null ? el("p", "", `You kept about ${money(kept)} after typical fees, before shipping.`) : null,
      sold && i.card ? field("What you paid", moneyInput(i.paid, (v) => { this.store.setPaid(i.id, v); i.paid = v; this.render(); }), "Shows your profit on this card.") : null,
      el("div", "actions", i.status === "ended" ? again : null,
        i.local && button("Remove from this list", "danger", () => { this.store.removeListing(i.local!); this.sheet.close(); this.render(); })),
    ]);
  }
}

const count = (n: number) => `${n} ${n === 1 ? "card" : "cards"}`;
const urgency = (i: Item) => (i.elsewhere ? 100 : 0) + (i.advice.state === "high" ? 10 : i.advice.state === "low" ? 9 : 0) + Math.min(1, (i.since ?? 0) / 100);
