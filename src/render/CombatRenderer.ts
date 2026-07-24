import * as THREE from "three";
import type {
  AirDefenseState,
  CombatEvent,
  CombatState,
  ExplosiveBarrelState,
  HomingMissileState,
  TracerState,
  Vec3,
} from "../types";

interface ExplosionEffect {
  root: THREE.Group;
  age: number;
  duration: number;
  radius: number;
  fire: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial> | THREE.Sprite;
  shock: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  smoke: Array<{
    mesh: THREE.Sprite;
    velocity: THREE.Vector3;
  }>;
  flames: THREE.Sprite[];
  light: THREE.PointLight;
}

interface BarrelClusterMarker {
  root: THREE.Group;
  barrelIds: string[];
  flare: THREE.Sprite;
  phase: number;
  position: Vec3;
}

export class CombatRenderer {
  readonly root = new THREE.Group();

  private readonly barrelIndices = new Map<string, number>();
  private readonly hiddenBarrels = new Set<string>();
  private barrelBatch: BarrelBatch | null = null;
  private readonly barrelMarkers: BarrelClusterMarker[] = [];
  private readonly defenseObjects = new Map<string, { root: THREE.Group; turret: THREE.Group; radar: THREE.Mesh }>();
  private readonly missileObjects = new Map<string, THREE.Group>();
  private tracerBatch: THREE.InstancedMesh | null = null;
  private readonly effects: ExplosionEffect[] = [];
  private readonly renderedVelocity = new THREE.Vector3();

  constructor() {
    this.root.name = "Combat entities";
  }

  build(state: CombatState): void {
    this.clear();
    this.barrelBatch = createBarrelBatch(state.barrels);
    state.barrels.forEach((barrel, index) => this.barrelIndices.set(barrel.id, index));
    this.root.add(
      this.barrelBatch.bodies,
      this.barrelBatch.caps,
      this.barrelBatch.bands,
      this.barrelBatch.hazards,
    );
    this.tracerBatch = createTracerBatch();
    this.root.add(this.tracerBatch);
    for (let index = 0; index < state.barrels.length; index += 3) {
      const marker = createBarrelClusterMarker(state.barrels.slice(index, index + 3), index / 3);
      this.barrelMarkers.push(marker);
      this.root.add(marker.root);
    }
    for (const defense of state.airDefenses) {
      const object = createAirDefense(defense);
      this.defenseObjects.set(defense.id, object);
      this.root.add(object.root);
    }
  }

  sync(state: CombatState, events: CombatEvent[], dronePosition: Vec3, dt: number): void {
    let barrelMatricesChanged = false;
    for (const barrel of state.barrels) {
      if (!barrel.exploded || this.hiddenBarrels.has(barrel.id)) continue;
      const index = this.barrelIndices.get(barrel.id);
      if (index === undefined || !this.barrelBatch) continue;
      hideBarrelInstance(this.barrelBatch, index, barrel.position);
      this.hiddenBarrels.add(barrel.id);
      barrelMatricesChanged = true;
    }
    if (barrelMatricesChanged && this.barrelBatch) markBarrelBatchChanged(this.barrelBatch);
    const liveBarrels = new Set(state.barrels.filter((barrel) => !barrel.exploded).map((barrel) => barrel.id));
    let nearestMarker: BarrelClusterMarker | null = null;
    let nearestMarkerDistance = Number.POSITIVE_INFINITY;
    for (const marker of this.barrelMarkers) {
      if (!marker.barrelIds.some((id) => liveBarrels.has(id))) continue;
      const distance = Math.hypot(
        marker.position.x - dronePosition.x,
        marker.position.y - dronePosition.y,
      );
      if (distance < nearestMarkerDistance) {
        nearestMarker = marker;
        nearestMarkerDistance = distance;
      }
    }
    for (const marker of this.barrelMarkers) {
      marker.root.visible = marker === nearestMarker;
      const pulse = 1 + Math.sin(state.time * 3.6 + marker.phase) * 0.16;
      marker.flare.scale.set(2.8 * pulse, 2.8 * pulse, 1);
      marker.flare.material.opacity = 0.46 + Math.sin(state.time * 3.6 + marker.phase) * 0.14;
    }
    for (const defense of state.airDefenses) {
      const object = this.defenseObjects.get(defense.id);
      if (!object) continue;
      object.root.visible = defense.alive;
      object.radar.rotation.y = (object.radar.rotation.y + dt * 1.7) % (Math.PI * 2);
      if (defense.alive) orientTurret(object.turret, dronePosition);
    }
    this.syncMissiles(state.missiles);
    this.syncTracers(state.tracers);
    for (const event of events) {
      if (event.type === "barrel-exploded") this.spawnExplosion(event.position, 28, true);
      if (event.type === "missile-exploded") this.spawnExplosion(event.position, event.hit ? 22 : 13, false);
      if (event.type === "missile-launched") this.spawnLaunchFlash(event.position);
    }
    this.updateEffects(dt);
  }

  clear(): void {
    disposeObject(this.root);
    for (const child of [...this.root.children]) {
      this.root.remove(child);
    }
    this.barrelIndices.clear();
    this.hiddenBarrels.clear();
    this.barrelBatch = null;
    this.barrelMarkers.length = 0;
    this.defenseObjects.clear();
    this.missileObjects.clear();
    this.tracerBatch = null;
    this.effects.length = 0;
  }

  spawnDroneExplosion(position: Vec3): void {
    this.spawnExplosion(position, 20, true);
  }

  private syncMissiles(missiles: HomingMissileState[]): void {
    const activeIds = new Set(missiles.map((missile) => missile.id));
    for (const [id, object] of this.missileObjects) {
      if (activeIds.has(id)) continue;
      this.root.remove(object);
      disposeObject(object);
      this.missileObjects.delete(id);
    }
    for (const missile of missiles) {
      let object = this.missileObjects.get(missile.id);
      if (!object) {
        object = createMissile();
        this.missileObjects.set(missile.id, object);
        this.root.add(object);
      }
      object.position.copy(pointToThree(missile.position));
      this.renderedVelocity.set(missile.velocity.x, missile.velocity.z, -missile.velocity.y).normalize();
      object.quaternion.setFromUnitVectors(THREE.Object3D.DEFAULT_UP, this.renderedVelocity);
    }
  }

  private syncTracers(tracers: TracerState[]): void {
    if (!this.tracerBatch) return;
    const matrix = new THREE.Matrix4();
    const scale = new THREE.Vector3(1, 1, 1);
    const visibleCount = Math.min(tracers.length, this.tracerBatch.instanceMatrix.count);
    for (let index = 0; index < visibleCount; index += 1) {
      const tracer = tracers[index];
      this.renderedVelocity.set(tracer.velocity.x, tracer.velocity.z, -tracer.velocity.y).normalize();
      const quaternion = new THREE.Quaternion().setFromUnitVectors(THREE.Object3D.DEFAULT_UP, this.renderedVelocity);
      matrix.compose(pointToThree(tracer.position), quaternion, scale);
      this.tracerBatch.setMatrixAt(index, matrix);
    }
    this.tracerBatch.count = visibleCount;
    this.tracerBatch.instanceMatrix.needsUpdate = true;
  }

  private spawnLaunchFlash(position: Vec3): void {
    this.limitEffects();
    const material = new THREE.MeshBasicMaterial({
      color: 0xffe4a3,
      transparent: true,
      opacity: 0.88,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(1.1, 10, 8), material);
    mesh.position.copy(pointToThree(position));
    const root = new THREE.Group();
    root.add(mesh);
    this.root.add(root);
    const light = new THREE.PointLight(0xffa63d, 12, 85, 2);
    light.position.copy(mesh.position);
    root.add(light);
    this.effects.push({
      root,
      age: 0,
      duration: 0.35,
      radius: 5,
      fire: mesh,
      shock: new THREE.Mesh(new THREE.SphereGeometry(0.01), new THREE.MeshBasicMaterial({ visible: false })),
      smoke: [],
      flames: [],
      light,
    });
  }

  private spawnExplosion(position: Vec3, radius: number, heavySmoke: boolean): void {
    this.limitEffects();
    const root = new THREE.Group();
    root.position.copy(pointToThree(position));
    const fireTexture = createExplosionTexture();
    const fire = new THREE.Sprite(new THREE.SpriteMaterial({
      map: fireTexture,
      color: 0xffffff,
      transparent: true,
      opacity: 1,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }));
    fire.scale.setScalar(3);
    const shock = new THREE.Mesh(
      new THREE.SphereGeometry(1, 18, 12),
      new THREE.MeshBasicMaterial({
        color: 0xffd38a,
        transparent: true,
        opacity: 0.16,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.BackSide,
      }),
    );
    const light = new THREE.PointLight(0xff6b1f, 38, radius * 5, 1.8);
    const smoke: ExplosionEffect["smoke"] = [];
    const flames: ExplosionEffect["flames"] = [];
    const smokeCount = heavySmoke ? 12 : 6;
    const smokeTexture = createSmokeTexture();
    for (let index = 0; index < smokeCount; index += 1) {
      const angle = (index / smokeCount) * Math.PI * 2 + index * 1.91;
      const outward = 2.5 + (index % 4) * 1.4;
      const mesh = new THREE.Sprite(new THREE.SpriteMaterial({
        map: smokeTexture,
        color: index % 3 === 0 ? 0x343331 : 0x575047,
        transparent: true,
        opacity: 0.58,
        depthWrite: false,
      }));
      const smokeSize = 3.2 + (index % 3) * 1.1;
      mesh.scale.set(smokeSize, smokeSize, 1);
      smoke.push({
        mesh,
        velocity: new THREE.Vector3(
          Math.cos(angle) * outward,
          5.5 + (index % 5) * 1.7,
          Math.sin(angle) * outward,
        ),
      });
      root.add(mesh);
    }
    if (heavySmoke) {
      const flameTexture = createFlameTexture();
      for (let index = 0; index < 6; index += 1) {
        const angle = (index / 6) * Math.PI * 2 + 0.35;
        const flame = new THREE.Sprite(new THREE.SpriteMaterial({
          map: flameTexture,
          color: index % 2 === 0 ? 0xff6a16 : 0xffb02e,
          transparent: true,
          opacity: 0.82,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }));
        const offset = 1.4 + (index % 3) * 1.1;
        flame.position.set(Math.cos(angle) * offset, 2.4, Math.sin(angle) * offset);
        flame.scale.set(2.4 + (index % 2), 6.5 + (index % 3) * 1.2, 1);
        flame.material.rotation = (index - 2.5) * 0.09;
        flames.push(flame);
        root.add(flame);
      }
    }
    root.add(fire, shock, light);
    this.root.add(root);
    this.effects.push({ root, age: 0, duration: heavySmoke ? 5.4 : 2.5, radius, fire, shock, smoke, flames, light });
  }

  private updateEffects(dt: number): void {
    for (let index = this.effects.length - 1; index >= 0; index -= 1) {
      const effect = this.effects[index];
      effect.age += dt;
      const t = Math.min(1, effect.age / effect.duration);
      const flashT = Math.min(1, effect.age / Math.min(0.72, effect.duration));
      effect.fire.scale.setScalar(2 + effect.radius * Math.sin(flashT * Math.PI) * 1.05);
      effect.fire.material.opacity = Math.max(0, 1 - flashT);
      effect.shock.scale.setScalar(1 + effect.radius * t * 1.25);
      effect.shock.material.opacity = Math.max(0, 0.16 * (1 - t * 2.5));
      effect.light.intensity = Math.max(0, 38 * (1 - flashT) ** 2 + (effect.flames.length > 0 ? 7 * (1 - t) : 0));
      for (let flameIndex = 0; flameIndex < effect.flames.length; flameIndex += 1) {
        const flame = effect.flames[flameIndex];
        const flicker = 0.78 + Math.sin(effect.age * (12 + flameIndex * 0.8) + flameIndex) * 0.22;
        flame.scale.set(
          (2.4 + (flameIndex % 2)) * (0.82 + flicker * 0.24),
          (6.5 + (flameIndex % 3) * 1.2) * flicker,
          1,
        );
        flame.material.opacity = Math.max(0, Math.min(0.92, (1 - t) * 1.8) * flicker);
        flame.material.rotation += dt * Math.sin(effect.age * 2.1 + flameIndex) * 0.08;
      }
      for (const particle of effect.smoke) {
        particle.mesh.position.addScaledVector(particle.velocity, dt);
        particle.velocity.y += dt * 1.4;
        particle.mesh.scale.multiplyScalar(1 + dt * 0.32);
        particle.mesh.material.opacity = Math.max(0, 0.72 * (1 - t));
      }
      if (t < 1) continue;
      this.root.remove(effect.root);
      disposeObject(effect.root);
      this.effects.splice(index, 1);
    }
  }

  private limitEffects(): void {
    while (this.effects.length >= 10) {
      const effect = this.effects.shift();
      if (!effect) break;
      this.root.remove(effect.root);
      disposeObject(effect.root);
    }
  }
}

interface BarrelBatch {
  bodies: THREE.InstancedMesh;
  caps: THREE.InstancedMesh;
  bands: THREE.InstancedMesh;
  hazards: THREE.InstancedMesh;
}

function createBarrelClusterMarker(barrels: ExplosiveBarrelState[], clusterIndex: number): BarrelClusterMarker {
  const average = barrels.reduce(
    (sum, barrel) => ({
      x: sum.x + barrel.position.x / barrels.length,
      y: sum.y + barrel.position.y / barrels.length,
      z: sum.z + barrel.position.z / barrels.length,
    }),
    { x: 0, y: 0, z: 0 },
  );
  const root = new THREE.Group();
  root.name = `White canister target ${clusterIndex + 1}`;
  root.position.copy(pointToThree(average));
  const pad = new THREE.Mesh(
    new THREE.CircleGeometry(15, 32),
    new THREE.MeshStandardMaterial({ color: 0xb9bab3, roughness: 0.96, metalness: 0 }),
  );
  pad.rotation.x = -Math.PI / 2;
  pad.position.y = -3.04;
  pad.receiveShadow = true;
  const flare = createTargetStrobe();
  flare.position.y = 8.4;
  const fixture = new THREE.Mesh(
    new THREE.CylinderGeometry(0.22, 0.3, 1.35, 10),
    new THREE.MeshStandardMaterial({ color: 0xe9ece7, emissive: 0xfff4d0, emissiveIntensity: 1.2 }),
  );
  fixture.position.set(0, 4.05, 0);
  const light = new THREE.PointLight(0xfff3ce, 5.5, 48, 2);
  light.position.y = 6.5;
  root.add(pad, fixture, flare, light);
  return {
    root,
    barrelIds: barrels.map((barrel) => barrel.id),
    flare,
    phase: clusterIndex * 1.37,
    position: average,
  };
}

function createBarrelBatch(barrels: ExplosiveBarrelState[]): BarrelBatch {
  const white = new THREE.MeshStandardMaterial({
    color: 0xf5f5ee,
    emissive: 0xffffff,
    emissiveIntensity: 0.12,
    roughness: 0.48,
    metalness: 0.03,
  });
  const dark = new THREE.MeshStandardMaterial({ color: 0x4c5352, roughness: 0.72, metalness: 0.38 });
  const cage = new THREE.MeshBasicMaterial({ color: 0x68706e, wireframe: true });
  const bodies = new THREE.InstancedMesh(new THREE.BoxGeometry(4.6, 5.8, 4.6), white, barrels.length);
  const caps = new THREE.InstancedMesh(new THREE.BoxGeometry(5.1, 0.32, 5.1), dark, barrels.length * 2);
  const bands = new THREE.InstancedMesh(new THREE.BoxGeometry(5, 6.2, 5, 2, 3, 2), cage, barrels.length);
  const hazards = new THREE.InstancedMesh(
    new THREE.PlaneGeometry(1.35, 1.35),
    new THREE.MeshBasicMaterial({ color: 0xffb22e, side: THREE.DoubleSide, depthTest: false }),
    barrels.length,
  );
  const matrix = new THREE.Matrix4();
  const quaternion = new THREE.Quaternion();
  const scale = new THREE.Vector3(1, 1, 1);
  barrels.forEach((barrel, index) => {
    const center = pointToThree(barrel.position);
    matrix.compose(center, quaternion.identity(), scale);
    bodies.setMatrixAt(index, matrix);
    for (const [capOffset, y] of [[0, 3.05], [1, -3.05]] as const) {
      matrix.compose(center.clone().add(new THREE.Vector3(0, y, 0)), quaternion.identity(), scale);
      caps.setMatrixAt(index * 2 + capOffset, matrix);
    }
    matrix.compose(center, quaternion.identity(), scale);
    bands.setMatrixAt(index, matrix);
    quaternion.setFromEuler(new THREE.Euler(0, 0, Math.PI / 4));
    matrix.compose(center.clone().add(new THREE.Vector3(0, 0, 2.32)), quaternion, scale);
    hazards.setMatrixAt(index, matrix);
  });
  for (const mesh of [bodies, caps, bands, hazards]) {
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceMatrix.needsUpdate = true;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.frustumCulled = true;
  }
  bodies.name = "White explosive canisters (instanced)";
  return { bodies, caps, bands, hazards };
}

function hideBarrelInstance(batch: BarrelBatch, index: number, position: Vec3): void {
  const matrix = new THREE.Matrix4().compose(
    pointToThree(position),
    new THREE.Quaternion(),
    new THREE.Vector3(0, 0, 0),
  );
  batch.bodies.setMatrixAt(index, matrix);
  batch.caps.setMatrixAt(index * 2, matrix);
  batch.caps.setMatrixAt(index * 2 + 1, matrix);
  batch.bands.setMatrixAt(index, matrix);
  batch.hazards.setMatrixAt(index, matrix);
}

function markBarrelBatchChanged(batch: BarrelBatch): void {
  batch.bodies.instanceMatrix.needsUpdate = true;
  batch.caps.instanceMatrix.needsUpdate = true;
  batch.bands.instanceMatrix.needsUpdate = true;
  batch.hazards.instanceMatrix.needsUpdate = true;
}

function createAirDefense(defense: AirDefenseState): {
  root: THREE.Group;
  turret: THREE.Group;
  radar: THREE.Mesh;
} {
  const root = new THREE.Group();
  root.name = defense.id;
  root.position.copy(pointToThree(defense.position));
  const armor = new THREE.MeshStandardMaterial({ color: 0x3d4a37, roughness: 0.8, metalness: 0.34 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x161d1a, roughness: 0.62, metalness: 0.58 });
  const missileMaterial = new THREE.MeshStandardMaterial({ color: 0xd7dbd1, roughness: 0.46, metalness: 0.35 });
  const base = new THREE.Mesh(new THREE.CylinderGeometry(4.2, 5.2, 1.35, 10), armor);
  base.position.y = 0.68;
  const platform = new THREE.Mesh(new THREE.BoxGeometry(7.4, 1.2, 6.2), armor);
  platform.position.y = 1.75;
  const turret = new THREE.Group();
  turret.position.y = 2.65;
  const head = new THREE.Mesh(new THREE.BoxGeometry(4.4, 2.1, 3.8), armor);
  const gunGeometry = new THREE.CylinderGeometry(0.18, 0.25, 5.8, 8);
  gunGeometry.rotateX(Math.PI / 2);
  for (const x of [-1.15, 1.15]) {
    const gun = new THREE.Mesh(gunGeometry, dark);
    gun.position.set(x, 0.2, -3.5);
    turret.add(gun);
  }
  for (const x of [-2.55, 2.55]) {
    const rack = new THREE.Group();
    rack.position.set(x, 0.35, -0.2);
    rack.rotation.z = x < 0 ? -0.08 : 0.08;
    for (let index = 0; index < 2; index += 1) {
      const tube = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.4, 3.8, 9), dark);
      tube.rotation.x = Math.PI / 2;
      tube.position.set(0, (index - 0.5) * 0.85, -1.7);
      const nose = new THREE.Mesh(new THREE.ConeGeometry(0.28, 0.7, 9), missileMaterial);
      nose.rotation.x = -Math.PI / 2;
      nose.position.set(0, (index - 0.5) * 0.85, -3.9);
      rack.add(tube, nose);
    }
    turret.add(rack);
  }
  turret.add(head);
  const radarMast = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.22, 3.8, 8), dark);
  radarMast.position.y = 3.1;
  const radar = new THREE.Mesh(
    new THREE.CircleGeometry(1.45, 16),
    new THREE.MeshStandardMaterial({ color: 0x697764, side: THREE.DoubleSide, roughness: 0.68, metalness: 0.4 }),
  );
  radar.position.set(0, 4.8, 0);
  radar.rotation.x = -0.3;
  root.add(base, platform, turret, radarMast, radar);
  root.traverse((object) => {
    if (object instanceof THREE.Mesh) {
      object.castShadow = true;
      object.receiveShadow = true;
    }
  });
  return { root, turret, radar };
}

function createTracerBatch(): THREE.InstancedMesh {
  const batch = new THREE.InstancedMesh(
    new THREE.CylinderGeometry(0.16, 0.24, 11, 6),
    new THREE.MeshBasicMaterial({
      color: 0xffb03b,
      transparent: true,
      opacity: 0.96,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
    64,
  );
  batch.name = "Instanced tracer bullets";
  batch.count = 0;
  batch.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  batch.frustumCulled = false;
  batch.renderOrder = 8;
  return batch;
}

function createMissile(): THREE.Group {
  const root = new THREE.Group();
  root.name = "Homing missile";
  const bodyMaterial = new THREE.MeshStandardMaterial({ color: 0xe7e9e4, roughness: 0.38, metalness: 0.45 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x202829, roughness: 0.5, metalness: 0.55 });
  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.28, 3.5, 10), bodyMaterial);
  const nose = new THREE.Mesh(new THREE.ConeGeometry(0.22, 0.75, 10), dark);
  nose.position.y = 2.1;
  const finGeometry = new THREE.BoxGeometry(0.08, 0.7, 0.9);
  for (let index = 0; index < 4; index += 1) {
    const fin = new THREE.Mesh(finGeometry, dark);
    fin.position.y = -1.35;
    fin.rotation.y = index * Math.PI / 2;
    root.add(fin);
  }
  const exhaust = new THREE.Mesh(
    new THREE.ConeGeometry(0.32, 2.8, 9, 1, true),
    new THREE.MeshBasicMaterial({
      color: 0xffa338,
      transparent: true,
      opacity: 0.82,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );
  exhaust.position.y = -3.05;
  exhaust.rotation.z = Math.PI;
  root.add(body, nose, exhaust);
  root.traverse((object) => {
    if (object instanceof THREE.Mesh) object.castShadow = object !== exhaust;
  });
  return root;
}

function orientTurret(turret: THREE.Group, target: Vec3): void {
  const worldTarget = pointToThree(target);
  turret.lookAt(worldTarget);
  turret.rotateY(Math.PI);
}

function pointToThree(point: Vec3): THREE.Vector3 {
  return new THREE.Vector3(point.x, point.z, -point.y);
}

function disposeObject(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  root.traverse((object) => {
    if (object instanceof THREE.Mesh || object instanceof THREE.Line || object instanceof THREE.Sprite) {
      if (object instanceof THREE.Mesh || object instanceof THREE.Line) geometries.add(object.geometry);
      const objectMaterials = Array.isArray(object.material) ? object.material : [object.material];
      objectMaterials.forEach((material) => materials.add(material));
    }
  });
  geometries.forEach((geometry) => geometry.dispose());
  materials.forEach((material) => {
    if ("map" in material && material.map instanceof THREE.Texture) material.map.dispose();
    material.dispose();
  });
}

function createExplosionTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable for explosion texture");
  const gradient = context.createRadialGradient(128, 128, 4, 128, 128, 124);
  gradient.addColorStop(0, "rgba(255,255,235,1)");
  gradient.addColorStop(0.13, "rgba(255,224,130,.98)");
  gradient.addColorStop(0.38, "rgba(255,116,26,.88)");
  gradient.addColorStop(0.7, "rgba(156,34,8,.38)");
  gradient.addColorStop(1, "rgba(35,8,2,0)");
  context.fillStyle = gradient;
  context.fillRect(0, 0, 256, 256);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  return texture;
}

function createFlameTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 96;
  canvas.height = 192;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable for flame texture");
  const gradient = context.createRadialGradient(48, 144, 5, 48, 122, 86);
  gradient.addColorStop(0, "rgba(255,247,190,1)");
  gradient.addColorStop(0.2, "rgba(255,176,45,.96)");
  gradient.addColorStop(0.55, "rgba(234,66,12,.72)");
  gradient.addColorStop(1, "rgba(90,14,3,0)");
  context.fillStyle = gradient;
  context.fillRect(0, 0, 96, 192);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  return texture;
}

function createSmokeTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 128;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable for smoke texture");
  context.clearRect(0, 0, 128, 128);
  const puffs: Array<[number, number, number, number]> = [
    [64, 66, 54, 0.34],
    [43, 61, 35, 0.2],
    [82, 48, 39, 0.22],
    [78, 82, 31, 0.18],
  ];
  for (const [x, y, radius, alpha] of puffs) {
    const gradient = context.createRadialGradient(x, y, 2, x, y, radius);
    gradient.addColorStop(0, `rgba(255,255,255,${alpha})`);
    gradient.addColorStop(0.52, `rgba(225,225,225,${alpha * 0.62})`);
    gradient.addColorStop(1, "rgba(190,190,190,0)");
    context.fillStyle = gradient;
    context.fillRect(0, 0, 128, 128);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  return texture;
}

function createTargetStrobe(): THREE.Sprite {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable for target strobe");
  const gradient = context.createRadialGradient(32, 32, 1, 32, 32, 31);
  gradient.addColorStop(0, "rgba(255,255,255,1)");
  gradient.addColorStop(0.14, "rgba(255,255,255,.9)");
  gradient.addColorStop(0.42, "rgba(235,244,238,.28)");
  gradient.addColorStop(1, "rgba(255,255,255,0)");
  context.fillStyle = gradient;
  context.fillRect(0, 0, 64, 64);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    opacity: 0.78,
    depthTest: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  }));
  sprite.scale.set(5.5, 5.5, 1);
  return sprite;
}
