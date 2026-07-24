export type AppPhase = "select" | "preparing" | "flight" | "paused" | "results";
export type MapMode = "generated" | "demo";
export type CameraMode = "chase" | "fpv";
export type MissionStatus = "ready" | "active" | "success" | "failed";
export type CollisionMode = "cruise" | "near-surface";
export type DroneId = "geran-2" | "shahed-136" | "flamingo-fp5";
export type PlayerRole = "drone" | "air-defense";
export type DroneSilhouette = "delta" | "cruise";

export interface DroneProfile {
  id: DroneId;
  name: string;
  callsign: string;
  role: string;
  description: string;
  accentColor: number;
  cruiseSpeed: number;
  maxIntegrity: number;
  agilityLabel: string;
  modelUrl: string;
  silhouette: DroneSilhouette;
  airframeLength: number;
  wingspan: number;
  airframeHeight: number;
  chaseDistance: number;
  chaseHeight: number;
  chaseLookAhead: number;
  fpvForward: number;
  fpvHeight: number;
  assetCredit: string;
  assetCreditUrl: string;
}

export interface SessionLoadout {
  role: PlayerRole;
  droneId: DroneId;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface AreaSelection {
  centerLat: number;
  centerLon: number;
  sizeKm: 60;
  label: string;
}

export interface PreparedArea {
  selection: AreaSelection;
  mapMode: MapMode;
  mapId: string;
  manifestUrl: string;
  target: Vec3;
  targetSurfaceHeight: number;
  spawn: Vec3;
  preparedAt: number;
}

export type BuildJobStatus = "queued" | "fetching" | "terrain" | "features" | "packaging" | "ready" | "failed";

export interface BuildAreaRequest {
  centerLat: number;
  centerLon: number;
  sizeKm: 60;
  generatorVersion: string;
  allowSynthetic?: boolean;
}

export interface BuildJob {
  id: string;
  mapId: string;
  status: BuildJobStatus;
  progress: number;
  detail: string;
  cached: boolean;
  manifestUrl: string | null;
  error: string | null;
}

export interface WorldChunk {
  id: string;
  x: number;
  y: number;
  size: number;
  lodResolutions: [number, number, number];
  featuresUrl: string;
}

export type GeneratedSource = "osm" | "overture" | "merged";

export interface GeneratedPolygon {
  outer: Array<[number, number]>;
  holes: Array<Array<[number, number]>>;
}

export interface GeneratedRoad {
  id: string;
  source: GeneratedSource;
  points: Array<[number, number]>;
  width: number;
  lanes?: number;
  kind: string;
}

export interface GeneratedFeatureSet {
  roads: GeneratedRoad[];
  buildings: GeneratedBuilding[];
  water: Array<{ points: Array<[number, number]> }>;
}

export interface GeneratedBuilding {
  id: string;
  parentId?: string;
  hasParts?: boolean;
  source: GeneratedSource;
  x: number;
  y: number;
  width: number;
  depth: number;
  height: number;
  minHeight: number;
  rotation: number;
  polygons: GeneratedPolygon[];
  kind?: string;
  levels?: number;
  roofShape?: string;
  roofHeight?: number;
  roofDirection?: number;
  roofOrientation?: string;
  facadeColor?: string;
  facadeMaterial?: string;
  roofColor?: string;
  roofMaterial?: string;
}

export interface GeneratedAreaManifest {
  schemaVersion: 2;
  generatorVersion: string;
  mapId: string;
  selection: AreaSelection;
  coordinateFrame: "ENU";
  originElevation: number;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  spawn: Vec3;
  target: Vec3;
  targetSurfaceHeight: number;
  heightmap: { url: string; width: number; height: number; cellSize: number };
  landcover: { url: string; width: number; height: number } | null;
  chunks: WorldChunk[];
  sources: Array<{
    name: string;
    attribution: string;
    status: "live" | "partial" | "fallback";
    version?: string;
  }>;
}

export interface FlightState {
  position: Vec3;
  previousPosition: Vec3;
  velocity: Vec3;
  referenceSpeed: number;
  pitch: number;
  roll: number;
  yaw: number;
  pitchRate: number;
  rollRate: number;
  yawRate: number;
  throttle: number;
  elapsed: number;
  crashed: boolean;
  outOfBoundsTime: number;
}

export interface ControlState {
  pitch: number;
  roll: number;
  yaw: number;
  throttle: number;
}

export interface CargoState {
  position: Vec3;
  velocity: Vec3;
  active: boolean;
  impacted: boolean;
}

export interface MissionState {
  status: MissionStatus;
  cargoAvailable: boolean;
  cargo: CargoState | null;
  elapsed: number;
  impactDistance: number | null;
  targetsDestroyed: number;
  targetCount: number;
  respawns: number;
  score: number;
  resultTitle: string;
  resultDetail: string;
}

export interface ExplosiveBarrelState {
  id: string;
  position: Vec3;
  exploded: boolean;
}

export interface AirDefenseState {
  id: string;
  operatorId?: string;
  position: Vec3;
  missileCooldown: number;
  tracerCooldown: number;
  burstShots: number;
  shotsFired: number;
  alive: boolean;
}

export interface HomingMissileState {
  id: string;
  sourceId: string;
  targetId?: string;
  position: Vec3;
  previousPosition: Vec3;
  velocity: Vec3;
  age: number;
  active: boolean;
}

export interface TracerState {
  id: string;
  position: Vec3;
  previousPosition: Vec3;
  velocity: Vec3;
  ttl: number;
}

export type CombatEvent =
  | { type: "missile-launched"; position: Vec3; defenseId: string }
  | { type: "missile-exploded"; position: Vec3; hit: boolean }
  | { type: "tracer-fired"; start: Vec3; end: Vec3; hit: boolean }
  | { type: "barrel-exploded"; position: Vec3; barrelId: string }
  | { type: "drone-damaged"; amount: number; source: "missile" | "tracer" | "barrel"; targetId?: string };

export interface CombatState {
  time: number;
  integrity: number;
  maxIntegrity: number;
  barrels: ExplosiveBarrelState[];
  airDefenses: AirDefenseState[];
  missiles: HomingMissileState[];
  tracers: TracerState[];
  nextMissileId: number;
  nextTracerId: number;
}

export interface InputActions {
  controls: ControlState;
  dropCargo: boolean;
  toggleCamera: boolean;
  restart: boolean;
  pause: boolean;
  firePrimary: boolean;
  fireMissile: boolean;
}

export interface CollisionSample {
  surfaceHeight: number;
  altitudeAgl: number;
  measuredAt: number;
  mode: CollisionMode;
  collided: boolean;
  heightSamplesPerSecond: number;
  streamingWarning: boolean;
}

export interface Telemetry {
  speedKmh: number;
  altitudeAgl: number;
  throttlePercent: number;
  heading: number;
  targetDistance: number;
  verticalSpeed: number;
  fps: number;
  streamingWarning: boolean;
  heightSamplesPerSecond: number;
  collisionMode: CollisionMode;
  loadedChunks: number;
  integrity: number;
  threatLevel: "clear" | "tracking" | "missile";
  activeMissiles: number;
  barrelsRemaining: number;
  nearestBarrelDistance: number | null;
}
