export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", ...children: (string | Node | null | false)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.append(...children.filter((c): c is string | Node => c !== null && c !== false));
  return e;
}

export function button(text: string, cls: string, action: (b: HTMLButtonElement) => void): HTMLButtonElement {
  const b = el("button", cls, text);
  b.type = "button";
  b.onclick = () => action(b);
  return b;
}

/** A labelled input. The hint sits under the label so it is read before typing. */
export function field(label: string, input: HTMLElement, hint = ""): HTMLLabelElement {
  return el("label", "field", el("span", "", label), hint && el("small", "", hint), input);
}

export function moneyInput(value: number | null, change: (v: number | null) => void): HTMLElement {
  const input = el("input");
  Object.assign(input, { type: "text", inputMode: "decimal", autocomplete: "off", placeholder: "0.00", value: value === null ? "" : value.toFixed(2) });
  input.oninput = () => change(parseMoney(input.value));
  return el("span", "money", "$", input);
}

export function parseMoney(text: string): number | null {
  const clean = text.replace(/[$,\s]/g, "");
  return /^\d+(\.\d{0,2})?$/.test(clean) || /^\.\d{1,2}$/.test(clean) ? Number(clean) : null;
}

export function thumb(url: string | null): HTMLElement {
  const box = el("div", "art");
  if (url) {
    const img = el("img");
    Object.assign(img, { src: url, alt: "", loading: "lazy", onerror: () => img.remove() });
    box.append(img);
  }
  return box;
}

export const gradeBadge = (grade: string | null | undefined) => grade ? el("span", "grade", el("b", "", grade), " Graded") : null;

/** One panel that slides up from the bottom. Opening another replaces what is in it. */
export class Sheet {
  private dialog = el("dialog", "sheet");
  private closed: () => void = () => {};

  constructor() {
    this.dialog.addEventListener("click", (e) => { if (e.target === this.dialog) this.close(); });
    this.dialog.addEventListener("close", () => this.closed());
    document.body.append(this.dialog);
  }

  show(title: string, content: (Node | null | false)[], options: { back?: () => void } = {}) {
    const heading = el("h2", "", title);
    heading.tabIndex = -1;
    const shut = button("Close", "text", () => this.close());
    this.dialog.replaceChildren(
      el("header", "", options.back ? button("Back", "text", options.back) : el("span"), shut),
      el("div", "body", heading, ...content));
    this.dialog.setAttribute("aria-label", title);
    if (!this.dialog.open) this.dialog.showModal();
    this.dialog.scrollTop = 0;
    heading.focus();
  }

  onClose(f: () => void) { this.closed = f; }
  close() { if (this.dialog.open) this.dialog.close(); }
  get open() { return this.dialog.open; }
}

let timer = 0;
export function toast(text: string) {
  const t = document.getElementById("toast")!;
  t.textContent = text;
  // As a popover it also shows above an open sheet.
  t.hidePopover?.();
  t.showPopover?.();
  clearTimeout(timer);
  timer = window.setTimeout(() => t.hidePopover?.(), 3500);
}
