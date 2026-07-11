import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import RAPIER from "@dimforge/rapier3d-compat";
import type {
  CameraMode,
  CargoState,
  CollisionSample,
  FlightState,
  GeneratedAreaManifest,
  GeneratedBuilding,
  GeneratedFeatureSet,
  Vec3,
} from "../types";
import { basisFromEuler, distance2d, transformLocalPoint } from "../simulation/math";
import { sampleByteNearest, sampleHeightBilinear } from "./heightfield";
import { createProceduralBuildings } from "./ProceduralBuildings";
import { createProceduralTerrainMaterial } from "./ProceduralTerrainMaterial";

const COLLISION_PROBES: Vec3[] = [
  { x: 5.8, y: 0, z: 0 },
  { x: -5.4, y: 0, z: 0 },
  { x: 0, y: 7.6, z: 0 },
  { x: 0, y: -7.6, z: 0 },
  { x: 0.4, y: 0, z: -1.1 },
  { x: 2.8, y: 3.8, z: -0.2 },
  { x: 2.8, y: -3.8, z: -0.2 },
];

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
  private readonly camera = new THREE.PerspectiveCamera(66, 1, 0.2, 55_000);
  private readonly terrainRoot = new THREE.Group();
  private readonly featureRoot = new THREE.Group();
  private readonly markerRoot = new THREE.Group();
  private readonly cargoMesh = new THREE.Mesh(
    new THREE.BoxGeometry(1.2, 0.85, 0.8),
    new THREE.MeshStandardMaterial({ color: 0xf5a623, roughness: 0.55, metalness: 0.12 }),
  );
  private readonly sun = new THREE.DirectionalLight(0xfff1d6, 2.05);
  private readonly resizeObserver: ResizeObserver;
  private readonly gltfLoader = new GLTFLoader();
  private manifest: GeneratedAreaManifest | null = null;
  private heightData: Float32Array | null = null;
  private landcoverData: Uint8Array | null = null;
  private features: GeneratedFeatureSet = { roads: [], buildings: [], water: [] };
  private readonly buildingCells = new Map<string, GeneratedBuilding[]>();
  private aircraft: THREE.Group | null = null;
  private propeller: THREE.Object3D | null = null;
  private propellerAngle = 0;
  private readonly cameraPosition = new THREE.Vector3();
  private rapierWorld: RAPIER.World | null = null;
  private droneShape: RAPIER.Cuboid | null = null;
  private running = false;

  constructor(private readonly container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "high-performance" });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.88;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.25));
    this.renderer.domElement.setAttribute("aria-label", "Процедурная сцена полёта");
    this.container.append(this.renderer.domElement);
    this.scene.background = new THREE.Color(0x8eb7c4);
    this.scene.fog = new THREE.FogExp2(0x8eb7c4, 0.000026);
    this.scene.add(this.terrainRoot, this.featureRoot, this.markerRoot);
    this.scene.add(new THREE.HemisphereLight(0xd8f1ff, 0x30402d, 0.95));
    this.sun.position.set(-4500, 7000, -2500);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.camera.near = 50;
    this.sun.shadow.camera.far = 12_000;
    this.sun.shadow.camera.left = -2200;
    this.sun.shadow.camera.right = 2200;
    this.sun.shadow.camera.top = 2200;
    this.sun.shadow.camera.bottom = -2200;
    this.sun.shadow.bias = -0.00008;
    this.sun.shadow.normalBias = 2.2;
    this.scene.add(this.sun, this.sun.target);
    this.cargoMesh.castShadow = true;
    this.cargoMesh.visible = false;
    this.scene.add(this.cargoMesh);
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
    this.setActive(false);
  }

  async load(manifest: GeneratedAreaManifest, report?: (progress: number, detail: string) => void): Promise<void> {
    this.clearWorld();
    this.manifest = manifest;
    report?.(0.95, "Читаем локальный heightfield");
    const [heightBuffer, landcoverBuffer, features] = await Promise.all([
      fetch(manifest.heightmap.url).then(assertResponse).then((response) => response.arrayBuffer()),
      manifest.landcover
        ? fetch(manifest.landcover.url).then(assertResponse).then((response) => response.arrayBuffer()).catch(() => null)
        : Promise.resolve(null),
      fetch(manifest.featuresUrl).then(assertResponse).then((response) => response.json()) as Promise<GeneratedFeatureSet>,
      this.initializePhysics(),
    ]);
    this.heightData = new Float32Array(heightBuffer);
    this.landcoverData = landcoverBuffer ? new Uint8Array(landcoverBuffer) : null;
    this.features = features;
    this.indexBuildings();
    report?.(0.97, "Строим LOD-чанки и реальные объекты");
    this.buildTerrain();
    this.buildFeatures();
    this.buildTarget(manifest.target);
    await this.loadDrone();
    this.buildPhysics();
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

    const cameraLocal = cameraMode === "chase"
      ? addLocal(state.position, basis.forward, -42, basis.up, 15, basis.right, 1.5)
      : addLocal(state.position, basis.forward, 6.85, basis.up, 0.12, basis.right, 0);
    const desired = pointToThree(cameraLocal);
    if (cameraMode === "chase") {
      if (this.cameraPosition.lengthSq() === 0) this.cameraPosition.copy(desired);
      this.cameraPosition.lerp(desired, 1 - Math.exp(-5.5 * dt));
    } else {
      this.cameraPosition.copy(desired);
    }
    this.camera.position.copy(this.cameraPosition);
    const lookLocal = cameraMode === "chase"
      ? addVec(state.position, scaleVec(basis.forward, 18))
      : addVec(cameraLocal, scaleVec(basis.forward, 160));
    this.camera.up.copy(up);
    this.camera.lookAt(pointToThree(lookLocal));
    this.sun.position.copy(position).add(new THREE.Vector3(-4500, 7000, -2500));
    this.sun.target.position.copy(position);
  }

  renderCargo(cargo: CargoState | null): void {
    this.cargoMesh.visible = Boolean(cargo?.active);
    if (cargo?.active) this.cargoMesh.position.copy(pointToThree(cargo.position));
  }

  render(): void {
    if (this.running) this.renderer.render(this.scene, this.camera);
  }

  updateCollisionSampler(state: FlightState): CollisionSample {
    const basis = basisFromEuler(state.yaw, state.pitch, state.roll);
    let minimumClearance = Number.POSITIVE_INFINITY;
    let terrainCollision = false;
    for (const probe of COLLISION_PROBES) {
      const position = transformLocalPoint(state.position, basis, probe);
      const surface = this.sampleSurface(position.x, position.y);
      const clearance = position.z - surface;
      minimumClearance = Math.min(minimumClearance, clearance);
      if (clearance <= 0.35) terrainCollision = true;
    }
    let shapeCollision = false;
    if (this.rapierWorld && this.droneShape) {
      const previous = pointToThree(state.previousPosition);
      const current = pointToThree(state.position);
      const velocity = current.clone().sub(previous);
      const quaternion = new THREE.Quaternion().setFromRotationMatrix(this.aircraft?.matrix ?? new THREE.Matrix4());
      shapeCollision = Boolean(this.rapierWorld.castShape(
        previous,
        quaternion,
        velocity,
        this.droneShape,
        0,
        1,
        true,
      ));
    }
    const surface = this.sampleSurface(state.position.x, state.position.y);
    Object.assign(this.collisionSample, {
      surfaceHeight: surface,
      altitudeAgl: Math.max(0, state.position.z - surface),
      measuredAt: state.elapsed,
      mode: minimumClearance < 180 ? "near-surface" : "cruise",
      collided: state.elapsed > 3 && (terrainCollision || shapeCollision),
      heightSamplesPerSecond: COLLISION_PROBES.length * 60,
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
  }

  destroy(): void {
    this.resizeObserver.disconnect();
    this.clearWorld();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  private async initializePhysics(): Promise<void> {
    if (this.rapierWorld) return;
    await RAPIER.init();
    this.rapierWorld = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    this.droneShape = new RAPIER.Cuboid(5.4, 0.85, 7.4);
  }

  private buildPhysics(): void {
    if (!this.rapierWorld) return;
    this.rapierWorld.free();
    this.rapierWorld = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const collisionBuildings = this.features.buildings
      .filter((building) => Math.abs(building.x) <= 8500 && Math.abs(building.y) <= 8500)
      .sort((a, b) => Math.hypot(a.x, a.y + 3000) - Math.hypot(b.x, b.y + 3000))
      .slice(0, 28_000);
    for (const building of collisionBuildings) {
      const ground = this.sampleSurface(building.x, building.y);
      const rotation = building.rotation;
      const descriptor = RAPIER.ColliderDesc.cuboid(building.width / 2, building.height / 2, building.depth / 2)
        .setTranslation(building.x, ground + building.height / 2, -building.y)
        .setRotation({ x: 0, y: Math.sin(rotation / 2), z: 0, w: Math.cos(rotation / 2) });
      this.rapierWorld.createCollider(descriptor);
    }
  }

  private buildTerrain(): void {
    if (!this.manifest || !this.heightData) return;
    const material = createProceduralTerrainMaterial();
    for (const chunk of this.manifest.chunks) {
      // Keep one uniform LOD across the grid. Per-chunk distance LODs form T-junctions on steep terrain.
      const mesh = new THREE.Mesh(
        this.createTerrainGeometry(chunk.x, chunk.y, chunk.size, chunk.lodResolutions[0]),
        material,
      );
      mesh.name = chunk.id;
      mesh.receiveShadow = false;
      this.terrainRoot.add(mesh);
    }
    this.buildHorizonRing();
    this.loadedChunks = this.manifest.chunks.length;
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
    const segmentsPerSide = 640;
    const radialSteps = 18;
    const boundary = squareBoundary(10_000, segmentsPerSide);
    const boundaryCount = boundary.length;
    const positions = new Float32Array(boundaryCount * radialSteps * 3);
    const colors = new Float32Array(boundaryCount * radialSteps * 3);
    const indices = new Uint32Array(boundaryCount * (radialSteps - 1) * 6);
    const color = new THREE.Color();
    const horizonTint = new THREE.Color(0x405348);
    const fogTint = new THREE.Color(0x8eb7c4);
    const edgeHeights = boundary.map(([x, y]) => this.sampleSurface(x, y));
    const averageEdgeHeight = edgeHeights.reduce((sum, height) => sum + height, 0) / edgeHeights.length;
    const smoothRadius = 42;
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
        const x = edgeX * scale;
        const y = edgeY * scale;
        const edgeHeight = edgeHeights[boundaryIndex];
        const broadRelief = (Math.sin(x * 0.00032) + Math.cos(y * 0.00027)) * 62;
        const nearBlend = THREE.MathUtils.smoothstep(t, 0, 0.14);
        const farBlend = THREE.MathUtils.smoothstep(t, 0.1, 0.72);
        const nearHeight = THREE.MathUtils.lerp(edgeHeight, smoothEdgeHeights[boundaryIndex], nearBlend);
        const distantHeight = averageEdgeHeight * 0.18 - 230 + broadRelief;
        const height = THREE.MathUtils.lerp(nearHeight, distantHeight, farBlend);
        positions[vertexOffset * 3] = x;
        positions[vertexOffset * 3 + 1] = height;
        positions[vertexOffset * 3 + 2] = -y;
        // The horizon deliberately has no categorical land-cover sampling:
        // stretching edge pixels for tens of kilometres creates radial bands.
        color.copy(horizonTint);
        const silhouetteNoise = (Math.sin(boundaryIndex * 0.037) + Math.cos(boundaryIndex * 0.019)) * 0.025;
        color.offsetHSL(0, 0, silhouetteNoise);
        const atmosphericFade = THREE.MathUtils.smoothstep(t, 0.34, 1);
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

  private buildFeatures(): void {
    this.buildRoads();
    this.buildBuildings();
    this.buildWater();
    this.buildVegetation();
  }

  private buildRoads(): void {
    const segments = this.features.roads.flatMap((road) => road.points.slice(1).map((point, index) => ({
      a: road.points[index], b: point, width: road.width,
    }))).slice(0, 24_000);
    if (segments.length === 0) return;
    const mesh = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ color: 0x34393a, roughness: 0.82, metalness: 0.02 }),
      segments.length,
    );
    const matrix = new THREE.Matrix4();
    const position = new THREE.Vector3();
    const scale = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    segments.forEach((segment, index) => {
      const dx = segment.b[0] - segment.a[0];
      const dy = segment.b[1] - segment.a[1];
      const x = (segment.a[0] + segment.b[0]) / 2;
      const y = (segment.a[1] + segment.b[1]) / 2;
      position.set(x, this.sampleSurface(x, y) + 0.45, -y);
      quaternion.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, Math.atan2(dy, dx));
      scale.set(Math.hypot(dx, dy), 0.16, segment.width);
      matrix.compose(position, quaternion, scale);
      mesh.setMatrixAt(index, matrix);
    });
    mesh.receiveShadow = true;
    mesh.instanceMatrix.needsUpdate = true;
    this.featureRoot.add(mesh);
  }

  private buildBuildings(): void {
    const buildings = this.features.buildings.slice(0, 100_000);
    if (buildings.length === 0) return;
    this.featureRoot.add(
      createProceduralBuildings(
        buildings,
        (x, y) => this.sampleSurface(x, y),
        this.renderer.capabilities.getMaxAnisotropy(),
      ),
    );
  }

  private buildWater(): void {
    const material = new THREE.MeshStandardMaterial({
      color: 0x246b7e,
      transparent: true,
      opacity: 0.88,
      roughness: 0.28,
      metalness: 0.08,
      side: THREE.DoubleSide,
      depthWrite: true,
    });
    for (const water of this.features.water.slice(0, 120)) {
      if (water.points.length < 3) continue;
      const shape = new THREE.Shape();
      water.points.forEach(([x, y], index) => index === 0 ? shape.moveTo(x, y) : shape.lineTo(x, y));
      const geometry = new THREE.ShapeGeometry(shape);
      const mesh = new THREE.Mesh(geometry, material);
      mesh.rotation.x = -Math.PI / 2;
      const sampledPoints = water.points.filter((_, index) => index % Math.max(1, Math.floor(water.points.length / 48)) === 0);
      const sampledHeights = sampledPoints.map(([x, y]) => this.sampleSurface(x, y)).sort((a, b) => a - b);
      const waterHeight = sampledHeights[Math.floor((sampledHeights.length - 1) * 0.18)];
      mesh.position.y = waterHeight + 0.55;
      mesh.receiveShadow = true;
      this.featureRoot.add(mesh);
    }
  }

  private buildVegetation(): void {
    if (!this.manifest) return;
    const candidates: Array<[number, number, number]> = [];
    for (let y = -9800; y <= 9800 && candidates.length < 6500; y += 82) {
      for (let x = -9800; x <= 9800 && candidates.length < 6500; x += 82) {
        const jitterX = (hashNoise(x, y) - 0.5) * 56;
        const jitterY = (hashNoise(y, x) - 0.5) * 56;
        const px = x + jitterX;
        const py = y + jitterY;
        const cover = this.sampleLandcover(px, py);
        if ((cover === 10 || cover === 20 || (cover === 0 && hashNoise(px * 2, py) > 0.58)) && !this.buildingAt(px, py)) {
          candidates.push([px, py, 0.75 + hashNoise(px, py * 3) * 0.8]);
        }
      }
    }
    if (candidates.length === 0) return;
    const trees = new THREE.InstancedMesh(
      new THREE.ConeGeometry(3.2, 13, 7),
      new THREE.MeshStandardMaterial({ color: 0x244d31, roughness: 1 }),
      candidates.length,
    );
    const matrix = new THREE.Matrix4();
    candidates.forEach(([x, y, scale], index) => {
      matrix.compose(
        new THREE.Vector3(x, this.sampleSurface(x, y) + 6.5 * scale, -y),
        new THREE.Quaternion().setFromAxisAngle(THREE.Object3D.DEFAULT_UP, hashNoise(x, y) * Math.PI * 2),
        new THREE.Vector3(scale, scale, scale),
      );
      trees.setMatrixAt(index, matrix);
    });
    trees.castShadow = false;
    trees.receiveShadow = true;
    trees.instanceMatrix.needsUpdate = true;
    this.featureRoot.add(trees);
  }

  private buildTarget(target: Vec3): void {
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(110, 150, 64),
      new THREE.MeshBasicMaterial({ color: 0x47ffe4, transparent: true, opacity: 0.48, side: THREE.DoubleSide }),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.copy(pointToThree({ ...target, z: target.z + 1.2 }));
    const beacon = new THREE.Mesh(
      new THREE.CylinderGeometry(2, 2, 520, 8),
      new THREE.MeshBasicMaterial({ color: 0x45ffe1, transparent: true, opacity: 0.16 }),
    );
    beacon.position.copy(pointToThree({ ...target, z: target.z + 260 }));
    this.markerRoot.add(ring, beacon);
  }

  private async loadDrone(): Promise<void> {
    const gltf = await this.gltfLoader.loadAsync("/models/kite-01.glb");
    this.aircraft = gltf.scene;
    this.aircraft.name = "AEROCART KITE-01";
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

  private buildingTopAt(x: number, y: number): number {
    let top = Number.NEGATIVE_INFINITY;
    for (const building of this.buildingCells.get(buildingCellKey(x, y)) ?? []) {
      if (buildingContains(building, x, y)) {
        top = Math.max(top, this.sampleSurface(building.x, building.y) + building.height);
      }
    }
    return top;
  }

  private indexBuildings(): void {
    this.buildingCells.clear();
    for (const building of this.features.buildings) {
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
          object.geometry.dispose();
          const materials = Array.isArray(object.material) ? object.material : [object.material];
          for (const material of materials) {
            if ("map" in material && material.map instanceof THREE.Texture) material.map.dispose();
            material.dispose();
          }
        });
        root.remove(child);
      }
    }
    if (this.aircraft) {
      this.scene.remove(this.aircraft);
      this.aircraft = null;
      this.propeller = null;
    }
    this.buildingCells.clear();
    this.loadedChunks = 0;
  }

  private resize(): void {
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }
}

function pointToThree(point: Vec3): THREE.Vector3 {
  return new THREE.Vector3(point.x, point.z, -point.y);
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
  if (building.footprint && building.footprint.length >= 3) {
    let inside = false;
    for (let index = 0, previous = building.footprint.length - 1; index < building.footprint.length; previous = index++) {
      const currentPoint = building.footprint[index];
      const previousPoint = building.footprint[previous];
      const intersects = (currentPoint[1] > y) !== (previousPoint[1] > y)
        && x < ((previousPoint[0] - currentPoint[0]) * (y - currentPoint[1]))
          / (previousPoint[1] - currentPoint[1] || Number.EPSILON) + currentPoint[0];
      if (intersects) inside = !inside;
    }
    return inside;
  }
  const dx = x - building.x;
  const dy = y - building.y;
  const cos = Math.cos(-building.rotation);
  const sin = Math.sin(-building.rotation);
  const localX = dx * cos - dy * sin;
  const localY = dx * sin + dy * cos;
  return Math.abs(localX) <= building.width / 2 && Math.abs(localY) <= building.depth / 2;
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
    10: 0x234a2d,
    20: 0x3f5931,
    30: 0x466b35,
    40: 0x68713f,
    50: 0x66645d,
    60: 0x705d49,
    70: 0xa9b7b5,
    80: 0x355b58,
    90: 0x315849,
    95: 0x244b35,
    100: 0x536342,
  };
  const correctedCover = cover === 70 && absoluteHeight < 1750 ? 60 : cover;
  color.setHex(palette[correctedCover] ?? (absoluteHeight > 2400 ? 0x9dadaa : absoluteHeight > 1500 ? 0x626a5c : 0x416437));
}

function assertResponse(response: Response): Response {
  if (!response.ok) throw new Error(`Не удалось загрузить ресурс карты (${response.status})`);
  return response;
}
