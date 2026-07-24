import type { CombatState, ControlState, DroneId, FlightState, PlayerRole, Vec3 } from "../types";

export const MAX_DRONE_PLAYERS = 10;
export const MAX_AIR_DEFENSE_PLAYERS = 5;
export const ROUND_SECONDS = 8 * 60;

export type MatchPhase = "lobby" | "active" | "finished";

export interface LobbyPlayer {
  id: string;
  name: string;
  role: PlayerRole;
  droneId: DroneId;
  ready: boolean;
  connected: boolean;
  defenseId: string | null;
}

export interface NetworkDrone {
  id: string;
  playerId: string;
  flight: FlightState;
  integrity: number;
  maxIntegrity: number;
  respawnAt: number | null;
}

export interface MatchSnapshot {
  phase: MatchPhase;
  elapsed: number;
  remainingSeconds: number;
  winner: "drone" | "air-defense" | null;
  players: LobbyPlayer[];
  drones: NetworkDrone[];
  combat: CombatState | null;
  target: Vec3 | null;
}

export type ClientMessage =
  | { type: "join"; name: string; role: PlayerRole; droneId: DroneId }
  | { type: "set-loadout"; role: PlayerRole; droneId: DroneId }
  | { type: "ready"; ready: boolean }
  | { type: "configure-match"; mapId: string; spawn: Vec3; target: Vec3 }
  | { type: "start" }
  | { type: "controls"; controls: ControlState }
  | { type: "defense-fire"; targetPlayerId: string; weapon: "tracer" | "missile" };

export type ServerMessage =
  | { type: "welcome"; playerId: string; host: boolean }
  | { type: "snapshot"; snapshot: MatchSnapshot }
  | { type: "error"; message: string };

export function isClientMessage(value: unknown): value is ClientMessage {
  if (!value || typeof value !== "object" || !("type" in value)) return false;
  const message = value as { type?: unknown };
  return typeof message.type === "string";
}
