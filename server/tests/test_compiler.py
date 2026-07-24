import json
import math
from pathlib import Path

import numpy as np

from aerocart_compiler.compiler import (
    building_records_from_geometry,
    choose_spawn,
    choose_target,
    building_record,
    compile_area,
    fetch_osm_features,
    map_cache_key,
    merge_buildings,
    orient_raster_south_up,
    partition_features,
    procedural_dem,
    sample_grid,
    water_records,
)
from aerocart_compiler.models import BuildAreaRequest
from shapely.geometry import Polygon


def request() -> BuildAreaRequest:
    return BuildAreaRequest(centerLat=43.5855, centerLon=39.7231, sizeKm=60, generatorVersion="test", allowSynthetic=True)


def test_cache_key_is_deterministic():
    assert map_cache_key(request()) == map_cache_key(request())


def test_bilinear_sampling_preserves_edges():
    grid = np.arange(25, dtype="f4").reshape(5, 5)
    assert sample_grid(grid, -30_000, -30_000) == 0
    assert sample_grid(grid, 30_000, 30_000) == 24


def test_north_up_raster_is_converted_to_local_south_up_rows():
    north_up = np.array([[10, 11], [20, 21]], dtype="f4")
    assert orient_raster_south_up(north_up).tolist() == [[20, 21], [10, 11]]


def test_water_polygon_is_clipped_to_playable_sector():
    records = water_records([(-32_000, -1000), (2000, -1000), (2000, 1000), (-32_000, 1000), (-32_000, -1000)])
    assert len(records) == 1
    assert all(-30_000 <= x <= 30_000 and -30_000 <= y <= 30_000 for x, y in records[0]["points"])


def test_building_keeps_osm_footprint_and_gets_procedural_roof():
    footprint = [(0, 0), (18, 0), (20, 8), (9, 13), (0, 8), (0, 0)]
    record = building_record(footprint, {"building": "house", "building:levels": "2"}, 42)
    assert record is not None
    assert len(record["polygons"][0]["outer"]) == 5
    assert record["source"] == "osm"
    assert record["minHeight"] == 0
    assert record["kind"] == "house"
    assert record["levels"] == 2
    assert record["roofShape"] in {"hipped", "pyramidal"}
    assert record["roofHeight"] > 0
    assert record["height"] > 6.2


def test_osm_tiles_keep_successful_buildings_when_one_request_fails(monkeypatch):
    def fake_overpass(_query: str, request_index: int = 0):
        if request_index == 2:
            raise RuntimeError("one tile unavailable")
        if request_index == -1:
            return [{
                "type": "way",
                "id": 7,
                "tags": {"highway": "residential"},
                "geometry": [
                    {"lon": 8.2274, "lat": 46.8181},
                    {"lon": 8.2276, "lat": 46.8183},
                ],
            }]
        return [{
            "type": "way",
            "id": 100 + request_index,
            "tags": {"building": "house"},
            "geometry": [
                {"lon": 8.2274, "lat": 46.8181},
                {"lon": 8.2276, "lat": 46.8181},
                {"lon": 8.2276, "lat": 46.8183},
                {"lon": 8.2274, "lat": 46.8183},
                {"lon": 8.2274, "lat": 46.8181},
            ],
        }]

    monkeypatch.setattr("aerocart_compiler.compiler.fetch_overpass_elements", fake_overpass)
    features = fetch_osm_features((8.1, 46.7, 8.3, 46.9), 46.8182, 8.2275)
    assert len(features["roads"]) == 1
    assert len(features["buildings"]) == 35
    assert features["_status"] == "partial"


def test_building_schema_keeps_holes_and_stacked_part_height():
    polygon = Polygon([(0, 0), (30, 0), (30, 30), (0, 30)], holes=[[(10, 10), (20, 10), (20, 20), (10, 20)]])
    records = building_records_from_geometry(
        polygon,
        {"subtype": "building_part", "height": 28, "min_height": 12, "roof_shape": "flat"},
        "overture:part", "overture", 7, "overture:parent",
    )
    assert len(records) == 1
    assert records[0]["parentId"] == "overture:parent"
    assert records[0]["minHeight"] == 12
    assert records[0]["height"] == 28
    assert len(records[0]["polygons"][0]["holes"]) == 1


def test_overture_and_osm_buildings_merge_by_source_id():
    osm = building_records_from_geometry(
        Polygon([(0, 0), (20, 0), (20, 10), (0, 10)]),
        {"building": "house", "roof:shape": "gabled"}, "osm:way:12", "osm", 12,
    )[0]
    overture = building_records_from_geometry(
        Polygon([(0, 0), (20.2, 0), (20.2, 10), (0, 10)]),
        {"subtype": "residential", "height": 14, "_osm_id": "osm:way:12"},
        "overture:abc", "overture", 13,
    )[0]
    merged = merge_buildings([osm], [overture])
    assert len(merged) == 1
    assert merged[0]["source"] == "merged"
    assert merged[0]["roofShape"] == "gabled"
    assert merged[0]["height"] == 14


def test_road_partition_keeps_shared_chunk_boundary_vertex():
    chunks = partition_features({
        "roads": [{"id": "r", "source": "osm", "kind": "primary", "width": 9, "points": [(-50, 0), (50, 0)]}],
        "buildings": [],
        "water": [],
    })
    left = chunks["c_09_10"]["roads"][0]["points"]
    right = chunks["c_10_10"]["roads"][0]["points"]
    assert left[-1] == [0.0, 0.0] or tuple(left[-1]) == (0.0, 0.0)
    assert right[0] == [0.0, 0.0] or tuple(right[0]) == (0.0, 0.0)


def test_target_is_inside_sector_and_above_ground():
    dem = procedural_dem(46.8, 8.2, 641)
    target = choose_target(dem)
    assert -30_000 <= target["x"] <= 30_000
    assert -30_000 <= target["y"] <= 30_000
    assert target["z"] > sample_grid(dem, target["x"], target["y"])


def test_target_prefers_built_up_land_near_real_buildings():
    dem = np.zeros((101, 101), dtype="f4")
    landcover = np.full((101, 101), 30, dtype="u1")
    center = landcover.shape[0] // 2
    landcover[center + 1, center + 1] = 50
    buildings = [
        {
            "x": 600 + math.cos(index / 20 * math.pi * 2) * 180,
            "y": 600 + math.sin(index / 20 * math.pi * 2) * 180,
        }
        for index in range(20)
    ]
    target = choose_target(dem, landcover, buildings)
    assert math.hypot(target["x"] - 600, target["y"] - 600) <= 850


def test_spawn_chooses_land_route_instead_of_open_water():
    dem = np.zeros((201, 201), dtype="f4")
    landcover = np.full((201, 201), 50, dtype="u1")
    landcover[:101, :] = 80
    target = {"x": 0.0, "y": 0.0, "z": 2.0}
    spawn = choose_spawn(dem, landcover, target)
    assert spawn["y"] > 0
    assert sample_grid(landcover, spawn["x"], spawn["y"]) != 80


def test_offline_build_writes_manifest_and_cache(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AEROCART_OFFLINE", "1")
    updates = []
    manifest = compile_area(request(), tmp_path, lambda *update: updates.append(update))
    output = tmp_path / manifest["mapId"]
    assert (output / "heightmap.bin").stat().st_size == 1201 * 1201 * 4
    assert (output / "landcover.bin").stat().st_size == 1201 * 1201
    assert len(manifest["chunks"]) == 400
    assert manifest["schemaVersion"] == 2
    assert manifest["generatorVersion"] == "test"
    assert manifest["chunks"][0]["featuresUrl"].endswith("features/c_00_00.json")
    assert (output / "features" / "c_00_00.json").exists()
    assert manifest["sources"][0]["status"] == "fallback"
    cached = compile_area(request(), tmp_path, lambda *_: None)
    assert json.dumps(cached, sort_keys=True) == json.dumps(manifest, sort_keys=True)
