import { describe, expect, it } from "vitest";
import { mixScorePercent } from "@/lib/mixScore";
import type { TaskTemplate } from "@/lib/taskTemplates";

const floor = (id: string, extra: Partial<TaskTemplate> = {}): TaskTemplate => ({
  id,
  name: id,
  description: "",
  color: "#cccccc",
  floorTask: true,
  ...extra,
});
const templates = [floor("desk"), floor("coin"), floor("factory"), { ...floor("tour"), floorTask: false, category: "tour" }];
const block = (col: number, type: string, startRow: number, span = 2) => ({ col, type, startRow, span });

describe("mixScorePercent", () => {
  it("is empty with no floor time", () => {
    expect(mixScorePercent([block(2, "tour", 2, 4)], templates)).toBeNull();
  });

  it("scores a well-mixed roster above one where people keep the same position", () => {
    const mixed = [
      block(2, "desk", 2), block(2, "coin", 4), block(2, "factory", 6),
      block(3, "coin", 2), block(3, "factory", 4), block(3, "desk", 6),
      block(4, "factory", 2), block(4, "desk", 4), block(4, "coin", 6),
    ];
    const stuck = [
      block(2, "desk", 2), block(2, "coin", 4), block(2, "desk", 6),
      block(3, "coin", 2), block(3, "desk", 4), block(3, "coin", 6),
      block(4, "factory", 2), block(4, "factory", 4), block(4, "factory", 6),
    ];
    expect(mixScorePercent(mixed, templates)).toBeCloseTo(100);
    expect(mixScorePercent(stuck, templates)!).toBeLessThan(70);
  });

  it("doesn't mark people down for time on tours", () => {
    const withTour = [
      block(2, "desk", 2), block(2, "coin", 4), block(2, "tour", 6, 4), block(2, "factory", 10),
      block(3, "coin", 2), block(3, "factory", 4), block(3, "desk", 6), block(3, "coin", 8), block(3, "desk", 10),
    ];
    // Person 2 has less floor time but the same mix, so the fair share holds.
    expect(mixScorePercent(withTour, templates)!).toBeGreaterThan(90);
  });

  it("counts how often a task has the number of people it aims for", () => {
    const aimed = [floor("desk", { preferredConcurrentPerTimeslot: 2 }), floor("gallery")];
    const plain = [floor("desk"), floor("gallery")];
    // One on the desk at a time: fine with no aim, marked down with an aim of 2.
    const one = [block(2, "desk", 2), block(2, "gallery", 4), block(3, "gallery", 2), block(3, "desk", 4)];
    expect(mixScorePercent(one, plain)).toBeCloseTo(100);
    expect(mixScorePercent(one, aimed)!).toBeLessThan(90);
    // Two on the desk the whole time, swapping with the two on Gallery.
    const two = [
      block(2, "desk", 2), block(2, "gallery", 4),
      block(3, "desk", 2), block(3, "gallery", 4),
      block(4, "gallery", 2), block(4, "desk", 4),
      block(5, "gallery", 2), block(5, "desk", 4),
    ];
    expect(mixScorePercent(two, aimed)).toBeCloseTo(100);
  });
});
