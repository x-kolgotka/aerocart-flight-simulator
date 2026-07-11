import { DELIVERY_LIMIT_M } from "../config/constants";
import type { CargoState, FlightState, MissionState, Vec3 } from "../types";
import { add, clamp, distance2d, scale } from "./math";

export function createMissionState(): MissionState {
  return {
    status: "active",
    cargoAvailable: true,
    cargo: null,
    elapsed: 0,
    impactDistance: null,
    score: 0,
    resultTitle: "",
    resultDetail: "",
  };
}

export function releaseCargo(flight: FlightState, releasePosition: Vec3): CargoState {
  return {
    position: { ...releasePosition },
    velocity: { ...flight.velocity },
    active: true,
    impacted: false,
  };
}

export function stepCargo(cargo: CargoState, dt: number): void {
  if (!cargo.active) return;
  cargo.velocity = add(cargo.velocity, { x: 0, y: 0, z: -9.81 * dt });
  cargo.velocity = scale(cargo.velocity, Math.max(0, 1 - dt * 0.018));
  cargo.position = add(cargo.position, scale(cargo.velocity, dt));
}

export function resolveImpact(mission: MissionState, cargo: CargoState, target: Vec3): MissionState {
  cargo.active = false;
  cargo.impacted = true;
  const distance = distance2d(cargo.position, target);
  const success = distance <= DELIVERY_LIMIT_M;
  const score = success ? Math.round(clamp(1000 - distance * 2.4 - mission.elapsed * 1.2, 100, 1000)) : 0;
  mission.status = success ? "success" : "failed";
  mission.impactDistance = distance;
  mission.score = score;
  mission.resultTitle = success ? impactGrade(distance) : "ГРУЗ ПОТЕРЯН";
  mission.resultDetail = success
    ? `Отклонение ${Math.round(distance)} м · время ${formatTime(mission.elapsed)}`
    : `Отклонение ${Math.round(distance)} м. Допуск доставки — ${DELIVERY_LIMIT_M} м.`;
  return mission;
}

export function failMission(mission: MissionState, title: string, detail: string): MissionState {
  mission.status = "failed";
  mission.resultTitle = title;
  mission.resultDetail = detail;
  mission.score = 0;
  return mission;
}

export function formatTime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.floor(seconds % 60);
  return `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
}

function impactGrade(distance: number): string {
  if (distance <= 35) return "ИДЕАЛЬНЫЙ СБРОС";
  if (distance <= 80) return "ТОЧНАЯ ДОСТАВКА";
  if (distance <= 150) return "ГРУЗ ДОСТАВЛЕН";
  return "ДОСТАВКА ПРИНЯТА";
}
