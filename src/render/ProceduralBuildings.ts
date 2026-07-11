import * as THREE from "three";
import type { GeneratedBuilding } from "../types";

interface GeometryBuffers {
  positions: number[];
  colors: number[];
  uvs: number[];
}

const FACADE_COLORS = [
  0xb8ad97, 0xc7baa2, 0xa99f8d, 0xb88f72, 0x9b9d91, 0xc6c0b1, 0x8f8173, 0xa9b0a6,
];
const ROOF_COLORS = [0x4d4c48, 0x5a4238, 0x68564a, 0x3f5050, 0x6a6860, 0x704b40];

export function createProceduralBuildings(
  buildings: GeneratedBuilding[],
  sampleSurface: (x: number, y: number) => number,
  anisotropy: number,
): THREE.Group {
  const group = new THREE.Group();
  group.name = "Procedural OSM buildings";
  const walls: GeometryBuffers = { positions: [], colors: [], uvs: [] };
  const roofs: GeometryBuffers = { positions: [], colors: [], uvs: [] };

  for (const building of buildings) {
    const footprint = normalizedFootprint(building);
    if (footprint.length < 3) continue;
    const ground = sampleSurface(building.x, building.y) + 0.12;
    const roofHeight = resolvedRoofHeight(building, footprint);
    const wallHeight = Math.max(3, building.height - roofHeight);
    const wallTop = ground + wallHeight;
    const facadeColor = facadeColorFor(building);
    const roofColor = roofColorFor(building);

    for (let index = 0; index < footprint.length; index += 1) {
      const a = footprint[index];
      const b = footprint[(index + 1) % footprint.length];
      const edgeLength = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (edgeLength < 0.35) continue;
      const bottomA: [number, number, number] = [a[0], ground, -a[1]];
      const bottomB: [number, number, number] = [b[0], ground, -b[1]];
      const topA: [number, number, number] = [a[0], wallTop, -a[1]];
      const topB: [number, number, number] = [b[0], wallTop, -b[1]];
      const u = edgeLength / 6.4;
      const v = wallHeight / 3.15;
      pushTriangle(walls, bottomA, bottomB, topB, facadeColor, [0, 0, u, 0, u, v]);
      pushTriangle(walls, bottomA, topB, topA, facadeColor, [0, 0, u, v, 0, v]);
    }

    if (roofHeight > 0.25 && isConvex(footprint)) {
      const peak: [number, number, number] = [building.x, ground + building.height, -building.y];
      for (let index = 0; index < footprint.length; index += 1) {
        const a = footprint[index];
        const b = footprint[(index + 1) % footprint.length];
        pushTriangle(
          roofs,
          [a[0], wallTop, -a[1]],
          [b[0], wallTop, -b[1]],
          peak,
          roofColor,
          [0, 0, 1, 0, 0.5, 1],
        );
      }
    } else {
      const contour = footprint.map(([x, y]) => new THREE.Vector2(x, y));
      const triangles = THREE.ShapeUtils.triangulateShape(contour, []);
      for (const [aIndex, bIndex, cIndex] of triangles) {
        const a = footprint[aIndex];
        const b = footprint[bIndex];
        const c = footprint[cIndex];
        pushTriangle(
          roofs,
          [a[0], ground + building.height, -a[1]],
          [c[0], ground + building.height, -c[1]],
          [b[0], ground + building.height, -b[1]],
          roofColor,
          [0, 0, 0, 1, 1, 0],
        );
      }
    }
  }

  const wallGeometry = geometryFromBuffers(walls);
  if (wallGeometry) {
    const facadeTexture = createFacadeTexture(anisotropy);
    const wallMaterial = new THREE.MeshStandardMaterial({
      map: facadeTexture,
      vertexColors: true,
      roughness: 0.83,
      metalness: 0.015,
      side: THREE.DoubleSide,
    });
    const wallMesh = new THREE.Mesh(wallGeometry, wallMaterial);
    wallMesh.name = "Batched procedural facades";
    wallMesh.castShadow = true;
    wallMesh.receiveShadow = true;
    group.add(wallMesh);
  }

  const roofGeometry = geometryFromBuffers(roofs);
  if (roofGeometry) {
    const roofMaterial = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.92,
      metalness: 0.01,
      side: THREE.DoubleSide,
    });
    const roofMesh = new THREE.Mesh(roofGeometry, roofMaterial);
    roofMesh.name = "Batched procedural roofs";
    roofMesh.castShadow = true;
    roofMesh.receiveShadow = true;
    group.add(roofMesh);
  }
  return group;
}

function geometryFromBuffers(buffers: GeometryBuffers): THREE.BufferGeometry | null {
  if (buffers.positions.length === 0) return null;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(buffers.positions, 3));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(buffers.colors, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(buffers.uvs, 2));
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
): void {
  buffers.positions.push(...a, ...b, ...c);
  for (let index = 0; index < 3; index += 1) buffers.colors.push(color.r, color.g, color.b);
  buffers.uvs.push(...uvs);
}

function normalizedFootprint(building: GeneratedBuilding): Array<[number, number]> {
  const provided = building.footprint?.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y)) ?? [];
  if (provided.length >= 3) {
    const last = provided[provided.length - 1];
    const first = provided[0];
    return last[0] === first[0] && last[1] === first[1] ? provided.slice(0, -1) : provided;
  }
  const halfWidth = building.width / 2;
  const halfDepth = building.depth / 2;
  const cos = Math.cos(building.rotation);
  const sin = Math.sin(building.rotation);
  return [[-halfWidth, -halfDepth], [halfWidth, -halfDepth], [halfWidth, halfDepth], [-halfWidth, halfDepth]]
    .map(([x, y]) => [building.x + x * cos - y * sin, building.y + x * sin + y * cos]);
}

function resolvedRoofHeight(building: GeneratedBuilding, footprint: Array<[number, number]>): number {
  const shape = building.roofShape ?? "flat";
  if (shape === "flat" || shape === "terrace" || footprint.length > 12) return 0;
  const supplied = building.roofHeight ?? Math.min(building.width, building.depth) * 0.24;
  return THREE.MathUtils.clamp(supplied, 0.8, Math.min(6, building.height * 0.38));
}

function facadeColorFor(building: GeneratedBuilding): THREE.Color {
  const kind = building.kind ?? "yes";
  let palette = FACADE_COLORS;
  if (/industrial|warehouse|hangar|commercial|retail/.test(kind)) palette = [0x858b88, 0x9a9588, 0x777e7c, 0xa59e8c];
  if (/church|cathedral|chapel|mosque|temple/.test(kind)) palette = [0xb8ab91, 0x9c927f, 0xc4bba8];
  if (/apartments|office|hotel/.test(kind)) palette = [0xa59d91, 0xb5aa99, 0x8f9490, 0xb6b2a7];
  return new THREE.Color(palette[Math.floor(hash(building.x, building.y) * palette.length) % palette.length]);
}

function roofColorFor(building: GeneratedBuilding): THREE.Color {
  return new THREE.Color(ROOF_COLORS[Math.floor(hash(building.y, building.x) * ROOF_COLORS.length) % ROOF_COLORS.length]);
}

function createFacadeTexture(anisotropy: number): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 64;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable for procedural facades");
  context.fillStyle = "#ddd7ca";
  context.fillRect(0, 0, 128, 64);
  context.fillStyle = "#26383d";
  context.fillRect(13, 13, 38, 30);
  context.fillRect(77, 13, 38, 30);
  context.fillStyle = "#8ea6a4";
  context.fillRect(17, 17, 30, 4);
  context.fillRect(81, 17, 30, 4);
  context.fillStyle = "#b9b09f";
  context.fillRect(0, 55, 128, 9);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = Math.min(8, anisotropy);
  return texture;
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

function hash(x: number, y: number): number {
  const value = Math.sin(x * 0.0129898 + y * 0.078233) * 43758.5453;
  return value - Math.floor(value);
}
