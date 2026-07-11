import { AREA_HALF_SIZE_M, OUT_OF_BOUNDS_GRACE_SECONDS } from "../config/constants";
import type { ControlState, FlightState, Vec3 } from "../types";
import {
  add,
  basisFromEuler,
  clamp,
  dot,
  expLerp,
  length,
  scale,
  smoothstep,
  wrapAngle,
} from "./math";

const GRAVITY = 9.81;

export function createInitialFlightState(spawn: Vec3): FlightState {
  return {
    position: { ...spawn },
    previousPosition: { ...spawn },
    velocity: { x: 0, y: 72, z: 0 },
    pitch: 0.025,
    roll: 0,
    yaw: 0,
    pitchRate: 0,
    rollRate: 0,
    yawRate: 0,
    throttle: 0.64,
    elapsed: 0,
    crashed: false,
    outOfBoundsTime: 0,
  };
}

export function stepFlight(state: FlightState, controls: ControlState, dt: number): FlightState {
  if (state.crashed) return state;

  const speed = Math.max(1, length(state.velocity));
  const authority = 0.42 + smoothstep(25, 55, speed) * 0.58;
  const bankTurnRate = (Math.sin(state.roll) * GRAVITY) / speed;

  state.pitchRate = expLerp(state.pitchRate, controls.pitch * 0.62 * authority, 5.2, dt);
  state.rollRate = expLerp(state.rollRate, controls.roll * 1.05 * authority, 6.2, dt);
  state.yawRate = expLerp(state.yawRate, controls.yaw * 0.4 * authority + bankTurnRate, 4.2, dt);
  state.pitch = clamp(state.pitch + state.pitchRate * dt, -1.08, 1.08);
  state.roll = wrapAngle(state.roll + state.rollRate * dt);
  state.yaw = wrapAngle(state.yaw + state.yawRate * dt);
  state.throttle = clamp(state.throttle + controls.throttle * 0.26 * dt, 0, 1);

  const basis = basisFromEuler(state.yaw, state.pitch, state.roll);
  const stallFactor = smoothstep(28, 48, speed);
  const thrust = 7 + state.throttle * 20;
  const lift = Math.min(12.5, 0.0019 * speed * speed) * stallFactor;
  const dragFactor = 0.0037 * speed;
  const lateralSpeed = dot(state.velocity, basis.right);
  const verticalSpeedAlongBody = dot(state.velocity, basis.up);

  let acceleration = scale(basis.forward, thrust);
  acceleration = add(acceleration, scale(basis.up, lift));
  acceleration = add(acceleration, { x: 0, y: 0, z: -GRAVITY });
  acceleration = add(acceleration, scale(state.velocity, -dragFactor));
  acceleration = add(acceleration, scale(basis.right, -lateralSpeed * 1.35));
  acceleration = add(acceleration, scale(basis.up, -verticalSpeedAlongBody * 0.055));

  state.previousPosition = { ...state.position };
  state.velocity = add(state.velocity, scale(acceleration, dt));
  state.position = add(state.position, scale(state.velocity, dt));
  state.elapsed += dt;

  const outside = Math.abs(state.position.x) > AREA_HALF_SIZE_M || Math.abs(state.position.y) > AREA_HALF_SIZE_M;
  state.outOfBoundsTime = outside ? state.outOfBoundsTime + dt : Math.max(0, state.outOfBoundsTime - dt * 2);
  if (state.outOfBoundsTime >= OUT_OF_BOUNDS_GRACE_SECONDS) state.crashed = true;
  return state;
}

export function isOutOfBoundsFailure(state: FlightState): boolean {
  return state.outOfBoundsTime >= OUT_OF_BOUNDS_GRACE_SECONDS;
}
