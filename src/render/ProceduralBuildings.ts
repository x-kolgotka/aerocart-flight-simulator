import * as THREE from "three";
import type { GeneratedBuilding, GeneratedPolygon } from "../types";

interface GeometryBuffers {
  positions: number[];
  colors: number[];
  uvs: number[];
  styles: number[];
}

const FACADE_COLORS = [
  0xb7b5ae, 0xa8aaa6, 0xc3c0b7, 0x959994, 0xb4afa5, 0x8b918e,
  0xc9c7c0, 0xa4a19a, 0xb7b9b5, 0x97938c, 0xc0bbb2, 0xa5aaa7,
];
const ROOF_COLORS = [0x4a4f4e, 0x575957, 0x67645f, 0x3f4545, 0x716a60, 0x555856, 0x77736c, 0x484c4e];
let sharedBuildingMaterials: { walls: THREE.MeshStandardMaterial; roofs: THREE.MeshStandardMaterial } | null = null;
let sharedSilhouetteMaterials: { walls: THREE.MeshLambertMaterial; roofs: THREE.MeshLambertMaterial } | null = null;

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
  const detailed = createDetailedBuildings(renderBuildings, sampleSurface, anisotropy, origin);
  lod.addLevel(detailed, 0, 0.12);
  lod.addLevel(createBuildingSilhouettes(detailed, anisotropy), 1400, 0.12);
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
    const facadeStyle = facadeStyleFor(building);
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
    map: createFacadeAtlas(anisotropy), vertexColors: true, roughness: 0.68, metalness: 0.018, side: THREE.DoubleSide,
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
  if (sharedSilhouetteMaterials) {
    sharedSilhouetteMaterials.walls.dispose();
    sharedSilhouetteMaterials.roofs.dispose();
    sharedSilhouetteMaterials = null;
  }
  if (sharedBuildingMaterials) {
    sharedBuildingMaterials.walls.map?.dispose();
    sharedBuildingMaterials.roofs.map?.dispose();
    sharedBuildingMaterials.walls.dispose();
    sharedBuildingMaterials.roofs.dispose();
    sharedBuildingMaterials = null;
  }
}

function createBuildingSilhouettes(
  detailed: THREE.Group,
  anisotropy: number,
): THREE.Group {
  const group = new THREE.Group();
  const materials = silhouetteMaterials(anisotropy);
  const detailedWalls = detailed.getObjectByName("Batched exact facades");
  if (detailedWalls instanceof THREE.Mesh) {
    const mesh = new THREE.Mesh(detailedWalls.geometry, materials.walls);
    mesh.receiveShadow = false;
    mesh.name = "Medium shared-geometry textured facades";
    group.add(mesh);
  }
  const detailedRoofs = detailed.getObjectByName("Batched shaped roofs");
  if (detailedRoofs instanceof THREE.Mesh) {
    const mesh = new THREE.Mesh(detailedRoofs.geometry, materials.roofs);
    mesh.receiveShadow = false;
    mesh.name = "Medium shared-geometry shaped roofs";
    group.add(mesh);
  }
  return group;
}

function silhouetteMaterials(anisotropy: number): {
  walls: THREE.MeshLambertMaterial;
  roofs: THREE.MeshLambertMaterial;
} {
  if (sharedSilhouetteMaterials) return sharedSilhouetteMaterials;
  const detailed = buildingMaterials(anisotropy);
  const walls = new THREE.MeshLambertMaterial({
    map: detailed.walls.map,
    color: 0xc2c6c2,
    vertexColors: true,
    fog: true,
    side: THREE.DoubleSide,
  });
  const roofs = new THREE.MeshLambertMaterial({
    color: 0xb0b1ad,
    vertexColors: true,
    fog: true,
    side: THREE.DoubleSide,
  });
  walls.userData.aerocartShared = true;
  roofs.userData.aerocartShared = true;
  patchAtlasMaterial(walls, "surfaceStyle", 4, 4);
  sharedSilhouetteMaterials = { walls, roofs };
  return sharedSilhouetteMaterials;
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
    const edgeX = (b[0] - a[0]) / edgeLength;
    const edgeY = (b[1] - a[1]) / edgeLength;
    const directionalShade = 0.76 + Math.abs(-edgeY * 0.52 + edgeX * 0.85) * 0.24;
    const bottomColor = color.clone().multiplyScalar(directionalShade * 0.82);
    const topColor = color.clone().multiplyScalar(directionalShade * 1.04);
    pushTriangle(
      buffers,
      bottomA,
      bottomB,
      topB,
      [bottomColor, bottomColor, topColor],
      [0, 0, u, 0, u, v],
      style,
    );
    pushTriangle(
      buffers,
      bottomA,
      topB,
      topA,
      [bottomColor, topColor, topColor],
      [0, 0, u, v, 0, v],
      style,
    );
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
  color: THREE.Color | [THREE.Color, THREE.Color, THREE.Color],
  uvs: [number, number, number, number, number, number],
  style: number,
): void {
  buffers.positions.push(...a, ...b, ...c);
  const colors = Array.isArray(color) ? color : [color, color, color];
  for (const vertexColor of colors) {
    buffers.colors.push(vertexColor.r, vertexColor.g, vertexColor.b);
    buffers.styles.push(style);
  }
  buffers.uvs.push(...uvs);
}

function patchAtlasMaterial(
  material: THREE.MeshStandardMaterial | THREE.MeshLambertMaterial,
  attribute: string,
  columns: number,
  rows: number,
): void {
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
  canvas.width = canvas.height = 2048;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable for facade atlas");
  for (let style = 0; style < 16; style += 1) {
    const x = (style % 4) * 512;
    const y = Math.floor(style / 4) * 512;
    const basePalette = style < 4
      ? ["#d4cbbb", "#bbc1b9", "#c8b8ab", "#c4c7c1"]
      : style < 8
        ? ["#b7b3aa", "#cbc6bb", "#9e9c98", "#bdb1a7"]
        : ["#a8aeac", "#b6b7b1", "#999e9c", "#b8b3aa"];
    context.fillStyle = basePalette[style % 4];
    context.fillRect(x, y, 512, 512);
    if (style % 3 === 1) {
      context.strokeStyle = style % 2 === 0 ? "rgba(68,60,54,.28)" : "rgba(98,65,54,.3)";
      context.lineWidth = 2;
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
    if (style % 5 === 2) {
      context.strokeStyle = "rgba(65,70,69,.18)";
      context.lineWidth = 4;
      for (let seam = 0; seam < 512; seam += 84) {
        context.beginPath();
        context.moveTo(x + seam, y);
        context.lineTo(x + seam, y + 512);
        context.stroke();
      }
    }
    const columns = 2 + (style % 3);
    const margin = 42 + (style % 2) * 18;
    const gap = 24;
    const windowWidth = (512 - margin * 2 - gap * (columns - 1)) / columns;
    const windowTop = style < 4 ? 152 : style < 8 ? 124 : 100;
    const windowHeight = style < 4 ? 168 : style < 8 ? 214 : 280;
    for (let column = 0; column < columns; column += 1) {
      const wx = x + margin + column * (windowWidth + gap);
      context.fillStyle = style % 4 === 3 ? "#354044" : "#293539";
      context.fillRect(wx, y + windowTop, windowWidth, windowHeight);
      context.fillStyle = style % 5 === 0 ? "rgba(218,179,117,.34)" : "rgba(163,201,210,.4)";
      context.fillRect(wx + 10, y + windowTop + 12, windowWidth - 20, 25);
      context.fillStyle = "rgba(13,24,28,.65)";
      if (style % 2 === 0) {
        context.fillRect(wx + windowWidth / 2 - 4, y + windowTop, 8, windowHeight);
      }
      context.fillStyle = "rgba(225,225,214,.38)";
      context.fillRect(wx - 5, y + windowTop + windowHeight + 5, windowWidth + 10, 8);
    }
    if (style >= 4 && style < 8) {
      // Residential blocks: continuous balcony slabs and darker recessed bands.
      for (const balconyY of [142, 236, 330, 424]) {
        context.fillStyle = "rgba(38,43,42,.34)";
        context.fillRect(x + 18, y + balconyY - 10, 476, 18);
        context.fillStyle = "rgba(215,215,205,.58)";
        context.fillRect(x + 10, y + balconyY + 8, 492, 11);
        context.strokeStyle = "rgba(30,34,34,.55)";
        context.lineWidth = 3;
        context.strokeRect(x + 22, y + balconyY - 5, 468, 13);
      }
    } else if (style >= 8 && style < 12) {
      // Office/hotel curtain walls: the façade reads differently even from the
      // medium LOD because the grid occupies the full atlas tile.
      context.fillStyle = ["#26383e", "#2d3d41", "#303b3e", "#24343a"][style - 8];
      context.fillRect(x + 18, y + 48, 476, 382);
      context.strokeStyle = "rgba(190,207,207,.42)";
      context.lineWidth = 4;
      for (let gridX = 34; gridX < 500; gridX += 54 + (style % 2) * 12) {
        context.beginPath();
        context.moveTo(x + gridX, y + 48);
        context.lineTo(x + gridX, y + 430);
        context.stroke();
      }
      for (let gridY = 78; gridY < 430; gridY += 48) {
        context.beginPath();
        context.moveTo(x + 18, y + gridY);
        context.lineTo(x + 494, y + gridY);
        context.stroke();
      }
      context.fillStyle = "rgba(168,208,214,.18)";
      context.fillRect(x + 30, y + 62, 24, 350);
    } else if (style >= 12) {
      // Warehouses and industrial sheds: broad metal/concrete panels with
      // clerestory windows and loading doors instead of apartment windows.
      context.fillStyle = ["#9a9c97", "#858b89", "#a5a39c", "#777e7c"][style - 12];
      context.fillRect(x, y + 32, 512, 414);
      context.strokeStyle = "rgba(47,53,52,.28)";
      context.lineWidth = 4;
      for (let panelX = 0; panelX <= 512; panelX += 64 + (style % 2) * 16) {
        context.beginPath();
        context.moveTo(x + panelX, y + 32);
        context.lineTo(x + panelX, y + 446);
        context.stroke();
      }
      for (let bay = 0; bay < 3; bay += 1) {
        const bayX = x + 34 + bay * 164;
        context.fillStyle = "#303837";
        context.fillRect(bayX, y + 244, 118, 174);
        context.fillStyle = "rgba(184,203,202,.3)";
        context.fillRect(bayX + 10, y + 76, 108, 44);
      }
    }
    if (style % 4 === 2) {
      context.fillStyle = "rgba(54,57,55,.3)";
      context.fillRect(x, y + 78, 512, 14);
      context.fillRect(x, y + 397, 512, 12);
    }
    let state = (style + 1) * 0x9e3779b9;
    for (let grain = 0; grain < 900; grain += 1) {
      state = Math.imul(state ^ (state >>> 15), 2246822519);
      const gx = x + ((state >>> 0) % 512);
      state = Math.imul(state ^ (state >>> 13), 3266489917);
      const gy = y + ((state >>> 0) % 512);
      const shade = 56 + ((state >>> 24) % 80);
      context.fillStyle = `rgba(${shade},${shade},${shade - 2},.035)`;
      context.fillRect(gx, gy, 2, 2);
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
  canvas.width = canvas.height = 2048;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable for roof atlas");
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
  texture.anisotropy = Math.min(16, anisotropy);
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
  const supplied = parseSourceColor(building.facadeColor);
  if (supplied) return supplied;
  const kind = building.kind ?? "yes";
  let palette = FACADE_COLORS;
  if (/industrial|warehouse|hangar|commercial|retail/.test(kind)) palette = [0x858b89, 0x999b96, 0x737a78, 0xa7a59e];
  if (/church|cathedral|chapel|mosque|temple/.test(kind)) palette = [0xb9b6ae, 0xa39d93, 0xc6c1b7];
  if (/apartments|office|hotel/.test(kind)) palette = [0xa4a6a2, 0xb5b2aa, 0x909492, 0xb9b5ad];
  if (/house|residential|detached|terrace/.test(kind)) palette = [0xbcb6aa, 0xa9aaa5, 0xc4c0b7, 0xa89183, 0xb09e92];
  return new THREE.Color(palette[Math.floor(hashString(building.id) * palette.length) % palette.length]);
}

function roofColorFor(building: GeneratedBuilding): THREE.Color {
  const supplied = parseSourceColor(building.roofColor);
  if (supplied) return supplied;
  return new THREE.Color(ROOF_COLORS[Math.floor(hashString(`${building.id}:roof`) * ROOF_COLORS.length) % ROOF_COLORS.length]);
}

function facadeStyleFor(building: GeneratedBuilding): number {
  const hash = Math.floor(hashString(`${building.id}:facade`) * 4) % 4;
  const kind = (building.kind ?? "").toLowerCase();
  if (/industrial|warehouse|hangar|factory|shed/.test(kind)) return 12 + hash;
  if (/office|commercial|retail|hotel/.test(kind)) return 8 + hash;
  if (/apartments|residential|dormitory/.test(kind)) return 4 + hash;
  if (building.height >= 28 || (building.levels ?? 0) >= 8) return 4 + hash;
  if (
    building.height <= 16
    && Math.max(building.width, building.depth) / Math.max(1, Math.min(building.width, building.depth)) >= 2.8
  ) return 12 + hash;
  return hash;
}

function parseSourceColor(value: string | undefined): THREE.Color | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  const named: Record<string, string> = {
    grey: "#8c8c88",
    gray: "#8c8c88",
    white: "#d4d1c8",
    beige: "#b8aa94",
    brown: "#8d7463",
    brick: "#9b7464",
    red: "#9a6c61",
  };
  const style = named[normalized] ?? normalized;
  if (!/^#[0-9a-f]{3,8}$/i.test(style) && !/^rgb/i.test(style)) return null;
  try {
    return new THREE.Color().setStyle(style);
  } catch {
    return null;
  }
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
