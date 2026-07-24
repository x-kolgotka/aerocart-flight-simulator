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

export function createInitialFlightState(spawn: Vec3, target?: Vec3, cruiseSpeed = 72): FlightState {
  const deltaX = (target?.x ?? spawn.x) - spawn.x;
  const deltaY = (target?.y ?? spawn.y + 1) - spawn.y;
  const yaw = Math.atan2(deltaX, deltaY);
  return {
    position: { ...spawn },
    previousPosition: { ...spawn },
    velocity: { x: Math.sin(yaw) * cruiseSpeed, y: Math.cos(yaw) * cruiseSpeed, z: 0 },
    referenceSpeed: cruiseSpeed,
    pitch: 0.025,
    roll: 0,
    yaw,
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
  const referenceSpeed = Math.max(35, state.referenceSpeed);
  const authority = 0.68 + smoothstep(referenceSpeed * 0.48, referenceSpeed * 0.9, speed) * 0.32;
  const bankTurnRate = (Math.sin(state.roll) * GRAVITY) / speed;
  const desiredPitch = 0.018 + controlCurve(controls.pitch) * 0.62;
  const desiredRoll = controlCurve(controls.roll) * 0.94;
  const pitchError = desiredPitch - state.pitch;
  const rollError = wrapAngle(desiredRoll - state.roll);

  const targetPitchRate = clamp(pitchError * 4.05 * authority, -1.55, 1.55);
  const targetRollRate = clamp(rollError * 4.45 * authority, -1.9, 1.9);
  state.pitchRate = expLerp(state.pitchRate, targetPitchRate, 6.4, dt);
  state.rollRate = expLerp(state.rollRate, targetRollRate, 6.8, dt);
  state.yawRate = expLerp(
    state.yawRate,
    clamp(controlCurve(controls.yaw) * 0.64 * authority + bankTurnRate * 1.62, -1.15, 1.15),
    5.8,
    dt,
  );
  state.pitch = clamp(state.pitch + state.pitchRate * dt, -0.72, 0.68);
  state.roll = clamp(wrapAngle(state.roll + state.rollRate * dt), -1.02, 1.02);
  state.yaw = wrapAngle(state.yaw + state.yawRate * dt);
  state.throttle = clamp(state.throttle + controls.throttle * 0.92 * dt, 0, 1);

  const basis = basisFromEuler(state.yaw, state.pitch, state.roll);
  const stallFactor = smoothstep(referenceSpeed * 0.56, referenceSpeed * 0.84, speed);
  const maximumThrust = 32 + smoothstep(75, 115, referenceSpeed) * 18;
  const targetSpeed = referenceSpeed * (0.82 + state.throttle * 0.26);
  const dragCoefficient = maximumThrust / ((referenceSpeed * 1.08) ** 2);
  const baseDragAcceleration = dragCoefficient * speed * speed;
  const thrust = clamp(
    baseDragAcceleration + (targetSpeed - speed) * 2.15,
    0,
    maximumThrust,
  );
  const liftCoefficient = 10.8 / (referenceSpeed * referenceSpeed);
  const lift = Math.min(13.2, liftCoefficient * speed * speed) * stallFactor;
  const dragFactor = dragCoefficient * speed;
  const overspeedDrag = Math.max(0, speed - targetSpeed) * 1.35;
  const lateralSpeed = dot(state.velocity, basis.right);
  const verticalSpeedAlongBody = dot(state.velocity, basis.up);

  let acceleration = scale(basis.forward, thrust);
  acceleration = add(acceleration, scale(basis.up, lift));
  acceleration = add(acceleration, { x: 0, y: 0, z: -GRAVITY });
  acceleration = add(acceleration, scale(state.velocity, -dragFactor));
  acceleration = add(acceleration, scale(state.velocity, -overspeedDrag / speed));
  acceleration = add(acceleration, scale(basis.right, -lateralSpeed * 1.55));
  acceleration = add(acceleration, scale(basis.up, -verticalSpeedAlongBody * 0.075));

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

function controlCurve(value: number): number {
  const clamped = clamp(value, -1, 1);
  if (Math.abs(clamped) < 0.025) return 0;
  const normalized = (Math.abs(clamped) - 0.025) / 0.975;
  return Math.sign(clamped) * Math.pow(normalized, 1.12);
}
