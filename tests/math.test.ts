import { describe, expect, it } from "vitest";
import { basisFromEuler, dot, length, transformLocalPoint } from "../src/simulation/math";

describe("aircraft basis", () => {
  it("points north when all angles are zero", () => {
    const basis = basisFromEuler(0, 0, 0);
    expect(basis.forward).toEqual({ x: 0, y: 1, z: 0 });
    expect(basis.right).toEqual({ x: 1, y: 0, z: 0 });
    expect(basis.up).toEqual({ x: 0, y: 0, z: 1 });
  });

  it("keeps the basis normalized and orthogonal", () => {
    const basis = basisFromEuler(0.7, -0.25, 1.1);
    expect(length(basis.forward)).toBeCloseTo(1, 7);
    expect(length(basis.right)).toBeCloseTo(1, 7);
    expect(length(basis.up)).toBeCloseTo(1, 7);
    expect(dot(basis.forward, basis.right)).toBeCloseTo(0, 7);
    expect(dot(basis.forward, basis.up)).toBeCloseTo(0, 7);
  });

  it("moves a local probe through the aircraft frame", () => {
    const basis = basisFromEuler(0, 0, 0);
    const result = transformLocalPoint({ x: 10, y: 20, z: 30 }, basis, { x: 5, y: 2, z: -1 });
    expect(result).toEqual({ x: 12, y: 25, z: 29 });
  });
});
