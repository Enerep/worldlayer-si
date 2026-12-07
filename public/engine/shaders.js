/* GLSL ES 3.00 shaders for the terrain diorama, its walls, the ground shadow and route ribbons. */

const common = /* glsl */`#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`;

const lighting = /* glsl */`
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyColor;
uniform vec3 uHazeColor;
uniform vec3 uCamPos;
uniform float uHazeDensity;
uniform float uExposure;

vec3 toLinear(vec3 c) { return pow(c, vec3(2.2)); }
vec3 toDisplay(vec3 c) {
  c *= uExposure;
  c = c / (1.0 + c * 0.18);                 // gentle shoulder keeps snow from clipping
  return pow(max(c, 0.0), vec3(1.0 / 2.2));
}
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
vec3 aerial(vec3 color, vec3 world, float elevation) {
  float d = length(world - uCamPos);
  float fog = 1.0 - exp(-d * uHazeDensity);
  fog *= mix(1.0, 0.55, smoothstep(2500.0, 7500.0, elevation));   // high peaks rise out of the haze
  return mix(color, toLinear(uHazeColor), fog * 0.85);
}
`;

/** Precompute normals, ambient occlusion and soft sun shadows into one RGBA texture. */
export const shadeVS = common + /* glsl */`
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

export const shadeFS = common + /* glsl */`
uniform sampler2D uHeight;
uniform vec2 uSize;
uniform float uMpp;
uniform float uVScale;
uniform vec3 uSunDir;
uniform int uMode;          // 0: normals + occlusion + shadow, 1: shadow only
out vec4 outColor;

float H(ivec2 p) { return texelFetch(uHeight, clamp(p, ivec2(0), ivec2(uSize) - 1), 0).r * uVScale; }
float Hf(vec2 p) {
  vec2 f = fract(p);
  ivec2 i = ivec2(floor(p));
  return mix(mix(H(i), H(i + ivec2(1, 0)), f.x), mix(H(i + ivec2(0, 1)), H(i + ivec2(1, 1)), f.x), f.y);
}
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec2 fp = vec2(p);
  float h0 = H(p) + 3.0;

  // Soft shadow: march towards the sun and keep the tightest clearance.
  float shadow = 1.0;
  vec2 sdir = normalize(uSunDir.xz + 1e-5);
  float rise = uSunDir.y / max(length(uSunDir.xz), 1e-4);
  float dist = 1.0;
  for (int s = 0; s < 44; s++) {
    vec2 q = fp + sdir * dist;
    if (q.x < 0.0 || q.y < 0.0 || q.x > uSize.x - 1.0 || q.y > uSize.y - 1.0) break;
    float clearance = h0 + dist * uMpp * rise - Hf(q);
    float penumbra = dist * uMpp * 0.03 + 6.0;
    shadow = min(shadow, smoothstep(-penumbra, penumbra, clearance));
    if (shadow < 0.01) break;
    dist = dist * 1.11 + 0.7;
  }
  if (uMode == 1) { outColor = vec4(0.0, 0.0, 0.0, shadow); return; }

  // Sobel normal.
  float tl = H(p + ivec2(-1, -1)), t = H(p + ivec2(0, -1)), tr = H(p + ivec2(1, -1));
  float l = H(p + ivec2(-1, 0)), r = H(p + ivec2(1, 0));
  float bl = H(p + ivec2(-1, 1)), b = H(p + ivec2(0, 1)), br = H(p + ivec2(1, 1));
  float dx = ((tr + 2.0 * r + br) - (tl + 2.0 * l + bl)) / (8.0 * uMpp);
  float dz = ((bl + 2.0 * b + br) - (tl + 2.0 * t + tr)) / (8.0 * uMpp);
  vec3 n = normalize(vec3(-dx, 1.0, -dz));

  // Horizon-based sky visibility.
  float occlusion = 0.0;
  float spin = hash(fp) * 6.2831853 / 12.0;
  for (int d = 0; d < 12; d++) {
    float a = float(d) * 6.2831853 / 12.0 + spin;
    vec2 dir = vec2(cos(a), sin(a));
    float horizon = 0.0, reach = 1.0;
    for (int s = 0; s < 14; s++) {
      float slope = (H(ivec2(fp + dir * reach)) - h0) / (reach * uMpp);
      horizon = max(horizon, slope);
      reach *= 1.42;
    }
    occlusion += horizon / sqrt(1.0 + horizon * horizon);
  }
  float ao = 1.0 - occlusion / 12.0;
  outColor = vec4(n.x * 0.5 + 0.5, n.z * 0.5 + 0.5, ao, shadow);
}`;

export const terrainVS = common + /* glsl */`
uniform sampler2D uHeight;
uniform ivec2 uGrid;
uniform int uStep;
uniform vec2 uSize;
uniform float uMpp;
uniform float uVScale;
uniform float uFloor;
uniform float uRise;
uniform mat4 uViewProj;
out vec3 vWorld;
out vec2 vUv;
out float vElevation;

void main() {
  ivec2 cell = ivec2(gl_VertexID % uGrid.x, gl_VertexID / uGrid.x);
  ivec2 t = min(cell * uStep, ivec2(uSize) - 1);
  float h = texelFetch(uHeight, t, 0).r;
  float y = mix(uFloor + 600.0, h, uRise) * uVScale;
  vWorld = vec3((float(t.x) - (uSize.x - 1.0) * 0.5) * uMpp, y, (float(t.y) - (uSize.y - 1.0) * 0.5) * uMpp);
  vUv = (vec2(t) + 0.5) / uSize;
  vElevation = h;
  gl_Position = uViewProj * vec4(vWorld, 1.0);
}`;

export const terrainFS = common + lighting + /* glsl */`
uniform sampler2D uShade;
uniform sampler2D uOverlay;
uniform vec2 uSize;
uniform float uSnowline;
uniform float uContours;
uniform float uRise;
in vec3 vWorld;
in vec2 vUv;
in float vElevation;
out vec4 fragColor;

vec3 ramp(float h) {
  vec3 c = vec3(0.30, 0.39, 0.25);                                   // pine and rhododendron forest
  c = mix(c, vec3(0.43, 0.46, 0.30), smoothstep(2500.0, 3400.0, h));  // terraces and juniper
  c = mix(c, vec3(0.55, 0.49, 0.34), smoothstep(3400.0, 4300.0, h));  // dry alpine grass
  c = mix(c, vec3(0.57, 0.50, 0.41), smoothstep(4300.0, 5000.0, h));  // moraine
  c = mix(c, vec3(0.52, 0.49, 0.46), smoothstep(5000.0, 5800.0, h));  // scree and rock
  return c;
}

void main() {
  vec4 shade = texture(uShade, vUv);
  vec2 nxz = shade.xy * 2.0 - 1.0;
  vec3 n = vec3(nxz.x, sqrt(max(0.0, 1.0 - dot(nxz, nxz))), nxz.y);
  float slope = 1.0 - n.y;
  float ao = shade.z;
  float sun = shade.w;
  vec3 features = texture(uOverlay, vUv).rgb;
  float h = vElevation;

  vec2 texel = vUv * uSize;
  float grain = noise(texel * 0.45) * 0.6 + noise(texel * 1.7) * 0.4;
  float footprint = length(fwidth(texel));

  // Fine relief for close views, faded out before it can shimmer.
  float detail = 1.0 - smoothstep(0.5, 1.8, footprint);
  vec2 bump = vec2(noise(texel * 2.3 + 3.1) - 0.5, noise(texel * 2.3 + 11.7) - 0.5) + 0.5 * vec2(noise(texel * 6.1) - 0.5, noise(texel * 6.1 + 5.3) - 0.5);
  n = normalize(n + vec3(bump.x, 0.0, bump.y) * 0.32 * detail * (0.4 + slope));

  vec3 albedo = ramp(h + (grain - 0.5) * 220.0);
  float rock = smoothstep(0.30, 0.55, slope + (grain - 0.5) * 0.12);
  albedo = mix(albedo, mix(vec3(0.36, 0.34, 0.33), vec3(0.47, 0.45, 0.43), grain), rock);
  float line = uSnowline + (grain - 0.5) * 500.0 + n.z * 380.0;    // north faces (n.z < 0) hold more snow
  float snow = smoothstep(line, line + 300.0, h) * (1.0 - smoothstep(0.30, 0.52, slope + (grain - 0.5) * 0.1));
  albedo = mix(albedo, vec3(0.95, 0.965, 0.98), snow);
  // Glaciers: rubble-covered tongues low down, clean ice higher up.
  vec3 ice = mix(vec3(0.60, 0.59, 0.57), vec3(0.86, 0.9, 0.93), smoothstep(5000.0, 5700.0, h + (grain - 0.5) * 300.0));
  albedo = mix(albedo, mix(ice, vec3(0.94, 0.955, 0.97), snow), features.r * 0.85);
  albedo = mix(albedo, vec3(0.36, 0.56, 0.70), features.g * 0.9);

  vec3 base = toLinear(albedo);
  float direct = max(dot(n, uSunDir), 0.0) * sun;
  float sky = (0.62 + 0.38 * n.y) * ao;
  vec3 color = base * (toLinear(uSunColor) * direct * 1.6 + toLinear(uSkyColor) * sky * 0.85);
  color += base * toLinear(uSunColor) * 0.06 * ao * (1.0 - n.y);   // warm bounce light

  // Footpaths fade out when they would shimmer.
  float paths = features.b * (1.0 - smoothstep(1.2, 2.6, footprint));
  color = mix(color, toLinear(vec3(0.42, 0.31, 0.22)), paths * 0.45);

  // Contours every 100 m, emphasised every 500 m.
  float c100 = h / 100.0;
  float w = fwidth(c100);
  float minor = 1.0 - smoothstep(0.0, w * 1.3, abs(fract(c100 + 0.5) - 0.5));
  float c500 = h / 500.0;
  float major = 1.0 - smoothstep(0.0, fwidth(c500) * 1.6, abs(fract(c500 + 0.5) - 0.5));
  float contourFade = (1.0 - smoothstep(0.18, 0.55, w)) * uContours * uRise;
  color *= 1.0 - (minor * 0.16 + major * 0.22) * contourFade;

  color = aerial(color, vWorld, h);
  fragColor = vec4(toDisplay(color), 1.0);
}`;

export const wallVS = common + /* glsl */`
uniform sampler2D uHeight;
uniform vec2 uSize;
uniform float uMpp;
uniform float uVScale;
uniform float uFloor;
uniform float uRise;
uniform mat4 uViewProj;
in vec2 aTexel;
in float aTop;
in vec3 aNormal;
out vec3 vWorld;
out vec3 vNormal;
out float vElevation;
out float vTopElevation;

void main() {
  float h = mix(uFloor + 600.0, texelFetch(uHeight, ivec2(aTexel), 0).r, uRise);
  float e = mix(uFloor, h, aTop);
  vWorld = vec3((aTexel.x - (uSize.x - 1.0) * 0.5) * uMpp, e * uVScale, (aTexel.y - (uSize.y - 1.0) * 0.5) * uMpp);
  vNormal = aNormal;
  vElevation = e;
  vTopElevation = h;
  gl_Position = uViewProj * vec4(vWorld, 1.0);
}`;

export const wallFS = common + lighting + /* glsl */`
uniform float uFloor;
in vec3 vWorld;
in vec3 vNormal;
in float vElevation;
in float vTopElevation;
out vec4 fragColor;

void main() {
  float along = vWorld.x + vWorld.z;
  float wobble = noise(vec2(along * 0.0007, vElevation * 0.002)) * 140.0;
  float band = fract((vElevation + wobble) / 420.0);
  vec3 strata = mix(vec3(0.55, 0.47, 0.38), vec3(0.64, 0.56, 0.46), step(0.5, band));
  strata = mix(strata, vec3(0.46, 0.39, 0.32), step(0.86, band));
  float grain = noise(vec2(along * 0.02, vElevation * 0.03));
  strata *= 0.94 + grain * 0.1;
  float depth = smoothstep(uFloor, uFloor + 2200.0, vElevation);
  strata *= mix(0.72, 1.0, depth);
  float lip = smoothstep(vTopElevation - 45.0, vTopElevation - 4.0, vElevation);
  strata = mix(strata, vec3(0.86, 0.84, 0.80), lip * 0.7);

  vec3 base = toLinear(strata);
  float direct = max(dot(vNormal, uSunDir), 0.0);
  vec3 color = base * (toLinear(uSunColor) * direct * 1.1 + toLinear(uSkyColor) * 0.75);
  color = aerial(color, vWorld, 0.0);
  fragColor = vec4(toDisplay(color), 1.0);
}`;

export const groundVS = common + /* glsl */`
uniform mat4 uViewProj;
uniform vec3 uCenter;
uniform vec2 uHalf;
out vec2 vLocal;
void main() {
  vec2 corner = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2) - 1.0;
  vLocal = corner;
  gl_Position = uViewProj * vec4(uCenter + vec3(corner.x * uHalf.x, 0.0, corner.y * uHalf.y), 1.0);
}`;

export const groundFS = common + /* glsl */`
uniform float uStrength;
in vec2 vLocal;
out vec4 fragColor;
void main() {
  vec2 q = abs(vLocal) * vec2(1.0, 1.0);
  float box = length(max(q - 0.62, 0.0)) / 0.38;
  float shadow = (1.0 - smoothstep(0.0, 1.0, box)) * uStrength;
  fragColor = vec4(vec3(0.08, 0.11, 0.14) * shadow, shadow);
}`;

/** Screen-space ribbons for the trail and flight arcs. */
export const ribbonVS = common + /* glsl */`
uniform mat4 uViewProj;
uniform vec2 uViewport;
uniform float uWidth;
uniform float uLift;
uniform float uDepthBias;
in vec3 aPosition;
in vec3 aPrev;
in vec3 aNext;
in float aSide;
in float aDistance;
out float vDistance;
out float vSide;

vec2 screen(vec4 clip) { return clip.xy / clip.w * uViewport * 0.5; }

void main() {
  vec3 lift = vec3(0.0, uLift, 0.0);
  vec4 c = uViewProj * vec4(aPosition + lift, 1.0);
  vec2 sc = screen(c);
  vec2 sp = screen(uViewProj * vec4(aPrev + lift, 1.0));
  vec2 sn = screen(uViewProj * vec4(aNext + lift, 1.0));
  vec2 d1 = sc - sp, d2 = sn - sc;
  if (dot(d1, d1) < 1e-6) d1 = d2;
  if (dot(d2, d2) < 1e-6) d2 = d1;
  d1 = normalize(d1 + 1e-6);
  d2 = normalize(d2 + 1e-6);
  vec2 tangent = normalize(d1 + d2 + 1e-6);
  vec2 normal = vec2(-tangent.y, tangent.x);
  float miter = 1.0 / max(dot(normal, vec2(-d1.y, d1.x)), 0.85);
  vec2 offset = normal * aSide * uWidth * 0.5 * miter;
  c.xy += offset / (uViewport * 0.5) * c.w;
  c.z -= uDepthBias * c.w;
  gl_Position = c;
  vDistance = aDistance;
  vSide = aSide;
}`;

export const ribbonFS = common + /* glsl */`
uniform vec3 uCore;
uniform vec3 uDone;
uniform vec3 uCasing;
uniform float uCoreRatio;
uniform float uOpacity;
uniform float uProgress;
uniform float uDash;
uniform float uTime;
uniform float uFlow;
in float vDistance;
in float vSide;
out vec4 fragColor;

void main() {
  float s = abs(vSide);
  float aa = fwidth(vSide) * 1.2;
  float body = 1.0 - smoothstep(1.0 - aa, 1.0, s);
  float core = 1.0 - smoothstep(uCoreRatio - aa, uCoreRatio, s);
  vec3 coreColor = vDistance <= uProgress ? uDone : uCore;
  if (uFlow > 0.0) {
    float pulse = smoothstep(0.75, 1.0, fract(vDistance / 900.0 - uTime * 0.35));
    coreColor = mix(coreColor, vec3(1.0, 0.86, 0.78), pulse * 0.55 * uFlow);
  }
  vec3 color = mix(uCasing, coreColor, core);
  float alpha = body * uOpacity;
  if (uDash > 0.0) alpha *= step(0.5, fract(vDistance / uDash));
  fragColor = vec4(color * alpha, alpha);
}`;
