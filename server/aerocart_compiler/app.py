from __future__ import annotations

import asyncio
import json
import os
import uuid
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles

from .compiler import compile_area, map_cache_key
from .models import BuildAreaRequest, BuildJobResponse

ROOT = Path(__file__).resolve().parents[1]
GENERATED_ROOT = Path(os.environ.get("AEROCART_CACHE_DIR", ROOT / "data" / "generated"))
GENERATED_ROOT.mkdir(parents=True, exist_ok=True)
jobs: dict[str, dict] = {}

app = FastAPI(title="AEROCART Local Map Compiler", version="2.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"http://(?:127\.0\.0\.1|localhost|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}):\d+",
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)
app.mount("/generated", StaticFiles(directory=GENERATED_ROOT), name="generated")


@app.get("/api/health")
def health() -> dict:
    return {"status": "ok", "cache": str(GENERATED_ROOT)}


@app.post("/api/areas/build", response_model=BuildJobResponse)
async def build_area(request: BuildAreaRequest) -> dict:
    map_id = map_cache_key(request)
    manifest_url = f"/generated/{map_id}/manifest.json"
    if (GENERATED_ROOT.joinpath(map_id, "manifest.json").exists()):
        job = make_job(map_id, cached=True)
        job.update(status="ready", progress=1.0, detail="Карта загружена из локального кэша", manifestUrl=manifest_url)
        jobs[job["id"]] = job
        return job
    active = next((job for job in jobs.values() if job["mapId"] == map_id and job["status"] not in {"ready", "failed"}), None)
    if active:
        return active
    job = make_job(map_id, cached=False)
    jobs[job["id"]] = job
    asyncio.create_task(run_build(job["id"], request))
    return job


@app.get("/api/builds/{job_id}", response_model=BuildJobResponse)
def get_build(job_id: str) -> dict:
    if job_id not in jobs:
        raise HTTPException(status_code=404, detail="Build job not found")
    return jobs[job_id]


@app.get("/api/builds/{job_id}/events")
async def build_events(job_id: str) -> StreamingResponse:
    if job_id not in jobs:
        raise HTTPException(status_code=404, detail="Build job not found")

    async def stream():
        previous = None
        while True:
            job = jobs[job_id]
            serialized = json.dumps(job, ensure_ascii=False, separators=(",", ":"))
            if serialized != previous:
                yield f"data: {serialized}\n\n"
                previous = serialized
            if job["status"] in {"ready", "failed"}:
                return
            await asyncio.sleep(0.18)

    return StreamingResponse(stream(), media_type="text/event-stream", headers={"cache-control": "no-cache"})


async def run_build(job_id: str, request: BuildAreaRequest) -> None:
    def update(status: str, progress: float, detail: str) -> None:
        jobs[job_id].update(status=status, progress=progress, detail=detail)

    try:
        await asyncio.to_thread(compile_area, request, GENERATED_ROOT, update)
        jobs[job_id].update(
            status="ready",
            progress=1.0,
            detail="Процедурный сектор готов",
            manifestUrl=f"/generated/{jobs[job_id]['mapId']}/manifest.json",
        )
    except Exception as error:
        jobs[job_id].update(status="failed", detail="Сборка остановлена", error=str(error))


def make_job(map_id: str, cached: bool) -> dict:
    return {
        "id": uuid.uuid4().hex,
        "mapId": map_id,
        "status": "queued",
        "progress": 0.02,
        "detail": "Задача поставлена в локальную очередь",
        "cached": cached,
        "manifestUrl": None,
        "error": None,
    }
