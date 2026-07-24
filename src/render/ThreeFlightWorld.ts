import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { Sky } from "three/addons/objects/Sky.js";
import type {
  CameraMode,
  CargoState,
  CombatEvent,
  CombatState,
  CollisionSample,
  DroneProfile,
  FlightState,
  GeneratedAreaManifest,
  GeneratedBuilding,
  GeneratedFeatureSet,
  Vec3,
  WorldChunk,
} from "../types";
import { basisFromEuler, distance2d, transformLocalPoint } from "../simulation/math";
import { createCombatState } from "../simulation/combat";
import { sampleByteNearest, sampleHeightBilinear } from "./heightfield";
import { CombatRenderer } from "./CombatRenderer";
import { createProceduralBuildings, disposeProceduralBuildingResources } from "./ProceduralBuildings";
import { createProceduralTerrainMaterial } from "./ProceduralTerrainMaterial";
import { createRoadMesh, disposeRoadResources } from "./RoadGeometry";
import type { NetworkDrone } from "../multiplayer/protocol";

const INITIAL_FEATURE_RADIUS = 2_600;
const FEATURE_STREAM_RADIUS = 2_200;
const FEATURE_RETAIN_RADIUS = 4_500;
const COMBAT_TERRAIN_HALF_SIZE = 6_000;
const TERRAIN_GRID_RESOLUTION = 257;
const RENDER_CELLS_PER_FEATURE_CHUNK = 4;
const MAX_RENDER_PIXELS = 2_500_000;

interface FeatureBuildJob {
  chunk: WorldChunk;
  cellId: string;
  centerX: number;
  centerY: number;
  origin: [number, number];
  features: GeneratedFeatureSet;
}

export class ThreeFlightWorld {
  readonly collisionSample: CollisionSample = {
    surfaceHeight: 0,
    altitudeAgl: 0,
    measuredAt: 0,
    mode: "cruise",
    collided: false,
    heightSamplesPerSecond: 0,
    streamingWarning: true,
  };
  loadedChunks = 0;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(59, 1, 0.2, 90_000);
  private readonly terrainRoot = new THREE.Group();
  private readonly featureRoot = new THREE.Group();
  private readonly markerRoot = new THREE.Group();
  private readonly combatRenderer = new CombatRenderer();
  private readonly cargoMesh = new THREE.Mesh(
    new THREE.BoxGeometry(1.2, 0.85, 0.8),
    new THREE.MeshStandardMaterial({ color: 0xf5a623, roughness: 0.55, metalness: 0.12 }),
  );
  private readonly sun = new THREE.DirectionalLight(0xffefd9, 2.35);
  private readonly resizeObserver: ResizeObserver;
  private readonly gltfLoader = new GLTFLoader();
  private readonly waterMaterial = createCoastalWaterMaterial();
  private manifest: GeneratedAreaManifest | null = null;
  private heightData: Float32Array | null = null;
  private landcoverData: Uint8Array | null = null;
  private features: GeneratedFeatureSet = { roads: [], buildings: [], water: [] };
  private readonly loadedFeatureChunks = new Map<string, GeneratedFeatureSet>();
  private readonly featureChunkLoads = new Map<string, Promise<void>>();
  private readonly featureBuildQueue: FeatureBuildJob[] = [];
  private featureDataDirty = false;
  private readonly buildingCells = new Map<string, GeneratedBuilding[]>();
  private aircraft: THREE.Group | null = null;
  private readonly networkAircraft = new Map<string, THREE.Mesh>();
  private propeller: THREE.Object3D | null = null;
  private propellerAngle = 0;
  private collisionProbes = createCollisionProbes(3.5, 2.5, 0.8);
  private chaseDistance = 9.5;
  private chaseHeight = 3.2;
  private chaseLookAhead = 12;
  private fpvForward = 1.22;
  private fpvHeight = 0.18;
  private readonly cameraPosition = new THREE.Vector3();
  private cinematicTarget: THREE.Vector3 | null = null;
  private cinematicTime = 0;
  private running = false;
  private lastFeatureCenter = new THREE.Vector2(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY);
  private currentPixelRatio = Math.min(window.devicePixelRatio, 1);
  private frameRateAverage = 60;
  private qualityAccumulator = 0;
  private featureBuildCooldown = 0;
  private lastRenderTime = performance.now();

  constructor(private readonly container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "high-performance" });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    // At flight altitude, facade shadow-map sampling is visually negligible but
    // expensive across a dense city. Normal-based direct lighting keeps volume
    // without rendering another full scene pass every frame.
    this.renderer.shadowMap.enabled = false;
    this.currentPixelRatio = this.maximumPixelRatio();
    this.renderer.setPixelRatio(this.currentPixelRatio);
    this.renderer.domElement.setAttribute("aria-label", "Процедурная сцена полёта");
    this.container.append(this.renderer.domElement);
    this.scene.background = new THREE.Color(0x82989b);
    this.scene.fog = new THREE.FogExp2(0x82989b, 0.000018);
    this.scene.add(this.terrainRoot, this.featureRoot, this.markerRoot, this.combatRenderer.root);
    this.buildSky();
    this.scene.add(new THREE.HemisphereLight(0xd8e5ee, 0x45463f, 1.18));
    this.sun.intensity = 2.35;
    this.sun.position.set(-4500, 7000, -2500);
    this.sun.castShadow = false;
    this.scene.add(this.sun, this.sun.target);
    this.cargoMesh.castShadow = true;
    this.cargoMesh.visible = false;
    this.scene.add(this.cargoMesh);
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
    this.setActive(false);
  }

  private buildSky(): void {
    const sky = new Sky();
    sky.name = "Coastal atmosphere";
    sky.scale.setScalar(150_000);
    sky.material.uniforms.turbidity.value = 8.2;
    sky.material.uniforms.rayleigh.value = 1.15;
    sky.material.uniforms.mieCoefficient.value = 0.0062;
    sky.material.uniforms.mieDirectionalG.value = 0.86;
    sky.material.uniforms.sunPosition.value.copy(
      new THREE.Vector3().setFromSphericalCoords(
        1,
        THREE.MathUtils.degToRad(62),
        THREE.MathUtils.degToRad(232),
      ),
    );
    this.scene.add(sky);
  }

  async load(
    manifest: GeneratedAreaManifest,
    report?: (progress: number, detail: string) => void,
    droneProfile?: DroneProfile,
  ): Promise<void> {
    this.clearWorld();
    this.manifest = manifest;
    report?.(0.95, "Читаем локальный heightfield");
    const [heightBuffer, landcoverBuffer] = await Promise.all([
      fetch(manifest.heightmap.url).then(assertResponse).then((response) => response.arrayBuffer()),
      manifest.landcover
        ? fetch(manifest.landcover.url).then(assertResponse).then((response) => response.arrayBuffer()).catch(() => null)
        : Promise.resolve(null),
    ]);
    this.heightData = new Float32Array(heightBuffer);
    this.landcoverData = landcoverBuffer ? new Uint8Array(landcoverBuffer) : null;
    this.features = { roads: [], buildings: [], water: [] };
    report?.(0.97, "Строим LOD-чанки и потоковые объекты");
    this.buildTerrain();
    await this.ensureFeatureChunks(
      manifest.target.x,
      manifest.target.y,
      INITIAL_FEATURE_RADIUS,
    );
    this.buildVegetation();
    await this.loadDrone(droneProfile);
    this.collisionSample.streamingWarning = false;
    report?.(1, "Процедурный сектор готов");
  }

  setActive(active: boolean): void {
    this.running = active;
    this.container.style.visibility = active ? "visible" : "hidden";
    this.container.style.pointerEvents = active ? "auto" : "none";
    if (active) this.resize();
  }

  startFlight(): void {
    this.setActive(true);
    this.collisionSample.collided = false;
    this.collisionSample.streamingWarning = false;
  }

  stopFlight(): void {
    this.setActive(false);
    this.cargoMesh.visible = false;
  }

  updateAircraft(state: FlightState, cameraMode: CameraMode, dt: number): void {
    if (!this.aircraft) return;
    const basis = basisFromEuler(state.yaw, state.pitch, state.roll);
    const forward = vectorToThree(basis.forward);
    const up = vectorToThree(basis.up);
    const left = vectorToThree({ x: -basis.right.x, y: -basis.right.y, z: -basis.right.z });
    const position = pointToThree(state.position);
    const matrix = new THREE.Matrix4().makeBasis(forward, up, left);
    matrix.setPosition(position);
    this.aircraft.matrix.copy(matrix);
    this.aircraft.matrixAutoUpdate = false;
    this.propellerAngle = (this.propellerAngle + dt * (22 + state.throttle * 58)) % (Math.PI * 2);
    if (this.propeller) this.propeller.rotation.x = this.propellerAngle;
    if (this.cinematicTarget) {
      this.aircraft.visible = false;
      this.updateCinematicCamera(dt);
      return;
    }
    this.aircraft.visible = true;

    const speed = Math.hypot(state.velocity.x, state.velocity.y, state.velocity.z);
    const targetFov = cameraMode === "chase"
      ? 57 + THREE.MathUtils.clamp((speed - 45) * 0.075, 0, 6)
      : 65;
    this.camera.fov = THREE.MathUtils.lerp(this.camera.fov, targetFov, 1 - Math.exp(-4.2 * dt));
    this.camera.updateProjectionMatrix();
    const cameraLocal = cameraMode === "chase"
      ? addLocal(state.position, basis.forward, -this.chaseDistance, basis.up, this.chaseHeight, basis.right, this.chaseDistance * 0.03)
      : addLocal(state.position, basis.forward, this.fpvForward, basis.up, this.fpvHeight, basis.right, 0);
    const desired = pointToThree(cameraLocal);
    if (cameraMode === "chase") {
      if (this.cameraPosition.lengthSq() === 0) this.cameraPosition.copy(desired);
      this.cameraPosition.lerp(desired, 1 - Math.exp(-5.5 * dt));
    } else {
      this.cameraPosition.copy(desired);
    }
    this.camera.position.copy(this.cameraPosition);
    const lookLocal = cameraMode === "chase"
      ? addVec(state.position, scaleVec(basis.forward, this.chaseLookAhead))
      : addVec(cameraLocal, scaleVec(basis.forward, 160));
    this.camera.up.copy(up);
    this.camera.lookAt(pointToThree(lookLocal));
    this.sun.position.copy(position).add(new THREE.Vector3(-4500, 7000, -2500));
    this.sun.target.position.copy(position);
    if (this.lastFeatureCenter.distanceToSquared(new THREE.Vector2(state.position.x, state.position.y)) > 1000 * 1000) {
      const lookaheadSeconds = 8;
      void this.ensureFeatureChunks(
        state.position.x + state.velocity.x * lookaheadSeconds,
        state.position.y + state.velocity.y * lookaheadSeconds,
        FEATURE_STREAM_RADIUS,
      );
    }
  }

  updateNetworkAircraft(drones: NetworkDrone[], localPlayerId: string | null): void {
    const liveIds = new Set(drones.filter((drone) => drone.playerId !== localPlayerId && drone.respawnAt === null).map((drone) => drone.playerId));
    for (const [id, aircraft] of this.networkAircraft) {
      if (liveIds.has(id)) continue;
      this.scene.remove(aircraft);
      aircraft.geometry.dispose();
      (aircraft.material as THREE.Material).dispose();
      this.networkAircraft.delete(id);
    }
    for (const drone of drones) {
      if (drone.playerId === localPlayerId || drone.respawnAt !== null) continue;
      let aircraft = this.networkAircraft.get(drone.playerId);
      if (!aircraft) {
        aircraft = new THREE.Mesh(
          new THREE.ConeGeometry(1.25, 4.8, 4),
          new THREE.MeshStandardMaterial({ color: 0x68d8b2, roughness: 0.48, metalness: 0.36 }),
        );
        aircraft.name = `Network drone ${drone.playerId}`;
        this.networkAircraft.set(drone.playerId, aircraft);
        this.scene.add(aircraft);
      }
      const basis = basisFromEuler(drone.flight.yaw, drone.flight.pitch, drone.flight.roll);
      aircraft.matrix.makeBasis(
        vectorToThree(basis.forward),
        vectorToThree(basis.up),
        vectorToThree({ x: -basis.right.x, y: -basis.right.y, z: -basis.right.z }),
      );
      aircraft.matrix.setPosition(pointToThree(drone.flight.position));
      aircraft.matrixAutoUpdate = false;
    }
  }

  renderCargo(cargo: CargoState | null): void {
    this.cargoMesh.visible = Boolean(cargo?.active);
    if (cargo?.active) this.cargoMesh.position.copy(pointToThree(cargo.position));
  }

  createCombatScenario(spawn: Vec3, target: Vec3, maxIntegrity = 100): CombatState {
    const state = createCombatState(
      spawn,
      target,
      (x, y) => this.sampleSurface(x, y),
      (x, y) => this.combatPlacementBlocked(x, y),
      maxIntegrity,
    );
    this.combatRenderer.build(state);
    return state;
  }

  updateCombatVisuals(
    state: CombatState,
    events: CombatEvent[],
    dronePosition: Vec3,
    dt: number,
  ): void {
    this.combatRenderer.sync(state, events, dronePosition, dt);
  }

  beginImpactCinematic(position: Vec3, addDroneExplosion: boolean): void {
    this.cinematicTarget = pointToThree(position);
    this.cinematicTime = 0;
    if (this.aircraft) this.aircraft.visible = false;
    if (addDroneExplosion) {
      this.combatRenderer.spawnDroneExplosion(position, this.sampleSurface(position.x, position.y));
    }
  }

  endImpactCinematic(): void {
    this.cinematicTarget = null;
    this.cinematicTime = 0;
    this.cameraPosition.set(0, 0, 0);
    if (this.aircraft) this.aircraft.visible = true;
  }

  surfaceHeightAt(x: number, y: number): number {
    return this.sampleSurface(x, y);
  }

  segmentHitsBuilding(start: Vec3, end: Vec3): boolean {
    const deltaX = end.x - start.x;
    const deltaY = end.y - start.y;
    const deltaZ = end.z - start.z;
    const distance = Math.hypot(deltaX, deltaY, deltaZ);
    const steps = Math.max(1, Math.ceil(distance / 1.25));
    for (let index = 0; index <= steps; index += 1) {
      const t = index / steps;
      if (this.buildingOccupiesPoint(
        start.x + deltaX * t,
        start.y + deltaY * t,
        start.z + deltaZ * t,
      )) return true;
    }
    return false;
  }

  compactScenarioSpawn(originalSpawn: Vec3, target: Vec3): Vec3 {
    const offsetX = originalSpawn.x - target.x;
    const offsetY = originalSpawn.y - target.y;
    const distance = Math.max(1, Math.hypot(offsetX, offsetY));
    const routeLength = 3_800;
    const x = target.x + (offsetX / distance) * routeLength;
    const y = target.y + (offsetY / distance) * routeLength;
    return {
      x,
      y,
      z: this.sampleSurface(x, y) + 145,
    };
  }

  async prepareScenarioSpawn(spawn: Vec3, target: Vec3): Promise<void> {
    await this.ensureFeatureChunks(spawn.x, spawn.y, 2_000);
    const nearby = [...this.featureBuildQueue]
      .filter(({ chunk }) => this.loadedFeatureChunks.has(chunk.id))
      .sort((a, b) => {
        const routeDistanceA = distancePointToSegment2d(a.centerX, a.centerY, spawn, target);
        const routeDistanceB = distancePointToSegment2d(b.centerX, b.centerY, spawn, target);
        if (Math.abs(routeDistanceA - routeDistanceB) > 1) return routeDistanceA - routeDistanceB;
        return Math.hypot(a.centerX - spawn.x, a.centerY - spawn.y)
          - Math.hypot(b.centerX - spawn.x, b.centerY - spawn.y);
      })
      .filter((job) => distancePointToSegment2d(job.centerX, job.centerY, spawn, target) <= 1_450)
      .slice(0, 40);
    const preparedIds = new Set(nearby.map(({ cellId }) => cellId));
    const remaining = this.featureBuildQueue.filter(({ cellId }) => !preparedIds.has(cellId));
    this.featureBuildQueue.length = 0;
    this.featureBuildQueue.push(...remaining);
    for (let index = 0; index < nearby.length; index += 1) {
      this.buildFeatureCell(nearby[index]);
      if (index % 2 === 1) await yieldToBrowser();
    }
    const routeX = target.x - spawn.x;
    const routeY = target.y - spawn.y;
    const routeLength = Math.max(1, Math.hypot(routeX, routeY));
    const forwardX = routeX / routeLength;
    const forwardY = routeY / routeLength;
    this.camera.position.copy(pointToThree({
      x: spawn.x - forwardX * this.chaseDistance,
      y: spawn.y - forwardY * this.chaseDistance,
      z: spawn.z + this.chaseHeight,
    }));
    this.camera.lookAt(pointToThree({
      x: spawn.x + forwardX * this.chaseLookAhead,
      y: spawn.y + forwardY * this.chaseLookAhead,
      z: spawn.z,
    }));
    try {
      await this.renderer.compileAsync(this.scene, this.camera);
    } catch {
      // Some WebGL implementations only compile lazily; gameplay remains valid.
    }
  }

  render(): void {
    if (!this.running) return;
    const now = performance.now();
    const delta = Math.max(1 / 240, Math.min(0.25, (now - this.lastRenderTime) / 1000));
    this.lastRenderTime = now;
    this.frameRateAverage += (1 / delta - this.frameRateAverage) * 0.04;
    this.qualityAccumulator += delta;
    if (this.qualityAccumulator >= 1.5) {
      this.qualityAccumulator = 0;
      const maximum = this.maximumPixelRatio();
      const minimum = Math.min(maximum, 0.72);
      if (this.frameRateAverage < 56 && this.currentPixelRatio > minimum) {
        this.currentPixelRatio = Math.max(minimum, this.currentPixelRatio - 0.1);
        this.renderer.setPixelRatio(this.currentPixelRatio);
        this.resize();
      } else if (this.frameRateAverage > 59 && this.currentPixelRatio < maximum) {
        this.currentPixelRatio = Math.min(maximum, this.currentPixelRatio + 0.1);
        this.renderer.setPixelRatio(this.currentPixelRatio);
        this.resize();
      }
    }
    this.featureBuildCooldown = Math.max(0, this.featureBuildCooldown - delta);
    if (
      !this.cinematicTarget
      && this.featureBuildCooldown <= 0
      && delta < 1 / 52
      && this.frameRateAverage > 57
    ) {
      this.drainFeatureBuildQueue();
      this.featureBuildCooldown = 0.22;
    }
    this.renderer.render(this.scene, this.camera);
  }

  private updateCinematicCamera(dt: number): void {
    if (!this.cinematicTarget) return;
    this.cinematicTime += dt;
    const angle = -0.9 + this.cinematicTime * 0.16;
    const radius = THREE.MathUtils.lerp(78, 58, Math.min(1, this.cinematicTime / 4.8));
    this.camera.position.set(
      this.cinematicTarget.x + Math.cos(angle) * radius,
      this.cinematicTarget.y + 29 + Math.sin(this.cinematicTime * 0.45) * 2.5,
      this.cinematicTarget.z + Math.sin(angle) * radius,
    );
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(this.cinematicTarget.x, this.cinematicTarget.y + 5, this.cinematicTarget.z);
    this.sun.position.copy(this.cinematicTarget).add(new THREE.Vector3(-4500, 7000, -2500));
    this.sun.target.position.copy(this.cinematicTarget);
  }

  updateCollisionSampler(state: FlightState): CollisionSample {
    const basis = basisFromEuler(state.yaw, state.pitch, state.roll);
    let minimumClearance = Number.POSITIVE_INFINITY;
    let worldCollision = false;
    const travelDistance = Math.hypot(
      state.position.x - state.previousPosition.x,
      state.position.y - state.previousPosition.y,
      state.position.z - state.previousPosition.z,
    );
    const sweepSteps = Math.max(1, Math.ceil(travelDistance / 0.65));
    for (let sweepIndex = 0; sweepIndex <= sweepSteps; sweepIndex += 1) {
      const t = sweepIndex / sweepSteps;
      const center = {
        x: THREE.MathUtils.lerp(state.previousPosition.x, state.position.x, t),
        y: THREE.MathUtils.lerp(state.previousPosition.y, state.position.y, t),
        z: THREE.MathUtils.lerp(state.previousPosition.z, state.position.z, t),
      };
      for (const probe of this.collisionProbes) {
        const position = transformLocalPoint(center, basis, probe);
        const terrain = this.sampleSurface(position.x, position.y);
        const clearance = position.z - terrain;
        minimumClearance = Math.min(minimumClearance, clearance);
        if (clearance <= 0.35 || this.buildingOccupiesPoint(position.x, position.y, position.z)) {
          worldCollision = true;
        }
      }
    }
    const surface = Math.max(
      this.sampleSurface(state.position.x, state.position.y),
      this.buildingTopAt(state.position.x, state.position.y),
    );
    Object.assign(this.collisionSample, {
      surfaceHeight: surface,
      altitudeAgl: Math.max(0, state.position.z - surface),
      measuredAt: state.elapsed,
      mode: minimumClearance < 180 ? "near-surface" : "cruise",
      collided: state.elapsed > 3 && worldCollision,
      heightSamplesPerSecond: this.collisionProbes.length * (sweepSteps + 1) * 60,
      streamingWarning: false,
    } satisfies CollisionSample);
    return this.collisionSample;
  }

  cargoHasImpacted(cargo: CargoState): boolean {
    const buildingTop = this.buildingTopAt(cargo.position.x, cargo.position.y);
    const surface = Math.max(this.sampleSurface(cargo.position.x, cargo.position.y), buildingTop);
    return cargo.position.z <= surface + 0.35;
  }

  distanceToTarget(position: Vec3, target: Vec3): number {
    return distance2d(position, target);
  }

  resetMissionVisuals(): void {
    this.cargoMesh.visible = false;
    this.endImpactCinematic();
    this.combatRenderer.clear();
  }

  destroy(): void {
    this.resizeObserver.disconnect();
    this.clearWorld();
    this.waterMaterial.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  private buildTerrain(): void {
    if (!this.manifest || !this.heightData) return;
    const material = createProceduralTerrainMaterial();
    const size = COMBAT_TERRAIN_HALF_SIZE * 2;
    const originX = this.manifest.target.x - COMBAT_TERRAIN_HALF_SIZE;
    const originY = this.manifest.target.y - COMBAT_TERRAIN_HALF_SIZE;
    // Keep the authored 60 km data source, but render only the playable arena at
    // high geometric density. The distant landscape is handled by the horizon ring.
    const mesh = new THREE.Mesh(
      this.createTerrainGeometry(originX, originY, size, TERRAIN_GRID_RESOLUTION),
      material,
    );
    mesh.name = "High-detail 12 km combat terrain";
    mesh.receiveShadow = false;
    this.terrainRoot.add(mesh);
    this.buildHorizonRing();
    this.loadedChunks = 0;
  }

  private buildHorizonRing(): void {
    if (!this.manifest) return;
    const geometry = this.createHorizonRingGeometry();
    const material = new THREE.MeshBasicMaterial({ vertexColors: true, fog: true, side: THREE.DoubleSide });
    material.toneMapped = false;
    const horizon = new THREE.Mesh(geometry, material);
    horizon.name = "Low-detail horizon ring";
    horizon.receiveShadow = false;
    horizon.frustumCulled = true;
    this.terrainRoot.add(horizon);
  }

  private createHorizonRingGeometry(): THREE.BufferGeometry {
    const segmentsPerSide = 256;
    const radialSteps = 10;
    const centerX = this.manifest?.target.x ?? 0;
    const centerY = this.manifest?.target.y ?? 0;
    const boundary = squareBoundary(COMBAT_TERRAIN_HALF_SIZE, segmentsPerSide)
      .map(([x, y]) => [x + centerX, y + centerY] as [number, number]);
    const boundaryCount = boundary.length;
    const positions = new Float32Array(boundaryCount * radialSteps * 3);
    const colors = new Float32Array(boundaryCount * radialSteps * 3);
    const indices = new Uint32Array(boundaryCount * (radialSteps - 1) * 6);
    const color = new THREE.Color();
    const horizonTint = new THREE.Color(0x566159);
    const waterHorizonTint = new THREE.Color(0x5595aa);
    const fogTint = new THREE.Color(0x82989b);
    const edgeHeights = boundary.map(([x, y]) => this.sampleSurface(x, y));
    const edgeLandcover = boundary.map(([x, y]) => this.sampleLandcover(x, y));
    const averageEdgeHeight = edgeHeights.reduce((sum, height) => sum + height, 0) / edgeHeights.length;
    const smoothRadius = 18;
    const smoothEdgeHeights = edgeHeights.map((_, index) => {
      let sum = 0;
      for (let offset = -smoothRadius; offset <= smoothRadius; offset += 1) {
        sum += edgeHeights[(index + offset + boundaryCount) % boundaryCount];
      }
      return sum / (smoothRadius * 2 + 1);
    });
    let vertexOffset = 0;

    for (let radial = 0; radial < radialSteps; radial += 1) {
      const t = radial / (radialSteps - 1);
      const scale = 1 + t * 4.6;
      for (let boundaryIndex = 0; boundaryIndex < boundaryCount; boundaryIndex += 1) {
        const [edgeX, edgeY] = boundary[boundaryIndex];
        const x = centerX + (edgeX - centerX) * scale;
        const y = centerY + (edgeY - centerY) * scale;
        const edgeHeight = edgeHeights[boundaryIndex];
        const broadRelief = (Math.sin(x * 0.00032) + Math.cos(y * 0.00027)) * 62;
        const nearBlend = THREE.MathUtils.smoothstep(t, 0, 0.14);
        const farBlend = THREE.MathUtils.smoothstep(t, 0.1, 0.72);
        const nearHeight = THREE.MathUtils.lerp(edgeHeight, smoothEdgeHeights[boundaryIndex], nearBlend);
        const distantHeight = averageEdgeHeight * 0.18 - 230 + broadRelief;
        const isWaterHorizon = edgeLandcover[boundaryIndex] === 80;
        const height = isWaterHorizon
          ? THREE.MathUtils.lerp(edgeHeight, edgeHeight - 8, farBlend)
          : THREE.MathUtils.lerp(nearHeight, distantHeight, farBlend);
        positions[vertexOffset * 3] = x;
        positions[vertexOffset * 3 + 1] = height;
        positions[vertexOffset * 3 + 2] = -y;
        // The horizon deliberately has no categorical land-cover sampling:
        // stretching edge pixels for tens of kilometres creates radial bands.
        color.copy(isWaterHorizon ? waterHorizonTint : horizonTint);
        const silhouetteNoise = (Math.sin(boundaryIndex * 0.037) + Math.cos(boundaryIndex * 0.019)) * 0.025;
        color.offsetHSL(0, 0, silhouetteNoise);
        const atmosphericFade = THREE.MathUtils.smoothstep(t, 0.02, 0.32);
        color.lerp(fogTint, atmosphericFade);
        colors[vertexOffset * 3] = color.r;
        colors[vertexOffset * 3 + 1] = color.g;
        colors[vertexOffset * 3 + 2] = color.b;
        vertexOffset += 1;
      }
    }

    let indexOffset = 0;
    for (let radial = 0; radial < radialSteps - 1; radial += 1) {
      const currentStart = radial * boundaryCount;
      const nextStart = (radial + 1) * boundaryCount;
      for (let segment = 0; segment < boundaryCount; segment += 1) {
        const nextSegment = (segment + 1) % boundaryCount;
        const a = currentStart + segment;
        const b = currentStart + nextSegment;
        const c = nextStart + segment;
        const d = nextStart + nextSegment;
        indices.set([a, b, c, b, d, c], indexOffset);
        indexOffset += 6;
      }
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.computeBoundingSphere();
    return geometry;
  }

  private createTerrainGeometry(originX: number, originY: number, size: number, resolution: number): THREE.BufferGeometry {
    const vertexCount = resolution * resolution;
    const positions = new Float32Array(vertexCount * 3);
    const colors = new Float32Array(vertexCount * 3);
    const biomes = new Float32Array(vertexCount);
    const indices = new Uint32Array((resolution - 1) * (resolution - 1) * 6);
    const color = new THREE.Color();
    const sampleColor = new THREE.Color();
    const rockColor = new THREE.Color(0x747970);
    let vertexOffset = 0;
    for (let row = 0; row < resolution; row += 1) {
      for (let column = 0; column < resolution; column += 1) {
        const x = originX + (column / (resolution - 1)) * size;
        const y = originY + (row / (resolution - 1)) * size;
        const height = this.sampleSurface(x, y);
        const cover = this.sampleLandcover(x, y);
        positions[vertexOffset * 3] = x;
        positions[vertexOffset * 3 + 1] = height;
        positions[vertexOffset * 3 + 2] = -y;
        blendedTerrainColor(
          (sampleX, sampleY) => this.sampleLandcover(sampleX, sampleY),
          x,
          y,
          height,
          this.manifest?.originElevation ?? 0,
          color,
          sampleColor,
        );
        const gradient = Math.hypot(
          this.sampleSurface(x + 24, y) - this.sampleSurface(x - 24, y),
          this.sampleSurface(x, y + 24) - this.sampleSurface(x, y - 24),
        ) / 48;
        if (gradient > 0.82) color.lerp(rockColor, THREE.MathUtils.clamp((gradient - 0.82) * 0.28, 0, 0.38));
        const macroVariation = Math.sin(x * 0.0021) * Math.cos(y * 0.0017) * 0.055
          + Math.sin((x + y) * 0.00073) * 0.025;
        const variation = 0.96 + macroVariation + (hashNoise(x, y) - 0.5) * 0.018;
        colors[vertexOffset * 3] = color.r * variation;
        colors[vertexOffset * 3 + 1] = color.g * variation;
        colors[vertexOffset * 3 + 2] = color.b * variation;
        biomes[vertexOffset] = cover / 100;
        vertexOffset += 1;
      }
    }
    let indexOffset = 0;
    for (let row = 0; row < resolution - 1; row += 1) {
      for (let column = 0; column < resolution - 1; column += 1) {
        const a = row * resolution + column;
        const b = a + 1;
        const c = a + resolution;
        const d = c + 1;
        // Local north is rendered as negative Z, so the grid winding must be
        // reversed to keep terrain normals facing up. Downward-facing triangles
        // were culled and exposed the pale sky through most of the landscape.
        indices.set([a, b, c, b, d, c], indexOffset);
        indexOffset += 6;
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute("terrainBiome", new THREE.BufferAttribute(biomes, 1));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    return geometry;
  }

  private async ensureFeatureChunks(x: number, y: number, radius: number): Promise<void> {
    if (!this.manifest) return;
    this.lastFeatureCenter.set(x, y);
    const candidates = this.manifest.chunks
      .filter((chunk) => {
        const centerX = chunk.x + chunk.size / 2;
        const centerY = chunk.y + chunk.size / 2;
        return Math.hypot(centerX - x, centerY - y) <= radius + chunk.size * Math.SQRT1_2;
      })
      .sort((a, b) => Math.hypot(a.x - x, a.y - y) - Math.hypot(b.x - x, b.y - y));
    this.pruneFeatureChunks(x, y);
    for (let index = 0; index < candidates.length; index += 4) {
      await Promise.all(candidates.slice(index, index + 4).map((chunk) => this.loadFeatureChunk(chunk)));
    }
    this.pruneFeatureChunks(this.lastFeatureCenter.x, this.lastFeatureCenter.y);
    if (this.featureDataDirty) {
      this.features = { roads: [], buildings: [], water: [] };
      for (const features of this.loadedFeatureChunks.values()) {
        this.features.roads.push(...features.roads);
        this.features.buildings.push(...features.buildings);
        this.features.water.push(...features.water);
      }
      this.indexBuildings();
      this.featureDataDirty = false;
    }
    this.loadedChunks = this.loadedFeatureChunks.size;
  }

  private loadFeatureChunk(chunk: WorldChunk): Promise<void> {
    if (this.loadedFeatureChunks.has(chunk.id)) return Promise.resolve();
    const existing = this.featureChunkLoads.get(chunk.id);
    if (existing) return existing;
    const load = fetch(chunk.featuresUrl)
      .then(assertResponse)
      .then((response) => response.json() as Promise<GeneratedFeatureSet>)
      .then((features) => {
        this.loadedFeatureChunks.set(chunk.id, features);
        if (!this.featureDataDirty) {
          this.features.roads.push(...features.roads);
          this.features.buildings.push(...features.buildings);
          this.features.water.push(...features.water);
          this.indexBuildings(features.buildings, false);
        }
        this.featureBuildQueue.push(...partitionFeatureChunk(chunk, features));
        this.featureBuildQueue.sort((a, b) =>
          Math.hypot(a.centerX - this.lastFeatureCenter.x, a.centerY - this.lastFeatureCenter.y)
          - Math.hypot(b.centerX - this.lastFeatureCenter.x, b.centerY - this.lastFeatureCenter.y)
        );
      })
      .finally(() => this.featureChunkLoads.delete(chunk.id));
    this.featureChunkLoads.set(chunk.id, load);
    return load;
  }

  private pruneFeatureChunks(centerX: number, centerY: number): void {
    if (!this.manifest) return;
    const chunksById = new Map(this.manifest.chunks.map((chunk) => [chunk.id, chunk]));
    for (const chunkId of this.loadedFeatureChunks.keys()) {
      const chunk = chunksById.get(chunkId);
      if (!chunk) continue;
      const chunkCenterX = chunk.x + chunk.size / 2;
      const chunkCenterY = chunk.y + chunk.size / 2;
      if (Math.hypot(chunkCenterX - centerX, chunkCenterY - centerY) <= FEATURE_RETAIN_RADIUS) continue;
      const root = this.featureRoot.getObjectByName(`features:${chunkId}`);
      if (root) {
        disposeRenderableTree(root);
        this.featureRoot.remove(root);
      }
      this.loadedFeatureChunks.delete(chunkId);
      this.featureDataDirty = true;
    }
    for (let index = this.featureBuildQueue.length - 1; index >= 0; index -= 1) {
      if (!this.loadedFeatureChunks.has(this.featureBuildQueue[index].chunk.id)) {
        this.featureBuildQueue.splice(index, 1);
      }
    }
  }

  private buildFeatureCell(job: FeatureBuildJob): void {
    let root = this.featureRoot.getObjectByName(`features:${job.chunk.id}`) as THREE.Group | null;
    if (!root) {
      root = new THREE.Group();
      root.name = `features:${job.chunk.id}`;
      this.featureRoot.add(root);
    }
    if (root.getObjectByName(`feature-cell:${job.cellId}`)) return;
    const cellRoot = new THREE.Group();
    cellRoot.name = `feature-cell:${job.cellId}`;
    const { features, origin } = job;
    const roads = createRoadMesh(
      features.roads,
      (x, y) => this.sampleSurface(x, y),
      origin,
      this.renderer.capabilities.getMaxAnisotropy(),
    );
    if (roads) {
      roads.position.set(origin[0], 0, -origin[1]);
      cellRoot.add(roads);
    }
    if (features.buildings.length > 0) {
      cellRoot.add(createProceduralBuildings(
        features.buildings,
        (x, y) => this.sampleSurface(x, y),
        this.renderer.capabilities.getMaxAnisotropy(),
        origin,
      ));
    }
    this.buildWaterChunk(cellRoot, features.water, origin);
    root.add(cellRoot);
  }

  private drainFeatureBuildQueue(): void {
    const queued = this.featureBuildQueue.shift();
    if (!queued || !this.loadedFeatureChunks.has(queued.chunk.id)) return;
    this.buildFeatureCell(queued);
  }

  private buildWaterChunk(root: THREE.Group, waters: GeneratedFeatureSet["water"], origin: [number, number]): void {
    for (const water of waters) {
      if (water.points.length < 3) continue;
      const shape = new THREE.Shape();
      water.points.forEach(([x, y], index) => index === 0
        ? shape.moveTo(x - origin[0], y - origin[1])
        : shape.lineTo(x - origin[0], y - origin[1]));
      const geometry = new THREE.ShapeGeometry(shape);
      const mesh = new THREE.Mesh(geometry, this.waterMaterial);
      mesh.rotation.x = -Math.PI / 2;
      const sampledPoints = water.points.filter((_, index) => index % Math.max(1, Math.floor(water.points.length / 48)) === 0);
      const sampledHeights = sampledPoints.map(([x, y]) => this.sampleSurface(x, y)).sort((a, b) => a - b);
      const waterHeight = sampledHeights[Math.floor((sampledHeights.length - 1) * 0.18)];
      mesh.position.set(origin[0], waterHeight + 0.55, -origin[1]);
      mesh.receiveShadow = false;
      root.add(mesh);
    }
  }

  private buildVegetation(): void {
    if (!this.manifest) return;
    const candidates: Array<[number, number, number]> = [];
    const minX = this.manifest.target.x - COMBAT_TERRAIN_HALF_SIZE;
    const minY = this.manifest.target.y - COMBAT_TERRAIN_HALF_SIZE;
    const maxX = this.manifest.target.x + COMBAT_TERRAIN_HALF_SIZE;
    const maxY = this.manifest.target.y + COMBAT_TERRAIN_HALF_SIZE;
    const spacing = 88;
    for (let y = minY + spacing / 2; y <= maxY - spacing / 2 && candidates.length < 2000; y += spacing) {
      for (let x = minX + spacing / 2; x <= maxX - spacing / 2 && candidates.length < 2000; x += spacing) {
        const jitterX = (hashNoise(x, y) - 0.5) * 38;
        const jitterY = (hashNoise(y, x) - 0.5) * 38;
        const px = x + jitterX;
        const py = y + jitterY;
        const cover = this.sampleLandcover(px, py);
        if ((cover === 10 || cover === 20 || (cover === 0 && hashNoise(px * 2, py) > 0.58)) && !this.buildingAt(px, py)) {
          candidates.push([px, py, 0.75 + hashNoise(px, py * 3) * 0.8]);
        }
      }
    }
    if (candidates.length === 0) return;
    const trunks = new THREE.InstancedMesh(
      new THREE.CylinderGeometry(0.65, 1.05, 8, 7),
      new THREE.MeshStandardMaterial({ color: 0x554333, roughness: 1 }),
      candidates.length,
    );
    const crowns = new THREE.InstancedMesh(
      new THREE.DodecahedronGeometry(4.8, 0),
      new THREE.MeshStandardMaterial({ color: 0x34493a, roughness: 0.98 }),
      candidates.length,
    );
    const matrix = new THREE.Matrix4();
    const rotation = new THREE.Quaternion();
    const crownColor = new THREE.Color();
    candidates.forEach(([x, y, scale], index) => {
      rotation.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, hashNoise(x, y) * Math.PI * 2);
      matrix.compose(
        new THREE.Vector3(x, this.sampleSurface(x, y) + 4 * scale, -y),
        rotation,
        new THREE.Vector3(scale, scale, scale),
      );
      trunks.setMatrixAt(index, matrix);
      matrix.compose(
        new THREE.Vector3(x, this.sampleSurface(x, y) + 10.2 * scale, -y),
        rotation,
        new THREE.Vector3(scale * 0.92, scale * 1.22, scale * 0.92),
      );
      crowns.setMatrixAt(index, matrix);
      crownColor.setHex(index % 4 === 0 ? 0x425844 : index % 3 === 0 ? 0x2d4133 : 0x374b38);
      crowns.setColorAt(index, crownColor);
    });
    trunks.castShadow = false;
    trunks.receiveShadow = true;
    trunks.instanceMatrix.needsUpdate = true;
    crowns.castShadow = false;
    crowns.receiveShadow = true;
    crowns.instanceMatrix.needsUpdate = true;
    if (crowns.instanceColor) crowns.instanceColor.needsUpdate = true;
    this.featureRoot.add(trunks, crowns);
  }

  private async loadDrone(profile?: DroneProfile): Promise<void> {
    const modelUrl = profile?.modelUrl ?? "/models/geran-2.glb";
    const gltf = await this.gltfLoader.loadAsync(modelUrl);
    this.aircraft = gltf.scene;
    this.aircraft.name = `AEROCART ${profile?.name ?? "ГЕРАНЬ-2"}`;
    if (profile) {
      this.chaseDistance = profile.chaseDistance;
      this.chaseHeight = profile.chaseHeight;
      this.chaseLookAhead = profile.chaseLookAhead;
      this.fpvForward = profile.fpvForward;
      this.fpvHeight = profile.fpvHeight;
      this.collisionProbes = createCollisionProbes(
        profile.airframeLength,
        profile.wingspan,
        profile.airframeHeight,
      );
    }
    this.cameraPosition.set(0, 0, 0);
    this.aircraft.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        object.castShadow = true;
        object.receiveShadow = true;
      }
    });
    this.propeller = this.aircraft.getObjectByName("Propeller") ?? null;
    this.scene.add(this.aircraft);
  }

  private sampleSurface(x: number, y: number): number {
    if (!this.manifest || !this.heightData) return 0;
    const { bounds, heightmap } = this.manifest;
    const base = sampleHeightBilinear(this.heightData, heightmap.width, heightmap.height, bounds, x, y);
    return base + microRelief(x, y, this.sampleLandcover(x, y));
  }

  private sampleLandcover(x: number, y: number): number {
    if (!this.manifest?.landcover || !this.landcoverData) return 0;
    const { bounds, landcover } = this.manifest;
    return sampleByteNearest(this.landcoverData, landcover.width, landcover.height, bounds, x, y);
  }

  private buildingAt(x: number, y: number): boolean {
    return (this.buildingCells.get(buildingCellKey(x, y)) ?? []).some((building) => buildingContains(building, x, y));
  }

  private combatPlacementBlocked(x: number, y: number): boolean {
    const clearanceSamples: Array<[number, number]> = [
      [0, 0],
      [22, 0],
      [-22, 0],
      [0, 22],
      [0, -22],
      [16, 16],
      [16, -16],
      [-16, 16],
      [-16, -16],
    ];
    if (clearanceSamples.some(([offsetX, offsetY]) => {
      const sampleX = x + offsetX;
      const sampleY = y + offsetY;
      return this.buildingAt(sampleX, sampleY)
        || this.waterAt(sampleX, sampleY)
        || this.sampleLandcover(sampleX, sampleY) === 80;
    })) return true;
    const heights = [
      this.sampleSurface(x - 10, y),
      this.sampleSurface(x + 10, y),
      this.sampleSurface(x, y - 10),
      this.sampleSurface(x, y + 10),
    ];
    return Math.max(...heights) - Math.min(...heights) > 8;
  }

  private waterAt(x: number, y: number): boolean {
    return this.features.water.some((water) => pointInRing(water.points, x, y));
  }

  private buildingTopAt(x: number, y: number): number {
    let top = Number.NEGATIVE_INFINITY;
    for (const building of this.buildingCells.get(buildingCellKey(x, y)) ?? []) {
      if (buildingContains(building, x, y)) {
        top = Math.max(top, this.sampleSurface(building.x, building.y) + building.height);
      }
    }
    return top;
  }

  private buildingOccupiesPoint(x: number, y: number, z: number): boolean {
    for (const building of this.buildingCells.get(buildingCellKey(x, y)) ?? []) {
      if (!buildingContains(building, x, y)) continue;
      const ground = this.sampleSurface(building.x, building.y);
      if (z >= ground + building.minHeight - 0.35 && z <= ground + building.height + 0.35) return true;
    }
    return false;
  }

  private indexBuildings(buildings: GeneratedBuilding[] = this.features.buildings, reset = true): void {
    if (reset) this.buildingCells.clear();
    for (const building of buildings) {
      const radius = Math.hypot(building.width, building.depth) / 2;
      const minColumn = Math.floor((building.x - radius) / 250);
      const maxColumn = Math.floor((building.x + radius) / 250);
      const minRow = Math.floor((building.y - radius) / 250);
      const maxRow = Math.floor((building.y + radius) / 250);
      for (let row = minRow; row <= maxRow; row += 1) {
        for (let column = minColumn; column <= maxColumn; column += 1) {
          const key = `${column}:${row}`;
          const entries = this.buildingCells.get(key) ?? [];
          entries.push(building);
          this.buildingCells.set(key, entries);
        }
      }
    }
  }

  private clearWorld(): void {
    for (const root of [this.terrainRoot, this.featureRoot, this.markerRoot]) {
      for (const child of [...root.children]) {
        child.traverse((object) => {
          if (!(object instanceof THREE.Mesh)) return;
          if (!object.geometry.userData.aerocartShared) object.geometry.dispose();
          const materials = Array.isArray(object.material) ? object.material : [object.material];
          for (const material of materials) {
            if (material.userData.aerocartShared) continue;
            if ("map" in material && material.map instanceof THREE.Texture) material.map.dispose();
            material.dispose();
          }
        });
        root.remove(child);
      }
    }
    if (this.aircraft) {
      this.aircraft.traverse((object) => {
        if (!(object instanceof THREE.Mesh)) return;
        object.geometry.dispose();
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) material.dispose();
      });
      this.scene.remove(this.aircraft);
      this.aircraft = null;
      this.propeller = null;
    }
    for (const aircraft of this.networkAircraft.values()) {
      this.scene.remove(aircraft);
      aircraft.geometry.dispose();
      (aircraft.material as THREE.Material).dispose();
    }
    this.networkAircraft.clear();
    this.buildingCells.clear();
    this.loadedFeatureChunks.clear();
    this.featureChunkLoads.clear();
    this.featureBuildQueue.length = 0;
    this.featureDataDirty = false;
    this.featureBuildCooldown = 0;
    this.features = { roads: [], buildings: [], water: [] };
    this.combatRenderer.clear();
    this.lastFeatureCenter.set(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY);
    disposeProceduralBuildingResources();
    disposeRoadResources();
    this.loadedChunks = 0;
  }

  private resize(): void {
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    const maximum = this.maximumPixelRatio(width, height);
    if (this.currentPixelRatio > maximum) {
      this.currentPixelRatio = maximum;
      this.renderer.setPixelRatio(this.currentPixelRatio);
    }
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  private maximumPixelRatio(
    width = Math.max(1, this.container.clientWidth || window.innerWidth),
    height = Math.max(1, this.container.clientHeight || window.innerHeight),
  ): number {
    const pixelBudgetRatio = Math.sqrt(MAX_RENDER_PIXELS / Math.max(1, width * height));
    return Math.max(0.55, Math.min(window.devicePixelRatio, 1.2, pixelBudgetRatio));
  }
}

function partitionFeatureChunk(chunk: WorldChunk, features: GeneratedFeatureSet): FeatureBuildJob[] {
  const cellSize = chunk.size / RENDER_CELLS_PER_FEATURE_CHUNK;
  const cells = new Map<string, GeneratedFeatureSet>();
  const cellForPoint = (x: number, y: number): { column: number; row: number; features: GeneratedFeatureSet } => {
    const column = THREE.MathUtils.clamp(
      Math.floor((x - chunk.x) / cellSize),
      0,
      RENDER_CELLS_PER_FEATURE_CHUNK - 1,
    );
    const row = THREE.MathUtils.clamp(
      Math.floor((y - chunk.y) / cellSize),
      0,
      RENDER_CELLS_PER_FEATURE_CHUNK - 1,
    );
    const key = `${column}:${row}`;
    let cell = cells.get(key);
    if (!cell) {
      cell = { roads: [], buildings: [], water: [] };
      cells.set(key, cell);
    }
    return { column, row, features: cell };
  };

  for (const building of features.buildings) {
    cellForPoint(building.x, building.y).features.buildings.push(building);
  }
  for (const road of features.roads) {
    if (road.points.length === 0) continue;
    const midpoint = road.points[Math.floor(road.points.length / 2)];
    cellForPoint(midpoint[0], midpoint[1]).features.roads.push(road);
  }
  for (const water of features.water) {
    if (water.points.length === 0) continue;
    const centroid = water.points.reduce(
      (sum, point) => [sum[0] + point[0], sum[1] + point[1]] as [number, number],
      [0, 0] as [number, number],
    );
    cellForPoint(centroid[0] / water.points.length, centroid[1] / water.points.length).features.water.push(water);
  }

  return [...cells.entries()].map(([gridKey, cellFeatures]) => {
    const [column, row] = gridKey.split(":").map(Number);
    const centerX = chunk.x + (column + 0.5) * cellSize;
    const centerY = chunk.y + (row + 0.5) * cellSize;
    return {
      chunk,
      cellId: `${chunk.id}:${gridKey}`,
      centerX,
      centerY,
      origin: [centerX, centerY],
      features: cellFeatures,
    };
  });
}

function distancePointToSegment2d(x: number, y: number, start: Vec3, end: Vec3): number {
  const segmentX = end.x - start.x;
  const segmentY = end.y - start.y;
  const lengthSquared = segmentX * segmentX + segmentY * segmentY;
  if (lengthSquared <= Number.EPSILON) return Math.hypot(x - start.x, y - start.y);
  const t = THREE.MathUtils.clamp(
    ((x - start.x) * segmentX + (y - start.y) * segmentY) / lengthSquared,
    0,
    1,
  );
  return Math.hypot(x - (start.x + segmentX * t), y - (start.y + segmentY * t));
}

function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function pointToThree(point: Vec3): THREE.Vector3 {
  return new THREE.Vector3(point.x, point.z, -point.y);
}

function createCollisionProbes(length: number, wingspan: number, height: number): Vec3[] {
  const halfLength = length * 0.48;
  const halfSpan = wingspan * 0.48;
  const halfHeight = height * 0.48;
  return [
    { x: halfLength, y: 0, z: 0 },
    { x: -halfLength, y: 0, z: 0 },
    { x: 0, y: halfSpan, z: 0 },
    { x: 0, y: -halfSpan, z: 0 },
    { x: 0, y: 0, z: -halfHeight },
    { x: length * 0.12, y: wingspan * 0.31, z: -height * 0.12 },
    { x: length * 0.12, y: -wingspan * 0.31, z: -height * 0.12 },
  ];
}

function createCoastalWaterMaterial(): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    fog: true,
    side: THREE.DoubleSide,
    depthWrite: true,
  });
  material.name = "Fast coastal sky-reflection water";
  material.toneMapped = false;
  material.userData.aerocartShared = true;
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\nvarying vec3 vWaterWorldPosition;",
      )
      .replace(
        "#include <project_vertex>",
        "#include <project_vertex>\nvWaterWorldPosition = (modelMatrix * vec4(transformed, 1.0)).xyz;",
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        "#include <common>\nvarying vec3 vWaterWorldPosition;",
      )
      .replace(
        "vec4 diffuseColor = vec4( diffuse, opacity );",
        `vec3 waterView = normalize(cameraPosition - vWaterWorldPosition);
float grazing = pow(1.0 - clamp(waterView.y, 0.0, 1.0), 1.45);
float broadWave = sin(vWaterWorldPosition.x * 0.010 + vWaterWorldPosition.z * 0.013)
  + sin(vWaterWorldPosition.x * 0.024 - vWaterWorldPosition.z * 0.018) * 0.35;
float fineWave = sin(vWaterWorldPosition.x * 0.081 + vWaterWorldPosition.z * 0.067)
  + cos(vWaterWorldPosition.z * 0.094 - vWaterWorldPosition.x * 0.052);
float crest = smoothstep(1.45, 1.95, fineWave);
vec3 deepWater = vec3(0.075, 0.405, 0.555);
vec3 reflectedSky = vec3(0.47, 0.76, 0.89);
vec3 waterColor = mix(deepWater, reflectedSky, 0.34 + grazing * 0.48);
waterColor *= 0.99 + broadWave * 0.016;
waterColor += vec3(0.12, 0.19, 0.21) * crest * 0.16;
vec4 diffuseColor = vec4(waterColor, opacity);`,
      );
  };
  material.customProgramCacheKey = () => "aerocart-fast-coastal-water-v3";
  return material;
}

function disposeRenderableTree(root: THREE.Object3D): void {
  root.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    if (!object.geometry.userData.aerocartShared) object.geometry.dispose();
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) {
      if (material.userData.aerocartShared) continue;
      if ("map" in material && material.map instanceof THREE.Texture) material.map.dispose();
      material.dispose();
    }
  });
}

function vectorToThree(vector: Vec3): THREE.Vector3 {
  return new THREE.Vector3(vector.x, vector.z, -vector.y).normalize();
}

function addLocal(origin: Vec3, forward: Vec3, forwardScale: number, up: Vec3, upScale: number, right: Vec3, rightScale: number): Vec3 {
  return {
    x: origin.x + forward.x * forwardScale + up.x * upScale + right.x * rightScale,
    y: origin.y + forward.y * forwardScale + up.y * upScale + right.y * rightScale,
    z: origin.z + forward.z * forwardScale + up.z * upScale + right.z * rightScale,
  };
}

function addVec(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

function scaleVec(vector: Vec3, scale: number): Vec3 {
  return { x: vector.x * scale, y: vector.y * scale, z: vector.z * scale };
}

function hashNoise(x: number, y: number): number {
  const value = Math.sin(x * 0.0129898 + y * 0.078233) * 43758.5453;
  return value - Math.floor(value);
}

function squareBoundary(halfSize: number, segmentsPerSide: number): Array<[number, number]> {
  const points: Array<[number, number]> = [];
  for (let index = 0; index < segmentsPerSide; index += 1) {
    const t = index / segmentsPerSide;
    points.push([-halfSize, -halfSize + t * halfSize * 2]);
  }
  for (let index = 0; index < segmentsPerSide; index += 1) {
    const t = index / segmentsPerSide;
    points.push([-halfSize + t * halfSize * 2, halfSize]);
  }
  for (let index = 0; index < segmentsPerSide; index += 1) {
    const t = index / segmentsPerSide;
    points.push([halfSize, halfSize - t * halfSize * 2]);
  }
  for (let index = 0; index < segmentsPerSide; index += 1) {
    const t = index / segmentsPerSide;
    points.push([halfSize - t * halfSize * 2, -halfSize]);
  }
  return points;
}

function buildingCellKey(x: number, y: number): string {
  return `${Math.floor(x / 250)}:${Math.floor(y / 250)}`;
}

function buildingContains(building: GeneratedBuilding, x: number, y: number): boolean {
  return building.polygons.some((polygon) =>
    pointInRing(polygon.outer, x, y) && !polygon.holes.some((hole) => pointInRing(hole, x, y))
  );
}

function pointInRing(ring: Array<[number, number]>, x: number, y: number): boolean {
  let inside = false;
  for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index++) {
    const currentPoint = ring[index];
    const previousPoint = ring[previous];
    const intersects = (currentPoint[1] > y) !== (previousPoint[1] > y)
      && x < ((previousPoint[0] - currentPoint[0]) * (y - currentPoint[1]))
        / (previousPoint[1] - currentPoint[1] || Number.EPSILON) + currentPoint[0];
    if (intersects) inside = !inside;
  }
  return inside;
}

export function buildingColliderMesh(
  building: GeneratedBuilding,
  ground: number,
): { vertices: Float32Array; indices: Uint32Array } {
  const vertices: number[] = [];
  const indices: number[] = [];
  for (const polygon of building.polygons) {
    const contours = [polygon.outer, ...polygon.holes];
    const vectors = contours.map((ring) => ring.map(([x, y]) => new THREE.Vector2(x, y)));
    const triangles = THREE.ShapeUtils.triangulateShape(vectors[0], vectors.slice(1));
    const flattened = contours.flat();
    const vertexStart = vertices.length / 3;
    for (const [x, y] of flattened) {
      vertices.push(x, ground + building.minHeight, -y, x, ground + building.height, -y);
    }
    for (const [a, b, c] of triangles) {
      indices.push(vertexStart + a * 2 + 1, vertexStart + b * 2 + 1, vertexStart + c * 2 + 1);
      indices.push(vertexStart + c * 2, vertexStart + b * 2, vertexStart + a * 2);
    }
    let ringOffset = 0;
    for (const ring of contours) {
      for (let index = 0; index < ring.length; index += 1) {
        const next = (index + 1) % ring.length;
        const bottomA = vertexStart + (ringOffset + index) * 2;
        const topA = bottomA + 1;
        const bottomB = vertexStart + (ringOffset + next) * 2;
        const topB = bottomB + 1;
        indices.push(bottomA, bottomB, topB, bottomA, topB, topA);
      }
      ringOffset += ring.length;
    }
  }
  return { vertices: new Float32Array(vertices), indices: new Uint32Array(indices) };
}

function microRelief(x: number, y: number, cover: number): number {
  if (cover === 50 || cover === 80) return 0;
  const amplitude = cover === 60 || cover === 70 ? 2.4 : 0.8;
  return (Math.sin(x * 0.018) * Math.cos(y * 0.015) + (hashNoise(x, y) - 0.5) * 0.35) * amplitude;
}

function blendedTerrainColor(
  sampleCover: (x: number, y: number) => number,
  x: number,
  y: number,
  height: number,
  originElevation: number,
  output: THREE.Color,
  sample: THREE.Color,
): void {
  const offsets: Array<[number, number, number]> = [
    [0, 0, 4],
    [-24, 0, 2],
    [24, 0, 2],
    [0, -24, 2],
    [0, 24, 2],
    [-18, -18, 1],
    [18, -18, 1],
    [-18, 18, 1],
    [18, 18, 1],
  ];
  output.setRGB(0, 0, 0);
  let totalWeight = 0;
  for (const [offsetX, offsetY, weight] of offsets) {
    terrainColor(sampleCover(x + offsetX, y + offsetY), height, originElevation, sample);
    output.r += sample.r * weight;
    output.g += sample.g * weight;
    output.b += sample.b * weight;
    totalWeight += weight;
  }
  output.multiplyScalar(1 / totalWeight);
}

function terrainColor(cover: number, height: number, originElevation: number, color: THREE.Color): void {
  const absoluteHeight = height + originElevation;
  const palette: Record<number, number> = {
    10: 0x314737,
    20: 0x465640,
    30: 0x56654a,
    40: 0x736f4f,
    50: 0x6c6961,
    60: 0x655b4d,
    70: 0xc5cbc9,
    80: 0x254d59,
    90: 0x3f6254,
    95: 0x3a5542,
    100: 0x62664d,
  };
  const correctedCover = cover === 70 && absoluteHeight < 1750 ? 60 : cover;
  color.setHex(palette[correctedCover] ?? (absoluteHeight > 2400 ? 0x929c9a : absoluteHeight > 1500 ? 0x60665b : 0x475842));
}

function assertResponse(response: Response): Response {
  if (!response.ok) throw new Error(`Не удалось загрузить ресурс карты (${response.status})`);
  return response;
}
