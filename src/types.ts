export type AppPhase = "select" | "preparing" | "flight" | "paused" | "results";
export type MapMode = "generated" | "demo";
export type CameraMode = "chase" | "fpv";
export type MissionStatus = "ready" | "active" | "success" | "failed";
export type CollisionMode = "cruise" | "near-surface";

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface AreaSelection {
  centerLat: number;
  centerLon: number;
  sizeKm: 20;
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
  sizeKm: 20;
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
}

export interface GeneratedFeatureSet {
  roads: Array<{ points: Array<[number, number]>; width: number; kind: string }>;
  buildings: GeneratedBuilding[];
  water: Array<{ points: Array<[number, number]> }>;
}

export interface GeneratedBuilding {
  x: number;
  y: number;
  width: number;
  depth: number;
  height: number;
  rotation: number;
  footprint?: Array<[number, number]>;
  kind?: string;
  levels?: number;
  roofShape?: string;
  roofHeight?: number;
}

export interface GeneratedAreaManifest {
  schemaVersion: 1;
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
  featuresUrl: string;
  chunks: WorldChunk[];
  sources: Array<{ name: string; attribution: string; status: "live" | "fallback" }>;
}

export interface FlightState {
  position: Vec3;
  previousPosition: Vec3;
  velocity: Vec3;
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
  score: number;
  resultTitle: string;
  resultDetail: string;
}

export interface InputActions {
  controls: ControlState;
  dropCargo: boolean;
  toggleCamera: boolean;
  restart: boolean;
  pause: boolean;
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
}
