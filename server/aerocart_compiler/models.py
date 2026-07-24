from typing import Literal

from pydantic import BaseModel, Field


class BuildAreaRequest(BaseModel):
    centerLat: float = Field(ge=-85, le=85)
    centerLon: float = Field(ge=-180, le=180)
    sizeKm: Literal[60] = 60
    generatorVersion: str = "3.0.0"
    allowSynthetic: bool = False


class BuildJobResponse(BaseModel):
    id: str
    mapId: str
    status: Literal["queued", "fetching", "terrain", "features", "packaging", "ready", "failed"]
    progress: float
    detail: str
    cached: bool
    manifestUrl: str | None = None
    error: str | None = None
