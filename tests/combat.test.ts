import { describe, expect, it } from "vitest";
import {
  createCombatState,
  destroyedCanisterGroups,
  nearestBarrelDistance,
  resetCombatForRespawn,
  stepCombat,
} from "../src/simulation/combat";
import type { FlightState, HomingMissileState, Vec3 } from "../src/types";

const flatSurface = () => 0;

describe("air-defense combat simulation", () => {
  it("places white-barrel targets and three air-defense sites on valid ground", () => {
    const state = createCombatState(
      { x: 0, y: -5_000, z: 450 },
      { x: 0, y: 0, z: 0 },
      flatSurface,
    );

    expect(state.barrels).toHaveLength(15);
    expect(state.airDefenses).toHaveLength(3);
    expect(state.barrels.every((barrel) => barrel.position.z === 3.2)).toBe(true);
    expect(state.airDefenses.every((defense) => defense.position.z === 0)).toBe(true);
    expect(nearestBarrelDistance(state, { x: 0, y: -5_000, z: 450 })).toBeLessThan(1_200);
  });

  it("launches a homing missile when a tracked aircraft enters range", () => {
    const state = createCombatState(
      { x: 0, y: -5_000, z: 450 },
      { x: 0, y: 0, z: 0 },
      flatSurface,
    );
    state.time = 13;
    state.airDefenses[0].position = { x: 0, y: 0, z: 0 };
    state.airDefenses[0].missileCooldown = 0;
    state.airDefenses.slice(1).forEach((defense) => { defense.alive = false; });
    const flight = makeFlight({ x: 0, y: 1_200, z: 240 });

    const result = stepCombat(state, flight, null, 1 / 60, flatSurface);

    expect(result.events.some((event) => event.type === "missile-launched")).toBe(true);
    expect(state.missiles).toHaveLength(1);
    expect(state.missiles[0].velocity.z).toBeGreaterThan(0);
  });

  it("keeps the opening approach free from air-defense fire", () => {
    const state = createCombatState(
      { x: 0, y: -5_000, z: 450 },
      { x: 0, y: 0, z: 0 },
      flatSurface,
    );
    state.time = 10;
    state.airDefenses[0].position = { x: 0, y: 0, z: 0 };
    state.airDefenses[0].missileCooldown = 0;
    state.airDefenses[0].tracerCooldown = 0;
    state.airDefenses.slice(1).forEach((defense) => { defense.alive = false; });
    const flight = makeFlight({ x: 0, y: 1_200, z: 240 });

    const result = stepCombat(state, flight, null, 1 / 60, flatSurface);

    expect(result.events).toHaveLength(0);
    expect(state.missiles).toHaveLength(0);
    expect(state.tracers).toHaveLength(0);
  });

  it("turns an active missile toward a moving target", () => {
    const state = createCombatState(
      { x: 0, y: -5_000, z: 450 },
      { x: 0, y: 0, z: 0 },
      flatSurface,
    );
    state.airDefenses.forEach((defense) => { defense.alive = false; });
    const missile: HomingMissileState = {
      id: "test-missile",
      sourceId: "sam-test",
      position: { x: 0, y: 0, z: 150 },
      previousPosition: { x: 0, y: 0, z: 150 },
      velocity: { x: 100, y: 0, z: 0 },
      age: 0,
      active: true,
    };
    state.missiles.push(missile);
    const flight = makeFlight({ x: 0, y: 1_400, z: 260 }, { x: 32, y: 70, z: 0 });

    for (let frame = 0; frame < 60; frame += 1) {
      stepCombat(state, flight, null, 1 / 60, flatSurface);
    }

    expect(missile.velocity.y).toBeGreaterThan(35);
    expect(missile.position.y).toBeGreaterThan(25);
    expect(Math.hypot(missile.velocity.x, missile.velocity.y, missile.velocity.z)).toBeGreaterThan(110);
  });

  it("fires a short-lived visible tracer burst inside gun range", () => {
    const state = createCombatState(
      { x: 0, y: -5_000, z: 450 },
      { x: 0, y: 0, z: 0 },
      flatSurface,
    );
    state.time = 13;
    state.airDefenses[0].position = { x: 0, y: 0, z: 0 };
    state.airDefenses[0].missileCooldown = 99;
    state.airDefenses[0].tracerCooldown = 0;
    state.airDefenses.slice(1).forEach((defense) => { defense.alive = false; });
    const flight = makeFlight({ x: 120, y: 1_050, z: 210 });

    const result = stepCombat(state, flight, null, 1 / 60, flatSurface);

    expect(result.events.some((event) => event.type === "tracer-fired")).toBe(true);
    expect(state.tracers).toHaveLength(1);
    expect(state.tracers[0].ttl).toBeGreaterThan(0);
    expect(Math.hypot(
      state.tracers[0].velocity.x,
      state.tracers[0].velocity.y,
      state.tracers[0].velocity.z,
    )).toBeCloseTo(930, 4);
    expect(state.tracers[0].position.z).toBeGreaterThan(state.airDefenses[0].position.z + 4);
  });

  it("stops a tracer at a building before it can damage the aircraft", () => {
    const state = createCombatState(
      { x: 0, y: -5_000, z: 450 },
      { x: 0, y: 0, z: 0 },
      flatSurface,
    );
    state.airDefenses.forEach((defense) => { defense.alive = false; });
    state.tracers.push({
      id: "blocked-tracer",
      position: { x: 0, y: 0, z: 100 },
      previousPosition: { x: 0, y: 0, z: 100 },
      velocity: { x: 930, y: 0, z: 0 },
      ttl: 1,
    });
    const flight = makeFlight({ x: 14, y: 0, z: 100 });

    stepCombat(state, flight, null, 1 / 60, flatSurface, () => true);

    expect(state.tracers).toHaveLength(0);
    expect(state.integrity).toBe(state.maxIntegrity);
  });

  it("detonates a missile against a building instead of passing through it", () => {
    const state = createCombatState(
      { x: 0, y: -5_000, z: 450 },
      { x: 0, y: 0, z: 0 },
      flatSurface,
    );
    state.airDefenses.forEach((defense) => { defense.alive = false; });
    state.missiles.push({
      id: "blocked-missile",
      sourceId: "sam-test",
      position: { x: 0, y: 0, z: 100 },
      previousPosition: { x: 0, y: 0, z: 100 },
      velocity: { x: 100, y: 0, z: 0 },
      age: 1,
      active: true,
    });
    const flight = makeFlight({ x: 1_000, y: 0, z: 100 });

    const result = stepCombat(state, flight, null, 1 / 60, flatSurface, () => true);

    expect(state.missiles).toHaveLength(0);
    expect(result.events).toContainEqual(expect.objectContaining({ type: "missile-exploded", hit: false }));
  });

  it("detonates a canister group when the drone rams it and applies a chain reaction", () => {
    const state = createCombatState(
      { x: 0, y: -5_000, z: 450 },
      { x: 0, y: 0, z: 0 },
      flatSurface,
    );
    state.airDefenses.forEach((defense) => { defense.alive = false; });
    const firstBarrel = state.barrels[0];
    const flight = makeFlight({ ...firstBarrel.position });

    const result = stepCombat(state, flight, null, 1 / 60, flatSurface);

    expect(state.barrels.filter((barrel) => barrel.exploded).length).toBeGreaterThanOrEqual(3);
    expect(result.events.filter((event) => event.type === "barrel-exploded").length).toBeGreaterThanOrEqual(3);
    expect(destroyedCanisterGroups(state)).toBe(1);
    expect(state.integrity).toBeLessThan(100);
  });

  it("damages and can destroy an aircraft inside a barrel blast", () => {
    const state = createCombatState(
      { x: 0, y: -5_000, z: 450 },
      { x: 0, y: 0, z: 0 },
      flatSurface,
    );
    state.airDefenses.forEach((defense) => { defense.alive = false; });
    const flight = makeFlight({ ...state.barrels[0].position });

    const result = stepCombat(state, flight, null, 1 / 60, flatSurface);

    expect(state.integrity).toBeLessThan(20);
    expect(result.events.some((event) => event.type === "drone-damaged")).toBe(true);
  });

  it("uses the selected drone durability as the combat integrity ceiling", () => {
    const state = createCombatState(
      { x: 0, y: -5_000, z: 450 },
      { x: 0, y: 0, z: 0 },
      flatSurface,
      () => false,
      140,
    );

    expect(state.integrity).toBe(140);
    expect(state.maxIntegrity).toBe(140);
  });

  it("restores the selected drone without rebuilding destroyed targets", () => {
    const state = createCombatState(
      { x: 0, y: -5_000, z: 450 },
      { x: 0, y: 0, z: 0 },
      flatSurface,
    );
    state.airDefenses.forEach((defense) => { defense.alive = false; });
    stepCombat(state, makeFlight({ ...state.barrels[0].position }), null, 1 / 60, flatSurface);
    state.integrity = 4;
    state.missiles.push({
      id: "old",
      sourceId: "sam-1",
      position: { x: 0, y: 0, z: 0 },
      previousPosition: { x: 0, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      age: 1,
      active: true,
    });

    resetCombatForRespawn(state);

    expect(state.integrity).toBe(100);
    expect(state.missiles).toHaveLength(0);
    expect(destroyedCanisterGroups(state)).toBe(1);
  });
});

function makeFlight(position: Vec3, velocity: Vec3 = { x: 0, y: 70, z: 0 }): FlightState {
  return {
    position: { ...position },
    previousPosition: { ...position },
    velocity: { ...velocity },
    referenceSpeed: Math.hypot(velocity.x, velocity.y, velocity.z),
    pitch: 0,
    roll: 0,
    yaw: 0,
    pitchRate: 0,
    rollRate: 0,
    yawRate: 0,
    throttle: 0.64,
    elapsed: 5,
    crashed: false,
    outOfBoundsTime: 0,
  };
}
