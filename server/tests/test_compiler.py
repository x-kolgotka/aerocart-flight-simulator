import json
from pathlib import Path

import numpy as np

from aerocart_compiler.compiler import (
    choose_target,
    building_record,
    compile_area,
    fetch_osm_features,
    map_cache_key,
    orient_raster_south_up,
    procedural_dem,
    sample_grid,
    water_records,
)
from aerocart_compiler.models import BuildAreaRequest


def request() -> BuildAreaRequest:
    return BuildAreaRequest(centerLat=46.8182, centerLon=8.2275, sizeKm=20, generatorVersion="test", allowSynthetic=True)


def test_cache_key_is_deterministic():
    assert map_cache_key(request()) == map_cache_key(request())


def test_bilinear_sampling_preserves_edges():
    grid = np.arange(25, dtype="f4").reshape(5, 5)
    assert sample_grid(grid, -10_000, -10_000) == 0
    assert sample_grid(grid, 10_000, 10_000) == 24


def test_north_up_raster_is_converted_to_local_south_up_rows():
    north_up = np.array([[10, 11], [20, 21]], dtype="f4")
    assert orient_raster_south_up(north_up).tolist() == [[20, 21], [10, 11]]


def test_water_polygon_is_clipped_to_playable_sector():
    records = water_records([(-12_000, -1000), (2000, -1000), (2000, 1000), (-12_000, 1000), (-12_000, -1000)])
    assert len(records) == 1
    assert all(-10_000 <= x <= 10_000 and -10_000 <= y <= 10_000 for x, y in records[0]["points"])


def test_building_keeps_osm_footprint_and_gets_procedural_roof():
    footprint = [(0, 0), (18, 0), (20, 8), (9, 13), (0, 8), (0, 0)]
    record = building_record(footprint, {"building": "house", "building:levels": "2"}, 42)
    assert record is not None
    assert len(record["footprint"]) == 5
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
    assert len(features["buildings"]) == 8


def test_target_is_inside_sector_and_above_ground():
    dem = procedural_dem(46.8, 8.2, 641)
    target = choose_target(dem)
    assert -10_000 <= target["x"] <= 10_000
    assert -10_000 <= target["y"] <= 10_000
    assert target["z"] > sample_grid(dem, target["x"], target["y"])


def test_offline_build_writes_manifest_and_cache(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AEROCART_OFFLINE", "1")
    updates = []
    manifest = compile_area(request(), tmp_path, lambda *update: updates.append(update))
    output = tmp_path / manifest["mapId"]
    assert (output / "heightmap.bin").stat().st_size == 641 * 641 * 4
    assert (output / "landcover.bin").stat().st_size == 641 * 641
    assert len(manifest["chunks"]) == 400
    assert manifest["sources"][0]["status"] == "fallback"
    cached = compile_area(request(), tmp_path, lambda *_: None)
    assert json.dumps(cached, sort_keys=True) == json.dumps(manifest, sort_keys=True)
