import { describe, expect, it } from "vitest";
import { buildingColliderMesh } from "../src/render/ThreeFlightWorld";
import type { GeneratedBuilding } from "../src/types";

describe("exact building collision geometry", () => {
  it("extrudes outer and inner rings between minHeight and total height", () => {
    const building: GeneratedBuilding = {
      id: "part", parentId: "parent", source: "overture", x: 10, y: 10,
      width: 20, depth: 20, rotation: 0, minHeight: 6, height: 18, levels: 4,
      polygons: [{
        outer: [[0, 0], [20, 0], [20, 20], [0, 20]],
        holes: [[[6, 6], [14, 6], [14, 14], [6, 14]]],
      }],
    };
    const mesh = buildingColliderMesh(building, 3);
    expect(mesh.vertices.length).toBe(8 * 2 * 3);
    expect(Array.from(mesh.vertices)).toContain(9);
    expect(Array.from(mesh.vertices)).toContain(21);
    expect(mesh.indices.length).toBeGreaterThan(30);
  });
});
