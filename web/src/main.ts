import { about, boot, type Progress } from "#backend";
import "./style.css";
import { CardsTab, cardSheet, type Go } from "./app/cards";
import { Sheet, toast } from "./app/dom";
import { helpSheet } from "./app/help";
import { Scanner } from "./app/scanner";
import { SellFlow } from "./app/sell";
import { SellingTab } from "./app/selling";
import { Store } from "./app/store";

type Tab = "scan" | "cards" | "selling";
const PAGES = { scan: "scanner", cards: "cards", selling: "selling" } as const;
const LEARNED = "reeliq.learned"; // set once someone has tapped a card, which ends the hints

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const live = $("live"), toggle = $<HTMLButtonElement>("toggle"), notice = $("notice");
let paused = false, started = false, ready = false, online = true, failed = false, photo = false, found = 0, loading = 0, tab: Tab = "scan";

const store = new Store(), sheet = new Sheet();
const go: Go = { tab: show, sell: (card) => void flow.start(card) };
const selling = new SellingTab($("selling-list"), store, sheet, go);
const cards = new CardsTab($("cards-list"), store, sheet, go, (c) => selling.selling(c.card.id, c.graded));
const flow = new SellFlow(sheet, store, () => selling.ebay(), () => show("selling"));

const scanner = new Scanner($<HTMLVideoElement>("camera"), $<HTMLCanvasElement>("overlay"), [live, $("counter"), $("help"), toggle, $("another"), $("leave"), notice], {
  onCount: (n) => { found = n; $("count").textContent = String(n); refresh(); },
  onService: (v) => { online = v; refresh(); },
  onReady: () => { ready = true; refresh(); },
  onFailed: () => { failed = true; refresh(); },
}, () => boot((p: Progress) => {
  const now = Math.min(99, Math.floor((100 * p.loaded) / p.total));
  if (now !== loading) { loading = now; refresh(); }
}));

function refresh() {
  document.body.dataset.state = !started ? "idle" : paused ? "paused" : "live";
  document.body.toggleAttribute("data-photo", photo);
  live.textContent = photo ? "PHOTO" : paused ? "PAUSED" : "LIVE";
  $("load").textContent = failed ? about.offline : ready || !loading ? about.start && !ready ? about.start : "" : `Loading the card library, ${loading}%. ${about.start}`;
  toggle.setAttribute("aria-label", paused ? "Resume scanning" : "Pause scanning");
  if (!started) return;
  notice.textContent = failed ? about.offline : !ready ? loading ? `Loading the card library, ${loading}%` : "Starting scanner" : !online ? about.offline
    : localStorage.getItem(LEARNED) ? "" : found ? "Tap a card to save or sell it" : photo ? "Looking for cards" : "Point the camera at your cards";
}

/** The camera runs only while the scanner is in front of the user. */
function camera() {
  if (!started) return;
  if (tab === "scan" && !paused && !sheet.open && !document.hidden) scanner.resume().catch(lost); else scanner.pause();
}

function show(next: Tab) {
  sheet.close();
  tab = next;
  document.body.dataset.tab = tab;
  for (const [name, id] of Object.entries(PAGES)) $(id).hidden = name !== tab;
  for (const b of document.querySelectorAll<HTMLElement>("[data-go]")) {
    if (b.dataset.go === tab) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  }
  if (tab === "cards") {
    void cards.open();
    void selling.ebay().then(() => cards.render(), () => {}); // marks cards that are for sale on eBay
  }
  if (tab === "selling") void selling.open();
  camera();
}

async function start() {
  $("problem").textContent = "";
  try {
    await scanner.start();
    started = true;
    refresh();
    camera();
  } catch (e) {
    $("problem").textContent = explain((e as DOMException).name);
  }
}

/** The camera did not come back, for example because access was taken away: offer to start it again. */
function lost(e: unknown) {
  scanner.pause();
  started = false;
  refresh();
  $("problem").textContent = explain((e as DOMException).name);
}

function explain(name: string): string {
  if (about.blocked && (name === "NotAllowedError" || name === "InsecureContext")) return about.blocked;
  if (name === "NotAllowedError") return "Camera access is off. Allow it for this site in your browser settings, then try again.";
  if (name === "NotFoundError") return "No camera was found on this device.";
  if (name === "NotReadableError") return "Another app is using the camera. Close it, then try again.";
  if (name === "InsecureContext") return "The camera only works over HTTPS. Open this page with an https:// address.";
  return "The camera could not start. Try again.";
}

$("start").onclick = () => void start();
for (const input of document.querySelectorAll<HTMLInputElement>("input[data-photo-input]")) input.onchange = async () => {
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  $("problem").textContent = "";
  try {
    await scanner.use(file, $<HTMLCanvasElement>("photo"));
    photo = true;
    paused = false;
    await start();
  } catch { await leave(); $("problem").textContent = "That photo could not be opened. Try another one."; }
};
$("leave").onclick = async () => { await leave(); void start(); };

/** Back from a photo to the start screen. */
async function leave() {
  await scanner.use(null, $<HTMLCanvasElement>("photo"));
  photo = started = false;
  refresh();
}
$("help").onclick = () => { helpSheet(sheet); camera(); };
toggle.onclick = () => { paused = !paused; refresh(); camera(); };
$("overlay").onclick = (e) => {
  const t = scanner.hit(e.offsetX, e.offsetY);
  if (!t?.result) return;
  const r = t.result;
  navigator.vibrate?.(15);
  localStorage.setItem(LEARNED, "1");
  refresh();
  cardSheet(sheet, store, r, go, () => { if (r.card && store.find(r.card.id, r.graded)) scanner.markSaved(t.id); });
  camera();
};
for (const b of document.querySelectorAll<HTMLElement>("[data-go]")) b.onclick = () => show(b.dataset.go as Tab);
sheet.onClose(camera);
document.addEventListener("visibilitychange", camera);

// Back from eBay's sign-in page.
const back = new URLSearchParams(location.search).get("ebay");
if (back) {
  history.replaceState(null, "", "/");
  show("selling");
  if (back === "linked") { toast("eBay is linked"); void flow.resume(); }
  else toast(back === "cancelled" ? "eBay was not linked" : "eBay could not be linked. Try again.");
} else {
  show("scan");
  // Skip the start screen when camera access was already granted.
  navigator.permissions?.query({ name: "camera" as PermissionName })
    .then((p) => { if (p.state === "granted") void start(); }).catch(() => {});
}
refresh();
