import { DRONE_PROFILES } from "../config/drones";
import type { AreaSelection, CameraMode, DroneId, MapMode, MissionState, PlayerRole, Telemetry } from "../types";
import type { MatchSnapshot } from "../multiplayer/protocol";
import { formatTime } from "../simulation/mission";

export interface UICallbacks {
  onPrepare: () => void;
  onSelectDrone: (id: DroneId) => void;
  onRestart: () => void;
  onBackToMap: () => void;
  onResume: () => void;
  onUseFallback: () => void;
  onConnectLan: (name: string) => void;
  onSelectRole: (role: PlayerRole) => void;
  onReadyLan: () => void;
  onStartLan: () => void;
}

export class AppUI {
  private readonly selectionScreen: HTMLElement;
  private readonly preparationScreen: HTMLElement;
  private readonly hud: HTMLElement;
  private readonly pauseScreen: HTMLElement;
  private readonly resultsScreen: HTMLElement;
  private readonly toast: HTMLElement;
  private toastTimer = 0;

  constructor(private readonly root: HTMLElement) {
    this.root.innerHTML = template();
    this.selectionScreen = this.require("selection-screen");
    this.preparationScreen = this.require("preparation-screen");
    this.hud = this.require("flight-hud");
    this.pauseScreen = this.require("pause-screen");
    this.resultsScreen = this.require("results-screen");
    this.toast = this.require("toast");
  }

  bind(callbacks: UICallbacks): void {
    this.require("prepare-button").addEventListener("click", callbacks.onPrepare);
    this.require("restart-button").addEventListener("click", callbacks.onRestart);
    this.require("result-restart-button").addEventListener("click", callbacks.onRestart);
    this.require("back-button").addEventListener("click", callbacks.onBackToMap);
    this.require("pause-back-button").addEventListener("click", callbacks.onBackToMap);
    this.require("resume-button").addEventListener("click", callbacks.onResume);
    this.require("fallback-button").addEventListener("click", callbacks.onUseFallback);
    this.require("lan-connect-button").addEventListener("click", () => callbacks.onConnectLan(this.require<HTMLInputElement>("lan-name").value));
    this.require("lan-ready-button").addEventListener("click", callbacks.onReadyLan);
    this.require("lan-start-button").addEventListener("click", callbacks.onStartLan);
    this.root.querySelectorAll<HTMLButtonElement>("[data-role]").forEach((button) => {
      button.addEventListener("click", () => callbacks.onSelectRole(button.dataset.role as PlayerRole));
    });
    this.root.querySelectorAll<HTMLButtonElement>("[data-drone-id]").forEach((button) => {
      button.addEventListener("click", () => {
        const id = button.dataset.droneId as DroneId;
        this.setSelectedDrone(id);
        callbacks.onSelectDrone(id);
      });
    });
  }

  setSelection(selection: AreaSelection): void {
    this.require("selection-label").textContent = selection.label;
    this.require("latitude-value").textContent = formatCoordinate(selection.centerLat, "N", "S");
    this.require("longitude-value").textContent = formatCoordinate(selection.centerLon, "E", "W");
  }

  setSelectedDrone(id: DroneId): void {
    const profile = DRONE_PROFILES.find((entry) => entry.id === id) ?? DRONE_PROFILES[0];
    this.root.querySelectorAll<HTMLButtonElement>("[data-drone-id]").forEach((button) => {
      const selected = button.dataset.droneId === profile.id;
      button.classList.toggle("is-selected", selected);
      button.setAttribute("aria-pressed", String(selected));
    });
    this.require("selected-aircraft-name").textContent = profile.name;
    this.require("prepare-aircraft-name").textContent = profile.name;
    const credit = this.require<HTMLAnchorElement>("aircraft-attribution");
    credit.textContent = profile.assetCredit;
    credit.href = profile.assetCreditUrl;
  }

  setSelectedRole(role: PlayerRole): void {
    this.root.querySelectorAll<HTMLButtonElement>("[data-role]").forEach((button) => {
      const selected = button.dataset.role === role;
      button.classList.toggle("is-selected", selected);
      button.setAttribute("aria-pressed", String(selected));
    });
  }

  updateLanLobby(snapshot: MatchSnapshot, localPlayerId: string | null, host: boolean, connected: boolean): void {
    this.require("lan-status").textContent = connected ? "LAN ПОДКЛЮЧЕН" : "LAN НЕ ПОДКЛЮЧЕН";
    this.require<HTMLButtonElement>("lan-connect-button").disabled = connected;
    const drones = snapshot.players.filter((player) => player.role === "drone").length;
    const defenses = snapshot.players.filter((player) => player.role === "air-defense").length;
    this.require("lan-roster").textContent = `БПЛА ${drones}/10 · ПВО ${defenses}/5`;
    const local = snapshot.players.find((player) => player.id === localPlayerId);
    this.require<HTMLButtonElement>("lan-ready-button").textContent = local?.ready ? "НЕ ГОТОВ" : "ГОТОВ";
    this.require<HTMLButtonElement>("lan-start-button").disabled = !host || snapshot.phase !== "lobby";
    this.require<HTMLButtonElement>("lan-start-button").classList.toggle("is-hidden", !host);
  }

  setMapMode(mode: MapMode, tokenAvailable: boolean): void {
    const labels: Record<MapMode, [string, string]> = {
      generated: ["GEN WORLD", "Procedural terrain + OSM"],
      demo: ["GLOBE", tokenAvailable ? "Cesium · выбор сектора" : "Cesium · координаты"],
    };
    const [shortLabel, longLabel] = labels[mode];
    this.require("source-code").textContent = shortLabel;
    this.require("source-name").textContent = longLabel;
    this.require("hud-map-mode").textContent = shortLabel;
    this.require("source-status").dataset.mode = mode;
  }

  showSelection(): void {
    this.setVisible(this.selectionScreen, true);
    this.setVisible(this.preparationScreen, false);
    this.setVisible(this.hud, false);
    this.setVisible(this.pauseScreen, false);
    this.setVisible(this.resultsScreen, false);
    this.root.dataset.phase = "select";
  }

  showPreparation(): void {
    this.setVisible(this.selectionScreen, false);
    this.setVisible(this.preparationScreen, true);
    this.setVisible(this.hud, false);
    this.setVisible(this.pauseScreen, false);
    this.setVisible(this.resultsScreen, false);
    this.require("prepare-error").classList.add("is-hidden");
    this.require("prepare-progress").style.width = "2%";
    this.root.dataset.phase = "preparing";
  }

  updatePreparation(progress: number, label: string, detail: string): void {
    this.require("prepare-progress").style.width = `${Math.max(2, Math.round(progress * 100))}%`;
    this.require("prepare-percent").textContent = `${String(Math.round(progress * 100)).padStart(2, "0")}%`;
    this.require("prepare-label").textContent = label;
    this.require("prepare-detail").textContent = detail;
    const activeIndex = Math.min(3, Math.floor(progress * 4));
    this.root.querySelectorAll<HTMLElement>("[data-prepare-step]").forEach((step, index) => {
      step.dataset.state = index < activeIndex ? "done" : index === activeIndex ? "active" : "idle";
    });
  }

  showPreparationError(message: string): void {
    const error = this.require("prepare-error");
    error.classList.remove("is-hidden");
    this.require("prepare-error-message").textContent = message;
  }

  showFlight(cameraMode: CameraMode): void {
    this.setVisible(this.selectionScreen, false);
    this.setVisible(this.preparationScreen, false);
    this.setVisible(this.hud, true);
    this.setVisible(this.pauseScreen, false);
    this.setVisible(this.resultsScreen, false);
    this.setCameraMode(cameraMode);
    this.root.dataset.phase = "flight";
  }

  updateHud(telemetry: Telemetry, mission: MissionState): void {
    this.require("speed-value").textContent = String(Math.round(telemetry.speedKmh)).padStart(3, "0");
    this.require("altitude-value").textContent = String(Math.round(telemetry.altitudeAgl)).padStart(4, "0");
    this.require("throttle-value").textContent = `${Math.round(telemetry.throttlePercent)}%`;
    this.require("throttle-bar").style.width = `${telemetry.throttlePercent}%`;
    this.require("heading-value").textContent = String(Math.round(telemetry.heading)).padStart(3, "0");
    this.require("distance-value").textContent = formatDistance(telemetry.targetDistance);
    this.require("vertical-value").textContent = `${telemetry.verticalSpeed >= 0 ? "+" : ""}${telemetry.verticalSpeed.toFixed(1)}`;
    this.require("mission-time").textContent = formatTime(mission.elapsed);
    this.require("fps-value").textContent = `${Math.round(telemetry.fps)} FPS`;
    this.require("stream-warning").classList.toggle("is-visible", telemetry.streamingWarning);
    this.require("collision-mode").textContent = telemetry.collisionMode === "cruise" ? "CRUISE" : "PROXIMITY";
    this.require("sample-rate").textContent = `${telemetry.loadedChunks} CHUNKS`;
    this.require("integrity-value").textContent = `${Math.ceil(telemetry.integrity)}%`;
    this.require("integrity-bar").style.width = `${telemetry.integrity}%`;
    this.root.querySelectorAll<HTMLElement>("[data-target-pip]").forEach((pip, index) => {
      pip.dataset.state = index < mission.targetsDestroyed
        ? "destroyed"
        : index === mission.targetsDestroyed
          ? "active"
          : "pending";
    });
    const threat = this.require("threat-chip");
    threat.dataset.level = telemetry.threatLevel;
    this.root.dataset.threat = telemetry.threatLevel;
    threat.setAttribute("aria-label", telemetry.threatLevel === "missile"
      ? `Ракет в воздухе: ${telemetry.activeMissiles}`
      : telemetry.threatLevel === "tracking" ? "ПВО сопровождает цель" : "ПВО не сопровождает цель");
    this.require("threat-value").textContent = telemetry.activeMissiles > 0
      ? "•".repeat(Math.min(3, telemetry.activeMissiles))
      : "";
  }

  setCameraMode(mode: CameraMode): void {
    this.require("camera-mode").textContent = mode === "chase" ? "CHASE CAM" : "FPV OPTICS";
    this.root.dataset.camera = mode;
  }

  setCinematic(active: boolean): void {
    this.root.dataset.cinematic = String(active);
  }

  showPaused(): void {
    this.setVisible(this.pauseScreen, true);
    this.root.dataset.phase = "paused";
  }

  hidePaused(): void {
    this.setVisible(this.pauseScreen, false);
    this.root.dataset.phase = "flight";
  }

  showResults(mission: MissionState): void {
    this.setVisible(this.pauseScreen, false);
    this.setVisible(this.resultsScreen, true);
    this.require("result-kicker").textContent = mission.status === "success" ? "МИССИЯ ВЫПОЛНЕНА" : "МИССИЯ ПРЕРВАНА";
    this.require("result-title").textContent = mission.resultTitle;
    this.require("result-detail").textContent = mission.resultDetail;
    this.require("result-score").textContent = String(mission.score).padStart(4, "0");
    this.require("result-distance").textContent = String(mission.respawns);
    this.require("result-time").textContent = formatTime(mission.elapsed);
    this.resultsScreen.dataset.result = mission.status;
    this.root.dataset.phase = "results";
  }

  showToast(message: string, tone: "info" | "warning" = "info"): void {
    window.clearTimeout(this.toastTimer);
    this.toast.textContent = message;
    this.toast.dataset.tone = tone;
    this.toast.classList.add("is-visible");
    this.toastTimer = window.setTimeout(() => this.toast.classList.remove("is-visible"), 3400);
  }

  private setVisible(element: HTMLElement, visible: boolean): void {
    element.classList.toggle("is-hidden", !visible);
    element.setAttribute("aria-hidden", String(!visible));
  }

  private require<T extends HTMLElement = HTMLElement>(id: string): T {
    const element = this.root.querySelector<T>(`#${id}`);
    if (!element) throw new Error(`Missing UI element #${id}`);
    return element;
  }
}

function formatCoordinate(value: number, positive: string, negative: string): string {
  return `${Math.abs(value).toFixed(4)}° ${value >= 0 ? positive : negative}`;
}

function formatDistance(meters: number): string {
  return meters >= 1000 ? `${(meters / 1000).toFixed(1)} KM` : `${Math.round(meters)} M`;
}

function template(): string {
  return `
    <div id="cesium-container" aria-label="Трёхмерная карта мира"></div>
    <div id="three-container" aria-label="Процедурная сцена полёта"></div>
    <div class="atmosphere" aria-hidden="true"></div>
    <div class="grain" aria-hidden="true"></div>

    <header class="brand-bar">
      <div class="brand-mark" aria-hidden="true"><span></span><span></span><span></span></div>
      <div>
        <div class="brand-name">AEROCART</div>
        <div class="brand-sub">FIELD TEST // 01</div>
      </div>
    </header>

    <div id="source-status" class="source-status" data-mode="demo">
      <span class="status-pulse"></span>
      <div><strong id="source-code">DEMO</strong><small id="source-name">Локальная карта</small></div>
    </div>

    <main id="selection-screen" class="selection-screen" aria-hidden="false">
      <section class="mission-brief">
        <p class="eyebrow"><span>01</span> ВЫБОР БЕСПИЛОТНИКА</p>
        <h1>Выбери<br /><em>свой БПЛА.</em></h1>
        <p class="lede">Короткий боевой маршрут над городской застройкой Большого Сочи. Найди белые промышленные контейнеры и прорвись через зону ПВО.</p>

        <div class="drone-grid" role="group" aria-label="Выбор беспилотника">
          ${droneCards()}
        </div>
        <div class="hangar-controls" aria-label="Управление беспилотником">
          <span><kbd>W · S</kbd> пикирование · набор</span>
          <span><kbd>A · D</kbd> поворот</span>
          <span><kbd>МЫШЬ</kbd> точное управление</span>
          <span><kbd>SHIFT · CTRL</kbd> тяга</span>
        </div>

        <div class="sector-readout">
          <div class="sector-heading">
            <span>СЦЕНАРИЙ</span>
            <strong>8 × 8 KM</strong>
          </div>
          <div id="selection-label" class="sector-name">Центральный Сочи · побережье и горы</div>
          <div class="coordinate-grid">
            <div><span>LAT</span><strong id="latitude-value">43.5855° N</strong></div>
            <div><span>LON</span><strong id="longitude-value">39.7231° E</strong></div>
            <div><span>РОЛЬ</span><strong>БПЛА</strong></div>
          </div>
        </div>

        <button id="prepare-button" class="primary-action" type="button">
          <span><small id="selected-aircraft-name">KITE-01</small>ЗАПУСТИТЬ МИССИЮ</span>
          <b aria-hidden="true">→</b>
        </button>
        <section class="lan-panel" aria-label="Локальная многопользовательская игра">
          <div><strong id="lan-status">LAN НЕ ПОДКЛЮЧЕН</strong><small id="lan-roster">БПЛА 0/10 · ПВО 0/5</small></div>
          <input id="lan-name" maxlength="20" value="Пилот" aria-label="Позывной" />
          <div class="lan-role-row"><button type="button" data-role="drone" class="is-selected">БПЛА</button><button type="button" data-role="air-defense">ПВО</button></div>
          <button id="lan-connect-button" class="text-action" type="button">ПОДКЛЮЧИТЬСЯ К LAN</button>
          <button id="lan-ready-button" class="text-action" type="button">ГОТОВ</button>
          <button id="lan-start-button" class="text-action is-hidden" type="button">ХОСТ: ЗАПУСТИТЬ РАУНД</button>
        </section>
      </section>

      <aside class="scenario-hint">
        <span class="hint-line"></span>
        <div><strong>БЕЛЫЕ КАНИСТРЫ</strong><small>единственная наземная цель</small></div>
        <div><strong>ПВО · ИИ</strong><small>ракеты и трассирующие пули</small></div>
      </aside>
    </main>

    <section id="preparation-screen" class="preparation-screen is-hidden" aria-hidden="true">
      <div class="prepare-orbit" aria-hidden="true"><span></span><span></span><i></i></div>
      <div class="prepare-panel">
        <p class="eyebrow"><span>02</span> ПРЕДПОЛЁТНАЯ ПОДГОТОВКА</p>
        <div class="prepare-header"><h2 id="prepare-label">КООРДИНАТНАЯ СЕТКА</h2><strong id="prepare-percent">00%</strong></div>
        <p id="prepare-detail">Фиксируем локальные метры внутри сектора</p>
        <div class="progress-track"><div id="prepare-progress"></div></div>
        <div class="prepare-steps">
          <div data-prepare-step data-state="active"><i>01</i><span>ГЕОСЕТКА</span></div>
          <div data-prepare-step data-state="idle"><i>02</i><span>РЕЛЬЕФ</span></div>
          <div data-prepare-step data-state="idle"><i>03</i><span>OSM-СЦЕНА</span></div>
          <div data-prepare-step data-state="idle"><i>04</i><span id="prepare-aircraft-name">KITE-01</span></div>
        </div>
        <div id="prepare-error" class="prepare-error is-hidden">
          <strong>КАНАЛ ДАННЫХ НЕДОСТУПЕН</strong>
          <p id="prepare-error-message"></p>
          <button id="fallback-button" type="button">СОБРАТЬ АВТОНОМНЫЙ РЕЛЬЕФ</button>
        </div>
      </div>
    </section>

    <section id="flight-hud" class="flight-hud is-hidden" aria-hidden="true">
      <div class="mission-instruments">
        <div class="target-progress" aria-label="Прогресс уничтожения целей">
          <i data-target-pip data-state="active"></i>
          <i data-target-pip data-state="pending"></i>
          <i data-target-pip data-state="pending"></i>
          <i data-target-pip data-state="pending"></i>
          <i data-target-pip data-state="pending"></i>
        </div>
        <time id="mission-time">00:00</time>
      </div>
      <div id="threat-chip" class="threat-chip" data-level="clear" aria-label="Состояние ПВО">
        <i></i><b></b><span id="threat-value"></span>
      </div>
      <div class="telemetry-left">
        <div class="metric metric-primary"><span>ВОЗДУШНАЯ СКОРОСТЬ</span><div><strong id="speed-value">000</strong><em>KM/H</em></div></div>
        <div class="metric metric-primary"><span>ВЫСОТА AGL</span><div><strong id="altitude-value">0000</strong><em>M</em></div></div>
        <div class="metric-inline"><span>V/S</span><strong id="vertical-value">+0.0</strong><em>M/S</em></div>
        <div class="throttle"><div><span>THR</span><strong id="throttle-value">64%</strong></div><i><b id="throttle-bar"></b></i></div>
        <div class="integrity"><div><span>ЦЕЛОСТНОСТЬ</span><strong id="integrity-value">100%</strong></div><i><b id="integrity-bar"></b></i></div>
      </div>
      <div class="nav-right">
        <div class="nav-heading"><span>HDG</span><strong id="heading-value">000</strong><em>°</em></div>
        <div class="nav-target"><span aria-hidden="true">◇</span><strong id="distance-value">6.0 KM</strong></div>
        <div class="system-row" aria-hidden="true"><span id="hud-map-mode">GEN WORLD</span><span id="fps-value">60 FPS</span><span id="collision-mode">CRUISE</span><span id="sample-rate">0 CHUNKS</span></div>
      </div>
      <div class="flight-reticle" aria-hidden="true"><span></span><i></i><b></b></div>
      <div class="camera-chip diagnostic-only"><span id="camera-mode">CHASE CAM</span><small>CAM 01</small></div>
      <div id="stream-warning" class="stream-warning" aria-label="Загрузка окружения"><i></i></div>
      <div class="map-attribution">© OpenStreetMap contributors · Overture Maps Foundation · Copernicus DEM · ESA WorldCover · <a id="aircraft-attribution" href="${DRONE_PROFILES[0].assetCreditUrl}" target="_blank" rel="noreferrer">${DRONE_PROFILES[0].assetCredit}</a></div>
    </section>

    <section id="pause-screen" class="modal-layer is-hidden" aria-hidden="true">
      <div class="modal-card pause-card">
        <p class="eyebrow"><span>PAUSE</span> ПОЛЁТ ПРИОСТАНОВЛЕН</p>
        <h2>Борт удерживает<br />текущее состояние.</h2>
        <button id="resume-button" class="primary-action compact" type="button"><span>ПРОДОЛЖИТЬ ПОЛЁТ</span><b>→</b></button>
        <button id="restart-button" class="text-action" type="button">НАЧАТЬ МИССИЮ ЗАНОВО</button>
        <button id="pause-back-button" class="text-action muted" type="button">ВЕРНУТЬСЯ К КАРТЕ</button>
      </div>
    </section>

    <section id="results-screen" class="modal-layer is-hidden" aria-hidden="true" data-result="success">
      <div class="modal-card result-card">
        <p id="result-kicker" class="eyebrow"><span>03</span> МИССИЯ ВЫПОЛНЕНА</p>
        <h2 id="result-title">ТОЧНАЯ ДОСТАВКА</h2>
        <p id="result-detail">Белые канистры обнаружены · время 01:18</p>
        <div class="result-score"><span>MISSION SCORE</span><strong id="result-score">0874</strong></div>
        <div class="result-stats"><div><span>ПОТЕРЯНО БПЛА</span><strong id="result-distance">5</strong></div><div><span>ВРЕМЯ</span><strong id="result-time">01:18</strong></div></div>
        <button id="result-restart-button" class="primary-action compact" type="button"><span>ПОВТОРИТЬ МИССИЮ</span><b>↻</b></button>
        <button id="back-button" class="text-action" type="button">ВЫБРАТЬ ДРУГОЙ БПЛА</button>
      </div>
    </section>

    <div id="toast" class="toast" role="status" aria-live="polite"></div>
  `;
}

function droneCards(): string {
  return DRONE_PROFILES.map((profile, index) => `
    <button
      class="drone-card${index === 0 ? " is-selected" : ""}"
      type="button"
      data-drone-id="${profile.id}"
      data-silhouette="${profile.silhouette}"
      aria-pressed="${index === 0}"
      style="--drone-accent:#${profile.accentColor.toString(16).padStart(6, "0")}"
    >
      <span class="drone-index">0${index + 1}</span>
      <span class="drone-silhouette" aria-hidden="true"><i></i><b></b></span>
      <strong>${profile.name}</strong>
      <em>${profile.callsign} · ${profile.role}</em>
      <small>${profile.description}</small>
      <span class="drone-stats"><i>${Math.round(profile.cruiseSpeed * 3.6)} KM/H</i><i>${profile.maxIntegrity} HP</i><i>${profile.agilityLabel}</i></span>
    </button>
  `).join("");
}
