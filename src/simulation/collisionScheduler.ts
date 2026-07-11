import type { CollisionMode, Vec3 } from "../types";
import { add, length, scale, subtract } from "./math";

export const COLLISION_SAMPLE_INTERVAL = 0.1;
export const NEAR_SURFACE_ENTER_M = 180;
export const NEAR_SURFACE_EXIT_M = 220;

export class CollisionScheduler {
  mode: CollisionMode = "cruise";
  private broadAccumulator = COLLISION_SAMPLE_INTERVAL;
  private detailAccumulator = COLLISION_SAMPLE_INTERVAL;
  private cargoAccumulator = COLLISION_SAMPLE_INTERVAL;

  advance(dt: number): void {
    const maximum = COLLISION_SAMPLE_INTERVAL * 2;
    this.broadAccumulator = Math.min(maximum, this.broadAccumulator + dt);
    this.detailAccumulator = Math.min(maximum, this.detailAccumulator + dt);
    this.cargoAccumulator = Math.min(maximum, this.cargoAccumulator + dt);
  }

  consumeBroadPhase(): boolean {
    if (this.broadAccumulator < COLLISION_SAMPLE_INTERVAL) return false;
    this.broadAccumulator -= COLLISION_SAMPLE_INTERVAL;
    return true;
  }

  consumeDetailedPhase(): boolean {
    if (this.mode !== "near-surface" || this.detailAccumulator < COLLISION_SAMPLE_INTERVAL) return false;
    this.detailAccumulator -= COLLISION_SAMPLE_INTERVAL;
    return true;
  }

  consumeCargoPhase(): boolean {
    if (this.cargoAccumulator < COLLISION_SAMPLE_INTERVAL) return false;
    this.cargoAccumulator -= COLLISION_SAMPLE_INTERVAL;
    return true;
  }

  updateClearance(clearance: number | undefined): CollisionMode {
    if (clearance === undefined) {
      this.mode = "cruise";
    } else if (this.mode === "cruise" && clearance <= NEAR_SURFACE_ENTER_M) {
      this.mode = "near-surface";
    } else if (this.mode === "near-surface" && clearance >= NEAR_SURFACE_EXIT_M) {
      this.mode = "cruise";
    }
    return this.mode;
  }

  reset(): void {
    this.mode = "cruise";
    this.broadAccumulator = COLLISION_SAMPLE_INTERVAL;
    this.detailAccumulator = COLLISION_SAMPLE_INTERVAL;
    this.cargoAccumulator = COLLISION_SAMPLE_INTERVAL;
  }
}

export function sweptPositions(previous: Vec3, current: Vec3): [Vec3, Vec3] {
  const displacement = subtract(current, previous);
  const distance = length(displacement);
  if (distance < 0.001) return [{ ...current }, { ...current }];
  return [add(previous, scale(displacement, 0.5)), { ...current }];
}
