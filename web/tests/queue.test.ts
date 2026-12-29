import { expect, it } from "vitest";
import type { CardResult } from "../src/types";
import { RecognitionQueue } from "../src/vision/queue";

const look = (seed: number, sharpness = 100) => ({ hash: new Uint8Array(32).map((_, i) => (seed * 37 * (i + 1)) & 255), sharpness });
const card = (id: number, confidence: number) => ({ card: { id }, confidence }) as CardResult;

it("trusts one sure answer, but needs two agreeing unsure ones", () => {
  const q = new RecognitionQueue();
  q.due([1, 2], 0, 4);
  q.offer(1, look(1), 0); q.answer(1, card(10, 0.9), 100);
  expect(q.result(1)?.card.id).toBe(10);
  q.offer(2, look(2), 0); q.answer(2, card(20, 0.7), 100);
  expect(q.result(2)).toBeNull();
  expect(q.offer(2, look(2), 150)).toBe(true);
  q.answer(2, card(20, 0.7), 200);
  expect(q.result(2)?.card.id).toBe(20);
});

it("does not resend an unchanged view that already failed", () => {
  const q = new RecognitionQueue();
  expect(q.offer(1, look(3), 0)).toBe(true);
  q.answer(1, null, 100);
  expect(q.offer(1, look(3), 900)).toBe(false);
  expect(q.offer(1, look(3, 200), 1200)).toBe(true);
});

it("recognises a returning card from cache without a request", () => {
  const q = new RecognitionQueue();
  q.offer(1, look(4), 0); q.answer(1, card(40, 0.95), 100);
  expect(q.offer(9, look(4), 9000)).toBe(false);
  expect(q.result(9)?.card.id).toBe(40);
});

it("never has two requests open for one card", () => {
  const q = new RecognitionQueue();
  expect(q.due([1], 0, 4)).toEqual([1]);
  q.offer(1, look(5), 0);
  expect(q.due([1], 5000, 4)).toEqual([]);
});
