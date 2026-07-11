from __future__ import annotations

import hashlib
import json
import math
import os
import re
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Callable

import httpx
import numpy as np
import rasterio
from pyproj import CRS, Transformer
from rasterio.enums import Resampling
from rasterio.transform import from_bounds
from rasterio.warp import reproject
from shapely.geometry import MultiPolygon, Polygon, box

from .models import BuildAreaRequest

Progress = Callable[[str, float, str], None]
GRID_SIZE = 641
LANDCOVER_SIZE = 2001
AREA_METERS = 20_000.0
MAX_BUILDINGS = 100_000


def map_cache_key(request: BuildAreaRequest) -> str:
    payload = f"{request.centerLat:.5f}:{request.centerLon:.5f}:{request.sizeKm}:{request.generatorVersion}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:20]


def compile_area(request: BuildAreaRequest, output_root: Path, progress: Progress) -> dict:
    map_id = map_cache_key(request)
    output = output_root / map_id
    manifest_path = output / "manifest.json"
    if manifest_path.exists():
        return json.loads(manifest_path.read_text("utf-8"))
    output.mkdir(parents=True, exist_ok=True)
    bounds = geographic_bounds(request.centerLat, request.centerLon, request.sizeKm)
    offline = os.environ.get("AEROCART_OFFLINE") == "1"

    progress("fetching", 0.10, "Запрашиваем Copernicus GLO-30")
    dem_status = "live"
    dem_name = "Copernicus DEM GLO-30"
    try:
        if offline:
            raise RuntimeError("offline mode")
        dem = fetch_dem(bounds, 30)
    except Exception as glo30_error:
        progress("fetching", 0.19, "GLO-30 недоступен — проверяем GLO-90")
        try:
            if offline:
                raise RuntimeError("offline mode")
            dem = fetch_dem(bounds, 90)
            dem_name = "Copernicus DEM GLO-90"
        except Exception as glo90_error:
            if not request.allowSynthetic:
                raise RuntimeError(
                    "Copernicus DEM недоступен. Повторите запрос или запустите автономный рельеф."
                ) from glo90_error
            dem = procedural_dem(request.centerLat, request.centerLon, GRID_SIZE)
            dem_status = "fallback"
            dem_name = "AEROCART autonomous relief"
            _ = glo30_error

    progress("terrain", 0.34, "Нормализуем высоты и бесшовные чанки")
    valid = dem[np.isfinite(dem)]
    if valid.size == 0:
        raise RuntimeError("Источник высот вернул пустой участок")
    origin_elevation = float(np.percentile(valid, 2))
    dem = np.nan_to_num(dem, nan=float(np.median(valid))).astype("<f4") - origin_elevation
    dem.tofile(output / "heightmap.bin")

    progress("fetching", 0.46, "Определяем реальные биомы ESA WorldCover")
    worldcover_status = "live"
    try:
        if offline:
            raise RuntimeError("offline mode")
        landcover = fetch_worldcover(bounds)
    except Exception:
        landcover = heuristic_landcover(dem)
        worldcover_status = "fallback"
    landcover.astype("u1").tofile(output / "landcover.bin")

    progress("features", 0.58, "Собираем дороги, воду и здания OpenStreetMap")
    osm_status = "live"
    try:
        if offline:
            raise RuntimeError("offline mode")
        features = fetch_osm_features(bounds, request.centerLat, request.centerLon)
    except Exception:
        features = {"roads": [], "buildings": [], "water": []}
        osm_status = "fallback"
    (output / "features.json").write_text(json.dumps(features, separators=(",", ":")), "utf-8")

    progress("terrain", 0.72, "Выбираем ровную зону доставки")
    target = choose_target(dem)
    spawn_surface = sample_grid(dem, 0, -6000)
    spawn = {"x": 0.0, "y": -6000.0, "z": max(target["z"], spawn_surface) + 850.0}

    progress("packaging", 0.84, "Формируем потоковый манифест 1 × 1 км")
    chunks = []
    for row in range(20):
        for column in range(20):
            chunks.append(
                {
                    "id": f"c_{column:02d}_{row:02d}",
                    "x": -10_000 + column * 1000,
                    "y": -10_000 + row * 1000,
                    "size": 1000,
                    "lodResolutions": [65, 33, 17],
                }
            )
    manifest = {
        "schemaVersion": 1,
        "generatorVersion": request.generatorVersion,
        "mapId": map_id,
        "selection": {
            "centerLat": request.centerLat,
            "centerLon": request.centerLon,
            "sizeKm": 20,
            "label": f"{request.centerLat:.4f}, {request.centerLon:.4f}",
        },
        "coordinateFrame": "ENU",
        "originElevation": round(origin_elevation, 3),
        "bounds": {"minX": -10_000, "minY": -10_000, "maxX": 10_000, "maxY": 10_000},
        "spawn": spawn,
        "target": target,
        "targetSurfaceHeight": target["z"] - 2,
        "heightmap": {
            "url": f"/generated/{map_id}/heightmap.bin",
            "width": GRID_SIZE,
            "height": GRID_SIZE,
            "cellSize": AREA_METERS / (GRID_SIZE - 1),
        },
        "landcover": {
            "url": f"/generated/{map_id}/landcover.bin",
            "width": int(landcover.shape[1]),
            "height": int(landcover.shape[0]),
        },
        "featuresUrl": f"/generated/{map_id}/features.json",
        "chunks": chunks,
        "sources": [
            {
                "name": dem_name,
                "attribution": "produced using Copernicus WorldDEM provided under COPERNICUS by the European Union and ESA",
                "status": dem_status,
            },
            {
                "name": "ESA WorldCover 2021",
                "attribution": "© ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data",
                "status": worldcover_status,
            },
            {
                "name": "OpenStreetMap",
                "attribution": "© OpenStreetMap contributors · ODbL",
                "status": osm_status,
            },
        ],
    }
    temporary = output / "manifest.tmp"
    temporary.write_text(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")), "utf-8")
    temporary.replace(manifest_path)
    progress("packaging", 0.92, "Кэш карты записан на диск")
    return manifest


def geographic_bounds(latitude: float, longitude: float, size_km: int) -> tuple[float, float, float, float]:
    half_meters = size_km * 500
    lat_delta = half_meters / 110_540
    lon_delta = half_meters / (111_320 * max(0.15, math.cos(math.radians(latitude))))
    return longitude - lon_delta, latitude - lat_delta, longitude + lon_delta, latitude + lat_delta


def fetch_dem(bounds: tuple[float, float, float, float], resolution: int) -> np.ndarray:
    urls = copernicus_urls(bounds, resolution)
    return fetch_raster(urls, bounds, GRID_SIZE, GRID_SIZE, Resampling.bilinear)


def copernicus_urls(bounds: tuple[float, float, float, float], resolution: int) -> list[str]:
    west, south, east, north = bounds
    bucket = "copernicus-dem-30m" if resolution == 30 else "copernicus-dem-90m"
    arc_code = "10" if resolution == 30 else "30"
    urls = []
    for latitude in range(math.floor(south), math.ceil(north)):
        for longitude in range(math.floor(west), math.ceil(east)):
            lat_code = f"N{latitude:02d}" if latitude >= 0 else f"S{abs(latitude):02d}"
            lon_code = f"E{longitude:03d}" if longitude >= 0 else f"W{abs(longitude):03d}"
            name = f"Copernicus_DSM_COG_{arc_code}_{lat_code}_00_{lon_code}_00_DEM"
            urls.append(f"https://{bucket}.s3.eu-central-1.amazonaws.com/{name}/{name}.tif")
    return urls


def fetch_worldcover(bounds: tuple[float, float, float, float]) -> np.ndarray:
    west, south, east, north = bounds
    urls = []
    for latitude in range(math.floor(south / 3) * 3, math.ceil(north / 3) * 3, 3):
        for longitude in range(math.floor(west / 3) * 3, math.ceil(east / 3) * 3, 3):
            lat_code = f"N{latitude:02d}" if latitude >= 0 else f"S{abs(latitude):02d}"
            lon_code = f"E{longitude:03d}" if longitude >= 0 else f"W{abs(longitude):03d}"
            filename = f"ESA_WorldCover_10m_2021_v200_{lat_code}{lon_code}_Map.tif"
            urls.append(f"https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/{filename}")
    raster = fetch_raster(urls, bounds, LANDCOVER_SIZE, LANDCOVER_SIZE, Resampling.nearest)
    return np.nan_to_num(raster, nan=0).astype("u1")


def fetch_raster(
    urls: list[str],
    bounds: tuple[float, float, float, float],
    width: int,
    height: int,
    resampling: Resampling,
) -> np.ndarray:
    destination = np.full((height, width), np.nan, dtype="f4")
    destination_transform = from_bounds(*bounds, width, height)
    errors = []
    with rasterio.Env(
        GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR",
        CPL_VSIL_CURL_ALLOWED_EXTENSIONS=".tif",
        GDAL_HTTP_TIMEOUT="20",
    ):
        for url in urls:
            try:
                with rasterio.open(url) as dataset:
                    temporary = np.full_like(destination, np.nan)
                    reproject(
                        source=rasterio.band(dataset, 1),
                        destination=temporary,
                        src_transform=dataset.transform,
                        src_crs=dataset.crs,
                        dst_transform=destination_transform,
                        dst_crs="EPSG:4326",
                        dst_nodata=np.nan,
                        resampling=resampling,
                        init_dest_nodata=True,
                    )
                    mask = np.isfinite(temporary)
                    destination[mask] = temporary[mask]
            except Exception as error:
                errors.append(error)
    if not np.isfinite(destination).any():
        raise RuntimeError(f"No raster coverage: {errors[-1] if errors else 'unknown error'}")
    # Rasterio uses north-up rows (row 0 is north). The local ENU heightfield
    # contract stores row 0 at minY/south so it matches projected OSM geometry.
    return orient_raster_south_up(destination)


def orient_raster_south_up(raster: np.ndarray) -> np.ndarray:
    return np.flipud(raster).copy()


def procedural_dem(latitude: float, longitude: float, size: int = GRID_SIZE) -> np.ndarray:
    axis = np.linspace(-1, 1, size, dtype="f4")
    x, y = np.meshgrid(axis, axis)
    latitude_factor = max(0.2, min(1.0, abs(latitude) / 55))
    phase = math.radians(longitude * 3.7 + latitude * 1.9)
    ridges = np.abs(np.sin((x * 3.1 + y * 1.7 + phase) * math.pi)) ** 2.8
    folds = np.sin((x * 1.2 - y * 2.4 - phase) * math.pi) * 0.35
    basin = np.exp(-((x * 0.55) ** 2 + (y * 0.75) ** 2) * 3.2)
    amplitude = 220 + latitude_factor * 1050
    return (180 + amplitude * (ridges * 0.62 + folds * 0.18 + basin * 0.2)).astype("f4")


def heuristic_landcover(dem: np.ndarray) -> np.ndarray:
    normalized = (dem - float(dem.min())) / max(1.0, float(np.ptp(dem)))
    cover = np.full(dem.shape, 30, dtype="u1")
    cover[normalized > 0.45] = 10
    cover[normalized > 0.72] = 60
    cover[normalized > 0.88] = 70
    return cover


def fetch_osm_features(
    bounds: tuple[float, float, float, float], center_lat: float, center_lon: float
) -> dict:
    west, south, east, north = bounds
    building_west = center_lon - (center_lon - west) * 0.995
    building_east = center_lon + (east - center_lon) * 0.995
    building_south = center_lat - (center_lat - south) * 0.995
    building_north = center_lat + (north - center_lat) * 0.995
    base_query = f"""
    [out:json][timeout:55][maxsize:268435456];
    (
      way[\"highway\"][\"highway\"!~\"^(path|footway|steps|cycleway|bridleway|corridor)$\"]({south},{west},{north},{east});
      way[\"natural\"=\"water\"]({south},{west},{north},{east});
      way[\"waterway\"=\"riverbank\"]({south},{west},{north},{east});
    );
    out geom;
    """
    tile_count = 3
    lat_step = (building_north - building_south) / tile_count
    lon_step = (building_east - building_west) / tile_count
    building_queries = []
    for row in range(tile_count):
        for column in range(tile_count):
            tile_south = building_south + row * lat_step
            tile_north = building_south + (row + 1) * lat_step
            tile_west = building_west + column * lon_step
            tile_east = building_west + (column + 1) * lon_step
            building_queries.append(
                f"""
                [out:json][timeout:70][maxsize:268435456];
                way[\"building\"]({tile_south},{tile_west},{tile_north},{tile_east});
                out geom;
                """
            )

    base_elements: list[dict] = []
    building_tiles: list[list[dict]] = [[] for _ in building_queries]
    failures = []
    requests = [("base", -1, base_query)] + [
        ("building", index, query) for index, query in enumerate(building_queries)
    ]
    with ThreadPoolExecutor(max_workers=3) as executor:
        futures = {
            executor.submit(fetch_overpass_elements, query, index): (kind, index)
            for kind, index, query in requests
        }
        for future in as_completed(futures):
            kind, index = futures[future]
            try:
                result = future.result()
                if kind == "base":
                    base_elements = result
                else:
                    building_tiles[index] = result
            except Exception as error:
                failures.append(error)

    if not base_elements and not any(building_tiles):
        raise RuntimeError(f"OpenStreetMap Overpass unavailable: {failures[-1] if failures else 'empty response'}")

    per_tile_limit = math.ceil(MAX_BUILDINGS / len(building_tiles)) + 1200
    elements = list(base_elements)
    seen_buildings = set()
    for tile in building_tiles:
        kept = 0
        for element in tile:
            key = (element.get("type"), element.get("id"))
            if key in seen_buildings:
                continue
            seen_buildings.add(key)
            elements.append(element)
            kept += 1
            if kept >= per_tile_limit:
                break
    local_crs = CRS.from_proj4(
        f"+proj=aeqd +lat_0={center_lat} +lon_0={center_lon} +datum=WGS84 +units=m +no_defs"
    )
    transformer = Transformer.from_crs("EPSG:4326", local_crs, always_xy=True)
    roads = []
    buildings = []
    water = []
    for element in elements:
        tags = element.get("tags", {})
        geometry = element.get("geometry") or []
        raw_points = [transformer.transform(point["lon"], point["lat"]) for point in geometry]
        points = [(round(x, 2), round(y, 2)) for x, y in raw_points if abs(x) <= 11_000 and abs(y) <= 11_000]
        if len(points) < 2:
            continue
        if "highway" in tags and len(roads) < 8000:
            roads.append(
                {"points": points, "width": road_width(tags), "kind": tags.get("highway", "road")}
            )
        elif "building" in tags and len(points) >= 3 and len(buildings) < MAX_BUILDINGS:
            building = building_record(points, tags, element.get("id", 0))
            if building:
                buildings.append(building)
        elif tags.get("natural") == "water" or tags.get("waterway") == "riverbank":
            if len(water) < 120:
                water.extend(water_records(raw_points, 120 - len(water)))
    return {"roads": roads, "buildings": buildings, "water": water}


def fetch_overpass_elements(query: str, request_index: int = 0) -> list[dict]:
    endpoints = [
        "https://overpass-api.de/api/interpreter",
        "https://overpass.kumi.systems/api/interpreter",
    ]
    if request_index % 2:
        endpoints.reverse()
    last_error = None
    with httpx.Client(timeout=82, headers={"user-agent": "AEROCART/2.2 local prototype"}) as client:
        for endpoint in endpoints:
            try:
                response = client.post(endpoint, content=query)
                response.raise_for_status()
                return response.json().get("elements", [])
            except Exception as error:
                last_error = error
    raise RuntimeError(f"Overpass request failed: {last_error}")


def road_width(tags: dict) -> float:
    explicit = parse_number(tags.get("width"))
    if explicit:
        return max(2.5, min(32.0, explicit))
    widths = {
        "motorway": 18.0,
        "trunk": 14.0,
        "primary": 11.0,
        "secondary": 9.0,
        "tertiary": 7.0,
        "residential": 5.5,
        "service": 3.5,
        "track": 2.8,
    }
    return widths.get(tags.get("highway"), 4.5)


def building_record(points: list[tuple[float, float]], tags: dict, osm_id: int) -> dict | None:
    try:
        polygon = Polygon(points).buffer(0).intersection(box(-10_000, -10_000, 10_000, 10_000))
        if isinstance(polygon, MultiPolygon):
            polygon = max(polygon.geoms, key=lambda candidate: candidate.area)
        if polygon.is_empty or polygon.area < 12:
            return None
        polygon = polygon.simplify(0.35, preserve_topology=True)
        rectangle = polygon.minimum_rotated_rectangle
        coordinates = list(rectangle.exterior.coords)
        edges = [
            (math.dist(coordinates[index], coordinates[index + 1]), coordinates[index], coordinates[index + 1])
            for index in range(4)
        ]
        edges.sort(key=lambda item: item[0], reverse=True)
        width = max(2.5, edges[0][0])
        depth = max(2.5, edges[-1][0])
        angle = math.atan2(edges[0][2][1] - edges[0][1][1], edges[0][2][0] - edges[0][1][0])
        kind = str(tags.get("building", "yes"))
        levels = parse_number(tags.get("building:levels"))
        roof_shape = str(tags.get("roof:shape", "")).lower()
        if not roof_shape:
            roof_shape = inferred_roof_shape(kind, polygon.area, osm_id)
        roof_height = parse_number(tags.get("roof:height"))
        if roof_height is None:
            roof_levels = parse_number(tags.get("roof:levels"))
            roof_height = roof_levels * 1.6 if roof_levels else inferred_roof_height(roof_shape, width, depth)
        height = parse_number(tags.get("height"))
        if height is None:
            if levels:
                height = levels * 3.1 + roof_height
            else:
                height = inferred_building_height(kind, polygon.area, osm_id) + roof_height
        height = max(3.0, min(180.0, height))
        exterior = list(polygon.exterior.coords)[:-1]
        if len(exterior) > 96:
            step = math.ceil(len(exterior) / 96)
            exterior = exterior[::step]
        return {
            "x": round(polygon.centroid.x, 2),
            "y": round(polygon.centroid.y, 2),
            "width": round(min(width, 260), 2),
            "depth": round(min(depth, 260), 2),
            "height": round(height, 2),
            "rotation": round(angle, 5),
            "footprint": [(round(x, 2), round(y, 2)) for x, y in exterior],
            "kind": kind,
            "levels": max(1, round(levels if levels else max(1, (height - roof_height) / 3.1))),
            "roofShape": roof_shape,
            "roofHeight": round(max(0.0, min(12.0, roof_height)), 2),
        }
    except Exception:
        return None


def inferred_roof_shape(kind: str, area: float, osm_id: int) -> str:
    if kind in {"house", "detached", "semidetached_house", "terrace", "cabin", "farm", "barn"} and area < 900:
        return "hipped" if int(osm_id) % 3 else "pyramidal"
    return "flat"


def inferred_roof_height(shape: str, width: float, depth: float) -> float:
    if shape in {"gabled", "hipped", "pyramidal", "skillion", "gambrel", "mansard"}:
        return max(0.9, min(5.5, min(width, depth) * 0.24))
    return 0.0


def inferred_building_height(kind: str, area: float, osm_id: int) -> float:
    variation = (int(osm_id) % 5) * 0.85
    if kind in {"house", "detached", "semidetached_house", "terrace", "cabin", "hut"}:
        return 6.2 + variation
    if kind in {"apartments", "residential", "hotel", "office"}:
        return 10.5 + (int(osm_id) % 7) * 2.6
    if kind in {"industrial", "warehouse", "hangar", "commercial", "retail"}:
        return 6.5 + min(8.0, math.sqrt(area) * 0.08) + variation * 0.4
    if kind in {"church", "cathedral", "chapel", "mosque", "temple"}:
        return 16.0 + (int(osm_id) % 6) * 2.8
    return 5.8 + variation


def water_records(points: list[tuple[float, float]], limit: int = 120) -> list[dict]:
    if len(points) < 4 or limit <= 0:
        return []
    try:
        polygon = Polygon(points).buffer(0)
        if polygon.is_empty:
            return []
        clipped = polygon.intersection(box(-10_000, -10_000, 10_000, 10_000))
        polygons = list(clipped.geoms) if isinstance(clipped, MultiPolygon) else [clipped]
        records = []
        for candidate in polygons:
            if candidate.is_empty or candidate.area < 250:
                continue
            simplified = candidate.simplify(4, preserve_topology=True)
            coordinates = [(round(x, 2), round(y, 2)) for x, y in simplified.exterior.coords]
            if len(coordinates) >= 4:
                records.append({"points": coordinates})
            if len(records) >= limit:
                break
        return records
    except Exception:
        return []


def parse_number(value: object) -> float | None:
    if value is None:
        return None
    match = re.search(r"-?\d+(?:\.\d+)?", str(value))
    return float(match.group()) if match else None


def choose_target(dem: np.ndarray) -> dict:
    candidates = [(0, 0), (1200, 700), (-1300, 900), (900, -900), (-1000, -800)]
    best = None
    for x, y in candidates:
        heights = [sample_grid(dem, x + dx, y + dy) for dx, dy in [(0, 0), (80, 0), (-80, 0), (0, 80), (0, -80)]]
        variation = max(heights) - min(heights)
        if best is None or variation < best[0]:
            best = (variation, x, y, heights[0])
    assert best is not None
    return {"x": float(best[1]), "y": float(best[2]), "z": float(best[3] + 2)}


def sample_grid(grid: np.ndarray, x: float, y: float) -> float:
    u = np.clip((x + AREA_METERS / 2) / AREA_METERS * (grid.shape[1] - 1), 0, grid.shape[1] - 1)
    v = np.clip((y + AREA_METERS / 2) / AREA_METERS * (grid.shape[0] - 1), 0, grid.shape[0] - 1)
    x0, y0 = int(math.floor(u)), int(math.floor(v))
    x1, y1 = min(grid.shape[1] - 1, x0 + 1), min(grid.shape[0] - 1, y0 + 1)
    tx, ty = u - x0, v - y0
    return float(
        (grid[y0, x0] * (1 - tx) + grid[y0, x1] * tx) * (1 - ty)
        + (grid[y1, x0] * (1 - tx) + grid[y1, x1] * tx) * ty
    )
