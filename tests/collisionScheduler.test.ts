import { describe, expect, it } from "vitest";
import {
  CollisionScheduler,
  COLLISION_SAMPLE_INTERVAL,
  sweptPositions,
} from "../src/simulation/collisionScheduler";

describe("adaptive collision scheduler", () => {
  it("runs the broad phase at 10 Hz while cruising", () => {
    const scheduler = new CollisionScheduler();
    let broadChecks = 0;
    let detailedChecks = 0;
    for (let frame = 0; frame < 60; frame += 1) {
      scheduler.advance(1 / 60);
      if (scheduler.consumeBroadPhase()) broadChecks += 1;
      if (scheduler.consumeDetailedPhase()) detailedChecks += 1;
    }
    expect(broadChecks).toBeGreaterThanOrEqual(10);
    expect(broadChecks).toBeLessThanOrEqual(11);
    expect(detailedChecks).toBe(0);
  });

  it("enables the full probe set near the surface", () => {
    const scheduler = new CollisionScheduler();
    scheduler.updateClearance(120);
    let detailedChecks = 0;
    for (let frame = 0; frame < 60; frame += 1) {
      scheduler.advance(1 / 60);
      scheduler.consumeBroadPhase();
      if (scheduler.consumeDetailedPhase()) detailedChecks += 1;
    }
    expect(scheduler.mode).toBe("near-surface");
    expect(detailedChecks).toBeGreaterThanOrEqual(10);
    expect(detailedChecks).toBeLessThanOrEqual(11);
  });

  it("uses hysteresis to avoid rapidly switching modes", () => {
    const scheduler = new CollisionScheduler();
    expect(scheduler.updateClearance(179)).toBe("near-surface");
    expect(scheduler.updateClearance(200)).toBe("near-surface");
    expect(scheduler.updateClearance(221)).toBe("cruise");
    expect(scheduler.updateClearance(undefined)).toBe("cruise");
  });

  it("caches between sample intervals", () => {
    const scheduler = new CollisionScheduler();
    expect(scheduler.consumeBroadPhase()).toBe(true);
    scheduler.advance(COLLISION_SAMPLE_INTERVAL / 2);
    expect(scheduler.consumeBroadPhase()).toBe(false);
    scheduler.advance(COLLISION_SAMPLE_INTERVAL / 2);
    expect(scheduler.consumeBroadPhase()).toBe(true);
  });

  it("sweeps the gap travelled at cruise speed", () => {
    const [midpoint, current] = sweptPositions(
      { x: 0, y: 0, z: 100 },
      { x: 0, y: 7.2, z: 100 },
    );
    expect(midpoint.y).toBeCloseTo(3.6, 6);
    expect(current.y).toBeCloseTo(7.2, 6);
  });
});
