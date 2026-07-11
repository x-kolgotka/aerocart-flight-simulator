import "./styles.css";
import { CESIUM_TOKEN, FIXED_TIME_STEP, MAX_FRAME_DELTA, STORAGE_KEY } from "./config/constants";
import { KeyboardInput } from "./input/KeyboardInput";
import { CesiumWorld, defaultSelection } from "./render/CesiumWorld";
import { ThreeFlightWorld } from "./render/ThreeFlightWorld";
import { createInitialFlightState, isOutOfBoundsFailure, stepFlight } from "./simulation/flight";
import { basisFromEuler, clamp, length, radiansToDegrees, transformLocalPoint } from "./simulation/math";
import { createMissionState, failMission, releaseCargo, resolveImpact, stepCargo } from "./simulation/mission";
import { MapCompilerClient } from "./services/MapCompilerClient";
import type {
  AppPhase,
  AreaSelection,
  CameraMode,
  FlightState,
  MissionState,
  PreparedArea,
  Telemetry,
} from "./types";
import { AppUI } from "./ui/AppUI";

class AerocartApp {
  private readonly ui: AppUI;
  private readonly globe: CesiumWorld;
  private readonly flightWorld: ThreeFlightWorld;
  private readonly compiler = new MapCompilerClient();
  private readonly input = new KeyboardInput();
  private phase: AppPhase = "select";
  private selection: AreaSelection = loadSelection();
  private preparedArea: PreparedArea | null = null;
  private flight: FlightState | null = null;
  private mission: MissionState | null = null;
  private cameraMode: CameraMode = "chase";
  private lastFrameTime = performance.now();
  private accumulator = 0;
  private smoothedFps = 60;
  private hudAccumulator = 0;
  private running = true;

  constructor(root: HTMLElement) {
    this.ui = new AppUI(root);
    const cesiumContainer = root.querySelector<HTMLElement>("#cesium-container");
    const threeContainer = root.querySelector<HTMLElement>("#three-container");
    if (!cesiumContainer || !threeContainer) throw new Error("Не найдены контейнеры трёхмерной сцены");
    this.globe = new CesiumWorld(cesiumContainer, CESIUM_TOKEN);
    this.flightWorld = new ThreeFlightWorld(threeContainer);
    this.ui.bind({
      onPrepare: () => void this.prepareArea(false),
      onSearch: (query) => void this.search(query),
      onRestart: () => this.restartMission(),
      onBackToMap: () => this.backToMap(),
      onResume: () => this.resumeFlight(),
      onUseFallback: () => void this.prepareArea(true),
    });
  }

  async start(): Promise<void> {
    await this.globe.initializeDemoMap();
    this.globe.setSelection(this.selection);
    this.globe.flyToSelection(this.selection, 0);
    this.enableSelectionPicking();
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
      if (actions.toggleCamera) {
        this.cameraMode = this.cameraMode === "chase" ? "fpv" : "chase";
        this.ui.setCameraMode(this.cameraMode);
      }
      if (actions.dropCargo && this.mission.cargoAvailable) this.dropCargo();
      this.accumulator += frameDelta;
      while (this.accumulator >= FIXED_TIME_STEP && this.phase === "flight") {
        this.fixedUpdate(actions.controls, FIXED_TIME_STEP);
        this.accumulator -= FIXED_TIME_STEP;
      }
      this.flightWorld.updateAircraft(this.flight, this.cameraMode, frameDelta);
      this.flightWorld.renderCargo(this.mission.cargo);
      this.hudAccumulator += frameDelta;
      if (this.hudAccumulator >= 0.1) {
        this.hudAccumulator %= 0.1;
        this.ui.updateHud(this.telemetry(), this.mission);
      }
    }
    this.flightWorld.render();
    requestAnimationFrame(this.frame);
  };

  private fixedUpdate(controls: Parameters<typeof stepFlight>[1], dt: number): void {
    if (!this.flight || !this.mission || !this.preparedArea) return;
    stepFlight(this.flight, controls, dt);
    this.mission.elapsed = this.flight.elapsed;
    const collision = this.flightWorld.updateCollisionSampler(this.flight);

    if (this.mission.cargo?.active) {
      stepCargo(this.mission.cargo, dt);
      if (this.flightWorld.cargoHasImpacted(this.mission.cargo)) {
        resolveImpact(this.mission, this.mission.cargo, this.preparedArea.target);
        this.finishMission();
        return;
      }
    }
    if (collision.collided) {
      this.flight.crashed = true;
      failMission(this.mission, "СТОЛКНОВЕНИЕ", "KITE-01 коснулся поверхности или здания. Увеличьте высоту и повторите заход.");
      this.finishMission();
      return;
    }
    if (isOutOfBoundsFailure(this.flight)) {
      failMission(this.mission, "СЕКТОР ПОКИНУТ", "Связь с БПЛА потеряна за пределами зоны 20 × 20 км.");
      this.finishMission();
    }
  }

  private dropCargo(): void {
    if (!this.flight || !this.mission) return;
    const basis = basisFromEuler(this.flight.yaw, this.flight.pitch, this.flight.roll);
    const releasePosition = transformLocalPoint(this.flight.position, basis, { x: -0.8, y: 0, z: -1.25 });
    this.mission.cargo = releaseCargo(this.flight, releasePosition);
    this.mission.cargoAvailable = false;
    this.ui.showToast("KITE-01 отделил контейнер. Удерживайте визуальный контакт с зоной.");
  }

  private telemetry(): Telemetry {
    if (!this.flight || !this.preparedArea) throw new Error("Telemetry requested outside a mission");
    const speed = length(this.flight.velocity);
    return {
      speedKmh: speed * 3.6,
      altitudeAgl: this.flightWorld.collisionSample.altitudeAgl,
      throttlePercent: this.flight.throttle * 100,
      heading: (radiansToDegrees(this.flight.yaw) + 360) % 360,
      targetDistance: this.flightWorld.distanceToTarget(this.flight.position, this.preparedArea.target),
      verticalSpeed: this.flight.velocity.z,
      fps: this.smoothedFps,
      streamingWarning: this.flightWorld.collisionSample.streamingWarning,
      heightSamplesPerSecond: this.flightWorld.collisionSample.heightSamplesPerSecond,
      collisionMode: this.flightWorld.collisionSample.mode,
      loadedChunks: this.flightWorld.loadedChunks,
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
      await this.flightWorld.load(manifest, (progress, detail) => this.ui.updatePreparation(progress, "THREE.JS СЦЕНА", detail));
      this.preparedArea = {
        selection: this.selection,
        mapMode: "generated",
        mapId: manifest.mapId,
        manifestUrl: `/generated/${manifest.mapId}/manifest.json`,
        target: manifest.target,
        targetSurfaceHeight: manifest.targetSurfaceHeight,
        spawn: manifest.spawn,
        preparedAt: Date.now(),
      };
      this.ui.setMapMode("generated", Boolean(CESIUM_TOKEN));
      this.globe.setActive(false);
      this.startMission();
    } catch (error) {
      console.error(error);
      this.phase = "preparing";
      this.ui.showPreparationError(error instanceof Error ? error.message : "Неизвестная ошибка компиляции карты");
    }
  }

  private startMission(): void {
    if (!this.preparedArea) return;
    this.flight = createInitialFlightState(this.preparedArea.spawn);
    this.mission = createMissionState();
    this.cameraMode = "chase";
    this.accumulator = 0;
    this.hudAccumulator = 0;
    this.flightWorld.resetMissionVisuals();
    this.flightWorld.startFlight();
    this.flightWorld.updateAircraft(this.flight, this.cameraMode, FIXED_TIME_STEP);
    this.phase = "flight";
    this.lastFrameTime = performance.now();
    this.ui.showFlight(this.cameraMode);
    this.ui.showToast("KITE-01 в секторе. Следуйте к бирюзовому маяку.");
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
    this.flightWorld.stopFlight();
    this.globe.setActive(true);
    this.globe.setSelection(this.selection);
    this.globe.flyToSelection(this.selection);
    this.enableSelectionPicking();
    this.ui.setMapMode("demo", Boolean(CESIUM_TOKEN));
    this.ui.showSelection();
  }

  private async search(query: string): Promise<void> {
    this.ui.setSearchBusy(true);
    try {
      const result = await this.globe.geocode(query, CESIUM_TOKEN);
      if (!result) {
        this.ui.showToast(CESIUM_TOKEN
          ? "Место не найдено. Попробуйте другой запрос или координаты."
          : "Без токена доступен поиск по координатам: широта, долгота.", "warning");
        return;
      }
      this.selectArea(result.latitude, result.longitude, result.label);
    } catch (error) {
      console.error(error);
      this.ui.showToast("Сервис поиска не ответил. Можно выбрать место кликом по глобусу.", "warning");
    } finally {
      this.ui.setSearchBusy(false);
    }
  }

  private enableSelectionPicking(): void {
    this.globe.enableAreaPicking((latitude, longitude) => this.selectArea(latitude, longitude, "Пользовательский сектор"));
  }

  private selectArea(latitude: number, longitude: number, label: string): void {
    this.selection = {
      centerLat: clamp(latitude, -85, 85),
      centerLon: ((longitude + 540) % 360) - 180,
      sizeKm: 20,
      label,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(this.selection));
    this.globe.setSelection(this.selection);
    this.globe.flyToSelection(this.selection);
    this.ui.setSelection(this.selection);
  }
}

function loadSelection(): AreaSelection {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultSelection();
    const parsed = JSON.parse(raw) as Partial<AreaSelection>;
    if (typeof parsed.centerLat !== "number" || typeof parsed.centerLon !== "number" || typeof parsed.label !== "string") {
      return defaultSelection();
    }
    return { centerLat: parsed.centerLat, centerLon: parsed.centerLon, label: parsed.label, sizeKm: 20 };
  } catch {
    return defaultSelection();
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
