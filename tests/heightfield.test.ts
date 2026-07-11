import { describe, expect, it } from "vitest";
import { sampleByteNearest, sampleHeightBilinear } from "../src/render/heightfield";

const bounds = { minX: -10, minY: -10, maxX: 10, maxY: 10 };

describe("generated heightfield", () => {
  it("interpolates the center of a cell", () => {
    const data = new Float32Array([0, 10, 20, 30]);
    expect(sampleHeightBilinear(data, 2, 2, bounds, 0, 0)).toBe(15);
  });

  it("clamps samples outside the playable sector", () => {
    const data = new Float32Array([3, 4, 5, 6]);
    expect(sampleHeightBilinear(data, 2, 2, bounds, -100, -100)).toBe(3);
    expect(sampleHeightBilinear(data, 2, 2, bounds, 100, 100)).toBe(6);
  });

  it("selects the nearest landcover class", () => {
    const data = new Uint8Array([10, 20, 30, 40]);
    expect(sampleByteNearest(data, 2, 2, bounds, 8, -8)).toBe(20);
  });
});
