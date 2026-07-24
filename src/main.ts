import "./styles.css";
import { CESIUM_TOKEN, FIXED_TIME_STEP, MAX_FRAME_DELTA } from "./config/constants";
import { DEFAULT_DRONE_ID, getDroneProfile } from "./config/drones";
import { KeyboardInput } from "./input/KeyboardInput";
import { CesiumWorld, defaultSelection } from "./render/CesiumWorld";
import { ThreeFlightWorld } from "./render/ThreeFlightWorld";
import { createInitialFlightState, isOutOfBoundsFailure, stepFlight } from "./simulation/flight";
import { clamp, length, radiansToDegrees } from "./simulation/math";
import { completeCanisterMission, createMissionState } from "./simulation/mission";
import {
  combatThreat,
  destroyedCanisterGroups,
  nearestBarrelDistance,
  nearestBarrelPosition,
  resetCombatForRespawn,
  stepCombat,
} from "./simulation/combat";
import { MapCompilerClient } from "./services/MapCompilerClient";
import type {
  AppPhase,
  AreaSelection,
  CameraMode,
  CombatState,
  FlightState,
  MissionState,
  PreparedArea,
  SessionLoadout,
  Telemetry,
} from "./types";
import { AppUI } from "./ui/AppUI";

const IMPACT_CINEMATIC_SECONDS = 4.8;
const MAX_FIXED_STEPS_PER_FRAME = 4;

class AerocartApp {
  private readonly ui: AppUI;
  private readonly globe: CesiumWorld;
  private readonly flightWorld: ThreeFlightWorld;
  private readonly compiler = new MapCompilerClient();
  private readonly input = new KeyboardInput();
  private phase: AppPhase = "select";
  private readonly selection: AreaSelection = defaultSelection();
  private loadout: SessionLoadout = { role: "drone", droneId: DEFAULT_DRONE_ID };
  private preparedArea: PreparedArea | null = null;
  private flight: FlightState | null = null;
  private mission: MissionState | null = null;
  private combat: CombatState | null = null;
  private cameraMode: CameraMode = "chase";
  private lastFrameTime = performance.now();
  private accumulator = 0;
  private smoothedFps = 60;
  private hudAccumulator = 0;
  private running = true;
  private respawnTimer = 0;
  private pendingMissionComplete = false;

  constructor(root: HTMLElement) {
    this.ui = new AppUI(root);
    const cesiumContainer = root.querySelector<HTMLElement>("#cesium-container");
    const threeContainer = root.querySelector<HTMLElement>("#three-container");
    if (!cesiumContainer || !threeContainer) throw new Error("Не найдены контейнеры трёхмерной сцены");
    this.globe = new CesiumWorld(cesiumContainer, CESIUM_TOKEN);
    this.flightWorld = new ThreeFlightWorld(threeContainer);
    this.ui.bind({
      onPrepare: () => void this.prepareArea(false),
      onSelectDrone: (droneId) => {
        this.loadout = { role: "drone", droneId };
      },
      onRestart: () => this.restartMission(),
      onBackToMap: () => this.backToMap(),
      onResume: () => this.resumeFlight(),
      onUseFallback: () => void this.prepareArea(true),
    });
    this.ui.setSelectedDrone(this.loadout.droneId);
  }

  async start(): Promise<void> {
    await this.globe.initializeDemoMap();
    this.globe.setSelection(this.selection);
    this.globe.flyToSelection(this.selection, 0);
    this.globe.disableAreaPicking();
    this.ui.setSelection(this.selection);
    this.ui.setMapMode("demo", Boolean(CESIUM_TOKEN));
    this.ui.showSelection();
    this.globe.setActive(true);
    requestAnimationFrame(this.frame);
  }

  destroy(): void {
    this.running = false;
    this.input.destroy();
    this.globe.destroy();
    this.flightWorld.destroy();
  }

  private readonly frame = (time: number): void => {
    if (!this.running) return;
    requestAnimationFrame(this.frame);
    try {
      this.advanceFrame(time);
    } catch (error) {
      console.error("AEROCART simulation frame failed", error);
      this.pauseFlight();
      this.ui.showToast("Симуляция остановлена безопасно. Нажмите R для перезапуска.", "warning");
    }
  };

  private advanceFrame(time: number): void {
    const frameDelta = clamp((time - this.lastFrameTime) / 1000, 0, MAX_FRAME_DELTA);
    this.lastFrameTime = time;
    this.smoothedFps += ((frameDelta > 0 ? 1 / frameDelta : 60) - this.smoothedFps) * 0.08;
    const actions = this.input.read();

    if (actions.pause) {
      if (this.phase === "flight") this.pauseFlight();
      else if (this.phase === "paused") this.resumeFlight();
    }
    if (this.phase === "flight" && this.flight && this.mission && this.preparedArea) {
      if (actions.restart) this.restartMission();
      if (actions.toggleCamera && this.respawnTimer <= 0) {
        this.cameraMode = this.cameraMode === "chase" ? "fpv" : "chase";
        this.ui.setCameraMode(this.cameraMode);
      }
      this.accumulator += frameDelta;
      let fixedSteps = 0;
      while (
        this.accumulator >= FIXED_TIME_STEP
        && this.phase === "flight"
        && fixedSteps < MAX_FIXED_STEPS_PER_FRAME
      ) {
        this.fixedUpdate(actions.controls, FIXED_TIME_STEP);
        this.accumulator -= FIXED_TIME_STEP;
        fixedSteps += 1;
      }
      // Do not let a single slow streaming/geometry frame create a catch-up
      // spiral. The simulation resumes from the newest complete fixed step.
      if (fixedSteps === MAX_FIXED_STEPS_PER_FRAME && this.accumulator >= FIXED_TIME_STEP) {
        this.accumulator %= FIXED_TIME_STEP;
      }
      this.flightWorld.updateAircraft(this.flight, this.cameraMode, frameDelta);
      this.hudAccumulator += frameDelta;
      if (this.hudAccumulator >= 0.1) {
        this.hudAccumulator %= 0.1;
        this.ui.updateHud(this.telemetry(), this.mission);
      }
    }
    this.flightWorld.render();
  }

  private fixedUpdate(controls: Parameters<typeof stepFlight>[1], dt: number): void {
    if (!this.flight || !this.mission || !this.preparedArea || !this.combat) return;
    if (this.respawnTimer > 0) {
      this.respawnTimer = Math.max(0, this.respawnTimer - dt);
      this.mission.elapsed += dt;
      this.flight.elapsed = this.mission.elapsed;
      this.combat.time += dt;
      this.flightWorld.updateCombatVisuals(this.combat, [], this.flight.position, dt);
      if (this.respawnTimer <= 0) {
        if (this.pendingMissionComplete) {
          this.flightWorld.endImpactCinematic();
          this.ui.setCinematic(false);
          completeCanisterMission(this.mission);
          this.finishMission();
        } else {
          this.respawnDrone();
        }
      }
      return;
    }
    stepFlight(this.flight, controls, dt);
    this.mission.elapsed = this.flight.elapsed;
    const collision = this.flightWorld.updateCollisionSampler(this.flight);

    const combatResult = stepCombat(
      this.combat,
      this.flight,
      null,
      dt,
      (x, y) => this.flightWorld.surfaceHeightAt(x, y),
      (start, end) => this.flightWorld.segmentHitsBuilding(start, end),
    );
    this.flightWorld.updateCombatVisuals(this.combat, combatResult.events, this.flight.position, dt);
    const canisterExplosions = combatResult.events.filter((event) => event.type === "barrel-exploded");
    if (canisterExplosions.length > 0) {
      this.mission.targetsDestroyed = destroyedCanisterGroups(this.combat);
      const impact = canisterExplosions.reduce(
        (sum, event) => ({
          x: sum.x + event.position.x / canisterExplosions.length,
          y: sum.y + event.position.y / canisterExplosions.length,
          z: sum.z + event.position.z / canisterExplosions.length,
        }),
        { x: 0, y: 0, z: 0 },
      );
      this.beginRespawn(
        impact,
        this.mission.targetsDestroyed >= this.mission.targetCount,
        false,
      );
      return;
    }
    if (combatResult.destroyed) {
      this.beginRespawn(this.flight.position, false, true);
      return;
    }
    if (collision.collided) {
      this.beginRespawn(this.flight.position, false, true);
      return;
    }
    if (isOutOfBoundsFailure(this.flight)) {
      this.beginRespawn(this.preparedArea.spawn, false, false);
      return;
    }
    if (this.flightWorld.distanceToTarget(this.flight.position, this.preparedArea.target) > 6_000) {
      this.beginRespawn(this.preparedArea.spawn, false, false);
    }
  }

  private beginRespawn(position: FlightState["position"], missionComplete: boolean, addDroneExplosion: boolean): void {
    if (!this.flight || !this.mission || !this.combat) return;
    this.flight.crashed = true;
    this.mission.respawns += 1;
    this.pendingMissionComplete = missionComplete;
    this.respawnTimer = IMPACT_CINEMATIC_SECONDS;
    resetCombatForRespawn(this.combat);
    this.flightWorld.beginImpactCinematic(position, addDroneExplosion);
    this.ui.setCinematic(true);
  }

  private respawnDrone(): void {
    if (!this.preparedArea || !this.mission || !this.combat) return;
    const drone = getDroneProfile(this.loadout.droneId);
    const nextTarget = nearestBarrelPosition(this.combat, this.preparedArea.spawn) ?? this.preparedArea.target;
    this.flight = createInitialFlightState(this.preparedArea.spawn, nextTarget, drone.cruiseSpeed);
    this.flight.elapsed = this.mission.elapsed;
    this.pendingMissionComplete = false;
    this.flightWorld.endImpactCinematic();
    this.flightWorld.updateAircraft(this.flight, this.cameraMode, FIXED_TIME_STEP);
    this.ui.setCinematic(false);
  }

  private telemetry(): Telemetry {
    if (!this.flight || !this.preparedArea) throw new Error("Telemetry requested outside a mission");
    const speed = length(this.flight.velocity);
    return {
      speedKmh: speed * 3.6,
      altitudeAgl: this.flightWorld.collisionSample.altitudeAgl,
      throttlePercent: this.flight.throttle * 100,
      heading: (radiansToDegrees(this.flight.yaw) + 360) % 360,
      targetDistance: this.combat
        ? nearestBarrelDistance(this.combat, this.flight.position) ?? 0
        : this.flightWorld.distanceToTarget(this.flight.position, this.preparedArea.target),
      verticalSpeed: this.flight.velocity.z,
      fps: this.smoothedFps,
      streamingWarning: this.flightWorld.collisionSample.streamingWarning,
      heightSamplesPerSecond: this.flightWorld.collisionSample.heightSamplesPerSecond,
      collisionMode: this.flightWorld.collisionSample.mode,
      loadedChunks: this.flightWorld.loadedChunks,
      integrity: this.combat ? (this.combat.integrity / this.combat.maxIntegrity) * 100 : 100,
      threatLevel: this.combat ? combatThreat(this.combat, this.flight.position) : "clear",
      activeMissiles: this.combat?.missiles.length ?? 0,
      barrelsRemaining: this.combat?.barrels.filter((barrel) => !barrel.exploded).length ?? 0,
      nearestBarrelDistance: this.combat ? nearestBarrelDistance(this.combat, this.flight.position) : null,
    };
  }

  private async prepareArea(allowSynthetic: boolean): Promise<void> {
    if (this.phase === "preparing") return;
    this.phase = "preparing";
    this.globe.disableAreaPicking();
    this.ui.showPreparation();
    try {
      const manifest = await this.compiler.compile(
        this.selection,
        allowSynthetic,
        ({ progress, label, detail }) => this.ui.updatePreparation(progress, label, detail),
      );
      await this.flightWorld.load(
        manifest,
        (progress, detail) => this.ui.updatePreparation(progress, "THREE.JS СЦЕНА", detail),
        getDroneProfile(this.loadout.droneId),
      );
      const compactSpawn = this.flightWorld.compactScenarioSpawn(manifest.spawn, manifest.target);
      this.ui.updatePreparation(0.995, "ОПТИМИЗАЦИЯ СЦЕНЫ", "Прогреваем ближайшие городские чанки");
      await this.flightWorld.prepareScenarioSpawn(compactSpawn, manifest.target);
      this.preparedArea = {
        selection: this.selection,
        mapMode: "generated",
        mapId: manifest.mapId,
        manifestUrl: `/generated/${manifest.mapId}/manifest.json`,
        target: manifest.target,
        targetSurfaceHeight: manifest.targetSurfaceHeight,
        spawn: compactSpawn,
        preparedAt: Date.now(),
      };
      this.ui.setMapMode("generated", Boolean(CESIUM_TOKEN));
      this.globe.setActive(false);
      this.startMission();
    } catch (error) {
      console.error(error);
      this.phase = "select";
      this.ui.showPreparationError(error instanceof Error ? error.message : "Неизвестная ошибка компиляции карты");
    }
  }

  private startMission(): void {
    if (!this.preparedArea) return;
    const drone = getDroneProfile(this.loadout.droneId);
    this.flightWorld.resetMissionVisuals();
    this.combat = this.flightWorld.createCombatScenario(
      this.preparedArea.spawn,
      this.preparedArea.target,
      drone.maxIntegrity,
    );
    const firstTarget = nearestBarrelPosition(this.combat, this.preparedArea.spawn) ?? this.preparedArea.target;
    this.flight = createInitialFlightState(this.preparedArea.spawn, firstTarget, drone.cruiseSpeed);
    this.mission = createMissionState(Math.ceil(this.combat.barrels.length / 3));
    this.cameraMode = "chase";
    this.accumulator = 0;
    this.hudAccumulator = 0;
    this.respawnTimer = 0;
    this.pendingMissionComplete = false;
    this.flightWorld.startFlight();
    this.flightWorld.updateAircraft(this.flight, this.cameraMode, FIXED_TIME_STEP);
    this.phase = "flight";
    this.lastFrameTime = performance.now();
    this.ui.showFlight(this.cameraMode);
    this.ui.setCinematic(false);
  }

  private restartMission(): void {
    if (this.preparedArea) this.startMission();
    else void this.prepareArea(false);
  }

  private finishMission(): void {
    if (!this.mission) return;
    this.phase = "results";
    this.ui.showResults(this.mission);
  }

  private pauseFlight(): void {
    if (this.phase !== "flight") return;
    this.phase = "paused";
    this.accumulator = 0;
    this.ui.showPaused();
  }

  private resumeFlight(): void {
    if (this.phase !== "paused") return;
    this.phase = "flight";
    this.lastFrameTime = performance.now();
    this.ui.hidePaused();
  }

  private backToMap(): void {
    this.phase = "select";
    this.flight = null;
    this.mission = null;
    this.combat = null;
    this.flightWorld.stopFlight();
    this.globe.setActive(true);
    this.globe.setSelection(this.selection);
    this.globe.flyToSelection(this.selection);
    this.globe.disableAreaPicking();
    this.ui.setMapMode("demo", Boolean(CESIUM_TOKEN));
    this.ui.showSelection();
  }

}

const root = document.querySelector<HTMLElement>("#app");
if (!root) throw new Error("Application root not found");
const app = new AerocartApp(root);
void app.start().catch((error) => {
  console.error(error);
  root.innerHTML = `<div style="padding:32px;font:14px monospace;color:#ff8d87;background:#071014;min-height:100vh">AEROCART не смог запустить 3D-сцену.<br><br>${String(error)}</div>`;
});
window.addEventListener("beforeunload", () => app.destroy(), { once: true });
