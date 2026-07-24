from __future__ import annotations

import hashlib
import json
import math
import os
import re
import warnings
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
from shapely import wkb
from shapely.geometry import GeometryCollection, LineString, MultiLineString, MultiPolygon, Polygon, box
from shapely.ops import linemerge, polygonize, transform as shapely_transform, unary_union
from shapely.strtree import STRtree

from .models import BuildAreaRequest

Progress = Callable[[str, float, str], None]
GRID_SIZE = 1201
LANDCOVER_SIZE = 2001
AREA_METERS = 60_000.0
AREA_HALF_METERS = AREA_METERS / 2
CHUNK_COUNT = 20
CHUNK_SIZE = int(AREA_METERS / CHUNK_COUNT)
OVERTURE_STAC_URL = "https://stac.overturemaps.org/catalog.json"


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

    progress("features", 0.58, "Собираем OSM и Overture Buildings")
    osm_status = "fallback"
    overture_status = "fallback"
    overture_version = "unavailable"
    try:
        if offline:
            raise RuntimeError("offline mode")
        features = fetch_osm_features(bounds, request.centerLat, request.centerLon)
        osm_status = features.pop("_status", "live")
    except Exception:
        features = {"roads": [], "buildings": [], "water": []}
    try:
        if offline:
            raise RuntimeError("offline mode")
        overture_buildings, overture_version = fetch_overture_buildings(
            bounds, request.centerLat, request.centerLon
        )
        overture_status = "live"
    except Exception:
        overture_buildings = []
    features["buildings"] = merge_buildings(features["buildings"], overture_buildings)

    progress("terrain", 0.72, "Выбираем ровную зону доставки")
    target = choose_target(dem, landcover, features["buildings"])
    spawn = choose_spawn(dem, landcover, target, features["buildings"])

    progress("packaging", 0.84, "Формируем потоковый манифест 3 × 3 км")
    chunks = []
    feature_root = output / "features"
    feature_root.mkdir(exist_ok=True)
    chunk_feature_map = partition_features(features)
    for row in range(CHUNK_COUNT):
        for column in range(CHUNK_COUNT):
            chunk_id = f"c_{column:02d}_{row:02d}"
            chunk_x = -AREA_HALF_METERS + column * CHUNK_SIZE
            chunk_y = -AREA_HALF_METERS + row * CHUNK_SIZE
            chunk_features = chunk_feature_map[chunk_id]
            (feature_root / f"{chunk_id}.json").write_text(
                json.dumps(chunk_features, separators=(",", ":")), "utf-8"
            )
            chunks.append({
                "id": chunk_id,
                "x": chunk_x,
                "y": chunk_y,
                "size": CHUNK_SIZE,
                "lodResolutions": [65, 33, 17],
                "featuresUrl": f"/generated/{map_id}/features/{chunk_id}.json",
            })
    manifest = {
        "schemaVersion": 2,
        "generatorVersion": request.generatorVersion,
        "mapId": map_id,
        "selection": {
            "centerLat": request.centerLat,
            "centerLon": request.centerLon,
            "sizeKm": 60,
            "label": "Центральный Сочи · побережье и горы",
        },
        "coordinateFrame": "ENU",
        "originElevation": round(origin_elevation, 3),
        "bounds": {
            "minX": -AREA_HALF_METERS,
            "minY": -AREA_HALF_METERS,
            "maxX": AREA_HALF_METERS,
            "maxY": AREA_HALF_METERS,
        },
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
        "chunks": chunks,
        "sources": [
            {
                "name": dem_name,
                "attribution": "produced using Copernicus WorldDEM provided under COPERNICUS by the European Union and ESA",
                "status": dem_status,
                "version": "autonomous" if dem_status == "fallback" else ("GLO-30" if "30" in dem_name else "GLO-90"),
            },
            {
                "name": "ESA WorldCover 2021",
                "attribution": "© ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data",
                "status": worldcover_status,
                "version": "2021",
            },
            {
                "name": "OpenStreetMap",
                "attribution": "© OpenStreetMap contributors · ODbL",
                "status": osm_status,
                "version": "live-overpass",
            },
            {
                "name": "Overture Maps Buildings",
                "attribution": "© OpenStreetMap contributors, Overture Maps Foundation",
                "status": overture_status,
                "version": overture_version,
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
    tile_count = max(3, round(AREA_METERS / 10_000))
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
                (
                  way[\"building\"]({tile_south},{tile_west},{tile_north},{tile_east});
                  relation[\"building\"]({tile_south},{tile_west},{tile_north},{tile_east});
                  way[\"building:part\"]({tile_south},{tile_west},{tile_north},{tile_east});
                  relation[\"building:part\"]({tile_south},{tile_west},{tile_north},{tile_east});
                );
                out geom;
                """
            )

    base_elements: list[dict] = []
    building_tiles: list[list[dict]] = [[] for _ in building_queries]
    failures = []
    requests = [("base", -1, base_query)] + [
        ("building", index, query) for index, query in enumerate(building_queries)
    ]
    with ThreadPoolExecutor(max_workers=6) as executor:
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

    elements = list(base_elements)
    seen_buildings = set()
    for tile in building_tiles:
        for element in tile:
            key = (element.get("type"), element.get("id"))
            if key in seen_buildings:
                continue
            seen_buildings.add(key)
            elements.append(element)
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
        points = [
            (round(x, 2), round(y, 2))
            for x, y in raw_points
            if abs(x) <= AREA_HALF_METERS + CHUNK_SIZE and abs(y) <= AREA_HALF_METERS + CHUNK_SIZE
        ]
        if "highway" in tags and len(points) >= 2:
            roads.append(
                {
                    "id": f"osm:{element.get('type', 'way')}:{element.get('id', 0)}",
                    "source": "osm",
                    "points": points,
                    "width": road_width(tags),
                    "lanes": round(parse_number(tags.get("lanes")) or 0) or None,
                    "kind": tags.get("highway", "road"),
                }
            )
        elif "building" in tags or "building:part" in tags:
            buildings.extend(osm_building_records(element, tags, transformer))
        elif (tags.get("natural") == "water" or tags.get("waterway") == "riverbank") and len(points) >= 3:
            if len(water) < 120:
                water.extend(water_records(raw_points, 120 - len(water)))
    return {
        "roads": roads,
        "buildings": buildings,
        "water": water,
        "_status": "partial" if failures or not base_elements else "live",
    }


def fetch_overpass_elements(query: str, request_index: int = 0) -> list[dict]:
    endpoints = [
        "https://overpass-api.de/api/interpreter",
        "https://overpass.kumi.systems/api/interpreter",
    ]
    if request_index % 2:
        endpoints.reverse()
    last_error = None
    with httpx.Client(timeout=82, headers={"user-agent": "AEROCART/2.2 local prototype"}) as client:
        for attempt in range(3):
            endpoint = endpoints[attempt % len(endpoints)]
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
        records = building_records_from_geometry(
            Polygon(points), tags, f"osm:way:{osm_id}", "osm", int(osm_id)
        )
        return records[0] if records else None
    except Exception:
        return None


def osm_building_records(element: dict, tags: dict, transformer: Transformer) -> list[dict]:
    element_id = int(element.get("id", 0))
    feature_id = f"osm:{element.get('type', 'way')}:{element_id}"
    if element.get("type") != "relation":
        coordinates = [
            transformer.transform(point["lon"], point["lat"])
            for point in element.get("geometry") or []
        ]
        if len(coordinates) < 3:
            return []
        return building_records_from_geometry(
            Polygon(coordinates), tags, feature_id, "osm", element_id
        )

    outer_lines = []
    inner_lines = []
    for member in element.get("members") or []:
        geometry = member.get("geometry") or []
        coordinates = [transformer.transform(point["lon"], point["lat"]) for point in geometry]
        if len(coordinates) < 2:
            continue
        (inner_lines if member.get("role") == "inner" else outer_lines).append(LineString(coordinates))
    if not outer_lines:
        return []
    outers = list(polygonize(unary_union(outer_lines)))
    if not outers:
        return []
    geometry = unary_union(outers)
    inners = list(polygonize(unary_union(inner_lines))) if inner_lines else []
    if inners:
        geometry = geometry.difference(unary_union(inners))
    return building_records_from_geometry(geometry, tags, feature_id, "osm", element_id)


def building_records_from_geometry(
    geometry, tags: dict, feature_id: str, source: str, seed: int, parent_id: str | None = None
) -> list[dict]:
    try:
        clipped = geometry.buffer(0).intersection(
            box(-AREA_HALF_METERS, -AREA_HALF_METERS, AREA_HALF_METERS, AREA_HALF_METERS)
        )
        polygons = polygon_members(clipped)
        if not polygons:
            return []
        combined = unary_union(polygons).simplify(0.18, preserve_topology=True)
        polygons = polygon_members(combined)
        area = sum(polygon.area for polygon in polygons)
        if area < 12:
            return []
        # GEOS emits floating-point warnings for some valid concave rings while
        # still returning a valid oriented envelope. Geometry validity is checked above.
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", RuntimeWarning)
            rectangle = combined.minimum_rotated_rectangle
        coordinates = list(rectangle.exterior.coords)
        edges = [
            (math.dist(coordinates[index], coordinates[index + 1]), coordinates[index], coordinates[index + 1])
            for index in range(min(4, len(coordinates) - 1))
        ]
        edges.sort(key=lambda item: item[0], reverse=True)
        width = max(2.5, edges[0][0])
        depth = max(2.5, edges[-1][0])
        angle = math.atan2(edges[0][2][1] - edges[0][1][1], edges[0][2][0] - edges[0][1][0])
        kind = str(tags.get("building") or tags.get("building:part") or tags.get("subtype") or "yes")
        levels = parse_number(tags.get("building:levels") or tags.get("num_floors"))
        roof_shape = str(tags.get("roof:shape") or tags.get("roof_shape") or "").lower()
        if not roof_shape:
            roof_shape = inferred_roof_shape(kind, area, seed)
        roof_height = parse_number(tags.get("roof:height") or tags.get("roof_height"))
        if roof_height is None:
            roof_levels = parse_number(tags.get("roof:levels"))
            roof_height = roof_levels * 1.6 if roof_levels else inferred_roof_height(roof_shape, width, depth)
        min_height = parse_number(tags.get("min_height"))
        if min_height is None:
            min_floor = parse_number(tags.get("min_floor"))
            min_height = (min_floor or 0) * 3.1
        height = parse_number(tags.get("height"))
        if height is None:
            height = levels * 3.1 + roof_height if levels else inferred_building_height(kind, area, seed) + roof_height
        height = max(min_height + 2.4, min(260.0, height))
        return [{
            "id": feature_id,
            "parentId": parent_id,
            "source": source,
            "x": round(combined.centroid.x, 2),
            "y": round(combined.centroid.y, 2),
            "width": round(width, 2),
            "depth": round(depth, 2),
            "height": round(height, 2),
            "minHeight": round(max(0.0, min_height), 2),
            "rotation": round(angle, 5),
            "polygons": [polygon_record(polygon) for polygon in polygons],
            "kind": kind,
            "levels": max(1, round(levels if levels else max(1, (height - min_height - roof_height) / 3.1))),
            "roofShape": roof_shape,
            "roofHeight": round(max(0.0, min(12.0, roof_height)), 2),
            "roofDirection": parse_number(tags.get("roof:direction") or tags.get("roof_direction")),
            "roofOrientation": tags.get("roof:orientation") or tags.get("roof_orientation"),
            "facadeColor": tags.get("building:colour") or tags.get("facade_color"),
            "facadeMaterial": tags.get("building:material") or tags.get("facade_material"),
            "roofColor": tags.get("roof:colour") or tags.get("roof_color"),
            "roofMaterial": tags.get("roof:material") or tags.get("roof_material"),
            "_geometry": combined,
            "_osm_id": feature_id if source == "osm" else tags.get("_osm_id"),
        }]
    except Exception:
        return []


def polygon_members(geometry) -> list[Polygon]:
    if isinstance(geometry, Polygon):
        return [geometry] if not geometry.is_empty else []
    if isinstance(geometry, MultiPolygon):
        return [polygon for polygon in geometry.geoms if not polygon.is_empty]
    if isinstance(geometry, GeometryCollection):
        return [polygon for item in geometry.geoms for polygon in polygon_members(item)]
    return []


def polygon_record(polygon: Polygon) -> dict:
    return {
        "outer": rounded_ring(polygon.exterior.coords),
        "holes": [rounded_ring(interior.coords) for interior in polygon.interiors],
    }


def rounded_ring(coordinates) -> list[tuple[float, float]]:
    points = list(coordinates)
    if points and points[0] == points[-1]:
        points = points[:-1]
    if len(points) > 192:
        step = math.ceil(len(points) / 192)
        points = points[::step]
    return [(round(x, 2), round(y, 2)) for x, y in points]


def fetch_overture_buildings(
    bounds: tuple[float, float, float, float], center_lat: float, center_lon: float
) -> tuple[list[dict], str]:
    import certifi
    from overturemaps import record_batch_reader

    os.environ.setdefault("SSL_CERT_FILE", certifi.where())
    release_response = httpx.get(OVERTURE_STAC_URL, timeout=12)
    release_response.raise_for_status()
    release_version = str(release_response.json().get("latest", "latest"))
    local_crs = CRS.from_proj4(
        f"+proj=aeqd +lat_0={center_lat} +lon_0={center_lon} +datum=WGS84 +units=m +no_defs"
    )
    transformer = Transformer.from_crs("EPSG:4326", local_crs, always_xy=True)
    records: list[dict] = []
    for feature_type in ("building", "building_part"):
        # Pass the resolved release explicitly and use the STAC file index so the
        # client reads only GeoParquet fragments intersecting the fixed Sochi map.
        reader = record_batch_reader(
            feature_type,
            bbox=bounds,
            release=release_version,
            connect_timeout=10,
            request_timeout=45,
            stac=True,
        )
        if reader is None:
            continue
        for batch in reader:
            for row in batch.to_pylist():
                geometry_value = row.get("geometry")
                if not geometry_value:
                    continue
                geometry = wkb.loads(bytes(geometry_value))
                projected = shapely_transform(transformer.transform, geometry)
                tags = {
                    "subtype": row.get("subtype") or row.get("class") or feature_type,
                    "height": row.get("height"),
                    "num_floors": row.get("num_floors"),
                    "min_height": row.get("min_height"),
                    "min_floor": row.get("min_floor"),
                    "facade_color": row.get("facade_color"),
                    "facade_material": row.get("facade_material"),
                    "roof_color": row.get("roof_color"),
                    "roof_material": row.get("roof_material"),
                    "roof_shape": row.get("roof_shape"),
                    "roof_direction": row.get("roof_direction"),
                    "roof_orientation": row.get("roof_orientation"),
                    "roof_height": row.get("roof_height"),
                    "_osm_id": overture_osm_id(row.get("sources") or []),
                }
                seed = int(hashlib.sha256(str(row.get("id", "0")).encode()).hexdigest()[:8], 16)
                start = len(records)
                records.extend(building_records_from_geometry(
                    projected,
                    tags,
                    f"overture:{row.get('id', seed)}",
                    "overture",
                    seed,
                    f"overture:{row.get('building_id')}" if row.get("building_id") else None,
                ))
                for record in records[start:]:
                    record["hasParts"] = bool(row.get("has_parts"))
    return records, release_version


def overture_osm_id(sources: list[dict]) -> str | None:
    for source in sources:
        if str(source.get("dataset", "")).lower() != "openstreetmap":
            continue
        record_id = str(source.get("record_id", "")).split("@", 1)[0]
        match = re.fullmatch(r"([wrn])(\d+)", record_id)
        if not match:
            continue
        kind = {"w": "way", "r": "relation", "n": "node"}[match.group(1)]
        return f"osm:{kind}:{match.group(2)}"
    return None


def merge_buildings(osm_buildings: list[dict], overture_buildings: list[dict]) -> list[dict]:
    if not overture_buildings:
        return osm_buildings
    if not osm_buildings:
        return overture_buildings
    osm_by_id = {building.get("_osm_id"): index for index, building in enumerate(osm_buildings) if building.get("_osm_id")}
    osm_geometries = [building.get("_geometry") or record_geometry(building) for building in osm_buildings]
    tree = STRtree(osm_geometries)
    used: set[int] = set()
    merged: list[dict] = []
    semantic_fields = (
        "kind", "levels", "roofShape", "roofHeight", "roofDirection", "roofOrientation",
        "facadeColor", "facadeMaterial", "roofColor", "roofMaterial",
    )
    for overture in overture_buildings:
        geometry = overture.get("_geometry") or record_geometry(overture)
        match_index = osm_by_id.get(overture.get("_osm_id"))
        if match_index is None:
            best_score = 0.0
            for candidate in tree.query(geometry):
                index = int(candidate)
                candidate_geometry = osm_geometries[index]
                union_area = geometry.union(candidate_geometry).area
                score = geometry.intersection(candidate_geometry).area / union_area if union_area else 0.0
                if score >= 0.72 and score > best_score:
                    match_index = index
                    best_score = score
        if match_index is None:
            merged.append(overture)
            continue
        osm = osm_buildings[match_index]
        used.add(match_index)
        combined = dict(overture)
        combined["id"] = osm["id"]
        combined["source"] = "merged"
        combined["_osm_id"] = osm.get("_osm_id")
        for field in semantic_fields:
            if osm.get(field) not in (None, "", 0):
                combined[field] = osm[field]
        merged.append(combined)
    merged.extend(building for index, building in enumerate(osm_buildings) if index not in used)
    return merged


def record_geometry(building: dict):
    polygons = []
    for polygon in building.get("polygons", []):
        polygons.append(Polygon(polygon["outer"], polygon.get("holes") or []))
    return unary_union(polygons)


def partition_features(features: dict) -> dict[str, dict]:
    chunks = {
        f"c_{column:02d}_{row:02d}": {"roads": [], "buildings": [], "water": []}
        for row in range(CHUNK_COUNT) for column in range(CHUNK_COUNT)
    }
    for building in features["buildings"]:
        column, row = chunk_coordinates(building["x"], building["y"])
        chunks[f"c_{column:02d}_{row:02d}"]["buildings"].append(clean_feature(building))

    for road in features["roads"]:
        if len(road["points"]) < 2:
            continue
        line = LineString(road["points"]).segmentize(20)
        min_x, min_y, max_x, max_y = line.bounds
        min_column, min_row = chunk_coordinates(min_x, min_y)
        max_column, max_row = chunk_coordinates(max_x, max_y)
        for row in range(min_row, max_row + 1):
            for column in range(min_column, max_column + 1):
                chunk_box = box(
                    -AREA_HALF_METERS + column * CHUNK_SIZE,
                    -AREA_HALF_METERS + row * CHUNK_SIZE,
                    -AREA_HALF_METERS + (column + 1) * CHUNK_SIZE,
                    -AREA_HALF_METERS + (row + 1) * CHUNK_SIZE,
                )
                clipped = line.intersection(chunk_box)
                if isinstance(clipped, MultiLineString):
                    clipped = linemerge(clipped)
                for part_index, part in enumerate(line_members(clipped)):
                    points = [(round(x, 2), round(y, 2)) for x, y in part.coords]
                    if len(points) < 2:
                        continue
                    record = clean_feature(road)
                    record["id"] = f"{road['id']}:{column}:{row}:{part_index}"
                    record["points"] = points
                    chunks[f"c_{column:02d}_{row:02d}"]["roads"].append(record)

    for water in features["water"]:
        if len(water.get("points", [])) < 3:
            continue
        geometry = Polygon(water["points"]).buffer(0)
        if geometry.is_empty:
            continue
        min_x, min_y, max_x, max_y = geometry.bounds
        min_column, min_row = chunk_coordinates(min_x, min_y)
        max_column, max_row = chunk_coordinates(max_x, max_y)
        for row in range(min_row, max_row + 1):
            for column in range(min_column, max_column + 1):
                chunk_box = box(
                    -AREA_HALF_METERS + column * CHUNK_SIZE,
                    -AREA_HALF_METERS + row * CHUNK_SIZE,
                    -AREA_HALF_METERS + (column + 1) * CHUNK_SIZE,
                    -AREA_HALF_METERS + (row + 1) * CHUNK_SIZE,
                )
                clipped = geometry.intersection(chunk_box)
                for polygon in polygon_members(clipped):
                    chunks[f"c_{column:02d}_{row:02d}"]["water"].append(
                        {"points": rounded_ring(polygon.exterior.coords)}
                    )
    return chunks


def chunk_coordinates(x: float, y: float) -> tuple[int, int]:
    return (
        max(0, min(CHUNK_COUNT - 1, int(math.floor((x + AREA_HALF_METERS) / CHUNK_SIZE)))),
        max(0, min(CHUNK_COUNT - 1, int(math.floor((y + AREA_HALF_METERS) / CHUNK_SIZE)))),
    )


def line_members(geometry) -> list[LineString]:
    if isinstance(geometry, LineString):
        return [geometry]
    if isinstance(geometry, MultiLineString):
        return list(geometry.geoms)
    if isinstance(geometry, GeometryCollection):
        return [line for item in geometry.geoms for line in line_members(item)]
    return []


def clean_feature(feature: dict) -> dict:
    return {key: value for key, value in feature.items() if not key.startswith("_") and value is not None}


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
        clipped = polygon.intersection(
            box(-AREA_HALF_METERS, -AREA_HALF_METERS, AREA_HALF_METERS, AREA_HALF_METERS)
        )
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


def choose_target(
    dem: np.ndarray,
    landcover: np.ndarray | None = None,
    buildings: list[dict] | None = None,
) -> dict:
    candidates = [
        (x, y)
        for y in range(-2400, 2401, 600)
        for x in range(-2400, 2401, 600)
    ]
    building_centers = [
        (float(building.get("x", 0)), float(building.get("y", 0)))
        for building in buildings or []
        if abs(float(building.get("x", 0))) <= 4000
        and abs(float(building.get("y", 0))) <= 4000
    ]
    best = None
    for x, y in candidates:
        heights = [sample_grid(dem, x + dx, y + dy) for dx, dy in [(0, 0), (80, 0), (-80, 0), (0, 80), (0, -80)]]
        variation = max(heights) - min(heights)
        cover = int(round(sample_grid(landcover, x, y))) if landcover is not None else 0
        nearby_distances = [
            math.hypot(building_x - x, building_y - y)
            for building_x, building_y in building_centers
            if abs(building_x - x) <= 450 and abs(building_y - y) <= 450
        ]
        nearby_count = sum(distance <= 420 for distance in nearby_distances)
        nearest_building = min(nearby_distances, default=1000)
        score = variation * 5 + math.hypot(x, y) / 900
        if cover == 80:
            score += 50_000
        elif cover == 50:
            score -= 90
        elif cover in {10, 20, 95}:
            score += 30
        score -= min(30, nearby_count) * 4.5
        if nearest_building < 75:
            score += (75 - nearest_building) * 8
        if best is None or score < best[0]:
            best = (score, x, y, heights[0])
    assert best is not None
    return {"x": float(best[1]), "y": float(best[2]), "z": float(best[3] + 2)}


def choose_spawn(
    dem: np.ndarray,
    landcover: np.ndarray,
    target: dict,
    buildings: list[dict] | None = None,
    distance: float = 12_000,
) -> dict:
    building_centers = [
        (float(building.get("x", 0)), float(building.get("y", 0)))
        for building in buildings or []
        if abs(float(building.get("x", 0)) - float(target["x"])) <= distance + 1500
        and abs(float(building.get("y", 0)) - float(target["y"])) <= distance + 1500
    ]
    best = None
    for index in range(48):
        angle = index / 48 * math.pi * 2
        x = float(target["x"]) + math.cos(angle) * distance
        y = float(target["y"]) + math.sin(angle) * distance
        if abs(x) > AREA_HALF_METERS - 1500 or abs(y) > AREA_HALF_METERS - 1500:
            continue
        route_samples = [
            (
                x + (float(target["x"]) - x) * step / 28,
                y + (float(target["y"]) - y) * step / 28,
            )
            for step in range(29)
        ]
        covers = [int(round(sample_grid(landcover, px, py))) for px, py in route_samples]
        heights = [sample_grid(dem, px, py) for px, py in route_samples]
        water_samples = sum(cover == 80 for cover in covers)
        urban_samples = sum(cover == 50 for cover in covers)
        mountain_samples = sum(cover in {70, 90, 95} for cover in covers)
        nearby_buildings = sum(
            point_segment_distance_2d(
                building_x,
                building_y,
                x,
                y,
                float(target["x"]),
                float(target["y"]),
            ) <= 380
            for building_x, building_y in building_centers
        )
        spawn_surface = heights[0]
        route_peak = max(heights)
        relief = route_peak - min(heights)
        score = (
            water_samples * 20_000
            + mountain_samples * 420
            + relief * 1.8
            + max(0, route_peak - spawn_surface - 500) * 8
            - urban_samples * 180
            - min(120, nearby_buildings) * 7
        )
        if best is None or score < best[0]:
            best = (score, x, y, spawn_surface, route_peak)
    if best is None:
        raise RuntimeError("Не удалось выбрать сухопутное направление старта")
    altitude = max(float(target["z"]) + 650, best[3] + 850, best[4] + 320)
    return {"x": float(best[1]), "y": float(best[2]), "z": float(altitude)}


def point_segment_distance_2d(
    px: float,
    py: float,
    ax: float,
    ay: float,
    bx: float,
    by: float,
) -> float:
    dx, dy = bx - ax, by - ay
    length_squared = dx * dx + dy * dy
    if length_squared <= 1e-9:
        return math.hypot(px - ax, py - ay)
    amount = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / length_squared))
    return math.hypot(px - (ax + dx * amount), py - (ay + dy * amount))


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
