import type { Vec3 } from "../types";

export const VEC3_ZERO: Vec3 = { x: 0, y: 0, z: 0 };

export function add(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

export function subtract(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

export function scale(v: Vec3, scalar: number): Vec3 {
  return { x: v.x * scalar, y: v.y * scalar, z: v.z * scalar };
}

export function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

export function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

export function length(v: Vec3): number {
  return Math.hypot(v.x, v.y, v.z);
}

export function normalize(v: Vec3): Vec3 {
  const magnitude = length(v);
  return magnitude > 1e-8 ? scale(v, 1 / magnitude) : { ...VEC3_ZERO };
}

export function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

export function lerp(from: number, to: number, amount: number): number {
  return from + (to - from) * amount;
}

export function expLerp(from: number, to: number, sharpness: number, dt: number): number {
  return lerp(from, to, 1 - Math.exp(-sharpness * dt));
}

export function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = clamp((value - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function wrapAngle(angle: number): number {
  let wrapped = angle;
  while (wrapped > Math.PI) wrapped -= Math.PI * 2;
  while (wrapped < -Math.PI) wrapped += Math.PI * 2;
  return wrapped;
}

export function distance2d(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export interface AircraftBasis {
  forward: Vec3;
  right: Vec3;
  up: Vec3;
}

export function basisFromEuler(yaw: number, pitch: number, roll: number): AircraftBasis {
  const cosPitch = Math.cos(pitch);
  const forward = normalize({
    x: Math.sin(yaw) * cosPitch,
    y: Math.cos(yaw) * cosPitch,
    z: Math.sin(pitch),
  });
  const levelRight = normalize({ x: Math.cos(yaw), y: -Math.sin(yaw), z: 0 });
  const levelUp = normalize(cross(levelRight, forward));
  const right = normalize(add(scale(levelRight, Math.cos(roll)), scale(levelUp, Math.sin(roll))));
  const up = normalize(cross(right, forward));
  return { forward, right, up };
}

export function transformLocalPoint(origin: Vec3, basis: AircraftBasis, local: Vec3): Vec3 {
  return add(
    origin,
    add(scale(basis.forward, local.x), add(scale(basis.right, local.y), scale(basis.up, local.z))),
  );
}

export function radiansToDegrees(radians: number): number {
  return (radians * 180) / Math.PI;
}
