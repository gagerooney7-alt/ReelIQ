import "./style.css";
import { Collection } from "./app/collection";
import { Scanner } from "./app/scanner";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const live = $("live"), toggle = $<HTMLButtonElement>("toggle"), notice = $("notice");
const collection = new Collection($("saved"));
let paused = false, started = false, ready = false, online = true;

const scanner = new Scanner($<HTMLVideoElement>("camera"), $<HTMLCanvasElement>("overlay"), [live, $("counter"), toggle, $("open")], {
  onCount: (n) => { $("count").textContent = String(n); },
  onService: (v) => { online = v; refresh(); },
  onReady: () => { ready = true; refresh(); },
});

function refresh() {
  document.body.dataset.state = !started ? "idle" : paused ? "paused" : "live";
  live.textContent = paused ? "PAUSED" : "LIVE";
  toggle.setAttribute("aria-label", paused ? "Resume scanning" : "Pause scanning");
  if (!started) return;
  notice.textContent = !ready ? "Starting scanner" : !online ? "Can't reach the pricing service. Retrying." : "";
}

async function start() {
  $("problem").textContent = "";
  try {
    await scanner.start();
    started = true;
    refresh();
  } catch (e) {
    $("problem").textContent = explain((e as DOMException).name);
  }
}

function explain(name: string): string {
  if (name === "NotAllowedError") return "Camera access is off. Allow it for this site in your browser settings, then try again.";
  if (name === "NotFoundError") return "No camera was found on this device.";
  if (name === "NotReadableError") return "Another app is using the camera. Close it, then try again.";
  if (name === "InsecureContext") return "The camera only works over HTTPS. Open this page with an https:// address.";
  return "The camera could not start. Try again.";
}

$("start").onclick = () => void start();
toggle.onclick = async () => {
  paused = !paused;
  if (paused) scanner.pause(); else await scanner.resume();
  refresh();
};
$("overlay").onclick = (e) => {
  const t = scanner.hit(e.offsetX, e.offsetY);
  if (!t?.result) return;
  collection.add(t.result);
  scanner.markSaved(t.id);
  navigator.vibrate?.(15);
};
$("open").onclick = () => {
  scanner.pause();
  $("collection").hidden = false;
  void collection.open();
};
$("close").onclick = () => {
  $("collection").hidden = true;
  if (started && !paused) void scanner.resume();
};
document.addEventListener("visibilitychange", () => {
  if (!started || paused || !$("collection").hidden) return;
  if (document.hidden) scanner.pause(); else void scanner.resume();
});

refresh();
// Skip the start screen when camera access was already granted.
navigator.permissions?.query({ name: "camera" as PermissionName })
  .then((p) => { if (p.state === "granted") void start(); }).catch(() => {});
