import { describe, expect, it } from "vitest";
import { appendRoadRibbon } from "../src/render/RoadGeometry";
import type { GeneratedRoad } from "../src/types";

describe("continuous road ribbons", () => {
  it("uses one shared vertex pair at every centerline join", () => {
    const road: GeneratedRoad = {
      id: "road", source: "osm", kind: "primary", width: 10, lanes: 2,
      points: [[0, 0], [20, 0], [35, 12]],
    };
    const buffers = { positions: [] as number[], uvs: [] as number[], laneMarks: [] as number[], indices: [] as number[] };
    appendRoadRibbon(buffers, road, () => 5);
    expect(buffers.positions).toHaveLength(3 * 2 * 3);
    expect(buffers.indices).toHaveLength(12);
    expect(buffers.laneMarks.every((value) => value === 1)).toBe(true);
  });

  it("samples terrain independently under both road edges", () => {
    const road: GeneratedRoad = { id: "slope", source: "osm", kind: "track", width: 6, points: [[0, 0], [20, 0]] };
    const buffers = { positions: [] as number[], uvs: [] as number[], laneMarks: [] as number[], indices: [] as number[] };
    appendRoadRibbon(buffers, road, (_x, y) => y * 0.5);
    expect(buffers.positions[1]).not.toBeCloseTo(buffers.positions[4]);
    expect(Math.abs(buffers.positions[1] - buffers.positions[4])).toBeCloseTo(3, 1);
  });
});
