import * as THREE from "three";

export function createProceduralTerrainMaterial(): THREE.MeshLambertMaterial {
  const material = new THREE.MeshLambertMaterial({
    color: 0xffffff,
    vertexColors: true,
    fog: true,
  });
  material.name = "Non-repeating procedural terrain";
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\nattribute float terrainBiome;\nvarying float vTerrainBiome;\nvarying vec3 vTerrainWorldPosition;",
      )
      .replace(
        "#include <project_vertex>",
        "#include <project_vertex>\nvTerrainBiome = terrainBiome;\nvTerrainWorldPosition = (modelMatrix * vec4(transformed, 1.0)).xyz;",
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
varying float vTerrainBiome;
varying vec3 vTerrainWorldPosition;

float aerocartTerrainNoise(vec2 p) {
  float broad = sin(p.x * 0.0067 + sin(p.y * 0.0041) * 1.7) * cos(p.y * 0.0053);
  float medium = sin((p.x + p.y) * 0.0217) * cos((p.x - p.y) * 0.0173);
  float fine = sin(p.x * 0.083 + p.y * 0.047) * cos(p.y * 0.071 - p.x * 0.029);
  return broad * 0.52 + medium * 0.31 + fine * 0.17;
}`,
      )
      .replace(
        "vec4 diffuseColor = vec4( diffuse, opacity );",
        `vec4 diffuseColor = vec4(diffuse, opacity);
float terrainNoise = aerocartTerrainNoise(vTerrainWorldPosition.xz);
float terrainVariation = 0.94 + terrainNoise * 0.09;
float cropMask = 1.0 - smoothstep(0.025, 0.075, abs(vTerrainBiome - 0.4));
float parcelAngle = sin(floor(vTerrainWorldPosition.x / 620.0) * 2.17 + floor(vTerrainWorldPosition.z / 620.0) * 1.31);
vec2 furrowAxis = normalize(vec2(0.72 + parcelAngle * 0.36, 0.46 - parcelAngle * 0.28));
float furrows = sin(dot(vTerrainWorldPosition.xz, furrowAxis) * 0.19) * 0.035;
terrainVariation += furrows * cropMask;
diffuseColor.rgb *= terrainVariation;`,
      );
  };
  material.customProgramCacheKey = () => "aerocart-terrain-world-noise-v1";
  return material;
}
