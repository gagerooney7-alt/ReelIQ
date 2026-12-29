import type { FromWorker, LiveTrack, ToWorker } from "../types";
import { Overlay } from "./overlay";

const FRAME_GAP = 32; // fastest analysis rate, in ms per frame; the overlay draws at display rate
const PHOTO_GAP = 150; // a photo does not change, so it needs fewer looks

export type ScannerEvents = {
  onCount(total: number): void;
  onService(online: boolean): void;
  onReady(): void;
  onFailed(): void; // the background worker could not be loaded
};

/** Pumps camera frames to the vision worker and its results to the overlay. */
export class Scanner {
  private worker: Worker | null = null;
  private photo: HTMLCanvasElement | null = null; // scanned in place of the camera
  private overlay: Overlay;
  private stream: MediaStream | null = null;
  private busy = true; // until the worker has loaded
  private running = false;
  private wanted = false; // whether the camera should be on; starting it takes a moment, and that can change meanwhile
  private lastSent = 0;
  private gap = FRAME_GAP;
  private seen = new Set<string>();

  constructor(private video: HTMLVideoElement, canvas: HTMLCanvasElement, controls: HTMLElement[], private events: ScannerEvents, boot: () => Promise<Worker>) {
    this.overlay = new Overlay(canvas, controls);
    boot().then((w) => {
      this.worker = w;
      w.onmessage = ({ data }: MessageEvent<FromWorker>) => this.receive(data);
    }).catch(() => events.onFailed());
  }

  /** Scan a photo instead of the camera, or with null go back to the camera. */
  async use(file: File | null, canvas: HTMLCanvasElement) {
    this.pause();
    this.send({ type: "reset" });
    this.overlay.clear();
    this.overlay.whole = !!file;
    this.photo = null;
    canvas.hidden = !file;
    if (!file) return;
    const image = new Image(); // unlike createImageBitmap, this opens every format the phone can show, the right way up
    image.src = URL.createObjectURL(file);
    try {
      await image.decode();
      const k = Math.min(1, 2400 / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.round(image.naturalWidth * k);
      canvas.height = Math.round(image.naturalHeight * k);
      const ctx = canvas.getContext("2d")!;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      this.photo = canvas;
      this.stream?.getTracks().forEach((t) => t.stop());
      this.stream = this.video.srcObject = null;
    } finally {
      URL.revokeObjectURL(image.src);
    }
  }

  async start() {
    this.wanted = true;
    if (this.photo) return this.run();
    if (!navigator.mediaDevices?.getUserMedia) throw new DOMException("", "InsecureContext");
    this.stream ??= await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 },
        // Use the camera's own picture. Otherwise some browsers crop portrait video to a square.
        resizeMode: { ideal: "none" },
      } as MediaTrackConstraints,
    });
    this.video.srcObject = this.stream;
    try {
      await this.video.play();
    } catch (e) {
      if (this.wanted) throw e; // otherwise it was paused before it got going
    }
    if (!this.wanted) return this.video.pause();
    this.run();
  }

  private run() {
    if (this.running) return;
    this.running = true;
    this.loop();
  }

  pause() {
    this.wanted = this.running = false;
    this.video.pause();
  }

  async resume() {
    if (this.wanted) return;
    // iOS ends camera tracks while the app is in the background.
    if (this.stream?.getTracks().some((t) => t.readyState === "ended")) this.stream = null;
    this.send({ type: "reset" });
    this.overlay.clear();
    await this.start();
  }

  hit(x: number, y: number): LiveTrack | null {
    return this.overlay.hit({ x, y });
  }

  markSaved(id: number) {
    this.overlay.markSaved(id);
    if (!this.running) this.overlay.draw();
  }

  private loop = () => {
    if (!this.running) return;
    this.overlay.draw();
    void this.pump();
    requestAnimationFrame(this.loop);
  };

  private async pump() {
    const now = performance.now();
    if (this.busy || now - this.lastSent < this.gap || (!this.photo && this.video.readyState < 2)) return;
    this.busy = true;
    this.lastSent = now;
    try {
      const bitmap = await createImageBitmap(this.photo ?? this.video);
      this.send({ type: "frame", bitmap, time: now }, [bitmap]);
    } catch {
      this.busy = false; // the video was not ready; try again next tick
    }
  }

  private receive(m: FromWorker) {
    if (m.type === "ready") { this.busy = false; this.events.onReady(); }
    else if (m.type === "service") this.events.onService(m.online);
    else {
      this.busy = false;
      // Keep analysis under about half the time, so slower phones stay cool and responsive.
      this.gap = 0.9 * this.gap + 0.1 * Math.max(this.photo ? PHOTO_GAP : FRAME_GAP, m.ms * 2);
      if (!this.running) return;
      this.overlay.update(m.tracks, m.width, m.height, m.time);
      const before = this.seen.size;
      for (const { result: r } of m.tracks) if (r?.card) this.seen.add(`${r.card.id} ${r.graded?.grade ?? ""}`);
      if (this.seen.size !== before) this.events.onCount(this.seen.size);
    }
  }

  private send(m: ToWorker, transfer: Transferable[] = []) {
    this.worker?.postMessage(m, transfer);
  }
}
