import { describe, expect, it } from "vitest";
import { createInitialFlightState } from "../src/simulation/flight";
import {
  completeCanisterMission,
  createMissionState,
  formatTime,
  releaseCargo,
  resolveImpact,
  stepCargo,
} from "../src/simulation/mission";

describe("cargo mission", () => {
  it("drops cargo on a ballistic path", () => {
    const flight = createInitialFlightState({ x: 0, y: -6000, z: 850 });
    const cargo = releaseCargo(flight, flight.position);
    const startAltitude = cargo.position.z;
    for (let frame = 0; frame < 180; frame += 1) stepCargo(cargo, 1 / 60);
    expect(cargo.position.y).toBeGreaterThan(-5800);
    expect(cargo.position.z).toBeLessThan(startAltitude - 20);
    expect(cargo.velocity.z).toBeLessThan(-20);
  });

  it("awards a successful delivery inside the radius", () => {
    const mission = createMissionState();
    mission.elapsed = 72;
    const flight = createInitialFlightState({ x: 0, y: 0, z: 100 });
    const cargo = releaseCargo(flight, { x: 42, y: 18, z: 0 });
    resolveImpact(mission, cargo, { x: 0, y: 0, z: 0 });
    expect(mission.status).toBe("success");
    expect(mission.score).toBeGreaterThan(700);
    expect(mission.resultTitle).toBe("ТОЧНАЯ ДОСТАВКА");
  });

  it("rejects cargo outside the delivery limit", () => {
    const mission = createMissionState();
    const flight = createInitialFlightState({ x: 0, y: 0, z: 100 });
    const cargo = releaseCargo(flight, { x: 400, y: 0, z: 0 });
    resolveImpact(mission, cargo, { x: 0, y: 0, z: 0 });
    expect(mission.status).toBe("failed");
    expect(mission.score).toBe(0);
  });

  it("formats mission time", () => {
    expect(formatTime(0)).toBe("00:00");
    expect(formatTime(78.9)).toBe("01:18");
  });

  it("completes the scenario only after the full multi-sortie target series", () => {
    const mission = createMissionState(5);
    mission.elapsed = 64;
    mission.targetsDestroyed = 5;
    mission.respawns = 6;

    completeCanisterMission(mission);

    expect(mission.status).toBe("success");
    expect(mission.resultTitle).toBe("СЕРИЯ ЗАВЕРШЕНА");
    expect(mission.resultDetail).toContain("5 из 5");
    expect(mission.score).toBeGreaterThan(700);
  });
});
