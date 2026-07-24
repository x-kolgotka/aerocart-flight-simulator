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
  flames: Array<{
    mesh: THREE.Sprite;
    velocity: THREE.Vector3;
    baseScale: number;
    phase: number;
  }>;
  sparks: {
    points: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial>;
    velocities: THREE.Vector3[];
  } | null;
  light: THREE.PointLight;
}

interface DebrisPiece {
  position: THREE.Vector3;
  velocity: THREE.Vector3;
  rotation: THREE.Quaternion;
  angularVelocity: THREE.Vector3;
  scale: THREE.Vector3;
  settled: boolean;
}

interface DebrisBatch {
  mesh: THREE.InstancedMesh;
  pieces: DebrisPiece[];
}

interface DebrisField {
  root: THREE.Group;
  batches: DebrisBatch[];
  floorY: number;
  age: number;
  active: boolean;
}

interface BurningSite {
  root: THREE.Group;
  smoke: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial>;
  phases: Float32Array;
  drift: Float32Array;
  flames: THREE.Sprite[];
  baseY: number;
  age: number;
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
  private readonly debrisFields: DebrisField[] = [];
  private readonly burningSites: BurningSite[] = [];
  private readonly renderedVelocity = new THREE.Vector3();
  private readonly explosionTexture = loadFuelExplosionTexture();
  private readonly smokeTexture = createSmokeTexture();
  private readonly scorchTexture = createScorchTexture();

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
      marker.flare.scale.set(1.65 * pulse, 1.65 * pulse, 1);
      marker.flare.material.opacity = 0.17 + Math.sin(state.time * 3.6 + marker.phase) * 0.055;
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
      if (event.type === "barrel-exploded") {
        const barrelNumber = Number(event.barrelId.split("-").at(-1) ?? 1);
        const clusterLead = (barrelNumber - 1) % 3 === 0;
        this.spawnExplosion(event.position, clusterLead ? 24 : 6, clusterLead);
        if (clusterLead) {
          this.spawnDebris(event.position, true, event.position.z - 3.2);
          this.spawnBurningSite(event.position);
        }
      }
      if (event.type === "missile-exploded") this.spawnExplosion(event.position, event.hit ? 6 : 4.5, false);
      if (event.type === "missile-launched") this.spawnLaunchFlash(event.position);
    }
    this.updateEffects(dt);
    this.updateDebris(dt);
    this.updateBurningSites(dt);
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
    this.debrisFields.length = 0;
    this.burningSites.length = 0;
  }

  spawnDroneExplosion(position: Vec3, surfaceHeight: number): void {
    this.spawnExplosion(position, 18, true);
    this.spawnDebris(position, false, surfaceHeight);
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
    const root = new THREE.Group();
    root.position.copy(pointToThree(position));
    const flash = new THREE.Sprite(new THREE.SpriteMaterial({
      map: this.explosionTexture,
      color: 0xffe4a3,
      transparent: true,
      opacity: 0.92,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }));
    flash.scale.setScalar(1.6);
    const shock = new THREE.Mesh(
      new THREE.SphereGeometry(0.01),
      new THREE.MeshBasicMaterial({ visible: false }),
    );
    const light = new THREE.PointLight(0xffa63d, 12, 85, 2);
    root.add(flash, shock, light);
    this.root.add(root);
    this.effects.push({
      root,
      age: 0,
      duration: 0.35,
      radius: 5,
      fire: flash,
      shock,
      smoke: [],
      flames: [],
      sparks: null,
      light,
    });
  }

  private spawnExplosion(position: Vec3, radius: number, heavySmoke: boolean): void {
    this.limitEffects();
    const root = new THREE.Group();
    root.position.copy(pointToThree(position));
    const fire = new THREE.Sprite(new THREE.SpriteMaterial({
      map: this.explosionTexture,
      color: 0xffbd82,
      transparent: true,
      opacity: 0.88,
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
    const light = new THREE.PointLight(0xff741f, heavySmoke ? 30 : 16, radius * 3.2, 1.8);
    const smoke: ExplosionEffect["smoke"] = [];
    const flames: ExplosionEffect["flames"] = [];
    const smokeCount = heavySmoke ? 14 : 7;
    for (let index = 0; index < smokeCount; index += 1) {
      const angle = (index / smokeCount) * Math.PI * 2 + index * 1.91;
      const elevation = -0.3 + ((index * 7) % smokeCount) / smokeCount * 1.2;
      const outward = 2.2 + (index % 4) * 1.25;
      const mesh = new THREE.Sprite(new THREE.SpriteMaterial({
        map: this.smokeTexture,
        color: index % 3 === 0 ? 0x272727 : index % 3 === 1 ? 0x46413c : 0x5a5046,
        transparent: true,
        opacity: 0.64,
        depthWrite: false,
      }));
      mesh.position.set(
        Math.cos(angle) * outward * 0.45,
        elevation * 2.4,
        Math.sin(angle) * outward * 0.45,
      );
      const smokeSize = 3.6 + (index % 3) * 1.3;
      mesh.scale.set(smokeSize, smokeSize, 1);
      smoke.push({
        mesh,
        velocity: new THREE.Vector3(
          Math.cos(angle) * outward * 0.75,
          4.4 + (index % 5) * 1.25,
          Math.sin(angle) * outward * 0.75,
        ),
      });
      root.add(mesh);
    }
    const flameCount = heavySmoke ? 9 : 5;
    for (let index = 0; index < flameCount; index += 1) {
        const angle = (index / flameCount) * Math.PI * 2 + 0.35;
        const elevation = -0.65 + ((index * 5) % flameCount) / Math.max(1, flameCount - 1) * 1.3;
        const baseScale = radius * (0.22 + (index % 3) * 0.035);
        const flame = new THREE.Sprite(new THREE.SpriteMaterial({
          map: this.explosionTexture,
          color: index % 3 === 0 ? 0xff8b36 : index % 3 === 1 ? 0xffc066 : 0xff6a20,
          transparent: true,
          opacity: 0.72,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }));
        const offset = radius * (0.08 + (index % 3) * 0.025);
        flame.position.set(
          Math.cos(angle) * offset,
          elevation * radius * 0.08,
          Math.sin(angle) * offset,
        );
        flame.scale.setScalar(baseScale * 0.22);
        flame.material.rotation = (index - flameCount / 2) * 0.16;
        flames.push({
          mesh: flame,
          velocity: new THREE.Vector3(
            Math.cos(angle) * radius * 0.12,
            radius * (0.09 + (index % 4) * 0.012),
            Math.sin(angle) * radius * 0.12,
          ),
          baseScale,
          phase: index * 1.73,
        });
        root.add(flame);
    }
    const sparks = createSparkBurst(heavySmoke ? 34 : 18, radius);
    root.add(fire, shock, sparks.points, light);
    this.root.add(root);
    this.effects.push({
      root,
      age: 0,
      duration: heavySmoke ? 6.2 : 2.8,
      radius,
      fire,
      shock,
      smoke,
      flames,
      sparks,
      light,
    });
  }

  private updateEffects(dt: number): void {
    for (let index = this.effects.length - 1; index >= 0; index -= 1) {
      const effect = this.effects[index];
      effect.age += dt;
      const t = Math.min(1, effect.age / effect.duration);
      const fireT = Math.min(1, effect.age / Math.min(1.05, effect.duration));
      const fireExpansion = 1 - Math.exp(-fireT * 5.4);
      effect.fire.scale.setScalar(1.25 + effect.radius * 0.8 * fireExpansion * (1 - fireT * 0.24));
      effect.fire.material.opacity = Math.max(0, (1 - fireT) ** 0.72);
      const shockT = Math.min(1, effect.age / 0.48);
      effect.shock.scale.setScalar(1 + effect.radius * shockT * 1.65);
      effect.shock.material.opacity = Math.max(0, 0.1 * (1 - shockT) ** 2);
      const peakLight = THREE.MathUtils.clamp(effect.radius * 1.35, 7, 30);
      effect.light.intensity = Math.max(
        0,
        peakLight * (1 - Math.min(1, effect.age / 0.7)) ** 2 + Math.min(2.5, peakLight * 0.08) * (1 - t),
      );
      for (let flameIndex = 0; flameIndex < effect.flames.length; flameIndex += 1) {
        const flame = effect.flames[flameIndex];
        const flameT = Math.min(1, effect.age / 1.45);
        const flicker = 0.82 + Math.sin(effect.age * (11 + flameIndex * 0.65) + flame.phase) * 0.18;
        flame.mesh.position.addScaledVector(flame.velocity, dt * (1 - flameT * 0.7));
        flame.mesh.scale.setScalar(flame.baseScale * (0.28 + flameT * 0.82) * flicker);
        flame.mesh.material.opacity = Math.max(0, (1 - flameT) * 0.78 * flicker);
        flame.mesh.material.rotation += dt * Math.sin(effect.age * 2.1 + flameIndex) * 0.16;
      }
      for (const particle of effect.smoke) {
        particle.mesh.position.addScaledVector(particle.velocity, dt);
        particle.velocity.y += dt * 0.7;
        particle.mesh.scale.multiplyScalar(1 + dt * 0.25);
        particle.mesh.material.opacity = Math.max(0, 0.68 * (1 - t) ** 0.72);
      }
      if (effect.sparks) {
        const positions = effect.sparks.points.geometry.getAttribute("position") as THREE.BufferAttribute;
        for (let sparkIndex = 0; sparkIndex < effect.sparks.velocities.length; sparkIndex += 1) {
          effect.sparks.velocities[sparkIndex].y -= dt * 12;
          positions.setXYZ(
            sparkIndex,
            positions.getX(sparkIndex) + effect.sparks.velocities[sparkIndex].x * dt,
            positions.getY(sparkIndex) + effect.sparks.velocities[sparkIndex].y * dt,
            positions.getZ(sparkIndex) + effect.sparks.velocities[sparkIndex].z * dt,
          );
        }
        positions.needsUpdate = true;
        effect.sparks.points.material.opacity = Math.max(0, 1 - effect.age / 1.65);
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

  private spawnDebris(position: Vec3, fuelSite: boolean, surfaceHeight: number): void {
    while (this.debrisFields.length >= 7) {
      const oldest = this.debrisFields.shift();
      if (!oldest) break;
      this.root.remove(oldest.root);
      disposeObject(oldest.root);
    }
    const root = new THREE.Group();
    root.position.copy(pointToThree(position));
    const smallCount = fuelSite ? 22 : 15;
    const smallMesh = new THREE.InstancedMesh(
      new THREE.TetrahedronGeometry(0.8, 0),
      new THREE.MeshStandardMaterial({
        color: fuelSite ? 0x282723 : 0x303638,
        roughness: 0.78,
        metalness: 0.48,
        flatShading: true,
      }),
      smallCount,
    );
    const smallPieces: DebrisPiece[] = [];
    for (let index = 0; index < smallCount; index += 1) {
      const angle = index * 2.39996;
      const horizontalSpeed = (fuelSite ? 11 : 8) + (index % 5) * 2.1;
      smallPieces.push({
        position: new THREE.Vector3(0, 0, 0),
        velocity: new THREE.Vector3(
          Math.cos(angle) * horizontalSpeed,
          9 + (index % 7) * 2.4,
          Math.sin(angle) * horizontalSpeed,
        ),
        rotation: new THREE.Quaternion().setFromEuler(new THREE.Euler(index * 0.7, angle, index * 0.31)),
        angularVelocity: new THREE.Vector3(1.8 + index % 3, 2.6 + index % 4, 1.2 + index % 5),
        scale: new THREE.Vector3(
          0.45 + (index % 4) * 0.22,
          0.16 + (index % 3) * 0.13,
          0.65 + (index % 5) * 0.18,
        ),
        settled: false,
      });
    }
    const largeCount = fuelSite ? 11 : 7;
    const largeMesh = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1, 1, 1, 2, 1, 2),
      new THREE.MeshStandardMaterial({
        color: fuelSite ? 0x4b4a44 : 0x555a59,
        roughness: 0.7,
        metalness: 0.58,
        flatShading: true,
      }),
      largeCount,
    );
    const largePieces: DebrisPiece[] = [];
    for (let index = 0; index < largeCount; index += 1) {
      const angle = index * 2.39996 + 0.46;
      const speed = (fuelSite ? 8.5 : 7) + (index % 4) * 1.7;
      const isLongPanel = index % 3 !== 0;
      largePieces.push({
        position: new THREE.Vector3(0, 0.5 + (index % 3) * 0.35, 0),
        velocity: new THREE.Vector3(
          Math.cos(angle) * speed,
          11 + (index % 5) * 2.2,
          Math.sin(angle) * speed,
        ),
        rotation: new THREE.Quaternion().setFromEuler(new THREE.Euler(index * 0.42, angle, index * 0.73)),
        angularVelocity: new THREE.Vector3(0.9 + index % 2, 1.2 + index % 3, 1.5 + index % 4),
        scale: fuelSite
          ? new THREE.Vector3(
            isLongPanel ? 2.1 + (index % 3) * 0.65 : 1.35,
            isLongPanel ? 0.18 + (index % 2) * 0.12 : 0.75,
            isLongPanel ? 3.1 + (index % 2) * 1.15 : 1.5,
          )
          : new THREE.Vector3(
            isLongPanel ? 3.4 + (index % 3) * 0.8 : 1.1,
            isLongPanel ? 0.13 : 0.7,
            isLongPanel ? 1.15 + (index % 2) * 0.35 : 1.3,
          ),
        settled: false,
      });
    }
    for (const mesh of [smallMesh, largeMesh]) {
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    }
    const scorch = new THREE.Mesh(
      new THREE.PlaneGeometry(fuelSite ? 26 : 12, fuelSite ? 26 : 12),
      new THREE.MeshBasicMaterial({
        map: this.scorchTexture,
        color: 0x201c18,
        transparent: true,
        opacity: fuelSite ? 0.78 : 0.58,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
      }),
    );
    scorch.rotation.x = -Math.PI / 2;
    const floorY = surfaceHeight - position.z + 0.08;
    scorch.position.y = floorY + 0.04;
    const ruins = createRuinCluster(fuelSite, floorY);
    root.add(scorch, ruins, smallMesh, largeMesh);
    this.root.add(root);
    const field: DebrisField = {
      root,
      batches: [
        { mesh: smallMesh, pieces: smallPieces },
        { mesh: largeMesh, pieces: largePieces },
      ],
      floorY,
      age: 0,
      active: true,
    };
    this.debrisFields.push(field);
    this.updateDebrisField(field, 0);
  }

  private updateDebris(dt: number): void {
    for (const field of this.debrisFields) {
      if (field.active) this.updateDebrisField(field, dt);
    }
  }

  private updateDebrisField(field: DebrisField, dt: number): void {
    if (!field.active && dt > 0) return;
    field.age += dt;
    const matrix = new THREE.Matrix4();
    const spin = new THREE.Quaternion();
    let movingPieces = 0;
    for (const batch of field.batches) {
      for (let index = 0; index < batch.pieces.length; index += 1) {
        const piece = batch.pieces[index];
        if (!piece.settled && dt > 0) {
          piece.velocity.y -= 18 * dt;
          piece.position.addScaledVector(piece.velocity, dt);
          spin.setFromEuler(new THREE.Euler(
            piece.angularVelocity.x * dt,
            piece.angularVelocity.y * dt,
            piece.angularVelocity.z * dt,
          ));
          piece.rotation.multiply(spin);
          if (piece.position.y <= field.floorY) {
            piece.position.y = field.floorY;
            piece.velocity.y = Math.abs(piece.velocity.y) * 0.26;
            piece.velocity.x *= 0.52;
            piece.velocity.z *= 0.52;
            if (piece.velocity.y < 1.3 || field.age > 4) piece.settled = true;
          }
        }
        if (!piece.settled) movingPieces += 1;
        matrix.compose(piece.position, piece.rotation, piece.scale);
        batch.mesh.setMatrixAt(index, matrix);
      }
      batch.mesh.instanceMatrix.needsUpdate = true;
    }
    field.active = movingPieces > 0;
  }

  private spawnBurningSite(position: Vec3): void {
    if (this.burningSites.length >= 5) return;
    const root = new THREE.Group();
    root.position.copy(pointToThree(position));
    root.name = "Persistent burning oil-site plume";
    const count = 26;
    const positions = new Float32Array(count * 3);
    const phases = new Float32Array(count);
    const drift = new Float32Array(count);
    for (let index = 0; index < count; index += 1) {
      phases[index] = index / count;
      drift[index] = index * 2.39996 + (index % 4) * 0.37;
    }
    const smokeGeometry = new THREE.BufferGeometry();
    smokeGeometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    const smoke = new THREE.Points(
      smokeGeometry,
      new THREE.PointsMaterial({
        map: this.smokeTexture,
        color: 0x292b2b,
        size: 34,
        sizeAttenuation: true,
        transparent: true,
        opacity: 0.5,
        alphaTest: 0.015,
        depthWrite: false,
        fog: true,
      }),
    );
    smoke.frustumCulled = false;
    smoke.renderOrder = 2;
    const flames: THREE.Sprite[] = [];
    for (let index = 0; index < 4; index += 1) {
      const flame = new THREE.Sprite(new THREE.SpriteMaterial({
        map: this.explosionTexture,
        color: index % 2 === 0 ? 0xff7b2b : 0xffb044,
        transparent: true,
        opacity: 0.62,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }));
      const angle = index * Math.PI * 0.5 + 0.4;
      flame.position.set(Math.cos(angle) * 3.4, -0.2 + (index % 2) * 1.2, Math.sin(angle) * 3.4);
      flame.scale.set(7, 9, 1);
      flames.push(flame);
    }
    root.add(smoke, ...flames);
    this.root.add(root);
    const site: BurningSite = {
      root,
      smoke,
      phases,
      drift,
      flames,
      baseY: -3.12,
      age: 0,
    };
    this.burningSites.push(site);
    this.updateBurningSite(site, 0);
  }

  private updateBurningSites(dt: number): void {
    for (const site of this.burningSites) this.updateBurningSite(site, dt);
  }

  private updateBurningSite(site: BurningSite, dt: number): void {
    site.age += dt;
    const positions = site.smoke.geometry.getAttribute("position") as THREE.BufferAttribute;
    for (let index = 0; index < site.phases.length; index += 1) {
      const life = (site.phases[index] + site.age * (0.022 + (index % 5) * 0.0018)) % 1;
      const radius = 2.4 + life * 8.5;
      const angle = site.drift[index] + site.age * (0.09 + (index % 3) * 0.018);
      const turbulentX = Math.sin(site.age * 0.7 + index * 1.31) * (1.2 + life * 2.6);
      const turbulentZ = Math.cos(site.age * 0.58 + index * 0.97) * (1 + life * 2.2);
      positions.setXYZ(
        index,
        Math.cos(angle) * radius + turbulentX,
        site.baseY + 5 + life * 132,
        Math.sin(angle) * radius + turbulentZ,
      );
    }
    positions.needsUpdate = true;
    site.smoke.material.opacity = 0.44 + Math.sin(site.age * 0.37) * 0.035;
    for (let index = 0; index < site.flames.length; index += 1) {
      const flame = site.flames[index];
      const flicker = 0.82
        + Math.sin(site.age * (7.8 + index * 0.71) + index * 1.43) * 0.16
        + Math.sin(site.age * 3.1 + index) * 0.06;
      flame.scale.set(7.5 * flicker, 10.5 * flicker, 1);
      flame.material.opacity = 0.5 + flicker * 0.16;
      flame.material.rotation = Math.sin(site.age * 1.7 + index) * 0.12;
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
  const concrete = new THREE.MeshStandardMaterial({ color: 0x74766f, roughness: 0.98, metalness: 0 });
  const curbMaterial = new THREE.MeshStandardMaterial({ color: 0x92948c, roughness: 0.92, metalness: 0.02 });
  const pad = new THREE.Mesh(
    new THREE.BoxGeometry(22, 0.26, 17),
    concrete,
  );
  pad.position.y = -3.08;
  pad.receiveShadow = true;
  const curbs = [
    new THREE.Mesh(new THREE.BoxGeometry(23, 0.55, 0.46), curbMaterial),
    new THREE.Mesh(new THREE.BoxGeometry(23, 0.55, 0.46), curbMaterial),
    new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.55, 17), curbMaterial),
    new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.55, 17), curbMaterial),
  ];
  curbs[0].position.set(0, -2.82, -8.28);
  curbs[1].position.set(0, -2.82, 8.28);
  curbs[2].position.set(-11.28, -2.82, 0);
  curbs[3].position.set(11.28, -2.82, 0);
  const flare = createTargetStrobe();
  flare.position.y = 6.4;
  const fixture = new THREE.Mesh(
    new THREE.CylinderGeometry(0.16, 0.24, 1.05, 10),
    new THREE.MeshStandardMaterial({ color: 0xc3c6c1, emissive: 0xffe2a8, emissiveIntensity: 0.5 }),
  );
  fixture.position.set(0, 3.8, 0);
  const light = new THREE.PointLight(0xffd596, 1.8, 26, 2);
  light.position.y = 5.2;
  root.add(pad, ...curbs, fixture, flare, light);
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

function createRuinCluster(fuelSite: boolean, floorY: number): THREE.InstancedMesh {
  const count = fuelSite ? 15 : 8;
  const ruins = new THREE.InstancedMesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({
      color: fuelSite ? 0x3a3731 : 0x3b4141,
      roughness: 0.9,
      metalness: fuelSite ? 0.32 : 0.52,
      flatShading: true,
    }),
    count,
  );
  const matrix = new THREE.Matrix4();
  const rotation = new THREE.Quaternion();
  const color = new THREE.Color();
  for (let index = 0; index < count; index += 1) {
    const angle = index * 2.39996 + (fuelSite ? 0.2 : 0.85);
    const distance = (fuelSite ? 4.5 : 2.4) + (index % 5) * (fuelSite ? 1.35 : 0.82);
    const scale = fuelSite
      ? new THREE.Vector3(
        1.1 + (index % 4) * 0.62,
        0.24 + (index % 3) * 0.2,
        1.6 + (index % 5) * 0.56,
      )
      : new THREE.Vector3(
        1.6 + (index % 4) * 0.8,
        0.12 + (index % 2) * 0.08,
        0.65 + (index % 3) * 0.35,
      );
    const position = new THREE.Vector3(
      Math.cos(angle) * distance,
      floorY + scale.y * 0.5,
      Math.sin(angle) * distance,
    );
    rotation.setFromEuler(new THREE.Euler(
      index % 4 === 0 ? 0.18 : 0,
      angle + index * 0.27,
      index % 5 === 0 ? 0.12 : 0,
    ));
    matrix.compose(position, rotation, scale);
    ruins.setMatrixAt(index, matrix);
    color.setHex(index % 3 === 0 ? 0x211f1c : index % 3 === 1 ? 0x4a453d : 0x55514a);
    ruins.setColorAt(index, color);
  }
  ruins.instanceMatrix.needsUpdate = true;
  if (ruins.instanceColor) ruins.instanceColor.needsUpdate = true;
  ruins.receiveShadow = true;
  ruins.name = fuelSite ? "Persistent large fuel-site ruins" : "Persistent drone wreckage";
  return ruins;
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

function loadFuelExplosionTexture(): THREE.Texture {
  const texture = new THREE.TextureLoader().load("/textures/vfx/fuel-explosion-v2.png");
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.userData.aerocartShared = true;
  return texture;
}

function createSparkBurst(count: number, radius: number): {
  points: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial>;
  velocities: THREE.Vector3[];
} {
  const positions = new Float32Array(count * 3);
  const velocities: THREE.Vector3[] = [];
  for (let index = 0; index < count; index += 1) {
    const angle = index * 2.39996;
    const elevation = -0.2 + ((index * 11) % count) / Math.max(1, count - 1) * 0.95;
    const speed = radius * (0.55 + (index % 7) * 0.07);
    velocities.push(new THREE.Vector3(
      Math.cos(angle) * Math.cos(elevation) * speed,
      Math.sin(elevation) * speed + radius * 0.24,
      Math.sin(angle) * Math.cos(elevation) * speed,
    ));
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  const material = new THREE.PointsMaterial({
    color: 0xffc35a,
    size: Math.max(0.18, radius * 0.014),
    sizeAttenuation: true,
    transparent: true,
    opacity: 1,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  return { points: new THREE.Points(geometry, material), velocities };
}

function disposeObject(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  root.traverse((object) => {
    if (
      object instanceof THREE.Mesh
      || object instanceof THREE.Line
      || object instanceof THREE.Points
      || object instanceof THREE.Sprite
    ) {
      if (
        object instanceof THREE.Mesh
        || object instanceof THREE.Line
        || object instanceof THREE.Points
      ) geometries.add(object.geometry);
      const objectMaterials = Array.isArray(object.material) ? object.material : [object.material];
      objectMaterials.forEach((material) => materials.add(material));
    }
  });
  geometries.forEach((geometry) => geometry.dispose());
  materials.forEach((material) => {
    if (
      "map" in material
      && material.map instanceof THREE.Texture
      && !material.map.userData.aerocartShared
    ) material.map.dispose();
    material.dispose();
  });
}

function createScorchTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 192;
  canvas.height = 192;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable for scorch texture");
  context.clearRect(0, 0, 192, 192);
  const center = 96;
  for (let ring = 0; ring < 22; ring += 1) {
    const angle = ring * 2.39996;
    const distance = 12 + (ring % 8) * 8.8;
    const x = center + Math.cos(angle) * distance;
    const y = center + Math.sin(angle) * distance * 0.82;
    const radius = 23 + (ring % 5) * 6;
    const gradient = context.createRadialGradient(x, y, 1, x, y, radius);
    gradient.addColorStop(0, `rgba(18,14,11,${0.24 + (ring % 3) * 0.07})`);
    gradient.addColorStop(0.55, "rgba(30,23,18,.16)");
    gradient.addColorStop(1, "rgba(32,24,18,0)");
    context.fillStyle = gradient;
    context.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.userData.aerocartShared = true;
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
  texture.userData.aerocartShared = true;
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
