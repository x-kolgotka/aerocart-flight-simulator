import { describe, expect, it } from "vitest";
import { Match } from "../src/multiplayer/Match";

function ready(match: Match, ...ids: string[]): void {
  ids.forEach((id) => match.setReady(id, true));
}

describe("LAN match", () => {
  it("keeps at least one drone in the lobby", () => {
    const match = new Match();
    match.addPlayer("drone", "Drone", "drone", "geran-2");
    expect(() => match.setLoadout("drone", "air-defense", "geran-2")).toThrow("хотя бы один БПЛА");
  });

  it("enforces the agreed team capacities", () => {
    const match = new Match();
    for (let index = 0; index < 10; index += 1) match.addPlayer(`d${index}`, "Drone", "drone", "geran-2");
    expect(() => match.addPlayer("overflow", "Drone", "drone", "geran-2")).toThrow("слотов БПЛА");
    for (let index = 0; index < 5; index += 1) match.addPlayer(`a${index}`, "Defense", "air-defense", "geran-2");
    expect(() => match.addPlayer("overflow-defense", "Defense", "air-defense", "geran-2")).toThrow("слотов ПВО");
  });

  it("starts only after every player is ready and assigns human PVO", () => {
    const match = new Match();
    match.addPlayer("d1", "Drone", "drone", "geran-2");
    match.addPlayer("ad1", "Defense", "air-defense", "geran-2");
    match.configure({ x: 0, y: 0, z: 180 }, { x: 0, y: 1_000, z: 0 });
    expect(() => match.start()).toThrow("Не все игроки готовы");
    ready(match, "d1", "ad1");
    match.start();
    const snapshot = match.snapshot();
    expect(snapshot.phase).toBe("active");
    expect(snapshot.drones).toHaveLength(1);
    expect(snapshot.players.find((player) => player.id === "ad1")?.defenseId).toBe("sam-1");
    expect(snapshot.combat?.airDefenses[0].operatorId).toBe("ad1");
  });

  it("lets a human PVO launch a missile at a specific drone", () => {
    const match = new Match();
    match.addPlayer("d1", "Drone", "drone", "geran-2");
    match.addPlayer("ad1", "Defense", "air-defense", "geran-2");
    match.configure({ x: 0, y: 0, z: 180 }, { x: 0, y: 2_400, z: 0 });
    ready(match, "d1", "ad1");
    match.start();
    for (let index = 0; index < 360; index += 1) match.step(1 / 60);
    match.fireDefense("ad1", "d1", "missile");
    expect(match.snapshot().combat?.missiles[0]?.targetId).toBe("d1");
  });
});
