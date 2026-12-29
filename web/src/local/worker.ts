/** One script for both background jobs, so that the large vision library is downloaded once. */
import { start } from "../vision/worker";
import { serve, type Files } from "./recognizer";

self.onmessage = ({ data }: MessageEvent<{ job: "scan"; port: MessagePort } | { job: "recognize"; port: MessagePort; files: Files }>) => {
  if (data.job === "scan") start(data.port);
  else serve(data.files, data.port).catch((e) => { console.error(e); (self as unknown as Worker).postMessage({ failed: String(e) }); });
};
