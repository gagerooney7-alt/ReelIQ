/**
 * Where recognition and prices come from. This one asks the server. The version that runs entirely on the
 * phone (`npm run build:solo`) uses src/local/backend.ts in its place, with the same exports.
 */
export { api } from "./api";

export type Progress = { loaded: number; total: number };

export const about = { chance: "This appears once enough real sales have been tracked.", start: "", offline: "Can't reach the pricing service. Retrying.", games: "Pokémon, Magic and Yu-Gi-Oh! cards are supported so far.", blocked: "" };

/** Starts the scanner's background worker. */
export async function boot(_: (p: Progress) => void): Promise<Worker> {
  return new Worker(new URL("../vision/main.ts", import.meta.url), { type: "module" });
}
