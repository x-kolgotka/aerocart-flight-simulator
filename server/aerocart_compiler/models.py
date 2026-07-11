from typing import Literal

from pydantic import BaseModel, Field


class BuildAreaRequest(BaseModel):
    centerLat: float = Field(ge=-85, le=85)
    centerLon: float = Field(ge=-180, le=180)
    sizeKm: Literal[20] = 20
    generatorVersion: str = "2.2.3"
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
