import * as THREE from "three";
import type { GeneratedRoad } from "../types";

interface RoadBuffers {
  positions: number[];
  uvs: number[];
  laneMarks: number[];
  indices: number[];
}

let sharedRoadMaterial: THREE.MeshStandardMaterial | null = null;

export function createRoadMesh(
  roads: GeneratedRoad[],
  sampleSurface: (x: number, y: number) => number,
  origin: [number, number],
  anisotropy: number,
): THREE.Mesh | null {
  const buffers: RoadBuffers = { positions: [], uvs: [], laneMarks: [], indices: [] };
  for (const road of roads) appendRoadRibbon(buffers, road, sampleSurface, origin);
  if (buffers.positions.length === 0) return null;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(buffers.positions, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(buffers.uvs, 2));
  geometry.setAttribute("laneMark", new THREE.Float32BufferAttribute(buffers.laneMarks, 1));
  geometry.setIndex(buffers.indices);
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();

  const material = roadMaterial(anisotropy);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = "Continuous terrain-following roads";
  mesh.receiveShadow = true;
  return mesh;
}

function roadMaterial(anisotropy: number): THREE.MeshStandardMaterial {
  if (sharedRoadMaterial) return sharedRoadMaterial;
  const material = new THREE.MeshStandardMaterial({
    map: createAsphaltTexture(anisotropy), color: 0xc5c5c0, roughness: 0.91, metalness: 0.008, side: THREE.DoubleSide,
  });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float laneMark;\nvarying float vLaneMark;")
      .replace("#include <uv_vertex>", "#include <uv_vertex>\nvLaneMark = laneMark;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying float vLaneMark;")
      .replace("#include <map_fragment>", `#include <map_fragment>
        float centerLine = 1.0 - smoothstep(0.012, 0.032, abs(vMapUv.y - 0.5));
        float dash = step(0.46, fract(vMapUv.x * 0.18));
        float edgeWear = smoothstep(0.72, 0.98, abs(vMapUv.y * 2.0 - 1.0));
        float wheelTracks = exp(-pow(abs(vMapUv.y - 0.28) * 18.0, 2.0))
          + exp(-pow(abs(vMapUv.y - 0.72) * 18.0, 2.0));
        diffuseColor.rgb *= 1.0 - edgeWear * 0.12 - wheelTracks * 0.035;
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.88, 0.84, 0.67), centerLine * dash * step(0.5, vLaneMark) * 0.78);
      `);
  };
  material.customProgramCacheKey = () => "aerocart-continuous-road-v3";
  material.userData.aerocartShared = true;
  sharedRoadMaterial = material;
  return material;
}

export function disposeRoadResources(): void {
  if (!sharedRoadMaterial) return;
  sharedRoadMaterial.map?.dispose();
  sharedRoadMaterial.dispose();
  sharedRoadMaterial = null;
}

export function appendRoadRibbon(
  buffers: RoadBuffers,
  road: GeneratedRoad,
  sampleSurface: (x: number, y: number) => number,
  origin: [number, number] = [0, 0],
): void {
  const points = removeDuplicatePoints(road.points);
  if (points.length < 2) return;
  const vertexStart = buffers.positions.length / 3;
  let distance = 0;
  for (let index = 0; index < points.length; index += 1) {
    if (index > 0) distance += Math.hypot(points[index][0] - points[index - 1][0], points[index][1] - points[index - 1][1]);
    const previous = points[Math.max(0, index - 1)];
    const current = points[index];
    const next = points[Math.min(points.length - 1, index + 1)];
    const previousDirection = normalize(current[0] - previous[0], current[1] - previous[1], next[0] - current[0], next[1] - current[1]);
    const nextDirection = normalize(next[0] - current[0], next[1] - current[1], previousDirection[0], previousDirection[1]);
    const previousNormal: [number, number] = [-previousDirection[1], previousDirection[0]];
    const nextNormal: [number, number] = [-nextDirection[1], nextDirection[0]];
    const miterDirection = normalize(
      previousNormal[0] + nextNormal[0], previousNormal[1] + nextNormal[1],
      nextNormal[0], nextNormal[1],
    );
    const denominator = Math.max(0.2, Math.abs(miterDirection[0] * nextNormal[0] + miterDirection[1] * nextNormal[1]));
    const miterLength = Math.min(road.width * 0.9, road.width * 0.5 / denominator);
    const left: [number, number] = [current[0] + miterDirection[0] * miterLength, current[1] + miterDirection[1] * miterLength];
    const right: [number, number] = [current[0] - miterDirection[0] * miterLength, current[1] - miterDirection[1] * miterLength];
    buffers.positions.push(
      left[0] - origin[0], sampleSurface(left[0], left[1]) + 0.34, -(left[1] - origin[1]),
      right[0] - origin[0], sampleSurface(right[0], right[1]) + 0.34, -(right[1] - origin[1]),
    );
    buffers.uvs.push(distance / 6, 0, distance / 6, 1);
    const marked = (road.lanes ?? 0) >= 2 || ["motorway", "trunk", "primary", "secondary"].includes(road.kind) ? 1 : 0;
    buffers.laneMarks.push(marked, marked);
  }
  for (let index = 0; index < points.length - 1; index += 1) {
    const a = vertexStart + index * 2;
    const b = a + 1;
    const c = a + 2;
    const d = a + 3;
    buffers.indices.push(a, b, c, b, d, c);
  }
}

function createAsphaltTexture(anisotropy: number): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  const size = 512;
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable for asphalt material");
  context.fillStyle = "#4a4d4c";
  context.fillRect(0, 0, size, size);
  let state = 0x9e3779b9;
  for (let index = 0; index < 6_000; index += 1) {
    state = Math.imul(state ^ (state >>> 15), 2246822519);
    const x = (state >>> 0) % size;
    state = Math.imul(state ^ (state >>> 13), 3266489917);
    const y = (state >>> 0) % size;
    const lightness = 54 + ((state >>> 24) % 34);
    context.fillStyle = `rgba(${lightness},${lightness + 2},${lightness + 1},.24)`;
    context.fillRect(x, y, 1 + (state & 1), 1 + ((state >>> 1) & 1));
  }
  context.strokeStyle = "rgba(28,31,30,.17)";
  context.lineWidth = 2;
  for (let crack = 0; crack < 28; crack += 1) {
    state = Math.imul(state ^ (state >>> 15), 2246822519);
    const x = (state >>> 0) % size;
    state = Math.imul(state ^ (state >>> 13), 3266489917);
    const y = (state >>> 0) % size;
    context.beginPath();
    context.moveTo(x, y);
    context.lineTo(x + 12 + (crack % 4) * 7, y + 8 - (crack % 3) * 6);
    context.lineTo(x + 21 + (crack % 5) * 5, y + 4 + (crack % 4) * 3);
    context.stroke();
  }
  for (let patch = 0; patch < 12; patch += 1) {
    const x = (patch * 137 + 31) % size;
    const y = (patch * 83 + 57) % size;
    context.fillStyle = patch % 2 === 0 ? "rgba(36,39,38,.11)" : "rgba(112,113,109,.08)";
    context.fillRect(x, y, 34 + (patch % 4) * 9, 14 + (patch % 3) * 7);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = Math.min(16, anisotropy);
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  return texture;
}

function removeDuplicatePoints(points: Array<[number, number]>): Array<[number, number]> {
  return points.filter((point, index) => index === 0 || Math.hypot(point[0] - points[index - 1][0], point[1] - points[index - 1][1]) > 0.05);
}

function normalize(x: number, y: number, fallbackX: number, fallbackY: number): [number, number] {
  const length = Math.hypot(x, y);
  if (length > 0.0001) return [x / length, y / length];
  const fallbackLength = Math.hypot(fallbackX, fallbackY) || 1;
  return [fallbackX / fallbackLength, fallbackY / fallbackLength];
}
