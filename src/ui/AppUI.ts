import type { AreaSelection, CameraMode, MapMode, MissionState, Telemetry } from "../types";
import { formatTime } from "../simulation/mission";

export interface UICallbacks {
  onPrepare: () => void;
  onSearch: (query: string) => void;
  onRestart: () => void;
  onBackToMap: () => void;
  onResume: () => void;
  onUseFallback: () => void;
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
    this.require<HTMLFormElement>("search-form").addEventListener("submit", (event) => {
      event.preventDefault();
      const query = this.require<HTMLInputElement>("search-input").value.trim();
      if (query) callbacks.onSearch(query);
    });
  }

  setSelection(selection: AreaSelection): void {
    this.require("selection-label").textContent = selection.label;
    this.require("latitude-value").textContent = formatCoordinate(selection.centerLat, "N", "S");
    this.require("longitude-value").textContent = formatCoordinate(selection.centerLon, "E", "W");
    this.require<HTMLInputElement>("search-input").placeholder = `${selection.centerLat.toFixed(4)}, ${selection.centerLon.toFixed(4)}`;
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
    this.require("cargo-state").textContent = mission.cargoAvailable
      ? "ГОТОВ К СБРОСУ"
      : mission.cargo?.active
        ? "ГРУЗ В ВОЗДУХЕ"
        : "КОНТЕЙНЕР СБРОШЕН";
    this.require("drop-prompt").classList.toggle("is-ready", mission.cargoAvailable);
    this.require("stream-warning").classList.toggle("is-visible", telemetry.streamingWarning);
    this.require("collision-mode").textContent = telemetry.collisionMode === "cruise" ? "CRUISE" : "PROXIMITY";
    this.require("sample-rate").textContent = `${telemetry.loadedChunks} CHUNKS`;
  }

  setCameraMode(mode: CameraMode): void {
    this.require("camera-mode").textContent = mode === "chase" ? "CHASE CAM" : "FPV OPTICS";
    this.root.dataset.camera = mode;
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
    this.require("result-distance").textContent = mission.impactDistance === null ? "—" : `${Math.round(mission.impactDistance)} м`;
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

  setSearchBusy(busy: boolean): void {
    this.require<HTMLButtonElement>("search-button").disabled = busy;
    this.require("search-button-label").textContent = busy ? "ПОИСК…" : "НАЙТИ";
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
        <p class="eyebrow"><span>01</span> ВЫБОР ЛЁТНОЙ ЗОНЫ</p>
        <h1>Выбери<br /><em>своё небо.</em></h1>
        <p class="lede">Любая точка мира становится короткой авиационной миссией. Укажи сектор — бортовая система подготовит рельеф и маршрут.</p>

        <form id="search-form" class="location-search">
          <label for="search-input">МЕСТО ИЛИ КООРДИНАТЫ</label>
          <div class="search-row">
            <input id="search-input" type="search" autocomplete="off" spellcheck="false" placeholder="43.5855, 39.7231" />
            <button id="search-button" type="submit"><span id="search-button-label">НАЙТИ</span><i aria-hidden="true">↗</i></button>
          </div>
          <small>Можно также кликнуть по карте</small>
        </form>

        <div class="sector-readout">
          <div class="sector-heading">
            <span>ВЫБРАННЫЙ СЕКТОР</span>
            <strong>20 × 20 KM</strong>
          </div>
          <div id="selection-label" class="sector-name">Сочи · тестовый сектор</div>
          <div class="coordinate-grid">
            <div><span>LAT</span><strong id="latitude-value">43.5855° N</strong></div>
            <div><span>LON</span><strong id="longitude-value">39.7231° E</strong></div>
            <div><span>MISSION</span><strong>AIR DROP</strong></div>
          </div>
        </div>

        <button id="prepare-button" class="primary-action" type="button">
          <span><small>ПОДГОТОВИТЬ</small>СЕКТОР ПОЛЁТА</span>
          <b aria-hidden="true">→</b>
        </button>
      </section>

      <aside class="map-hint">
        <span class="hint-line"></span>
        <div><strong>КЛИК</strong><small>новый центр сектора</small></div>
        <div><strong>DRAG / SCROLL</strong><small>обзор земного шара</small></div>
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
          <div data-prepare-step data-state="idle"><i>04</i><span>KITE-01</span></div>
        </div>
        <div id="prepare-error" class="prepare-error is-hidden">
          <strong>КАНАЛ ДАННЫХ НЕДОСТУПЕН</strong>
          <p id="prepare-error-message"></p>
          <button id="fallback-button" type="button">СОБРАТЬ АВТОНОМНЫЙ РЕЛЬЕФ</button>
        </div>
      </div>
    </section>

    <section id="flight-hud" class="flight-hud is-hidden" aria-hidden="true">
      <div class="objective-chip"><i></i><span>ЗАДАЧА</span><strong>ДОСТАВИТЬ КОНТЕЙНЕР В ЗОНУ</strong><time id="mission-time">00:00</time></div>
      <div class="telemetry-left">
        <div class="metric metric-primary"><span>ВОЗДУШНАЯ СКОРОСТЬ</span><div><strong id="speed-value">000</strong><em>KM/H</em></div></div>
        <div class="metric metric-primary"><span>ВЫСОТА AGL</span><div><strong id="altitude-value">0000</strong><em>M</em></div></div>
        <div class="metric-inline"><span>V/S</span><strong id="vertical-value">+0.0</strong><em>M/S</em></div>
        <div class="throttle"><div><span>THR</span><strong id="throttle-value">64%</strong></div><i><b id="throttle-bar"></b></i></div>
      </div>
      <div class="nav-right">
        <div class="nav-heading"><span>HDG</span><strong id="heading-value">000</strong><em>°</em></div>
        <div class="nav-target"><span>TARGET RANGE</span><strong id="distance-value">6.0 KM</strong></div>
        <div class="cargo-readout"><span>CARGO 01</span><strong id="cargo-state">ГОТОВ К СБРОСУ</strong></div>
        <div class="system-row"><span id="hud-map-mode">GEN WORLD</span><span id="fps-value">60 FPS</span><span id="collision-mode">CRUISE</span><span id="sample-rate">0 CHUNKS</span></div>
      </div>
      <div class="flight-reticle" aria-hidden="true"><span></span><i></i><b></b></div>
      <div id="drop-prompt" class="drop-prompt is-ready"><kbd>SPACE</kbd><span>СБРОСИТЬ ГРУЗ</span></div>
      <div class="control-strip">
        <span><kbd>W S</kbd> ТАНГАЖ</span><span><kbd>A D</kbd> КРЕН</span><span><kbd>Q E</kbd> РЫСКАНИЕ</span><span><kbd>⇧ CTRL</kbd> ТЯГА</span><span><kbd>C</kbd> КАМЕРА</span>
      </div>
      <div class="camera-chip"><span id="camera-mode">CHASE CAM</span><small>CAM 01</small></div>
      <div id="stream-warning" class="stream-warning">△ ДЕКОР СЕКТОРА ДОГРУЖАЕТСЯ</div>
      <div class="map-attribution">© OpenStreetMap contributors · Copernicus DEM · ESA WorldCover</div>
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
        <p id="result-detail">Отклонение 42 м · время 01:18</p>
        <div class="result-score"><span>MISSION SCORE</span><strong id="result-score">0874</strong></div>
        <div class="result-stats"><div><span>ОТКЛОНЕНИЕ</span><strong id="result-distance">42 м</strong></div><div><span>ВРЕМЯ</span><strong id="result-time">01:18</strong></div></div>
        <button id="result-restart-button" class="primary-action compact" type="button"><span>ПОВТОРИТЬ МИССИЮ</span><b>↻</b></button>
        <button id="back-button" class="text-action" type="button">ВЫБРАТЬ ДРУГОЙ СЕКТОР</button>
      </div>
    </section>

    <div id="toast" class="toast" role="status" aria-live="polite"></div>
  `;
}
