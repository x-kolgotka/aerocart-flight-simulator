import { describe, expect, it } from "vitest";
import { OUT_OF_BOUNDS_GRACE_SECONDS } from "../src/config/constants";
import { createInitialFlightState, isOutOfBoundsFailure, stepFlight } from "../src/simulation/flight";

const neutral = { pitch: 0, roll: 0, yaw: 0, throttle: 0 };

describe("flight simulation", () => {
  it("starts airborne and advances toward the target", () => {
    const state = createInitialFlightState({ x: 0, y: -6000, z: 850 });
    const startY = state.position.y;
    for (let frame = 0; frame < 120; frame += 1) stepFlight(state, neutral, 1 / 60);
    expect(state.position.y).toBeGreaterThan(startY + 100);
    expect(state.position.z).toBeGreaterThan(700);
    expect(state.elapsed).toBeCloseTo(2, 5);
  });

  it("changes pitch, roll and throttle from player input", () => {
    const state = createInitialFlightState({ x: 0, y: -6000, z: 850 });
    for (let frame = 0; frame < 90; frame += 1) {
      stepFlight(state, { pitch: 1, roll: 1, yaw: .4, throttle: 1 }, 1 / 60);
    }
    expect(state.pitch).toBeGreaterThan(.35);
    expect(state.roll).toBeGreaterThan(.6);
    expect(state.throttle).toBeGreaterThan(.8);
  });

  it("spools thrust to maximum in less than half a second", () => {
    const state = createInitialFlightState({ x: 0, y: -6000, z: 850 });
    for (let frame = 0; frame < 24; frame += 1) {
      stepFlight(state, { ...neutral, throttle: 1 }, 1 / 60);
    }
    expect(state.throttle).toBeGreaterThan(.98);
  });

  it("responds immediately to a commanded dive", () => {
    const state = createInitialFlightState({ x: 0, y: -6000, z: 850 });
    for (let frame = 0; frame < 60; frame += 1) {
      stepFlight(state, { ...neutral, pitch: -1, throttle: 1 }, 1 / 60);
    }
    expect(state.pitch).toBeLessThan(-.6);
    expect(state.velocity.z).toBeLessThan(-12);
    expect(state.position.z).toBeLessThan(847);
    expect(Math.hypot(state.velocity.x, state.velocity.y, state.velocity.z))
      .toBeLessThan(state.referenceSpeed * 1.1);
  });

  it("ramps angular response instead of snapping to maximum rate", () => {
    const state = createInitialFlightState({ x: 0, y: -6000, z: 850 });

    stepFlight(state, { ...neutral, pitch: -1, roll: 1 }, 1 / 60);

    expect(Math.abs(state.pitchRate)).toBeGreaterThan(0.05);
    expect(Math.abs(state.pitchRate)).toBeLessThan(0.25);
    expect(Math.abs(state.rollRate)).toBeGreaterThan(0.05);
    expect(Math.abs(state.rollRate)).toBeLessThan(0.3);
  });

  it("keeps full thrust inside a controllable profile speed envelope", () => {
    const state = createInitialFlightState({ x: 0, y: -6000, z: 850 });
    const initialSpeed = Math.hypot(state.velocity.x, state.velocity.y, state.velocity.z);
    for (let frame = 0; frame < 180; frame += 1) {
      stepFlight(state, { ...neutral, throttle: 1 }, 1 / 60);
    }
    const speed = Math.hypot(state.velocity.x, state.velocity.y, state.velocity.z);
    expect(speed).toBeGreaterThan(initialSpeed + 3);
    expect(speed).toBeLessThan(state.referenceSpeed * 1.09);
  });

  it("points the aircraft toward a spawn-independent target", () => {
    const state = createInitialFlightState(
      { x: 6_000, y: 2_000, z: 900 },
      { x: 0, y: 0, z: 100 },
    );
    expect(state.velocity.x).toBeLessThan(0);
    expect(state.velocity.y).toBeLessThan(0);
    expect(state.yaw).not.toBe(0);
  });

  it("fails only after the out-of-bounds grace period", () => {
    const state = createInitialFlightState({ x: 31_000, y: 0, z: 850 });
    for (let frame = 0; frame < Math.floor((OUT_OF_BOUNDS_GRACE_SECONDS - .2) * 60); frame += 1) {
      stepFlight(state, neutral, 1 / 60);
    }
    expect(isOutOfBoundsFailure(state)).toBe(false);
    for (let frame = 0; frame < 30; frame += 1) stepFlight(state, neutral, 1 / 60);
    expect(isOutOfBoundsFailure(state)).toBe(true);
  });
});
