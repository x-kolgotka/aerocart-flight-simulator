import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = resolve(root, "public/models/kite-01.glb");

const positions = new Float32Array([
  // +X
  .5,-.5,-.5, .5,.5,-.5, .5,.5,.5, .5,-.5,.5,
  // -X
  -.5,.5,-.5, -.5,-.5,-.5, -.5,-.5,.5, -.5,.5,.5,
  // +Y
  -.5,.5,-.5, .5,.5,-.5, .5,.5,.5, -.5,.5,.5,
  // -Y
  .5,-.5,-.5, -.5,-.5,-.5, -.5,-.5,.5, .5,-.5,.5,
  // +Z
  -.5,-.5,.5, .5,-.5,.5, .5,.5,.5, -.5,.5,.5,
  // -Z
  -.5,.5,-.5, .5,.5,-.5, .5,-.5,-.5, -.5,-.5,-.5,
]);
const normals = new Float32Array([
  1,0,0, 1,0,0, 1,0,0, 1,0,0,
  -1,0,0, -1,0,0, -1,0,0, -1,0,0,
  0,1,0, 0,1,0, 0,1,0, 0,1,0,
  0,-1,0, 0,-1,0, 0,-1,0, 0,-1,0,
  0,0,1, 0,0,1, 0,0,1, 0,0,1,
  0,0,-1, 0,0,-1, 0,0,-1, 0,0,-1,
]);
const indices = new Uint16Array([
  0,1,2, 0,2,3, 4,5,6, 4,6,7,
  8,9,10, 8,10,11, 12,13,14, 12,14,15,
  16,17,18, 16,18,19, 20,21,22, 20,22,23,
]);

const positionBytes = Buffer.from(positions.buffer);
const normalBytes = Buffer.from(normals.buffer);
const indexBytes = Buffer.from(indices.buffer);
const binary = Buffer.concat([positionBytes, normalBytes, indexBytes]);

const materials = [
  material("Carbon composite", [0.025, 0.065, 0.075, 1], .18, .48),
  material("Ceramic airframe", [0.54, 0.64, 0.64, 1], .12, .58),
  material("Signal cyan", [0.03, 0.74, 0.68, 1], .2, .38, [0.01, .19, .17]),
  material("Optical glass", [0.008, 0.035, 0.045, .86], .62, .1, [0.0, .035, .05], "BLEND"),
  material("Mechanical dark", [0.012, 0.018, 0.021, 1], .72, .34),
  material("Navigation red", [.72, .015, .01, 1], .18, .32, [.6, .005, 0]),
  material("Navigation green", [.01, .64, .28, 1], .18, .32, [0, .48, .12]),
  material("Cargo amber", [1, .45, .035, 1], .14, .6, [.16, .025, 0]),
];

const gltf = {
  asset: { version: "2.0", generator: "AEROCART KITE-01 procedural GLB generator" },
  scene: 0,
  scenes: [{ name: "KITE-01 scene", nodes: [0] }],
  nodes: [
    { name: "KITE-01", children: [1,2,3,4,5,6,7,8,9,10,11,12,13,14,17,18,19,20,21,22,23,24,25,26,27], extras: { lods: ["LOD0", "LOD1", "LOD2"], units: "meters", forward: "+X", up: "+Y" } },
    node("Fuselage", 1, [0,0,0], [10.8,1.45,1.55]),
    node("FuselageSpine", 0, [-.4,.72,0], [7.6,.42,.72]),
    node("MainWing", 1, [.25,.32,0], [3.15,.24,15.2]),
    node("WingSignal", 2, [.35,.48,0], [.34,.08,14.7]),
    node("LeftBoom", 0, [-1.35,-.02,4.3], [7.4,.5,.55]),
    node("RightBoom", 0, [-1.35,-.02,-4.3], [7.4,.5,.55]),
    node("Tailplane", 1, [-4.75,.06,0], [2.3,.2,9.25]),
    node("LeftTail", 1, [-4.8,1.25,4.25], [2.25,2.5,.2]),
    node("RightTail", 1, [-4.8,1.25,-4.25], [2.25,2.5,.2]),
    node("OpticalNose", 3, [5.55,-.12,0], [1.25,1.15,1.15]),
    node("SensorChin", 4, [4.45,-.9,0], [1.15,.58,.75]),
    node("CargoPod", 7, [-.35,-1.0,0], [2.5,.52,1.35]),
    node("PusherMotor", 4, [-5.65,.05,0], [1.2,1.0,1.0]),
    { name: "Propeller", translation: [-6.35,.05,0], children: [15,16] },
    node("PropellerBladeVertical", 4, [0,0,0], [.16,5.4,.32]),
    node("PropellerBladeHorizontal", 4, [0,0,0], [.16,.32,5.4]),
    node("LeftNavLight", 5, [.25,.32,7.75], [.38,.28,.28]),
    node("RightNavLight", 6, [.25,.32,-7.75], [.38,.28,.28]),
    node("TopAntenna", 4, [1.1,1.1,0], [.2,1.1,.18]),
    node("VentralAntenna", 4, [-2.4,-.9,0], [.17,.8,.14]),
    { name: "CargoHardpoint", translation: [-.35,-1.32,0], extras: { anchor: "cargo-release" } },
    { name: "ChaseCamera", translation: [-12,6.5,0], extras: { anchor: "chase-camera" } },
    { name: "FpvCamera", translation: [5.75,-.08,0], extras: { anchor: "fpv-camera" } },
    { name: "CollisionProxies", extras: { boxes: [[0,0,0,5.4,.85,.8],[.25,.32,0,1.6,.18,7.6],[-2.2,0,4.3,3.7,.3,.3],[-2.2,0,-4.3,3.7,.3,.3]] } },
    { name: "LOD0", extras: { distance: 0, triangles: 432 } },
    { name: "LOD1", extras: { distance: 450, triangles: 216 } },
    { name: "LOD2", extras: { distance: 1400, triangles: 72 } },
  ],
  meshes: materials.map((_entry, index) => ({
    name: `Cube material ${index}`,
    primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: index }],
  })),
  materials,
  accessors: [
    { bufferView: 0, componentType: 5126, count: 24, type: "VEC3", min: [-.5,-.5,-.5], max: [.5,.5,.5] },
    { bufferView: 1, componentType: 5126, count: 24, type: "VEC3" },
    { bufferView: 2, componentType: 5123, count: 36, type: "SCALAR", min: [0], max: [23] },
  ],
  bufferViews: [
    { buffer: 0, byteOffset: 0, byteLength: positionBytes.length, target: 34962 },
    { buffer: 0, byteOffset: positionBytes.length, byteLength: normalBytes.length, target: 34962 },
    { buffer: 0, byteOffset: positionBytes.length + normalBytes.length, byteLength: indexBytes.length, target: 34963 },
  ],
  buffers: [{ byteLength: binary.length }],
};

const json = Buffer.from(JSON.stringify(gltf));
const jsonPadding = (4 - (json.length % 4)) % 4;
const binPadding = (4 - (binary.length % 4)) % 4;
const paddedJson = Buffer.concat([json, Buffer.alloc(jsonPadding, 0x20)]);
const paddedBinary = Buffer.concat([binary, Buffer.alloc(binPadding)]);
const totalLength = 12 + 8 + paddedJson.length + 8 + paddedBinary.length;
const header = Buffer.alloc(12);
header.writeUInt32LE(0x46546c67, 0);
header.writeUInt32LE(2, 4);
header.writeUInt32LE(totalLength, 8);
const jsonHeader = Buffer.alloc(8);
jsonHeader.writeUInt32LE(paddedJson.length, 0);
jsonHeader.writeUInt32LE(0x4e4f534a, 4);
const binHeader = Buffer.alloc(8);
binHeader.writeUInt32LE(paddedBinary.length, 0);
binHeader.writeUInt32LE(0x004e4942, 4);

await mkdir(dirname(output), { recursive: true });
await writeFile(output, Buffer.concat([header, jsonHeader, paddedJson, binHeader, paddedBinary]));
process.stdout.write(`Generated ${output}\n`);

function material(name, baseColorFactor, metallicFactor, roughnessFactor, emissiveFactor = [0,0,0], alphaMode = "OPAQUE") {
  return {
    name,
    pbrMetallicRoughness: { baseColorFactor, metallicFactor, roughnessFactor },
    emissiveFactor,
    alphaMode,
    doubleSided: true,
  };
}

function node(name, mesh, translation, scale) {
  return { name, mesh, translation, scale };
}
