import "cesium/Build/Cesium/Widgets/widgets.css";
import {
  BillboardGraphics,
  Cartesian3,
  Color,
  Ellipsoid,
  EllipsoidTerrainProvider,
  Entity,
  GeocodeType,
  HeightReference,
  Ion,
  IonGeocoderService,
  IonGeocodeProviderType,
  Math as CesiumMath,
  Rectangle,
  ScreenSpaceEventHandler,
  ScreenSpaceEventType,
  TileMapServiceImageryProvider,
  Viewer,
  buildModuleUrl,
} from "cesium";
import type { AreaSelection } from "../types";

/** Lightweight globe used only for choosing a sector. Flight rendering lives in ThreeFlightWorld. */
export class CesiumWorld {
  readonly viewer: Viewer;
  private readonly clickHandler: ScreenSpaceEventHandler;
  private selectionEntity: Entity | null = null;

  constructor(private readonly container: HTMLElement, token: string) {
    if (token) Ion.defaultAccessToken = token;
    this.viewer = new Viewer(container, {
      animation: false,
      baseLayer: false,
      baseLayerPicker: false,
      fullscreenButton: false,
      geocoder: false,
      homeButton: false,
      infoBox: false,
      navigationHelpButton: false,
      sceneModePicker: false,
      selectionIndicator: false,
      timeline: false,
      terrainProvider: new EllipsoidTerrainProvider(),
      requestRenderMode: true,
      maximumRenderTimeChange: Number.POSITIVE_INFINITY,
      scene3DOnly: true,
      targetFrameRate: 30,
      msaaSamples: 4,
    });
    this.viewer.resolutionScale = Math.min(1, window.devicePixelRatio > 1 ? 0.9 : 1);
    this.viewer.scene.highDynamicRange = true;
    this.viewer.scene.postProcessStages.fxaa.enabled = false;
    this.viewer.cesiumWidget.creditContainer.setAttribute("aria-label", "Источники глобуса");
    this.clickHandler = new ScreenSpaceEventHandler(this.viewer.scene.canvas);
  }

  async initializeDemoMap(): Promise<void> {
    const provider = await TileMapServiceImageryProvider.fromUrl(buildModuleUrl("Assets/Textures/NaturalEarthII"));
    this.viewer.imageryLayers.removeAll();
    this.viewer.imageryLayers.addImageryProvider(provider);
    this.viewer.scene.requestRender();
  }

  setActive(active: boolean): void {
    this.container.style.visibility = active ? "visible" : "hidden";
    this.container.style.pointerEvents = active ? "auto" : "none";
    this.viewer.useDefaultRenderLoop = active;
    if (active) this.viewer.scene.requestRender();
  }

  flyToSelection(selection: AreaSelection, duration = 1.8): void {
    this.viewer.camera.flyTo({
      destination: Cartesian3.fromDegrees(selection.centerLon, selection.centerLat, selection.sizeKm * 1_450),
      orientation: { heading: 0, pitch: CesiumMath.toRadians(-66), roll: 0 },
      duration,
    });
  }

  setSelection(selection: AreaSelection): void {
    if (this.selectionEntity) this.viewer.entities.remove(this.selectionEntity);
    const bounds = areaBounds(selection);
    this.selectionEntity = this.viewer.entities.add({
      id: "selected-area",
      rectangle: {
        coordinates: Rectangle.fromDegrees(bounds.west, bounds.south, bounds.east, bounds.north),
        material: Color.fromCssColorString("#00f0d4").withAlpha(0.08),
        outline: true,
        outlineColor: Color.fromCssColorString("#63ffe8").withAlpha(0.95),
        outlineWidth: 3,
        height: 40,
      },
      position: Cartesian3.fromDegrees(selection.centerLon, selection.centerLat, 100),
      billboard: new BillboardGraphics({
        image: createSelectionMarker(),
        width: 42,
        height: 42,
        heightReference: HeightReference.NONE,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      }),
    });
    this.viewer.scene.requestRender();
  }

  enableAreaPicking(onPick: (latitude: number, longitude: number) => void): void {
    this.clickHandler.setInputAction((event: ScreenSpaceEventHandler.PositionedEvent) => {
      const ray = this.viewer.camera.getPickRay(event.position);
      const cartesian = ray ? this.viewer.scene.globe.pick(ray, this.viewer.scene) : undefined;
      if (!cartesian) return;
      const cartographic = Ellipsoid.WGS84.cartesianToCartographic(cartesian);
      onPick(CesiumMath.toDegrees(cartographic.latitude), CesiumMath.toDegrees(cartographic.longitude));
    }, ScreenSpaceEventType.LEFT_CLICK);
  }

  disableAreaPicking(): void {
    this.clickHandler.removeInputAction(ScreenSpaceEventType.LEFT_CLICK);
  }

  async geocode(query: string, token: string): Promise<{ latitude: number; longitude: number; label: string } | null> {
    const coordinates = parseCoordinates(query);
    if (coordinates) return { ...coordinates, label: `${coordinates.latitude.toFixed(4)}, ${coordinates.longitude.toFixed(4)}` };
    if (/^(сочи|sochi|большой сочи)$/i.test(query.trim())) {
      const selection = defaultSelection();
      return {
        latitude: selection.centerLat,
        longitude: selection.centerLon,
        label: selection.label,
      };
    }
    if (!token) return null;
    const service = new IonGeocoderService({
      scene: this.viewer.scene,
      accessToken: token,
      geocodeProviderType: IonGeocodeProviderType.GOOGLE,
    });
    const [result] = await service.geocode(query, GeocodeType.SEARCH);
    if (!result) return null;
    const destination = result.destination;
    const cartographic = destination instanceof Rectangle
      ? Rectangle.center(destination)
      : Ellipsoid.WGS84.cartesianToCartographic(destination);
    return {
      latitude: CesiumMath.toDegrees(cartographic.latitude),
      longitude: CesiumMath.toDegrees(cartographic.longitude),
      label: result.displayName,
    };
  }

  destroy(): void {
    this.clickHandler.destroy();
    this.viewer.destroy();
  }
}

export function defaultSelection(): AreaSelection {
  return {
    centerLat: 43.5855,
    centerLon: 39.7231,
    sizeKm: 60,
    label: "Центральный Сочи · побережье и горы",
  };
}

function areaBounds(selection: AreaSelection): { west: number; south: number; east: number; north: number } {
  const halfMeters = selection.sizeKm * 500;
  const latDelta = halfMeters / 110_540;
  const lonDelta = halfMeters / (111_320 * Math.max(0.15, Math.cos(CesiumMath.toRadians(selection.centerLat))));
  return {
    west: selection.centerLon - lonDelta,
    south: selection.centerLat - latDelta,
    east: selection.centerLon + lonDelta,
    north: selection.centerLat + latDelta,
  };
}

function parseCoordinates(query: string): { latitude: number; longitude: number } | null {
  const matches = query.trim().match(/^(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)$/);
  if (!matches) return null;
  const latitude = Number(matches[1]);
  const longitude = Number(matches[2]);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return { latitude, longitude };
}

function createSelectionMarker(): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><circle cx="32" cy="32" r="18" fill="none" stroke="#70ffec" stroke-width="2"/><circle cx="32" cy="32" r="4" fill="#70ffec"/><path d="M32 2v13M32 49v13M2 32h13M49 32h13" stroke="#70ffec" stroke-width="2"/></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
