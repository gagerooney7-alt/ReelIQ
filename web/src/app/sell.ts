import { api } from "#backend";
import { ApiError, type Ebay, type Plan } from "./api";
import { button, el, field, gradeBadge, moneyInput, thumb, toast, type Sheet } from "./dom";
import { cardKey, money, percent, priceSource } from "./format";
import { keeps, site, SITES } from "./sites";
import type { Saved, Store } from "./store";

const OPTION = {
  quick: ["Sell it fast", "Lower than most recent sales"],
  fair: ["Fair price", "What it usually sells for"],
  patient: ["Wait for more", "Higher than most recent sales"],
} as const;
const CONDITIONS = [["Near mint or better", "Looks new"], ["Excellent", "Light wear"], ["Very good", "Clear wear"], ["Poor", "Creases or damage"]];
const RESUME = "reeliq.selling"; // the card being sold while the seller is away signing in to eBay

/** Walks someone through selling one card: price, place, details, and for eBay a final check. */
export class SellFlow {
  private plan: Plan | null = null;
  private price: number | null = null;
  private card!: Saved;
  private form = { photos: [] as File[], condition: "", zip: localStorage.getItem("reeliq.zip") ?? "", postage: 0 as number | null, title: "", description: "", cert: "" };
  private canPost = false; // eBay posting is set up on this server

  constructor(private sheet: Sheet, private store: Store, private ebay: () => Promise<Ebay>, private done: () => void) {}

  async start(card: Saved) {
    this.card = card;
    this.price = null;
    this.form = { ...this.form, photos: [], condition: "", cert: card.graded?.cert ?? "" };
    const account = this.ebay().then((a) => { this.canPost = a.available; }, () => {});
    this.sheet.show("Choose your price", [el("p", "muted", "Checking recent prices")]);
    try {
      this.plan = await api.plan(card.card.id, card.graded);
    } catch (e) {
      this.sheet.show("Choose your price", [this.problem(e), el("div", "actions", button("Try again", "primary", () => void this.start(card)))]);
      return;
    }
    await account;
    this.form.title = this.plan.title;
    this.form.description = this.plan.description;
    this.price = (this.plan.options.find((o) => o.key === "fair") ?? this.plan.options[0])?.price ?? null;
    this.choosePrice();
  }

  /** Carry on after the trip to eBay's sign-in page. */
  resume(): boolean {
    const key = sessionStorage.getItem(RESUME);
    sessionStorage.removeItem(RESUME);
    const card = key && this.store.cards.find((c) => cardKey(c.card.id, c.graded) === key);
    if (card) void this.start(card);
    return !!card;
  }

  private summary() {
    const { card, graded } = this.card;
    return el("div", "mini", thumb(card.image), el("div", "", el("b", "", card.name), gradeBadge(graded?.grade)));
  }

  private problem(e: unknown) {
    const p = el("p", "problem", e instanceof ApiError ? e.message : "Something went wrong. Try again.");
    p.setAttribute("role", "alert");
    return p;
  }

  private choosePrice() {
    const plan = this.plan!, next = button("Next: where to sell", "primary", () => this.choosePlace());
    const own = !plan.options.some((o) => o.price === this.price);
    const custom = moneyInput(own ? this.price : null, (v) => { this.price = v; radio("own").checked = true; ready(); });
    const ready = () => { next.disabled = !this.price; };
    const radio = (key: string) => choices.querySelector<HTMLInputElement>(`input[value="${key}"]`)!;
    const choice = (key: string, title: string, note: string, right: Node | null, pick: () => void, on: boolean) => {
      const input = el("input");
      Object.assign(input, { type: "radio", name: "price", value: key, checked: on });
      input.onchange = () => { pick(); ready(); };
      return el("label", "choice", input, el("span", "", el("b", "", title), el("small", "", note)), right);
    };
    const choices = el("div", "choices",
      ...plan.options.map((o) => choice(o.key, OPTION[o.key][0],
        `${plan.options.length > 1 ? OPTION[o.key][1] : priceSource(plan, !!this.card.graded)}${o.sell_7d === null ? "" : `. ${percent(o.sell_7d)} predicted to sell in 7 days`}`,
        el("strong", "", money(o.price)), () => { this.price = o.price; }, o.price === this.price)),
      choice("own", "My own price", plan.options.length ? "Type any amount" : "Look at what others ask for the same card, then type your price",
        custom, () => { this.price = null; const i = custom.querySelector("input")!; i.focus(); i.dispatchEvent(new Event("input")); }, own));
    ready();
    const wear = plan.options.length && !this.card.graded ? " Worn or damaged cards sell for less." : "";
    const source = plan.basis === "sold_comps" ? `Based on ${plan.comps} recent sales of this card.`
      : plan.options.length ? "" : `${priceSource(plan, !!this.card.graded)}, so we won't guess one.`;
    this.sheet.show("Choose your price", [this.summary(), source || wear ? el("p", "muted", `${source}${wear}`.trim()) : null, choices, el("div", "actions", next)]);
  }

  private choosePlace() {
    const { card, graded } = this.card, price = this.price!;
    const list = SITES.filter((s) => s.accepts(card, graded)).map((s) => {
      const b = button("", "row place", () => void this.pick(s.key));
      const kept = s.key === "other" ? "" : s.key === "facebook" ? "No fee for local pickup" : `You keep about ${money(keeps(s.key, price))}`;
      b.append(el("span", "info", el("b", "", s.name), el("span", "", s.key === "ebay" && this.canPost ? "We post it for you" : s.note)), el("span", "kept", kept));
      return el("li", "", b);
    });
    this.sheet.show("Choose where to sell", [
      el("p", "muted", `Asking ${money(price)}. The amounts are after typical seller fees and before your own shipping cost.`),
      el("ul", "rows", ...list)], { back: () => this.choosePrice() });
  }

  private async pick(key: string) {
    if (key !== "ebay") return this.guide(key);
    let account: Ebay | null = null;
    try { account = await this.ebay(); } catch { /* copy and paste still works */ }
    if (account?.user) return this.details();
    if (!account?.available) return this.guide("ebay");
    this.sheet.show("Link your eBay account", [
      el("p", "", "Link once, then post and track your eBay listings from here. You sign in on eBay's own page, so we never see your password."),
      el("div", "actions",
        button("Link eBay", "primary", () => { sessionStorage.setItem(RESUME, cardKey(this.card.card.id, this.card.graded)); location.href = "/v1/ebay/link"; }),
        button("Copy and paste instead", "secondary", () => this.guide("ebay"))),
    ], { back: () => this.choosePlace() });
  }

  /** Sites that apps cannot post to: hand over the words and the price, then track the listing here. */
  private guide(key: string) {
    const s = site(key), other = key === "other", price = this.price!;
    let link = "", place = "";
    const copy = (label: string, text: string) => el("div", "copy", el("div", "", el("small", "", label), el("span", "", text)),
      button("Copy", "secondary", async (b) => {
        try { await navigator.clipboard.writeText(text); b.textContent = "Copied"; } catch { toast("Press and hold the text to copy it"); }
      }));
    const input = (change: (v: string) => void, placeholder: string) => {
      const i = el("input");
      Object.assign(i, { type: "text", placeholder, autocomplete: "off", maxLength: 300 });
      i.oninput = () => change(i.value.trim());
      return i;
    };
    const open = el("a", "button secondary", `Open ${s.name}`);
    Object.assign(open, { href: s.url ?? "", target: "_blank", rel: "noopener" });
    const add = button(other ? "Track this card" : "I've listed it", "primary", () => {
      if (other && !place) return toast("Say where you are offering it");
      this.store.addListing({ card: this.card.card, graded: this.card.graded, site: key, place: place || null, price, url: /^https:\/\//.test(link) ? link : null });
      this.sheet.close();
      this.done();
      toast("Added to Selling");
    });
    this.sheet.show(other ? "Trade or sell elsewhere" : `List it on ${s.name}`, [
      this.summary(),
      other ? field("Where are you offering it?", input((v) => { place = v; }, "Saturday card show"), "A card show, a friend, or another app.") : null,
      other ? null : el("p", "muted", `${key === "ebay" ? "" : `We can't post to ${s.name} for you. `}Copy each part into your listing, and add your own photos of the front and back.`),
      copy("Title", this.plan!.title), copy("Description", this.plan!.description), copy("Price", price.toFixed(2)),
      other ? null : open,
      other ? null : field("Link to your listing (optional)", input((v) => { link = v; }, "https://"), "Lets you open it from the Selling tab."),
      el("div", "actions", add),
    ], { back: () => this.choosePlace() });
  }

  private details() {
    const f = this.form, { graded } = this.card;
    const pictures = el("div", "photos");
    const draw = () => pictures.replaceChildren(...f.photos.map((p) => { const i = el("img"); i.src = URL.createObjectURL(p); i.alt = ""; i.onload = () => URL.revokeObjectURL(i.src); return i; }));
    const files = el("input", "sr");
    Object.assign(files, { type: "file", accept: "image/jpeg,image/png,image/webp", multiple: true });
    files.onchange = async () => {
      const chosen = [...(files.files ?? [])];
      files.value = "";
      for (const p of chosen) {
        try { f.photos = [...f.photos, await shrink(p)].slice(0, 6); } catch { error.textContent = "One of the photos could not be opened. Try another one."; }
      }
      draw();
    };
    const text = (value: string, change: (v: string) => void, extra: Partial<HTMLInputElement> = {}) => {
      const i = el("input");
      Object.assign(i, { type: "text", value, ...extra });
      i.oninput = () => change(i.value.trim());
      return i;
    };
    const condition = el("select");
    condition.append(new Option("Choose one", ""), ...CONDITIONS.map(([v, note]) => new Option(`${v} (${note.toLowerCase()})`, v, false, v === f.condition)));
    condition.onchange = () => { f.condition = condition.value; };
    const about = el("textarea");
    Object.assign(about, { value: f.description, rows: 3, maxLength: 4000 });
    about.oninput = () => { f.description = about.value.trim(); };
    const error = el("p", "problem");
    error.setAttribute("role", "alert");
    draw();
    for (const i of [condition, about]) i.addEventListener("input", () => { error.textContent = ""; });
    this.sheet.show("Your eBay listing", [
      this.summary(),
      el("div", "field", el("span", "", "Photos of your card"), el("small", "", "Take one of the front and one of the back, in good light. Buyers want to see the exact card."),
        pictures, el("label", "button secondary", "Add photos", files)),
      graded ? field("Certificate number", text(f.cert, (v) => { f.cert = v; }, { inputMode: "numeric", maxLength: 20 }), "Check it against the case. Our reading can be wrong. Leave it empty if you're not sure.")
        : field("Condition", condition, "If it isn't like new, consider going back and asking less."),
      field("Shipping the buyer pays", moneyInput(f.postage, (v) => { f.postage = v; }), "Enter 0 for free shipping. You pay the postage either way."),
      field("Your ZIP code", text(f.zip, (v) => { f.zip = v; }, { inputMode: "numeric", maxLength: 5, autocomplete: "postal-code" }), "eBay shows buyers roughly where it ships from."),
      field("Title", text(f.title, (v) => { f.title = v; }, { maxLength: 80 })),
      field("Description", about),
      error,
      el("div", "actions", button("Next: check your listing", "primary", () => {
        error.textContent = !f.photos.length ? "Add at least one photo." : !graded && !f.condition ? "Choose the card's condition."
          : f.postage === null ? "Enter a shipping amount, or 0." : !/^\d{5}$/.test(f.zip) ? "Enter your 5-digit ZIP code." : f.title.length < 5 ? "Enter a title." : !f.description ? "Enter a description." : "";
        if (!error.textContent) this.review();
      })),
    ], { back: () => this.choosePlace() });
  }

  private review(problem: unknown = null) {
    const f = this.form, { card, graded } = this.card, price = this.price!;
    const line = (k: string, v: string) => el("div", "", el("dt", "", k), el("dd", "", v));
    const post = button(`List on eBay for ${money(price)}`, "primary", async () => {
      post.disabled = true;
      post.textContent = "Listing on eBay";
      const form = new FormData();
      const values: Record<string, string> = { card_id: String(card.id), price: String(price), title: f.title, description: f.description,
        postal_code: f.zip, postage: String(f.postage), grade: graded?.grade ?? "", ...(graded ? (f.cert ? { cert: f.cert } : {}) : { condition: f.condition }) };
      for (const [k, v] of Object.entries(values)) form.append(k, v);
      for (const p of f.photos) form.append("photos", p);
      try {
        await api.post(form);
        localStorage.setItem("reeliq.zip", f.zip);
        this.sheet.close();
        this.done();
        toast("Your card is live on eBay");
      } catch (e) { this.review(e); }
    });
    this.sheet.show("Check your listing", [
      this.summary(),
      el("dl", "review", line("Title", f.title), line("Price", money(price)), line("Shipping", f.postage ? `${money(f.postage)}, paid by the buyer` : "Free for the buyer"),
        line("Condition", graded ? `${graded.grade} graded` : f.condition), ...(graded ? [line("Certificate", f.cert || "Not given")] : []), line("Photos", String(f.photos.length)), line("Returns", "Not accepted"),
        line("You keep about", `${money(keeps("ebay", price))} before shipping`)),
      el("p", "muted", "This puts a real listing on your eBay account. If someone buys the card, you agree to send it. eBay may charge listing fees."),
      problem ? this.problem(problem) : null,
      el("div", "actions", post),
    ], { back: () => this.details() });
  }
}

/** Phone photos are huge and carry the place they were taken. Redrawing them at 1600 px fixes both before upload. */
async function shrink(file: File): Promise<File> {
  const image = await createImageBitmap(file), k = Math.min(1, 1600 / Math.max(image.width, image.height));
  const canvas = el("canvas");
  canvas.width = Math.round(image.width * k);
  canvas.height = Math.round(image.height * k);
  canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.9));
  if (!blob) throw new Error("photo");
  return new File([blob], "card.jpg", { type: "image/jpeg" });
}
