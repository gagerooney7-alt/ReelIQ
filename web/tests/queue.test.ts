import { expect, it } from "vitest";
import type { CardResult } from "../src/types";
import { RecognitionQueue } from "../src/vision/queue";

const bits = (seed: number) => new Uint8Array(32).map((_, i) => (seed * 37 * (i + 1)) & 255);
const look = (seed: number, sharpness = 100, around = 0, labelInView = true) =>
  ({ hash: bits(seed), surroundings: bits(around), sharpness, labelInView });
const card = (id: number, confidence: number) => ({ card: { id }, graded: null, confidence }) as CardResult;
const graded = (id: number | null, grade: string | null, sure = true) =>
  ({ card: id && { id }, graded: { grade, sure }, confidence: 0.95 }) as CardResult;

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

it("never prices a graded card from memory: two copies can differ only in their grade", () => {
  const q = new RecognitionQueue();
  q.offer(1, look(6), 0); q.answer(1, graded(60, "PSA 9"), 100);
  expect(q.result(1)?.graded?.grade).toBe("PSA 9");
  expect(q.offer(2, look(6), 9000)).toBe(true);
});

it("does not reuse an ungraded answer when something new is printed above the card", () => {
  const q = new RecognitionQueue();
  q.offer(1, look(7, 100, 0), 0); q.answer(1, card(70, 0.95), 100);
  expect(q.offer(2, look(7, 100, 3), 9000)).toBe(true);
});

it("needs two agreeing looks when a grade was only half read", () => {
  const q = new RecognitionQueue();
  q.offer(1, look(8), 0); q.answer(1, graded(80, "PSA 9", false), 100);
  expect(q.result(1)).toBeNull();
  q.offer(1, look(8), 200); q.answer(1, graded(80, "PSA 8", false), 300);
  expect(q.result(1)).toBeNull();
  q.offer(1, look(8), 400); q.answer(1, graded(80, "PSA 9", false), 500);
  expect(q.result(1)?.graded?.grade).toBe("PSA 9");
});

it("shows a card as graded while its label is still unread, and keeps looking", () => {
  const q = new RecognitionQueue();
  q.offer(1, look(9), 0); q.answer(1, graded(90, null), 100);
  expect(q.result(1)?.graded).toBeTruthy();
  expect(q.due([1], 5000, 4)).toEqual([1]);
});

it("drops an ungraded price as soon as a grading case is seen", () => {
  const q = new RecognitionQueue();
  q.offer(1, look(10), 0); q.answer(1, card(100, 0.95), 100);
  q.checkCase(1, true, 200);
  expect(q.result(1)).toBeNull();
  expect(q.due([1], 200, 4)).toEqual([1]);
});

it("checks again for a label once the space above the card comes into view", () => {
  const q = new RecognitionQueue();
  q.offer(1, look(11, 100, 0, false), 0); q.answer(1, card(110, 0.95), 100);
  expect(q.due([1], 5000, 4)).toEqual([]);
  q.labelInView(1, 5000);
  expect(q.due([1], 5000, 4)).toEqual([1]);
  q.offer(1, look(12), 5000); q.answer(1, card(110, 0.95), 5100);
  q.labelInView(1, 9000);
  expect(q.due([1], 9000, 4)).toEqual([]);
});

it("recovers when a supposed case turns out to be an ordinary card", () => {
  const q = new RecognitionQueue();
  q.offer(1, look(13), 0); q.answer(1, graded(130, null), 100);
  q.checkCase(1, false, 200);
  expect(q.result(1)).toBeNull();
  q.offer(1, look(13), 200); q.answer(1, graded(130, "PSA 7"), 300);
  q.checkCase(1, false, 400); // the label was read, so it stays graded
  expect(q.result(1)?.graded?.grade).toBe("PSA 7");
});
