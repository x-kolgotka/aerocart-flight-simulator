# AEROCART // Procedural Field Test

Браузерная миссия грузового БПЛА над процедурно собранным реальным участком 20 × 20 км. Cesium используется только для выбора координат; во время полёта локальный Three.js-рендер показывает рельеф Copernicus, биомы ESA WorldCover и объекты OpenStreetMap.

## Запуск

Понадобятся Node.js, `npm` и [`uv`](https://docs.astral.sh/uv/). Одна команда запускает Vite и локальный FastAPI-компилятор:

```bash
npm install
uv sync --project server --dev
npm run generate:aircraft
npm run dev
```

Откройте `http://127.0.0.1:5173`. Первый участок скачивает исходные геоданные и сохраняется в `server/data/generated`; повторный запуск использует кэш.

Токен Cesium ion необязателен и используется только для поиска мест по названию. Без него остаются глобус, выбор кликом и поиск по координатам:

```dotenv
VITE_CESIUM_ION_TOKEN=your_token_here
```

## Что генерируется

- heightfield 641 × 641 из Copernicus GLO-30 с fallback на GLO-90;
- 400 бесшовных чанков по 1 км;
- классы поверхности ESA WorldCover;
- дороги, здания и вода OpenStreetMap;
- процедурные PBR-материалы, растительность и локальные коллайдеры;
- детерминированный маршрут, точка старта и зона доставки.

Если внешние источники недоступны, кнопка автономного рельефа создаёт локальную terrain-only карту. Copernicus и WorldCover могут использовать fallback независимо от OSM.

## БПЛА и управление

`AEROCART KITE-01` — самолётный грузовой БПЛА с задним винтом, оптическим модулем и грузовым узлом.

- `W / S` — тангаж
- `A / D` — крен
- `Q / E` — рыскание
- `Shift / Ctrl` — тяга
- `Space` — сброс контейнера
- `C` — chase / FPV optics
- `R` — повтор миссии
- `Esc` — пауза

## Архитектура

- `server/aerocart_compiler` — FastAPI, загрузка GIS-данных, ENU-проекция, кэш и SSE-прогресс.
- `src/render/CesiumWorld.ts` — лёгкий глобус выбора.
- `src/render/ThreeFlightWorld.ts` — Three.js, чанки, instancing, камеры и Rapier-запросы столкновений.
- `src/simulation` — независимая физика БПЛА и груза на 60 Гц.
- `scripts/generate-aircraft.mjs` — детерминированный GLB `KITE-01`.

## Проверка

```bash
npm run test:all
npm run build
```

Атрибуции остаются видимыми в HUD: © OpenStreetMap contributors, Copernicus DEM и ESA WorldCover.
