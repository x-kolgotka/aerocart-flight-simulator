import { getDroneProfile } from "../config/drones";
import { createCombatState, destroyedCanisterGroups, fireAirDefense, stepCombatTargets } from "../simulation/combat";
import { createInitialFlightState, stepFlight } from "../simulation/flight";
import type { CombatState, ControlState, DroneId, PlayerRole, Vec3 } from "../types";
import {
  MAX_AIR_DEFENSE_PLAYERS,
  MAX_DRONE_PLAYERS,
  ROUND_SECONDS,
  type LobbyPlayer,
  type MatchPhase,
  type MatchSnapshot,
  type NetworkDrone,
} from "./protocol";

const RESPAWN_SECONDS = 5;

interface Player extends LobbyPlayer {
  controls: ControlState;
}

export class Match {
  private readonly players = new Map<string, Player>();
  private readonly drones = new Map<string, NetworkDrone>();
  private combat: CombatState | null = null;
  private phase: MatchPhase = "lobby";
  private elapsed = 0;
  private winner: MatchSnapshot["winner"] = null;
  private spawn: Vec3 | null = null;
  private target: Vec3 | null = null;

  constructor(private surfaceAt: (x: number, y: number) => number = () => 0) {}

  setSurfaceAt(surfaceAt: (x: number, y: number) => number): void {
    if (this.phase !== "lobby") throw new Error("Рельеф нельзя менять во время матча");
    this.surfaceAt = surfaceAt;
  }

  addPlayer(id: string, name: string, role: PlayerRole, droneId: DroneId): LobbyPlayer {
    if (this.players.has(id)) throw new Error("Игрок уже подключён");
    this.assertCapacity(role);
    const player: Player = {
      id,
      name: cleanName(name),
      role,
      droneId,
      ready: false,
      connected: true,
      defenseId: null,
      controls: emptyControls(),
    };
    this.players.set(id, player);
    this.assignDefenses();
    return this.publicPlayer(player);
  }

  removePlayer(id: string): void {
    this.players.delete(id);
    this.drones.delete(id);
    this.assignDefenses();
  }

  reset(): void {
    this.drones.clear();
    this.combat = null;
    this.phase = "lobby";
    this.elapsed = 0;
    this.winner = null;
    this.spawn = null;
    this.target = null;
    for (const player of this.players.values()) player.ready = false;
  }

  setLoadout(id: string, role: PlayerRole, droneId: DroneId): void {
    const player = this.requirePlayer(id);
    if (this.phase !== "lobby") throw new Error("Роль можно менять только в лобби");
    if (player.role !== role) {
      this.assertCapacity(role, id);
      if (player.role === "drone" && role !== "drone" && this.droneCount() <= 1) {
        throw new Error("В команде должен остаться хотя бы один БПЛА");
      }
      player.role = role;
      player.ready = false;
    }
    player.droneId = droneId;
    this.assignDefenses();
  }

  setReady(id: string, ready: boolean): void {
    if (this.phase !== "lobby") return;
    this.requirePlayer(id).ready = ready;
  }

  configure(spawn: Vec3, target: Vec3): void {
    if (this.phase !== "lobby") throw new Error("Матч уже начат");
    this.spawn = { ...spawn };
    this.target = { ...target };
  }

  start(): void {
    if (!this.spawn || !this.target) throw new Error("Хост ещё не подготовил карту");
    if (this.droneCount() < 1) throw new Error("Для старта нужен хотя бы один БПЛА");
    if ([...this.players.values()].some((player) => !player.ready)) throw new Error("Не все игроки готовы");
    this.elapsed = 0;
    this.winner = null;
    this.drones.clear();
    this.combat = createCombatState(this.spawn, this.target, this.surfaceAt, () => false, 100);
    this.assignDefenses();
    for (const player of this.players.values()) {
      if (player.role !== "drone") continue;
      this.spawnDrone(player);
    }
    this.phase = "active";
  }

  setControls(id: string, controls: ControlState): void {
    const player = this.requirePlayer(id);
    player.controls = {
      pitch: clampControl(controls.pitch), roll: clampControl(controls.roll), yaw: clampControl(controls.yaw), throttle: clampControl(controls.throttle),
    };
  }

  fireDefense(id: string, targetPlayerId: string, weapon: "tracer" | "missile"): void {
    if (this.phase !== "active" || !this.combat) throw new Error("Матч ещё не начат");
    const player = this.requirePlayer(id);
    if (player.role !== "air-defense" || !player.defenseId) throw new Error("Вы не управляете ПВО");
    const target = this.drones.get(targetPlayerId);
    if (!target || target.respawnAt !== null) throw new Error("Цель недоступна");
    fireAirDefense(this.combat, player.defenseId, target, weapon);
  }

  step(dt: number): void {
    if (this.phase !== "active" || !this.combat || !this.target || !this.spawn) return;
    this.elapsed += dt;
    const activeDrones = [...this.drones.values()].filter((drone) => drone.respawnAt === null);
    for (const drone of this.drones.values()) {
      const player = this.players.get(drone.playerId);
      if (!player) continue;
      if (drone.respawnAt !== null) {
        if (this.elapsed >= drone.respawnAt) this.spawnDrone(player);
        continue;
      }
      stepFlight(drone.flight, player.controls, dt);
    }
    const combatResult = stepCombatTargets(this.combat, activeDrones, null, dt, this.surfaceAt);
    for (const drone of activeDrones) {
      if (combatResult.destroyedIds.includes(drone.playerId)
        || drone.flight.position.z <= this.surfaceAt(drone.flight.position.x, drone.flight.position.y) + 2) {
        drone.respawnAt = this.elapsed + RESPAWN_SECONDS;
      }
    }
    if (destroyedCanisterGroups(this.combat) >= Math.ceil(this.combat.barrels.length / 3)) {
      this.finish("drone");
    } else if (this.elapsed >= ROUND_SECONDS) {
      this.finish("air-defense");
    }
  }

  snapshot(): MatchSnapshot {
    return {
      phase: this.phase,
      elapsed: this.elapsed,
      remainingSeconds: Math.max(0, ROUND_SECONDS - this.elapsed),
      winner: this.winner,
      players: [...this.players.values()].map((player) => this.publicPlayer(player)),
      drones: [...this.drones.values()].map((drone) => ({ ...drone, flight: structuredClone(drone.flight) })),
      combat: this.combat ? structuredClone(this.combat) : null,
      target: this.target ? { ...this.target } : null,
    };
  }

  private spawnDrone(player: Player): void {
    if (!this.spawn || !this.target || !this.combat) return;
    const profile = getDroneProfile(player.droneId);
    this.drones.set(player.id, {
      id: player.id,
      playerId: player.id,
      flight: createInitialFlightState(this.spawn, this.target, profile.cruiseSpeed),
      integrity: profile.maxIntegrity,
      maxIntegrity: profile.maxIntegrity,
      respawnAt: null,
    });
  }

  private finish(winner: NonNullable<MatchSnapshot["winner"]>): void {
    this.phase = "finished";
    this.winner = winner;
  }

  private assignDefenses(): void {
    let index = 1;
    for (const player of this.players.values()) {
      player.defenseId = player.role === "air-defense" ? `sam-${index++}` : null;
    }
    if (!this.combat) return;
    for (const defense of this.combat.airDefenses) defense.operatorId = undefined;
    for (const player of this.players.values()) {
      if (player.defenseId) {
        const defense = this.combat.airDefenses.find((candidate) => candidate.id === player.defenseId);
        if (defense) defense.operatorId = player.id;
      }
    }
  }

  private droneCount(): number {
    return [...this.players.values()].filter((player) => player.role === "drone").length;
  }

  private assertCapacity(role: PlayerRole, exceptId?: string): void {
    const count = [...this.players.values()].filter((player) => player.id !== exceptId && player.role === role).length;
    const limit = role === "drone" ? MAX_DRONE_PLAYERS : MAX_AIR_DEFENSE_PLAYERS;
    if (count >= limit) throw new Error(role === "drone" ? "Свободных слотов БПЛА нет" : "Свободных слотов ПВО нет");
  }

  private requirePlayer(id: string): Player {
    const player = this.players.get(id);
    if (!player) throw new Error("Игрок не найден");
    return player;
  }

  private publicPlayer(player: Player): LobbyPlayer {
    const { controls: _controls, ...publicPlayer } = player;
    return publicPlayer;
  }
}

function cleanName(value: string): string {
  return value.trim().slice(0, 20) || "Пилот";
}

function emptyControls(): ControlState {
  return { pitch: 0, roll: 0, yaw: 0, throttle: 0 };
}

function clampControl(value: number): number {
  return Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
}
