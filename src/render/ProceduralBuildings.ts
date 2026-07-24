import * as THREE from "three";
import type { GeneratedBuilding, GeneratedPolygon } from "../types";

interface GeometryBuffers {
  positions: number[];
  colors: number[];
  uvs: number[];
  styles: number[];
}

const FACADE_COLORS = [
  0xb9bfbd, 0xa6adab, 0xc5c8c5, 0x929997, 0xb1b5b2, 0x858d8b,
  0xc8cbc8, 0x9ea5a3, 0xb6bab7, 0x8c9391, 0xc0c3c0, 0xa2a8a6,
];
const ROOF_COLORS = [0x4a4f4e, 0x575c5b, 0x626665, 0x3e4545, 0x6d706e, 0x515857, 0x737775, 0x464d50];
let sharedBuildingMaterials: { walls: THREE.MeshStandardMaterial; roofs: THREE.MeshStandardMaterial } | null = null;
let sharedSilhouetteMaterial: THREE.MeshLambertMaterial | null = null;

export function createProceduralBuildings(
  buildings: GeneratedBuilding[],
  sampleSurface: (x: number, y: number) => number,
  anisotropy: number,
  origin: [number, number] = [0, 0],
): THREE.LOD {
  const renderBuildings = removeCoveredParents(buildings);
  const lod = new THREE.LOD();
  lod.name = "Chunked OSM + Overture building LOD";
  lod.position.set(origin[0], 0, -origin[1]);
  lod.addLevel(createDetailedBuildings(renderBuildings, sampleSurface, anisotropy, origin), 0, 0.12);
  lod.addLevel(createBuildingSilhouettes(renderBuildings, sampleSurface, origin), 2200, 0.12);
  lod.addLevel(new THREE.Group(), 6200, 0.08);
  return lod;
}

function createDetailedBuildings(
  buildings: GeneratedBuilding[],
  sampleSurface: (x: number, y: number) => number,
  anisotropy: number,
  origin: [number, number],
): THREE.Group {
  const group = new THREE.Group();
  group.name = "Exact building footprints";
  const walls = emptyBuffers();
  const roofs = emptyBuffers();

  for (const building of buildings) {
    const ground = sampleSurface(building.x, building.y) + 0.14;
    const roofHeight = resolvedRoofHeight(building);
    const wallTop = ground + Math.max(building.minHeight + 2.4, building.height - roofHeight);
    const wallBottom = ground + building.minHeight;
    const facadeColor = facadeColorFor(building);
    const roofColor = roofColorFor(building);
    const facadeStyle = Math.floor(hashString(building.id) * 12);
    const roofStyle = Math.floor(hashString(`${building.id}:roof`) * 8);

    for (const polygon of building.polygons) {
      for (const ring of [polygon.outer, ...polygon.holes]) {
        pushWallRing(walls, ring, wallBottom, wallTop, facadeColor, facadeStyle, origin);
      }
      pushRoof(roofs, building, polygon, ground, wallTop, roofHeight, roofColor, roofStyle, origin);
    }
  }

  const wallGeometry = geometryFromBuffers(walls, "surfaceStyle");
  if (wallGeometry) {
    const wallMesh = new THREE.Mesh(wallGeometry, buildingMaterials(anisotropy).walls);
    wallMesh.name = "Batched exact facades";
    wallMesh.castShadow = false;
    wallMesh.receiveShadow = true;
    group.add(wallMesh);
  }

  const roofGeometry = geometryFromBuffers(roofs, "surfaceStyle");
  if (roofGeometry) {
    const roofMesh = new THREE.Mesh(roofGeometry, buildingMaterials(anisotropy).roofs);
    roofMesh.name = "Batched shaped roofs";
    roofMesh.castShadow = false;
    roofMesh.receiveShadow = true;
    group.add(roofMesh);
  }
  return group;
}

function buildingMaterials(anisotropy: number): { walls: THREE.MeshStandardMaterial; roofs: THREE.MeshStandardMaterial } {
  if (sharedBuildingMaterials) return sharedBuildingMaterials;
  const walls = new THREE.MeshStandardMaterial({
    map: createFacadeAtlas(anisotropy), vertexColors: true, roughness: 0.72, metalness: 0.025, side: THREE.DoubleSide,
  });
  const roofs = new THREE.MeshStandardMaterial({
    map: createRoofAtlas(anisotropy), vertexColors: true, roughness: 0.84, metalness: 0.035, side: THREE.DoubleSide,
  });
  walls.userData.aerocartShared = true;
  roofs.userData.aerocartShared = true;
  patchAtlasMaterial(walls, "surfaceStyle", 4, 4);
  patchAtlasMaterial(roofs, "surfaceStyle", 4, 2);
  sharedBuildingMaterials = { walls, roofs };
  return sharedBuildingMaterials;
}

export function disposeProceduralBuildingResources(): void {
  if (sharedBuildingMaterials) {
    sharedBuildingMaterials.walls.map?.dispose();
    sharedBuildingMaterials.roofs.map?.dispose();
    sharedBuildingMaterials.walls.dispose();
    sharedBuildingMaterials.roofs.dispose();
    sharedBuildingMaterials = null;
  }
  sharedSilhouetteMaterial?.dispose();
  sharedSilhouetteMaterial = null;
}

function createBuildingSilhouettes(
  buildings: GeneratedBuilding[],
  sampleSurface: (x: number, y: number) => number,
  origin: [number, number],
): THREE.Group {
  const group = new THREE.Group();
  const buffers = emptyBuffers();
  for (const building of buildings) {
    const ground = sampleSurface(building.x, building.y) + building.minHeight + 0.14;
    const top = ground + Math.max(2.4, building.height - building.minHeight);
    const color = facadeColorFor(building).lerp(new THREE.Color(0xa3a49e), 0.28);
    for (const polygon of building.polygons) {
      for (const ring of [polygon.outer, ...polygon.holes]) {
        pushWallRing(buffers, ring, ground, top, color, 0, origin);
      }
      pushFlatRoof(buffers, polygon, top, color, origin);
    }
  }
  const geometry = geometryFromBuffers(buffers, "surfaceStyle");
  if (!geometry) return group;
  sharedSilhouetteMaterial ??= new THREE.MeshLambertMaterial({
    color: 0xffffff,
    vertexColors: true,
    fog: true,
    side: THREE.DoubleSide,
  });
  sharedSilhouetteMaterial.userData.aerocartShared = true;
  const mesh = new THREE.Mesh(geometry, sharedSilhouetteMaterial);
  mesh.receiveShadow = false;
  mesh.name = "Medium exact-footprint buildings";
  group.add(mesh);
  return group;
}

function pushFlatRoof(
  buffers: GeometryBuffers,
  polygon: GeneratedPolygon,
  top: number,
  color: THREE.Color,
  origin: [number, number],
): void {
  const contours = [polygon.outer, ...polygon.holes];
  const vectors = contours.map((ring) => ring.map(([x, y]) => new THREE.Vector2(x, y)));
  const triangles = THREE.ShapeUtils.triangulateShape(vectors[0], vectors.slice(1));
  const flattened = contours.flat();
  for (const [aIndex, bIndex, cIndex] of triangles) {
    const a = flattened[aIndex];
    const b = flattened[bIndex];
    const c = flattened[cIndex];
    pushTriangle(
      buffers,
      point(a, top, origin),
      point(c, top, origin),
      point(b, top, origin),
      color,
      [0, 0, 1, 0, 0, 1],
      0,
    );
  }
}

function pushWallRing(
  buffers: GeometryBuffers,
  ring: Array<[number, number]>,
  bottom: number,
  top: number,
  color: THREE.Color,
  style: number,
  origin: [number, number],
): void {
  for (let index = 0; index < ring.length; index += 1) {
    const a = ring[index];
    const b = ring[(index + 1) % ring.length];
    const edgeLength = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (edgeLength < 0.25) continue;
    const bottomA = point(a, bottom, origin);
    const bottomB = point(b, bottom, origin);
    const topA = point(a, top, origin);
    const topB = point(b, top, origin);
    const u = edgeLength / 6.4;
    const v = Math.max(1, (top - bottom) / 3.15);
    pushTriangle(buffers, bottomA, bottomB, topB, color, [0, 0, u, 0, u, v], style);
    pushTriangle(buffers, bottomA, topB, topA, color, [0, 0, u, v, 0, v], style);
  }
}

function pushRoof(
  buffers: GeometryBuffers,
  building: GeneratedBuilding,
  polygon: GeneratedPolygon,
  ground: number,
  wallTop: number,
  roofHeight: number,
  color: THREE.Color,
  style: number,
  origin: [number, number],
): void {
  const shape = building.roofShape?.toLowerCase() ?? "flat";
  const canShape = polygon.holes.length === 0 && isConvex(polygon.outer) && polygon.outer.length <= 12;
  if (roofHeight > 0.25 && canShape && shape === "pyramidal") {
    const peak = point([building.x, building.y], ground + building.height, origin);
    pushRoofFan(buffers, polygon.outer, wallTop, [peak], color, style, origin);
    return;
  }
  if (roofHeight > 0.25 && canShape && ["gabled", "hipped"].includes(shape)) {
    const angle = roofAngle(building);
    const ridgeHalf = Math.max(0.4, building.width * (shape === "hipped" ? 0.27 : 0.42));
    const ridgeA = point([
      building.x - Math.cos(angle) * ridgeHalf,
      building.y - Math.sin(angle) * ridgeHalf,
    ], ground + building.height, origin);
    const ridgeB = point([
      building.x + Math.cos(angle) * ridgeHalf,
      building.y + Math.sin(angle) * ridgeHalf,
    ], ground + building.height, origin);
    pushRoofFan(buffers, polygon.outer, wallTop, [ridgeA, ridgeB], color, style, origin);
    return;
  }

  const contours = [polygon.outer, ...polygon.holes];
  const vectors = contours.map((ring) => ring.map(([x, y]) => new THREE.Vector2(x, y)));
  const triangles = THREE.ShapeUtils.triangulateShape(vectors[0], vectors.slice(1));
  const flattened = contours.flat();
  const direction = roofAngle(building) + Math.PI / 2;
  const projections = flattened.map(([x, y]) => x * Math.cos(direction) + y * Math.sin(direction));
  const minProjection = Math.min(...projections);
  const projectionRange = Math.max(0.001, Math.max(...projections) - minProjection);
  const topFor = (index: number): number => {
    if (shape !== "skillion" || roofHeight <= 0.25) return ground + building.height;
    return wallTop + roofHeight * ((projections[index] - minProjection) / projectionRange);
  };
  for (const [aIndex, bIndex, cIndex] of triangles) {
    const a = flattened[aIndex];
    const b = flattened[bIndex];
    const c = flattened[cIndex];
    pushTriangle(
      buffers,
      point(a, topFor(aIndex), origin),
      point(c, topFor(cIndex), origin),
      point(b, topFor(bIndex), origin),
      color,
      roofUvs(a, c, b),
      style,
    );
  }
}

function pushRoofFan(
  buffers: GeometryBuffers,
  outer: Array<[number, number]>,
  wallTop: number,
  ridge: Array<[number, number, number]>,
  color: THREE.Color,
  style: number,
  origin: [number, number],
): void {
  for (let index = 0; index < outer.length; index += 1) {
    const a = outer[index];
    const b = outer[(index + 1) % outer.length];
    const midpointX = (a[0] + b[0]) / 2 - origin[0];
    const midpointZ = -((a[1] + b[1]) / 2 - origin[1]);
    const peak = ridge.reduce((nearest, candidate) =>
      Math.hypot(candidate[0] - midpointX, candidate[2] - midpointZ)
        < Math.hypot(nearest[0] - midpointX, nearest[2] - midpointZ) ? candidate : nearest,
    );
    pushTriangle(buffers, point(a, wallTop, origin), point(b, wallTop, origin), peak, color, [0, 0, 1, 0, 0.5, 1], style);
  }
}

function geometryFromBuffers(buffers: GeometryBuffers, styleAttribute: string): THREE.BufferGeometry | null {
  if (buffers.positions.length === 0) return null;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(buffers.positions, 3));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(buffers.colors, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(buffers.uvs, 2));
  geometry.setAttribute(styleAttribute, new THREE.Float32BufferAttribute(buffers.styles, 1));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

function pushTriangle(
  buffers: GeometryBuffers,
  a: [number, number, number],
  b: [number, number, number],
  c: [number, number, number],
  color: THREE.Color,
  uvs: [number, number, number, number, number, number],
  style: number,
): void {
  buffers.positions.push(...a, ...b, ...c);
  for (let index = 0; index < 3; index += 1) {
    buffers.colors.push(color.r, color.g, color.b);
    buffers.styles.push(style);
  }
  buffers.uvs.push(...uvs);
}

function patchAtlasMaterial(material: THREE.MeshStandardMaterial, attribute: string, columns: number, rows: number): void {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", `#include <common>\nattribute float ${attribute};\nvarying float vSurfaceStyle;`)
      .replace("#include <uv_vertex>", `#include <uv_vertex>\nvSurfaceStyle = ${attribute};`);
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying float vSurfaceStyle;")
      .replace("#include <map_fragment>", `
        float atlasIndex = floor(vSurfaceStyle + 0.5);
        vec2 atlasCell = vec2(mod(atlasIndex, ${columns.toFixed(1)}), floor(atlasIndex / ${columns.toFixed(1)}));
        vec2 atlasUv = (fract(vMapUv) + atlasCell) / vec2(${columns.toFixed(1)}, ${rows.toFixed(1)});
        vec4 sampledDiffuseColor = texture2D(map, atlasUv);
        diffuseColor *= sampledDiffuseColor;
      `);
  };
  material.customProgramCacheKey = () => `aerocart-atlas-${attribute}-${columns}x${rows}`;
}

function createFacadeAtlas(anisotropy: number): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1024;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable for facade atlas");
  context.scale(0.5, 0.5);
  for (let style = 0; style < 16; style += 1) {
    const x = (style % 4) * 512;
    const y = Math.floor(style / 4) * 512;
    context.fillStyle = ["#d4d7d4", "#bec3c1", "#aeb4b2", "#c7cac7"][style % 4];
    context.fillRect(x, y, 512, 512);
    if (style % 3 === 1) {
      context.strokeStyle = "rgba(54,61,60,.23)";
      context.lineWidth = 3;
      for (let row = 18; row < 512; row += 28) {
        context.beginPath();
        context.moveTo(x, y + row);
        context.lineTo(x + 512, y + row);
        context.stroke();
        const offset = Math.floor(row / 28) % 2 === 0 ? 0 : 30;
        for (let column = offset; column < 512; column += 60) {
          context.beginPath();
          context.moveTo(x + column, y + row - 28);
          context.lineTo(x + column, y + row);
          context.stroke();
        }
      }
    }
    const columns = 2 + (style % 3);
    const margin = 42 + (style % 2) * 18;
    const gap = 24;
    const windowWidth = (512 - margin * 2 - gap * (columns - 1)) / columns;
    for (let column = 0; column < columns; column += 1) {
      const wx = x + margin + column * (windowWidth + gap);
      context.fillStyle = style % 4 === 3 ? "#354044" : "#293539";
      context.fillRect(wx, y + 100, windowWidth, 280);
      context.fillStyle = "rgba(165,205,211,.38)";
      context.fillRect(wx + 12, y + 112, windowWidth - 24, 22);
      context.fillStyle = "rgba(13,24,28,.65)";
      context.fillRect(wx + windowWidth / 2 - 5, y + 100, 10, 280);
    }
    context.fillStyle = "rgba(52,58,57,.28)";
    context.fillRect(x, y + 446, 512, 66);
    context.fillStyle = "rgba(255,255,255,.08)";
    context.fillRect(x, y, 512, 8);
  }
  return configureAtlas(canvas, anisotropy);
}

function createRoofAtlas(anisotropy: number): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1024;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable for roof atlas");
  context.scale(0.5, 0.5);
  for (let style = 0; style < 8; style += 1) {
    const x = (style % 4) * 512;
    const y = Math.floor(style / 4) * 1024;
    context.fillStyle = ["#555b5a", "#454b4b", "#626665", "#4d5454"][style % 4];
    context.fillRect(x, y, 512, 1024);
    context.strokeStyle = style % 2 ? "rgba(30,22,20,.35)" : "rgba(230,220,200,.12)";
    context.lineWidth = 5;
    const spacing = 36 + (style % 3) * 10;
    for (let py = y; py < y + 1024; py += spacing) {
      context.beginPath();
      context.moveTo(x, py);
      context.lineTo(x + 512, py + (style % 2 ? 16 : 0));
      context.stroke();
    }
  }
  return configureAtlas(canvas, anisotropy);
}

function configureAtlas(canvas: HTMLCanvasElement, anisotropy: number): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.anisotropy = Math.min(8, anisotropy);
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  return texture;
}

function removeCoveredParents(buildings: GeneratedBuilding[]): GeneratedBuilding[] {
  const childParents = new Set(buildings.map((building) => building.parentId).filter(Boolean));
  return buildings.filter((building) => !(building.hasParts && childParents.has(building.id)));
}

function emptyBuffers(): GeometryBuffers {
  return { positions: [], colors: [], uvs: [], styles: [] };
}

function point(coordinate: [number, number], height: number, origin: [number, number]): [number, number, number] {
  return [coordinate[0] - origin[0], height, -(coordinate[1] - origin[1])];
}

function roofUvs(a: [number, number], b: [number, number], c: [number, number]): [number, number, number, number, number, number] {
  return [a[0] / 8, a[1] / 8, b[0] / 8, b[1] / 8, c[0] / 8, c[1] / 8];
}

function resolvedRoofHeight(building: GeneratedBuilding): number {
  const shape = building.roofShape ?? "flat";
  if (shape === "flat" || shape === "terrace") return 0;
  const supplied = building.roofHeight ?? Math.min(building.width, building.depth) * 0.24;
  return THREE.MathUtils.clamp(supplied, 0.8, Math.min(8, (building.height - building.minHeight) * 0.38));
}

function roofAngle(building: GeneratedBuilding): number {
  return building.roofDirection === undefined
    ? building.rotation
    : THREE.MathUtils.degToRad(90 - building.roofDirection);
}

function facadeColorFor(building: GeneratedBuilding): THREE.Color {
  const kind = building.kind ?? "yes";
  let palette = FACADE_COLORS;
  if (/industrial|warehouse|hangar|commercial|retail/.test(kind)) palette = [0x858d8b, 0x989e9c, 0x777f7d, 0xa5aaa7];
  if (/church|cathedral|chapel|mosque|temple/.test(kind)) palette = [0xb7bbb7, 0x9b9f9c, 0xc3c6c2];
  if (/apartments|office|hotel/.test(kind)) palette = [0xa5aaa7, 0xb4b8b4, 0x8e9593, 0xb7bab6];
  return new THREE.Color(palette[Math.floor(hashString(building.id) * palette.length) % palette.length]);
}

function roofColorFor(building: GeneratedBuilding): THREE.Color {
  return new THREE.Color(ROOF_COLORS[Math.floor(hashString(`${building.id}:roof`) * ROOF_COLORS.length) % ROOF_COLORS.length]);
}

function isConvex(points: Array<[number, number]>): boolean {
  let sign = 0;
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index];
    const b = points[(index + 1) % points.length];
    const c = points[(index + 2) % points.length];
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(cross) < 0.001) continue;
    const nextSign = Math.sign(cross);
    if (sign !== 0 && nextSign !== sign) return false;
    sign = nextSign;
  }
  return true;
}

function hashString(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 0xffffffff;
}
