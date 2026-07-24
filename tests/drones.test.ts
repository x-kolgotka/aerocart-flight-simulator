import { describe, expect, it } from "vitest";
import { DRONE_PROFILES, getDroneProfile } from "../src/config/drones";
import { createInitialFlightState } from "../src/simulation/flight";

describe("drone loadouts", () => {
  it("provides three serializable UAV choices for the drone player role", () => {
    expect(DRONE_PROFILES.map((profile) => profile.id)).toEqual(["geran-2", "shahed-136", "flamingo-fp5"]);
    expect(new Set(DRONE_PROFILES.map((profile) => profile.cruiseSpeed)).size).toBe(3);
    expect(new Set(DRONE_PROFILES.map((profile) => profile.maxIntegrity)).size).toBe(3);
    expect(DRONE_PROFILES.every((profile) => profile.modelUrl.endsWith(".glb"))).toBe(true);
    expect(DRONE_PROFILES.map((profile) => profile.airframeLength)).toEqual([3.5, 3.5, 14]);
  });

  it("applies the selected profile cruise speed at mission start", () => {
    const profile = getDroneProfile("shahed-136");
    const flight = createInitialFlightState(
      { x: 0, y: -2_000, z: 500 },
      { x: 0, y: 0, z: 0 },
      profile.cruiseSpeed,
    );

    expect(Math.hypot(flight.velocity.x, flight.velocity.y, flight.velocity.z)).toBeCloseTo(52, 5);
  });
});
