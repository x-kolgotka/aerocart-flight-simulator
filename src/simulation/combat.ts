import type {
  AirDefenseState,
  CargoState,
  CombatEvent,
  CombatState,
  ExplosiveBarrelState,
  FlightState,
  HomingMissileState,
  Vec3,
} from "../types";
import { add, clamp, distance2d, dot, length, normalize, scale, subtract } from "./math";

const MISSILE_RANGE = 3_600;
const TRACER_RANGE = 1_750;
const BARREL_BLAST_RADIUS = 58;
const DRONE_HIT_RADIUS = 5.5;
const ENGAGEMENT_GRACE_SECONDS = 12;

export type SurfaceSampler = (x: number, y: number) => number;
export type PlacementBlocker = (x: number, y: number) => boolean;
export type SegmentBlocker = (start: Vec3, end: Vec3) => boolean;

export interface CombatStepResult {
  events: CombatEvent[];
  destroyed: boolean;
}

export interface CombatTarget {
  id: string;
  flight: FlightState;
  integrity: number;
  maxIntegrity: number;
}

export interface MultiCombatStepResult {
  events: CombatEvent[];
  destroyedIds: string[];
}

export function createCombatState(
  spawn: Vec3,
  target: Vec3,
  surfaceAt: SurfaceSampler,
  blockedAt: PlacementBlocker = () => false,
  maxIntegrity = 100,
): CombatState {
  const route = normalize({ x: target.x - spawn.x, y: target.y - spawn.y, z: 0 });
  const forward = length(route) > 0.5 ? route : { x: 0, y: 1, z: 0 };
  const right = { x: forward.y, y: -forward.x, z: 0 };
  const routeDistance = Math.max(2_400, distance2d(spawn, target));
  const at = (along: number, across: number): Vec3 => findGroundPlacement(
    target.x - forward.x * along + right.x * across,
    target.y - forward.y * along + right.y * across,
    surfaceAt,
    blockedAt,
  );

  const clusters: Array<[number, number]> = [
    [routeDistance * 0.86, -185],
    [routeDistance * 0.68, 255],
    [routeDistance * 0.5, -285],
    [routeDistance * 0.3, 235],
    [Math.min(420, routeDistance * 0.12), -175],
  ];
  const barrels: ExplosiveBarrelState[] = clusters.flatMap(([along, across], clusterIndex) => {
    const center = at(along, across);
    return [
      [7, -6],
      [0, 4],
      [-8, -5],
    ].map(([forwardOffset, rightOffset], barrelIndex) => {
      const x = center.x + forward.x * forwardOffset + right.x * rightOffset;
      const y = center.y + forward.y * forwardOffset + right.y * rightOffset;
      return {
        id: `barrel-${clusterIndex * 3 + barrelIndex + 1}`,
        position: { x, y, z: surfaceAt(x, y) + 3.2 },
        exploded: false,
      };
    });
  });

  const defenseOffsets: Array<[number, number]> = [
    [routeDistance * 0.78, 690],
    [routeDistance * 0.52, -820],
    [routeDistance * 0.26, 640],
  ];
  const airDefenses: AirDefenseState[] = defenseOffsets.map(([along, across], index) => ({
    id: `sam-${index + 1}`,
    position: at(along, across),
    missileCooldown: 5.2 + index * 1.8,
    tracerCooldown: 2.4 + index * 0.65,
    burstShots: 0,
    shotsFired: 0,
    alive: true,
  }));

  return {
    time: 0,
    integrity: maxIntegrity,
    maxIntegrity,
    barrels,
    airDefenses,
    missiles: [],
    tracers: [],
    nextMissileId: 1,
    nextTracerId: 1,
  };
}

export function stepCombat(
  state: CombatState,
  flight: FlightState,
  cargo: CargoState | null,
  dt: number,
  surfaceAt: SurfaceSampler,
  segmentBlocked: SegmentBlocker = () => false,
): CombatStepResult {
  const target: CombatTarget = {
    id: "solo",
    flight,
    integrity: state.integrity,
    maxIntegrity: state.maxIntegrity,
  };
  const result = stepCombatTargets(state, [target], cargo, dt, surfaceAt, segmentBlocked);
  state.integrity = target.integrity;
  state.maxIntegrity = target.maxIntegrity;
  return { events: result.events, destroyed: result.destroyedIds.length > 0 };
}

export function stepCombatTargets(
  state: CombatState,
  targets: CombatTarget[],
  cargo: CargoState | null,
  dt: number,
  surfaceAt: SurfaceSampler,
  segmentBlocked: SegmentBlocker = () => false,
): MultiCombatStepResult {
  const events: CombatEvent[] = [];
  state.time += dt;

  const detonationQueue: ExplosiveBarrelState[] = [];
  for (const barrel of state.barrels) {
    if (barrel.exploded) continue;
    if (targets.some((target) => distance3d(barrel.position, target.flight.position) <= 9.5)) detonationQueue.push(barrel);
  }
  void cargo;

  for (const defense of state.airDefenses) {
    if (!defense.alive) continue;
    defense.missileCooldown -= dt;
    defense.tracerCooldown -= dt;
    if (defense.operatorId) continue;
    const target = nearestEngageableTarget(defense, targets);
    if (!target) continue;
    const horizontalRange = distance2d(defense.position, target.flight.position);
    const altitude = target.flight.position.z - defense.position.z;
    const canEngage = state.time >= ENGAGEMENT_GRACE_SECONDS
      && altitude >= 25
      && horizontalRange <= MISSILE_RANGE;
    if (!canEngage) continue;

    const activeFromSite = state.missiles.filter((missile) => missile.active && missile.sourceId === defense.id).length;
    if (defense.missileCooldown <= 0 && activeFromSite < 1) {
      launchMissile(state, defense, target, events);
      defense.missileCooldown = 11.5 + deterministicNoise(defense.shotsFired, defense.position.x) * 3.2;
    }

    if (horizontalRange <= TRACER_RANGE && defense.tracerCooldown <= 0) {
      if (defense.burstShots <= 0) defense.burstShots = 3;
      fireTracer(state, defense, target, events);
      defense.burstShots -= 1;
      defense.tracerCooldown = defense.burstShots > 0
        ? 0.17
        : 3.8 + deterministicNoise(defense.shotsFired, defense.position.y) * 1.6;
    }
  }

  for (const tracer of state.tracers) {
    tracer.previousPosition = { ...tracer.position };
    tracer.position = add(tracer.position, scale(tracer.velocity, dt));
    tracer.ttl -= dt;
    if (segmentBlocked(tracer.previousPosition, tracer.position)) {
      tracer.ttl = 0;
      continue;
    }
    const hitTarget = targets.find((target) =>
      distancePointToSegment(target.flight.position, tracer.previousPosition, tracer.position) <= DRONE_HIT_RADIUS,
    );
    if (hitTarget) {
      tracer.ttl = 0;
      applyDamage(hitTarget, 0.65, "tracer", events);
      continue;
    }
    if (tracer.position.z <= surfaceAt(tracer.position.x, tracer.position.y) + 0.35) tracer.ttl = 0;
  }
  state.tracers = state.tracers.filter((tracer) => tracer.ttl > 0);

  for (const missile of state.missiles) {
    if (!missile.active) continue;
    const target = targets.find((candidate) => candidate.id === (missile.targetId ?? "solo"));
    if (!target) {
      missile.active = false;
      continue;
    }
    stepMissile(missile, target.flight, dt);
    if (segmentBlocked(missile.previousPosition, missile.position)) {
      missile.active = false;
      events.push({ type: "missile-exploded", position: { ...missile.position }, hit: false });
      continue;
    }
    const hitDistance = distancePointToSegment(target.flight.position, missile.previousPosition, missile.position);
    if (hitDistance <= 8.5) {
      missile.active = false;
      events.push({ type: "missile-exploded", position: { ...missile.position }, hit: true });
      applyDamage(target, clamp(38 - hitDistance * 1.25, 24, 38), "missile", events);
      continue;
    }
    const ground = surfaceAt(missile.position.x, missile.position.y);
    if (missile.age >= 19 || missile.position.z <= ground + 0.8) {
      missile.active = false;
      events.push({ type: "missile-exploded", position: { ...missile.position, z: Math.max(missile.position.z, ground) }, hit: false });
    }
  }
  state.missiles = state.missiles.filter((missile) => missile.active);

  resolveBarrelDetonations(state, detonationQueue, targets, events);
  return { events, destroyedIds: targets.filter((target) => target.integrity <= 0).map((target) => target.id) };
}

export function fireAirDefense(
  state: CombatState,
  defenseId: string,
  target: CombatTarget,
  weapon: "tracer" | "missile",
): CombatEvent[] {
  const defense = state.airDefenses.find((candidate) => candidate.id === defenseId);
  if (!defense?.alive) throw new Error("Позиция ПВО недоступна");
  const range = distance2d(defense.position, target.flight.position);
  if (target.flight.position.z - defense.position.z < 25 || range > (weapon === "missile" ? MISSILE_RANGE : TRACER_RANGE)) {
    throw new Error("Цель вне зоны поражения");
  }
  const events: CombatEvent[] = [];
  if (weapon === "missile") {
    if (defense.missileCooldown > 0) throw new Error("Ракета перезаряжается");
    launchMissile(state, defense, target, events);
    defense.missileCooldown = 11.5;
  } else {
    if (defense.tracerCooldown > 0) throw new Error("Пушка перезаряжается");
    fireTracer(state, defense, target, events);
    defense.tracerCooldown = 0.17;
  }
  return events;
}

export function combatThreat(state: CombatState, flightPosition: Vec3): "clear" | "tracking" | "missile" {
  if (state.missiles.some((missile) => missile.active)) return "missile";
  if (state.airDefenses.some((defense) =>
    defense.alive
    && distance2d(defense.position, flightPosition) <= MISSILE_RANGE
    && flightPosition.z - defense.position.z >= 25
  )) return "tracking";
  return "clear";
}

export function nearestBarrelDistance(state: CombatState, position: Vec3): number | null {
  let nearest = Number.POSITIVE_INFINITY;
  for (const barrel of state.barrels) {
    if (!barrel.exploded) nearest = Math.min(nearest, distance2d(barrel.position, position));
  }
  return Number.isFinite(nearest) ? nearest : null;
}

export function nearestBarrelPosition(state: CombatState, position: Vec3): Vec3 | null {
  let nearest: ExplosiveBarrelState | null = null;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const barrel of state.barrels) {
    if (barrel.exploded) continue;
    const distance = distance2d(barrel.position, position);
    if (distance < nearestDistance) {
      nearest = barrel;
      nearestDistance = distance;
    }
  }
  return nearest ? { ...nearest.position } : null;
}

export function destroyedCanisterGroups(state: CombatState): number {
  let destroyed = 0;
  for (let index = 0; index < state.barrels.length; index += 3) {
    if (state.barrels.slice(index, index + 3).every((barrel) => barrel.exploded)) destroyed += 1;
  }
  return destroyed;
}

export function resetCombatForRespawn(state: CombatState): void {
  state.integrity = state.maxIntegrity;
  state.missiles = [];
  state.tracers = [];
  for (const defense of state.airDefenses) {
    defense.missileCooldown = Math.max(defense.missileCooldown, 5.5);
    defense.tracerCooldown = Math.max(defense.tracerCooldown, 2.8);
    defense.burstShots = 0;
  }
}

function launchMissile(
  state: CombatState,
  defense: AirDefenseState,
  target: CombatTarget,
  events: CombatEvent[],
): void {
  const position = raise(defense.position, 4.8);
  const initialDirection = normalize(add(
    normalize(subtract(target.flight.position, position)),
    { x: 0, y: 0, z: 0.75 },
  ));
  state.missiles.push({
    id: `missile-${state.nextMissileId++}`,
    sourceId: defense.id,
    targetId: target.id,
    position: { ...position },
    previousPosition: { ...position },
    velocity: scale(initialDirection, 92),
    age: 0,
    active: true,
  });
  defense.shotsFired += 1;
  events.push({ type: "missile-launched", position: { ...position }, defenseId: defense.id });
}

function stepMissile(missile: HomingMissileState, flight: FlightState, dt: number): void {
  missile.previousPosition = { ...missile.position };
  missile.age += dt;
  const distance = distance3d(missile.position, flight.position);
  const timeToTarget = clamp(distance / Math.max(120, length(missile.velocity)), 0.08, 1.1);
  const intercept = add(flight.position, scale(flight.velocity, timeToTarget * 0.58));
  const desiredDirection = normalize(subtract(intercept, missile.position));
  const currentDirection = normalize(missile.velocity);
  const turnBlend = clamp((0.88 + missile.age * 0.042) * dt, 0, 0.12);
  const steered = normalize(add(scale(currentDirection, 1 - turnBlend), scale(desiredDirection, turnBlend)));
  const speed = clamp(length(missile.velocity) + dt * 25, 92, 215);
  missile.velocity = scale(steered, speed);
  missile.position = add(missile.position, scale(missile.velocity, dt));
}

function fireTracer(
  state: CombatState,
  defense: AirDefenseState,
  target: CombatTarget,
  events: CombatEvent[],
): void {
  const start = raise(defense.position, 4.2);
  const range = distance3d(start, target.flight.position);
  const predicted = add(target.flight.position, scale(target.flight.velocity, range / 930));
  const shotIndex = defense.shotsFired++;
  const noiseA = deterministicNoise(shotIndex * 2 + 1, defense.position.x);
  const noiseB = deterministicNoise(shotIndex * 2 + 2, defense.position.y);
  const spreadRadius = shotIndex % 5 === 2 ? 5 + noiseA * 9 : 14 + noiseA * (12 + range * 0.009);
  const spreadAngle = noiseB * Math.PI * 2;
  const aim = add(predicted, {
    x: Math.cos(spreadAngle) * spreadRadius,
    y: Math.sin(spreadAngle) * spreadRadius,
    z: (noiseB - 0.5) * spreadRadius * 0.65,
  });
  const direction = normalize(subtract(aim, start));
  const velocity = scale(direction, 930);
  const end = add(start, scale(direction, 12));
  const tracer = {
    id: `tracer-${state.nextTracerId++}`,
    position: { ...start },
    previousPosition: { ...start },
    velocity,
    ttl: 3.4,
  };
  state.tracers.push(tracer);
  events.push({ type: "tracer-fired", start: { ...start }, end, hit: false });
}

function resolveBarrelDetonations(
  state: CombatState,
  initial: ExplosiveBarrelState[],
  targets: CombatTarget[],
  events: CombatEvent[],
): void {
  const queue = [...new Set(initial)];
  while (queue.length > 0) {
    const barrel = queue.shift();
    if (!barrel || barrel.exploded) continue;
    barrel.exploded = true;
    events.push({ type: "barrel-exploded", position: { ...barrel.position }, barrelId: barrel.id });
    for (const target of targets) {
      const distance = distance3d(barrel.position, target.flight.position);
      if (distance < BARREL_BLAST_RADIUS) {
        applyDamage(target, (1 - distance / BARREL_BLAST_RADIUS) * 88, "barrel", events);
      }
    }
    for (const neighbour of state.barrels) {
      if (!neighbour.exploded && distance3d(barrel.position, neighbour.position) <= 18) queue.push(neighbour);
    }
  }
}

function applyDamage(
  target: CombatTarget,
  amount: number,
  source: "missile" | "tracer" | "barrel",
  events: CombatEvent[],
): void {
  const actual = Math.min(target.integrity, Math.max(0, amount));
  if (actual <= 0) return;
  target.integrity = Math.max(0, target.integrity - actual);
  events.push({ type: "drone-damaged", amount: actual, source, targetId: target.id });
}

function nearestEngageableTarget(defense: AirDefenseState, targets: CombatTarget[]): CombatTarget | null {
  let nearest: CombatTarget | null = null;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const target of targets) {
    const altitude = target.flight.position.z - defense.position.z;
    const distance = distance2d(defense.position, target.flight.position);
    if (altitude < 25 || distance > MISSILE_RANGE || distance >= nearestDistance) continue;
    nearest = target;
    nearestDistance = distance;
  }
  return nearest;
}

function findGroundPlacement(
  x: number,
  y: number,
  surfaceAt: SurfaceSampler,
  blockedAt: PlacementBlocker,
): Vec3 {
  for (let ring = 0; ring <= 8; ring += 1) {
    const radius = ring * 32;
    const samples = Math.max(1, ring * 6);
    for (let index = 0; index < samples; index += 1) {
      const angle = (index / samples) * Math.PI * 2;
      const px = x + Math.cos(angle) * radius;
      const py = y + Math.sin(angle) * radius;
      if (!blockedAt(px, py)) return { x: px, y: py, z: surfaceAt(px, py) };
    }
  }
  return { x, y, z: surfaceAt(x, y) };
}

function raise(point: Vec3, amount: number): Vec3 {
  return { x: point.x, y: point.y, z: point.z + amount };
}

function distance3d(a: Vec3, b: Vec3): number {
  return length(subtract(a, b));
}

export function distancePointToSegment(point: Vec3, start: Vec3, end: Vec3): number {
  const segment = subtract(end, start);
  const lengthSquared = dot(segment, segment);
  if (lengthSquared <= Number.EPSILON) return distance3d(point, start);
  const t = clamp(dot(subtract(point, start), segment) / lengthSquared, 0, 1);
  return distance3d(point, add(start, scale(segment, t)));
}

function deterministicNoise(seed: number, salt: number): number {
  const value = Math.sin(seed * 12.9898 + salt * 0.000731) * 43_758.5453;
  return value - Math.floor(value);
}
