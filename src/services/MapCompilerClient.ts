import type { AreaSelection, BuildAreaRequest, BuildJob, GeneratedAreaManifest } from "../types";

export interface CompilerProgress {
  progress: number;
  label: string;
  detail: string;
}

const DEFAULT_COMPILER_URL = `${location.protocol}//${location.hostname}:8000`;
const GENERATOR_VERSION = "4.2.0-sochi";

export class MapCompilerClient {
  constructor(private readonly baseUrl = import.meta.env.VITE_COMPILER_URL?.trim() || DEFAULT_COMPILER_URL) {}

  async compile(
    selection: AreaSelection,
    allowSynthetic: boolean,
    report: (update: CompilerProgress) => void,
  ): Promise<GeneratedAreaManifest> {
    const request: BuildAreaRequest = {
      centerLat: selection.centerLat,
      centerLon: selection.centerLon,
      sizeKm: selection.sizeKm,
      generatorVersion: GENERATOR_VERSION,
      allowSynthetic,
    };
    report({ progress: 0.02, label: "ЛОКАЛЬНЫЙ КОМПИЛЯТОР", detail: "Подключаем сервис процедурной карты" });
    const response = await fetch(`${this.baseUrl}/api/areas/build`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    }).catch(() => {
      throw new Error("Локальный компилятор не запущен. Запустите игру командой npm run dev.");
    });
    if (!response.ok) throw new Error(await readError(response));
    let job = await response.json() as BuildJob;
    if (job.status !== "ready") job = await this.followJob(job, report);
    if (!job.manifestUrl) throw new Error(job.error || "Компилятор не вернул манифест карты");
    report({ progress: 0.94, label: "ПОТОК ЧАНКОВ", detail: "Загружаем рельеф, объекты и коллайдеры" });
    const manifestResponse = await fetch(absoluteUrl(this.baseUrl, job.manifestUrl));
    if (!manifestResponse.ok) throw new Error("Не удалось загрузить манифест сгенерированной карты");
    const manifest = await manifestResponse.json() as GeneratedAreaManifest;
    if (manifest.schemaVersion !== 2) throw new Error("Устаревший кэш карты. Пересоберите сектор актуальным генератором.");
    manifest.heightmap.url = absoluteUrl(this.baseUrl, manifest.heightmap.url);
    if (manifest.landcover) manifest.landcover.url = absoluteUrl(this.baseUrl, manifest.landcover.url);
    for (const chunk of manifest.chunks) chunk.featuresUrl = absoluteUrl(this.baseUrl, chunk.featuresUrl);
    return manifest;
  }

  private followJob(job: BuildJob, report: (update: CompilerProgress) => void): Promise<BuildJob> {
    return new Promise((resolve, reject) => {
      const events = new EventSource(`${this.baseUrl}/api/builds/${encodeURIComponent(job.id)}/events`);
      const timeout = window.setTimeout(() => {
        events.close();
        reject(new Error("Компиляция большой карты Сочи превысила лимит 10 минут"));
      }, 600_000);
      events.onmessage = (event) => {
        const next = JSON.parse(event.data) as BuildJob;
        report({ progress: Math.min(0.92, Math.max(0.03, next.progress)), label: statusLabel(next.status), detail: next.detail });
        if (next.status === "ready" || next.status === "failed") {
          window.clearTimeout(timeout);
          events.close();
          if (next.status === "failed") reject(new Error(next.error || "Сборка карты завершилась ошибкой"));
          else resolve(next);
        }
      };
      events.onerror = () => {
        window.clearTimeout(timeout);
        events.close();
        reject(new Error("Потеряна связь с локальным компилятором карты"));
      };
    });
  }
}

function absoluteUrl(baseUrl: string, value: string): string {
  return value.startsWith("http://") || value.startsWith("https://") ? value : `${baseUrl}${value}`;
}

function statusLabel(status: BuildJob["status"]): string {
  switch (status) {
    case "queued": return "ОЧЕРЕДЬ СБОРКИ";
    case "fetching": return "РЕАЛЬНЫЕ ГЕОДАННЫЕ";
    case "terrain": return "ПРОЦЕДУРНЫЙ РЕЛЬЕФ";
    case "features": return "ДОРОГИ И ЗДАНИЯ";
    case "packaging": return "УПАКОВКА СЕКТОРА";
    case "ready": return "СЕКТОР ГОТОВ";
    case "failed": return "ОШИБКА КОМПИЛЯЦИИ";
  }
}

async function readError(response: Response): Promise<string> {
  try {
    const body = await response.json() as { detail?: string };
    return body.detail || `Ошибка компилятора ${response.status}`;
  } catch {
    return `Ошибка компилятора ${response.status}`;
  }
}
