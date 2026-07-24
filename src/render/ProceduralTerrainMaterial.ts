import * as THREE from "three";

export function createProceduralTerrainMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.92,
    metalness: 0,
    fog: true,
  });
  material.name = "Hybrid WorldCover triplanar PBR terrain";
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\nattribute float terrainBiome;\nvarying float vTerrainBiome;\nvarying vec3 vTerrainWorldPosition;\nvarying vec3 vTerrainWorldNormal;",
      )
      .replace(
        "#include <project_vertex>",
        "#include <project_vertex>\nvTerrainBiome = terrainBiome;\nvTerrainWorldPosition = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvTerrainWorldNormal = normalize(mat3(modelMatrix) * objectNormal);",
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
varying float vTerrainBiome;
varying vec3 vTerrainWorldPosition;
varying vec3 vTerrainWorldNormal;

float terrainDetail(vec2 p) {
  return sin((p.x + p.y) * 0.31) * 0.58
    + sin(p.x * 0.67 - p.y * 0.43) * 0.28
    + sin(p.x * 1.73 + p.y * 1.31) * 0.12;
}

float macroNoise(vec2 p) {
  float broad = sin(p.x * 0.0067 + sin(p.y * 0.0041) * 1.7) * cos(p.y * 0.0053);
  float medium = sin((p.x + p.y) * 0.0217) * cos((p.x - p.y) * 0.0173);
  return broad * 0.62 + medium * 0.38;
}`,
      )
      .replace(
        "vec4 diffuseColor = vec4( diffuse, opacity );",
        `vec4 diffuseColor = vec4(diffuse, opacity);
float macro = macroNoise(vTerrainWorldPosition.xz);
float micro = terrainDetail(vTerrainWorldPosition.xz * 0.55);
float cropMask = 1.0 - smoothstep(0.025, 0.075, abs(vTerrainBiome - 0.4));
float flatCropMask = cropMask * smoothstep(0.88, 0.98, abs(normalize(vTerrainWorldNormal).y));
float forestMask = 1.0 - smoothstep(0.025, 0.075, abs(vTerrainBiome - 0.1));
float shrubMask = 1.0 - smoothstep(0.025, 0.075, abs(vTerrainBiome - 0.2));
float grassMask = 1.0 - smoothstep(0.025, 0.075, abs(vTerrainBiome - 0.3));
float urbanMask = 1.0 - smoothstep(0.025, 0.075, abs(vTerrainBiome - 0.5));
float bareMask = 1.0 - smoothstep(0.025, 0.075, abs(vTerrainBiome - 0.6));
float waterMask = 1.0 - smoothstep(0.025, 0.075, abs(vTerrainBiome - 0.8));
float parcelAngle = sin(floor(vTerrainWorldPosition.x / 620.0) * 2.17 + floor(vTerrainWorldPosition.z / 620.0) * 1.31);
vec2 furrowAxis = normalize(vec2(0.72 + parcelAngle * 0.36, 0.46 - parcelAngle * 0.28));
float furrows = sin(dot(vTerrainWorldPosition.xz, furrowAxis) * 0.19) * 0.045;
diffuseColor.rgb *= 0.985 + macro * 0.095 + micro * (0.038 + bareMask * 0.045) + furrows * flatCropMask * 0.12;
diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.88, 1.035, 0.91), forestMask * 0.13);
diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(1.04, 1.025, 0.88), shrubMask * 0.09);
diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.94, 1.035, 0.86), grassMask * 0.1);
diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(1.035, 1.015, 0.98), urbanMask * 0.15);
float coastalWave = sin(vTerrainWorldPosition.x * 0.012 + vTerrainWorldPosition.z * 0.017);
vec3 waterView = normalize(cameraPosition - vTerrainWorldPosition);
float skyReflection = pow(1.0 - clamp(waterView.y, 0.0, 1.0), 1.35);
vec3 deepSea = vec3(0.055, 0.34, 0.48);
vec3 reflectedSky = vec3(0.38, 0.70, 0.84);
vec3 seaColor = mix(deepSea, reflectedSky, 0.30 + skyReflection * 0.46);
seaColor *= 0.98 + coastalWave * 0.018;
diffuseColor.rgb = mix(diffuseColor.rgb, seaColor, waterMask * 0.96);`,
      )
      .replace(
        "#include <normal_fragment_maps>",
        `#include <normal_fragment_maps>
vec2 detailPosition = vTerrainWorldPosition.xz * 0.55;
float diagonalSlope = cos((detailPosition.x + detailPosition.y) * 0.31) * 0.17;
float crossSlope = cos(detailPosition.x * 0.67 - detailPosition.y * 0.43) * 0.08;
vec3 detailedWorldNormal = normalize(vTerrainWorldNormal + vec3(
  -(diagonalSlope + crossSlope),
  0.0,
  -(diagonalSlope - crossSlope)
) * 0.17);
float waterNormalMask = 1.0 - smoothstep(0.025, 0.075, abs(vTerrainBiome - 0.8));
vec3 waterWorldNormal = normalize(vec3(
  sin(vTerrainWorldPosition.x * 0.016 + vTerrainWorldPosition.z * 0.011) * 0.022,
  1.0,
  cos(vTerrainWorldPosition.z * 0.014 - vTerrainWorldPosition.x * 0.009) * 0.022
));
detailedWorldNormal = normalize(mix(detailedWorldNormal, waterWorldNormal, waterNormalMask));
normal = normalize(mat3(viewMatrix) * detailedWorldNormal);`,
      )
      .replace(
        "#include <roughnessmap_fragment>",
        `#include <roughnessmap_fragment>
float waterRoughnessMask = 1.0 - smoothstep(0.025, 0.075, abs(vTerrainBiome - 0.8));
roughnessFactor = mix(
  clamp(roughnessFactor + micro * 0.055, 0.72, 1.0),
  0.27,
  waterRoughnessMask
);`,
      );
  };
  material.customProgramCacheKey = () => "aerocart-terrain-fast-pbr-v5";
  return material;
}
