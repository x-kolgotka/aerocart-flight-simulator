import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DoubleSide,
  Group,
  Mesh,
  MeshStandardMaterial,
  Scene,
  SphereGeometry,
} from "three";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";

const root = resolve(import.meta.dirname, "..");
const outputDirectory = resolve(root, "public/models");
const shahedSource = process.env.SHAHED_STL ?? "/private/tmp/shahed-136.stl";

class NodeFileReader {
  result = null;
  onload = null;
  onloadend = null;
  onerror = null;

  readAsArrayBuffer(blob) {
    blob.arrayBuffer()
      .then((buffer) => {
        this.result = buffer;
        this.onload?.({ target: this });
        this.onloadend?.({ target: this });
      })
      .catch((error) => this.onerror?.(error));
  }

  readAsDataURL(blob) {
    blob.arrayBuffer()
      .then((buffer) => {
        this.result = `data:${blob.type};base64,${Buffer.from(buffer).toString("base64")}`;
        this.onload?.({ target: this });
        this.onloadend?.({ target: this });
      })
      .catch((error) => this.onerror?.(error));
  }
}

globalThis.FileReader ??= NodeFileReader;

const material = (name, color, roughness, metalness = 0) => new MeshStandardMaterial({
  name,
  color: new Color(color),
  roughness,
  metalness,
  side: DoubleSide,
});

const shadeAircraft = material("SHAHED composite · chalk", 0xc8c4b8, 0.78, 0.03);
const darkAircraft = material("GERAN composite · carbon", 0x262923, 0.72, 0.05);
const flamingoBody = material("FP-5 body · military grey", 0x6d7168, 0.73, 0.08);
const flamingoNose = material("FP-5 prototype nose · muted pink", 0xb65368, 0.66, 0.04);
const engineMetal = material("AI-25 nacelle", 0x747871, 0.44, 0.48);
const engineDark = material("AI-25 intake", 0x151918, 0.36, 0.18);

function parseShahedStl(buffer, cellSize = 0.035) {
  if (buffer.length < 84) throw new Error("Shahed STL is too small");
  const triangleCount = buffer.readUInt32LE(80);
  if (84 + triangleCount * 50 > buffer.length) throw new Error("Only binary STL is supported");

  const rawMin = [-3.9412176609039307, -0.8494176864624023, -3.74147629737854];
  const rawMax = [3.931809663772583, 0.8462675213813782, 4.255891799926758];
  const center = rawMin.map((value, axis) => (value + rawMax[axis]) / 2);
  const scale = [
    2.5 / (rawMax[0] - rawMin[0]),
    0.8 / (rawMax[1] - rawMin[1]),
    3.5 / (rawMax[2] - rawMin[2]),
  ];
  const cells = new Map();
  const sums = [];
  const indices = [];

  for (let triangle = 0; triangle < triangleCount; triangle += 1) {
    const triangleIndices = [];
    const start = 84 + triangle * 50 + 12;
    for (let corner = 0; corner < 3; corner += 1) {
      const offset = start + corner * 12;
      const rawX = buffer.readFloatLE(offset);
      const rawY = buffer.readFloatLE(offset + 4);
      const rawZ = buffer.readFloatLE(offset + 8);
      // The source STL uses -Z for the nose, Y for height and X for span.
      // AEROCART uses +X forward, +Y up and Z as the lateral axis.
      const position = [
        -(rawZ - center[2]) * scale[2],
        (rawY - center[1]) * scale[1],
        (rawX - center[0]) * scale[0],
      ];
      const key = position.map((value) => Math.round(value / cellSize)).join(",");
      let index = cells.get(key);
      if (index === undefined) {
        index = sums.length;
        cells.set(key, index);
        sums.push([position[0], position[1], position[2], 1]);
      } else {
        const sum = sums[index];
        sum[0] += position[0];
        sum[1] += position[1];
        sum[2] += position[2];
        sum[3] += 1;
      }
      triangleIndices.push(index);
    }
    if (
      triangleIndices[0] !== triangleIndices[1]
      && triangleIndices[1] !== triangleIndices[2]
      && triangleIndices[0] !== triangleIndices[2]
    ) {
      indices.push(...triangleIndices);
    }
  }

  const positions = new Float32Array(sums.length * 3);
  sums.forEach((sum, index) => {
    positions[index * 3] = sum[0] / sum[3];
    positions[index * 3 + 1] = sum[1] / sum[3];
    positions[index * 3 + 2] = sum[2] / sum[3];
  });
  const geometry = new BufferGeometry();
  geometry.name = "Shahed-136 licensed real airframe · game optimized";
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.deleteAttribute("normal");
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

function cloneGeometryWithMaterial(geometry, name, meshMaterial) {
  const rootNode = new Group();
  rootNode.name = name;
  const airframe = new Mesh(geometry.clone(), meshMaterial);
  airframe.name = "Airframe";
  airframe.castShadow = true;
  airframe.receiveShadow = true;
  rootNode.add(airframe);
  return rootNode;
}

function mesh(name, geometry, meshMaterial, position = [0, 0, 0], rotation = [0, 0, 0]) {
  const object = new Mesh(geometry, meshMaterial);
  object.name = name;
  object.position.set(...position);
  object.rotation.set(...rotation);
  object.castShadow = true;
  object.receiveShadow = true;
  return object;
}

function createFlamingo() {
  const aircraft = new Group();
  aircraft.name = "FP-5 Flamingo · flight configuration";

  aircraft.add(
    mesh("Fuselage", new CylinderGeometry(0.48, 0.58, 11.7, 24, 1, false), flamingoBody, [0, 0, 0], [0, 0, -Math.PI / 2]),
    mesh("Pink prototype nose", new ConeGeometry(0.49, 1.55, 24), flamingoNose, [6.62, 0, 0], [0, 0, -Math.PI / 2]),
    mesh("Aft fairing", new ConeGeometry(0.49, 1.05, 20), flamingoBody, [-6.35, 0, 0], [0, 0, Math.PI / 2]),
    mesh("Straight mid wing", new BoxGeometry(2.0, 0.12, 6.0, 1, 1, 1), flamingoBody, [-0.25, -0.02, 0]),
    mesh("Tailplane +45", new BoxGeometry(1.62, 0.085, 2.25), flamingoBody, [-5.1, 0, 0], [Math.PI / 4, 0, 0]),
    mesh("Tailplane -45", new BoxGeometry(1.62, 0.085, 2.25), flamingoBody, [-5.1, 0, 0], [-Math.PI / 4, 0, 0]),
    mesh("Engine pylon", new BoxGeometry(1.35, 0.48, 0.2), flamingoBody, [-1.7, 0.56, 0]),
  );

  const engine = new Group();
  engine.name = "AI-25TL dorsal engine";
  engine.add(
    mesh("Engine nacelle", new CylinderGeometry(0.43, 0.52, 2.85, 20, 1, false), engineMetal, [-1.55, 1.08, 0], [0, 0, -Math.PI / 2]),
    mesh("Dark intake", new CylinderGeometry(0.38, 0.38, 0.055, 20), engineDark, [-0.1, 1.08, 0], [0, 0, -Math.PI / 2]),
    mesh("Exhaust", new CylinderGeometry(0.29, 0.35, 0.1, 20), engineDark, [-3.01, 1.08, 0], [0, 0, -Math.PI / 2]),
  );
  aircraft.add(engine);

  const navigation = material("Navigation lenses", 0xa42824, 0.3, 0.05);
  navigation.emissive = new Color(0x5b0805);
  navigation.emissiveIntensity = 0.8;
  aircraft.add(
    mesh("Port navigation light", new SphereGeometry(0.075, 8, 6), navigation, [-0.2, 0.04, 3.02]),
    mesh("Starboard navigation light", new SphereGeometry(0.075, 8, 6), navigation, [-0.2, 0.04, -3.02]),
  );
  return aircraft;
}

async function exportGlb(rootNode, outputFile) {
  const scene = new Scene();
  scene.name = "AEROCART aircraft asset";
  scene.add(rootNode);
  const exporter = new GLTFExporter();
  const arrayBuffer = await exporter.parseAsync(scene, {
    binary: true,
    onlyVisible: true,
    trs: false,
  });
  await writeFile(outputFile, Buffer.from(arrayBuffer));
}

await mkdir(outputDirectory, { recursive: true });
const shahedStl = await readFile(shahedSource);
const shahedGeometry = parseShahedStl(shahedStl);

await Promise.all([
  exportGlb(
    cloneGeometryWithMaterial(shahedGeometry, "Shahed-136", shadeAircraft),
    resolve(outputDirectory, "shahed-136.glb"),
  ),
  exportGlb(
    cloneGeometryWithMaterial(shahedGeometry, "Geran-2", darkAircraft),
    resolve(outputDirectory, "geran-2.glb"),
  ),
  exportGlb(createFlamingo(), resolve(outputDirectory, "flamingo-fp5.glb")),
]);

console.log(JSON.stringify({
  sourceTriangles: shahedStl.readUInt32LE(80),
  optimizedVertices: shahedGeometry.getAttribute("position").count,
  optimizedTriangles: shahedGeometry.getIndex().count / 3,
  outputs: ["shahed-136.glb", "geran-2.glb", "flamingo-fp5.glb"],
}, null, 2));
