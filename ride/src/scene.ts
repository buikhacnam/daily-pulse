// Draws the ride in first person. Reads the ride state but never changes it.

import * as THREE from "three";

import { headingAt, LAP_LENGTH, lapPosition, ROAD_AFTER, ROAD_BEFORE, roadAt, slopeAt, smoothstep } from "./route.ts";
import { sunHeight } from "./sky.ts";

export interface View {
  distance: number;
  speed: number;
  flow: number;
  /** Time of day. See sky.ts. */
  sky: number;
}

const ROAD_HALF = 3.2;
const EYE_HEIGHT = 1.55;
const ROAD_END = LAP_LENGTH + ROAD_AFTER;

/** Repeatable random numbers, so the route looks the same on every lap. */
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Blend between colors. Each stop is a sun height (see sky.ts) and a color. */
function ramp(...stops: [number, number][]) {
  const colors = stops.map(([at, hex]) => ({ at, color: new THREE.Color(hex) }));
  return (target: THREE.Color, value: number): THREE.Color => {
    let i = 0;
    while (i < colors.length - 2 && value > colors[i + 1].at) i += 1;
    const from = colors[i];
    const to = colors[i + 1];
    const mix = Math.min(1, Math.max(0, (value - from.at) / (to.at - from.at)));
    return target.lerpColors(from.color, to.color, mix);
  };
}

// Each pair is [morning, evening]. Both share the same night and midday colors, so switching is invisible.
const zenithRamps = [
  ramp([-0.5, 0x050a1c], [-0.2, 0x16264f], [0, 0x3f5f99], [0.35, 0x6fa5d8], [0.9, 0x3f8fdc]),
  ramp([-0.5, 0x050a1c], [-0.2, 0x241d52], [0, 0x54407f], [0.35, 0x6a86c0], [0.9, 0x3f8fdc]),
] as const;
const horizonRamps = [
  ramp([-0.5, 0x14203d], [-0.3, 0x3b3d6b], [-0.08, 0xc06a6c], [0.08, 0xf0a16b], [0.35, 0xffd9a0], [0.9, 0xcfe6f5]),
  ramp([-0.5, 0x14203d], [-0.3, 0x4a2f68], [-0.08, 0xa8426b], [0.08, 0xee6f4f], [0.35, 0xffbd7d], [0.9, 0xcfe6f5]),
] as const;
const lightRamps = [
  ramp([-0.5, 0x8fa8e0], [-0.15, 0xb39cc8], [0.05, 0xffa876], [0.35, 0xffdfae], [0.9, 0xfff6e2]),
  ramp([-0.5, 0x8fa8e0], [-0.15, 0xb287c4], [0.05, 0xff8660], [0.35, 0xffcf96], [0.9, 0xfff6e2]),
] as const;
const groundLight = ramp([-0.5, 0x141c2c], [0, 0x4b4050], [0.35, 0x7d7a5c], [0.9, 0x83906a]);

/** Waves per lap closest to `1 / length`. Using a whole number makes the land match where laps join. */
function wave(distance: number, length: number): number {
  const waves = Math.round(LAP_LENGTH / (2 * Math.PI * length));
  return (distance / LAP_LENGTH) * 2 * Math.PI * waves;
}

/** A repeatable shade from 0 to 1 for a point on the ground, the same on every lap. */
function shadeAt(distance: number, side: number): number {
  const value = Math.sin(Math.round(lapPosition(distance)) * 12.9898 + side * 78.233) * 43758.5453;
  return value - Math.floor(value);
}

function terrainOffset(distance: number, side: number): number {
  const away = Math.max(0, Math.abs(side) - ROAD_HALF - 1.5);
  const bumps = Math.sin(wave(distance, 23) + side / 17) * Math.cos(wave(distance, 41) - side / 29);
  const rough = Math.min(1, away / 25) * bumps * 3.5;
  // The hillside rises on the left and drops into the clouds on the right.
  const hill = side < 0 ? 0.0045 * away ** 2 + away * 0.06 : -0.0022 * away ** 2 - away * 0.05;
  return -0.06 + Math.max(-60, Math.min(75, hill)) + rough;
}

/** A point beside the road. `side` is meters to the right of the center line. */
function beside(distance: number, side: number, lift = 0): THREE.Vector3 {
  const { x, y, z, heading } = roadAt(distance);
  return new THREE.Vector3(x + Math.cos(heading) * side, y + lift, z + Math.sin(heading) * side);
}

/** A strip of triangles that follows the road. */
function ribbon(
  start: number, end: number, step: number, sides: number[],
  lift: (distance: number, side: number) => number,
  color?: (distance: number, side: number) => THREE.Color,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const rows = Math.round((end - start) / step);
  for (let row = 0; row <= rows; row += 1) {
    const distance = start + ((end - start) * row) / rows;
    for (const side of sides) {
      positions.push(...beside(distance, side, lift(distance, side)).toArray());
      if (color) colors.push(...color(distance, side).toArray());
    }
  }
  const columns = sides.length;
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns - 1; column += 1) {
      const a = row * columns + column;
      indices.push(a, a + 1, a + columns, a + 1, a + columns + 1, a + columns);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  if (color) geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function buildGround(scene: THREE.Scene): void {
  const sides = [-230, -160, -110, -75, -50, -33, -21, -13, -8, -5, 0, 5, 8, 13, 21, 33, 50, 75, 110, 160, 230];
  const grass = new THREE.Color(0x5d7f4a);
  const rock = new THREE.Color(0x777064);
  const ground = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
  const asphalt = new THREE.MeshLambertMaterial({ color: 0x4d515b });
  const paint = new THREE.MeshLambertMaterial({ color: 0xe9e3d0, emissive: 0x4a4a46 });

  // Build the route in sections, so the ones out of view aren't drawn.
  for (let start = -ROAD_BEFORE; start < ROAD_END; start += 160) {
    const end = Math.min(ROAD_END, start + 160);
    scene.add(new THREE.Mesh(ribbon(start, end, 8, sides, terrainOffset, (distance, side) => (
      grass.clone().lerp(rock, Math.min(1, Math.abs(side) / 170)).multiplyScalar(0.82 + shadeAt(distance, side) * 0.3)
    )), ground));
    scene.add(new THREE.Mesh(ribbon(start, end, 4, [-ROAD_HALF, 0, ROAD_HALF], () => 0.02), asphalt));
    for (const edge of [-ROAD_HALF + 0.2, ROAD_HALF - 0.3]) {
      scene.add(new THREE.Mesh(ribbon(start, end, 4, [edge, edge + 0.1], () => 0.045), paint));
    }
  }

  const dash = new THREE.BoxGeometry(0.12, 0.02, 2.4);
  scatter(scene, dash, paint, repeatLap(range(0, LAP_LENGTH, 8).map((distance) => ({ distance, side: 0, lift: 0.045 }))));
}

interface Item {
  distance: number;
  side: number;
  lift: number;
  scale?: number;
  turn?: number;
}

function range(start: number, end: number, step: number): number[] {
  return Array.from({ length: Math.ceil((end - start) / step) }, (_, i) => start + i * step);
}

/** Repeat things from one lap onto the extra road before and after it. */
function repeatLap<T extends { distance: number }>(items: T[]): T[] {
  return [-LAP_LENGTH, 0, LAP_LENGTH]
    .flatMap((shift) => items.map((item) => ({ ...item, distance: item.distance + shift })))
    .filter(({ distance }) => distance >= -ROAD_BEFORE && distance < ROAD_END - 10);
}

/** Draw many copies of one shape, batched by stretch of road. */
function scatter(scene: THREE.Scene, geometry: THREE.BufferGeometry, material: THREE.Material, items: Item[]): void {
  const groups = new Map<number, Item[]>();
  for (const item of items) {
    const key = Math.floor(item.distance / 200);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const dummy = new THREE.Object3D();
  dummy.rotation.order = "YXZ";
  for (const group of groups.values()) {
    const mesh = new THREE.InstancedMesh(geometry, material, group.length);
    group.forEach(({ distance, side, lift, scale = 1, turn }, i) => {
      dummy.position.copy(beside(distance, side, lift));
      dummy.rotation.set(turn === undefined ? Math.atan(slopeAt(distance)) : 0, turn ?? -headingAt(distance), 0);
      dummy.scale.setScalar(scale);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    });
    mesh.computeBoundingSphere();
    scene.add(mesh);
  }
}

function buildScenery(scene: THREE.Scene): void {
  const random = randomFrom(42);
  const trees: Item[] = [];
  const rocks: Item[] = [];
  for (let distance = 0; distance < LAP_LENGTH; distance += 3.2) {
    const left = random() < 0.62;
    const side = (left ? -1 : 1) * (7.5 + random() ** 2 * (left ? 75 : 45));
    const item = { distance, side, lift: terrainOffset(distance, side) - 0.2, turn: random() * Math.PI * 2 };
    if (random() < 0.8) trees.push({ ...item, scale: 0.7 + random() * 0.9 });
    else rocks.push({ ...item, scale: 0.3 + random() * 0.9 });
  }
  const allTrees = repeatLap(trees);
  const trunk = new THREE.CylinderGeometry(0.14, 0.22, 1.6, 5).translate(0, 0.8, 0);
  const lower = new THREE.ConeGeometry(1.7, 3.4, 6).translate(0, 2.9, 0);
  const upper = new THREE.ConeGeometry(1.2, 2.8, 6).translate(0, 4.7, 0);
  scatter(scene, trunk, new THREE.MeshLambertMaterial({ color: 0x5b4334 }), allTrees);
  scatter(scene, lower, new THREE.MeshLambertMaterial({ color: 0x3c6b4f, flatShading: true }), allTrees);
  scatter(scene, upper, new THREE.MeshLambertMaterial({ color: 0x4d805a, flatShading: true }), allTrees);
  scatter(scene, new THREE.DodecahedronGeometry(1), new THREE.MeshLambertMaterial({ color: 0x8b867d, flatShading: true }), repeatLap(rocks));

  // Evenly spaced posts passing by give a clear sense of speed.
  const posts = repeatLap(range(0, LAP_LENGTH, 15).flatMap((distance) => [-1, 1].map((edge) => (
    { distance, side: edge * (ROAD_HALF + 0.75), lift: 0 }))));
  scatter(scene, new THREE.BoxGeometry(0.1, 0.9, 0.1).translate(0, 0.45, 0), new THREE.MeshLambertMaterial({ color: 0xd9d8d0 }), posts);
  scatter(scene, new THREE.BoxGeometry(0.11, 0.12, 0.11).translate(0, 0.78, 0), new THREE.MeshBasicMaterial({ color: 0xff9a52 }), posts);
}

function buildSky(scene: THREE.Scene) {
  const uniforms = {
    zenith: { value: new THREE.Color() },
    horizon: { value: new THREE.Color() },
    sunDirection: { value: new THREE.Vector3(0, 0, -1) },
    glow: { value: 0 },
    glowColor: { value: new THREE.Color() },
    disc: { value: 0 },
  };
  const dome = new THREE.Mesh(
    new THREE.SphereGeometry(1500, 32, 20),
    new THREE.ShaderMaterial({
      uniforms,
      side: THREE.BackSide,
      depthWrite: false,
      vertexShader: `
        varying vec3 direction;
        void main() {
          direction = position;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        uniform vec3 zenith;
        uniform vec3 horizon;
        uniform vec3 sunDirection;
        uniform float glow;
        uniform vec3 glowColor;
        uniform float disc;
        varying vec3 direction;
        void main() {
          vec3 ray = normalize(direction);
          vec3 color = mix(horizon, zenith, pow(clamp(ray.y * 1.7, 0.0, 1.0), 0.6));
          float facing = max(dot(ray, sunDirection), 0.0);
          color += glowColor * glow * (0.35 * pow(facing, 8.0) + 0.5 * pow(facing, 90.0));
          color = mix(color, vec3(1.0, 0.93, 0.74), disc * smoothstep(0.9982, 0.9987, facing));
          gl_FragColor = vec4(color, 1.0);
          #include <colorspace_fragment>
        }`,
    }),
  );
  dome.renderOrder = -3;

  const random = randomFrom(99);
  const points: number[] = [];
  for (let i = 0; i < 900; i += 1) {
    const angle = random() * Math.PI * 2;
    const up = 0.05 + random() * 0.95;
    const flat = Math.sqrt(1 - up * up);
    points.push(Math.cos(angle) * flat * 1400, up * 1400, Math.sin(angle) * flat * 1400);
  }
  const starShape = new THREE.BufferGeometry();
  starShape.setAttribute("position", new THREE.Float32BufferAttribute(points, 3));
  const starMaterial = new THREE.PointsMaterial({
    color: 0xe8eeff, size: 2, sizeAttenuation: false, transparent: true, depthWrite: false, fog: false,
  });
  const stars = new THREE.Points(starShape, starMaterial);
  stars.renderOrder = -2;

  // Distant ridges stay the same distance away, so they always look far off.
  const ridges = [0, 1].map((layer) => {
    const radius = 1300 - layer * 200;
    const vertices: number[] = [];
    const indices: number[] = [];
    const count = 160;
    for (let i = 0; i <= count; i += 1) {
      const angle = (i / count) * Math.PI * 2;
      const peaks = Math.abs(Math.sin(angle * 7 + layer * 2)) * 60 + Math.abs(Math.sin(angle * 17 + layer)) * 34;
      // Leave low gaps for sunrise (nearly straight ahead) and sunset (to the right).
      const gapAt = (right: number) => 0.85 * Math.exp(-((angle - Math.PI * 1.5 - right) ** 2) / 0.05);
      const gap = 1 - Math.max(gapAt(0.07), gapAt(0.37));
      const x = Math.cos(angle) * radius;
      const z = Math.sin(angle) * radius;
      vertices.push(x, -260, z, x, (peaks + 45 - layer * 35) * gap, z);
      if (i < count) indices.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
    geometry.setIndex(indices);
    const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, fog: false, depthWrite: false });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.renderOrder = -1 + layer * 0.5;
    return { mesh, material };
  });

  const group = new THREE.Group();
  group.add(dome, stars, ...ridges.map(({ mesh }) => mesh));
  group.traverse((object) => {
    object.frustumCulled = false;
  });
  scene.add(group);
  return { group, uniforms, starMaterial, ridges };
}

/**
 * A gloved hand resting on one brake hood, with its forearm reaching back out of view.
 * Built for the right side. `side` is -1 for the left hand, which mirrors every point.
 */
function buildHand(side: number): THREE.Group {
  const hand = new THREE.Group();
  // A faint glow keeps the hands visible at night.
  const glove = new THREE.MeshLambertMaterial({ color: 0x3f5874, emissive: 0x0c1420 });
  const finger = new THREE.MeshLambertMaterial({ color: 0x5b7896, emissive: 0x111b2a });
  const trim = new THREE.MeshLambertMaterial({ color: 0xe08a4f, emissive: 0x2a1408 });
  const sleeve = new THREE.MeshLambertMaterial({ color: 0x2c7a68, emissive: 0x08201a });
  const at = (x: number, y: number, z: number) => new THREE.Vector3(side * x, y, z);

  const oval = (center: THREE.Vector3, size: [number, number, number], material: THREE.Material) => {
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), material);
    mesh.position.copy(center);
    mesh.scale.set(...size);
    hand.add(mesh);
  };
  /** A bent tube with rounded ends. */
  const limb = (points: THREE.Vector3[], radius: number, material: THREE.Material) => {
    hand.add(new THREE.Mesh(
      new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points), 14, radius, 8), material));
    for (const end of [points[0], points[points.length - 1]]) oval(end, [radius, radius, radius], material);
  };
  /** A straight, tapered section. */
  const taper = (
    from: THREE.Vector3, to: THREE.Vector3, fromRadius: number, toRadius: number, material: THREE.Material,
  ) => {
    const along = to.clone().sub(from);
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(toRadius, fromRadius, along.length(), 14), material);
    mesh.position.copy(from).addScaledVector(along, 0.5);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), along.normalize());
    hand.add(mesh);
  };

  // The palm sits on top of the hood.
  oval(at(0.308, 0.05, -0.076), [0.034, 0.024, 0.044], glove);

  // Four fingers fan out from the knuckles, then curl down and back under the hood.
  for (let i = 0; i < 4; i += 1) {
    const x = 0.298 + i * 0.0165;
    const y = 0.064 - i * 0.0065;
    const z = -0.112 + i * 0.0125;
    const reach = [0.95, 1, 0.94, 0.78][i];
    const radius = i === 3 ? 0.0078 : 0.0088;
    limb([
      at(x, y, z),
      at(x + 0.016 * reach, y + 0.003, z - 0.03 * reach),
      at(x + 0.023 * reach, y - 0.016, z - 0.05 * reach),
      at(x + 0.014 * reach, y - 0.042, z - 0.046 * reach),
    ], radius, finger);
    oval(at(x + 0.001, y + 0.004, z - 0.002), [0.0092, 0.0078, 0.0095], trim); // Knuckle pad.
  }

  // The thumb wraps around the inside.
  limb([
    at(0.286, 0.048, -0.075), at(0.264, 0.044, -0.105), at(0.262, 0.028, -0.135), at(0.274, 0.012, -0.152),
  ], 0.0105, finger);

  // The forearm angles slightly outward to an elbow below the view.
  const palmEnd = at(0.306, 0.047, -0.065);
  const wrist = at(0.314, 0.04, -0.015);
  const cuff = at(0.319, 0.034, 0.012);
  const elbow = at(0.385, -0.06, 0.38);
  taper(palmEnd, wrist, 0.03, 0.026, glove);
  taper(wrist, cuff, 0.029, 0.03, trim);
  taper(cuff, elbow, 0.031, 0.05, sleeve);
  return hand;
}

/** Handlebars and the rider's hands, seen from the rider's position. */
function buildBike() {
  const bike = new THREE.Group();
  const metal = new THREE.MeshLambertMaterial({ color: 0x39414c });
  const tape = new THREE.MeshLambertMaterial({ color: 0x1b1f26 });
  const accent = new THREE.MeshBasicMaterial({ color: 0x3dbb83 });

  const tube = (points: [number, number, number][], radius: number, material: THREE.Material) => {
    const curve = new THREE.CatmullRomCurve3(points.map((point) => new THREE.Vector3(...point)));
    bike.add(new THREE.Mesh(new THREE.TubeGeometry(curve, 24, radius, 12), material));
    // Close both ends.
    for (const end of [points[0], points[points.length - 1]]) {
      const cap = new THREE.Mesh(new THREE.SphereGeometry(radius, 12, 8), material);
      cap.position.set(...end);
      bike.add(cap);
    }
  };
  tube([[-0.21, 0, 0], [0, 0.005, 0], [0.21, 0, 0]], 0.016, metal);
  tube([[0, 0, 0], [0, -0.03, 0.12], [0, -0.1, 0.26]], 0.02, metal);
  for (const side of [-1, 1]) {
    tube([[side * 0.2, 0, 0], [side * 0.27, 0, -0.02], [side * 0.3, 0.005, -0.1], [side * 0.3, 0.03, -0.18]], 0.023, tape);
    tube([[side * 0.3, 0.03, -0.18], [side * 0.3, 0.085, -0.21], [side * 0.3, 0.1, -0.2]], 0.019, tape);
    tube([[side * 0.3, 0.01, -0.18], [side * 0.305, -0.08, -0.22], [side * 0.31, -0.15, -0.18]], 0.006, metal);
    bike.add(buildHand(side));
  }
  const computer = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.014, 0.11), tape);
  computer.position.set(0, 0.035, -0.07);
  computer.rotation.x = 0.35;
  const screen = new THREE.Mesh(new THREE.BoxGeometry(0.058, 0.004, 0.085), accent);
  screen.position.y = 0.009;
  computer.add(screen);
  bike.add(computer);
  bike.position.set(0, -0.4, -0.72);
  return { bike, accent };
}

export function createScene(canvas: HTMLCanvasElement) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75));

  const scene = new THREE.Scene();
  const fog = new THREE.FogExp2(0x000000, 0.0065);
  scene.fog = fog;
  const camera = new THREE.PerspectiveCamera(68, 1, 0.1, 2000);
  camera.rotation.order = "YXZ";
  scene.add(camera);

  const hemisphere = new THREE.HemisphereLight();
  const sun = new THREE.DirectionalLight();
  scene.add(hemisphere, sun, sun.target);

  buildGround(scene);
  buildScenery(scene);
  const sky = buildSky(scene);
  const { bike, accent } = buildBike();
  camera.add(bike);

  // A sea of clouds fills the valley and hides the edge of the land.
  const clouds = new THREE.Mesh(
    new THREE.PlaneGeometry(3000, 3000).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ fog: false }));
  scene.add(clouds);

  // A headlight keeps the road readable at night.
  const headlight = new THREE.SpotLight(0xfff0d0, 0, 60, 0.5, 0.7, 1.2);
  headlight.position.set(0, -0.3, -1.2); // In front of the handlebars, so it doesn't light them.
  headlight.target.position.set(0, -2.6, -16);
  camera.add(headlight, headlight.target);

  // Fireflies appear at night and in low light as flow builds.
  const random = randomFrom(5);
  const fireflyPositions: number[] = [];
  const spots = range(0, LAP_LENGTH, 1.6).map((distance) => {
    const side = (random() < 0.5 ? -1 : 1) * (4.5 + random() * 11);
    return { distance, side, lift: Math.max(0, terrainOffset(distance, side)) + 0.5 + random() * 2.4 };
  });
  for (const { distance, side, lift } of repeatLap(spots)) {
    fireflyPositions.push(...beside(distance, side, lift).toArray());
  }
  const fireflyShape = new THREE.BufferGeometry();
  fireflyShape.setAttribute("position", new THREE.Float32BufferAttribute(fireflyPositions, 3));
  const fireflyMaterial = new THREE.PointsMaterial({
    color: 0xffe27a, size: 0.13, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  });
  const fireflies = new THREE.Points(fireflyShape, fireflyMaterial);
  scene.add(fireflies);

  // Wind streaks move past the camera at riding speed.
  const streakCount = 36;
  const streaks = Array.from({ length: streakCount }, () => ({
    x: (random() < 0.5 ? -1 : 1) * (1.6 + random() * 4), y: -0.8 + random() * 3, z: -random() * 30,
  }));
  const streakShape = new THREE.BufferGeometry();
  const streakPositions = new THREE.Float32BufferAttribute(new Float32Array(streakCount * 6), 3);
  streakShape.setAttribute("position", streakPositions);
  const streakMaterial = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, depthWrite: false, fog: false });
  const wind = new THREE.LineSegments(streakShape, streakMaterial);
  wind.frustumCulled = false;
  camera.add(wind);

  const lowAccent = new THREE.Color(0x2b6b50);
  const flowAccent = new THREE.Color(0x7dffc0);
  const sunDirection = new THREE.Vector3();
  const size = new THREE.Vector2();
  const evening = new THREE.Color();
  let shownFlow = 0;
  let reducedMotion = false;

  function resize(): void {
    const { clientWidth: width, clientHeight: height } = canvas;
    renderer.getSize(size);
    if (!width || !height || (size.x === width && size.y === height)) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  }

  /** Set the sky, sun and land colors. Returns the sun's height. */
  function light(time: number, flow: number): number {
    const up = sunHeight(time);
    const day = time % 1;
    const eveningShare = smoothstep(0.4, 0.6, day);
    const mix = (target: THREE.Color, [morning, later]: typeof zenithRamps) => {
      morning(target, up);
      return target.lerp(later(evening, up), eveningShare);
    };

    // The sun rises nearly straight ahead, climbs out of view and sets to the right. It moves
    // slowly near the horizon, so sunrise and sunset last longer.
    sunDirection.set(
      0.23 - 0.17 * Math.sin(day * 2 * Math.PI), 0.02 + 0.3 * up + 0.5 * Math.max(0, up) ** 2, -1).normalize();
    mix(fog.color, horizonRamps);
    sky.uniforms.horizon.value.copy(fog.color);
    mix(sky.uniforms.zenith.value, zenithRamps);
    sky.uniforms.sunDirection.value.copy(sunDirection);
    sky.uniforms.disc.value = smoothstep(-0.3, 0, up);
    // Flow makes sunrise and sunset glow more. By midday the glow is faint.
    sky.uniforms.glow.value = smoothstep(-0.45, 0.02, up) * (1 - 0.7 * smoothstep(0.35, 1, up)) * (0.6 + 0.4 * flow);
    sky.uniforms.glowColor.value.setRGB(1, 0.55 - 0.15 * eveningShare, 0.25 - 0.03 * eveningShare);
    sky.starMaterial.opacity = 1 - smoothstep(-0.4, -0.05, up);
    sky.ridges.forEach(({ material }, layer) => {
      material.color.copy(sky.uniforms.zenith.value).lerp(fog.color, 0.55 - layer * 0.25);
    });
    (clouds.material as THREE.MeshBasicMaterial).color.copy(fog.color);

    mix(sun.color, lightRamps);
    sun.intensity = 0.7 + 2 * smoothstep(-0.2, 0.4, up);
    hemisphere.color.copy(fog.color);
    groundLight(hemisphere.groundColor, up);
    hemisphere.intensity = 3.4 - 0.8 * smoothstep(-0.4, 0.4, up);
    headlight.intensity = 60 * (1 - smoothstep(-0.2, 0.1, up));
    return up;
  }

  function moveWind(speed: number, dt: number): void {
    wind.visible = !reducedMotion && speed > 4;
    if (!wind.visible) return;
    streakMaterial.opacity = 0.22 * smoothstep(4, 12, speed);
    streaks.forEach((streak, i) => {
      streak.z += speed * 1.6 * dt;
      if (streak.z > 0) streak.z -= 30;
      streakPositions.setXYZ(i * 2, streak.x, streak.y, streak.z);
      streakPositions.setXYZ(i * 2 + 1, streak.x, streak.y, streak.z - speed * 0.07);
    });
    streakPositions.needsUpdate = true;
  }

  return {
    setReducedMotion(value: boolean): void {
      reducedMotion = value;
      // A narrower view shows less movement at the edges of the screen.
      camera.fov = value ? 56 : 68;
      camera.updateProjectionMatrix();
    },

    render({ distance: ridden, speed, flow, sky: time }: View, dt: number): void {
      resize();
      shownFlow += (flow - shownFlow) * (1 - Math.exp(-dt / 2));
      const up = light(time, shownFlow);

      // At the end of a lap, the view jumps back to the start. The road, land and scenery match
      // there, and the sky and clouds move with the camera, so the jump can't be seen.
      const distance = lapPosition(ridden);

      // Keep the horizon level: no bobbing or leaning, and only part of the slope tilts the view.
      const here = beside(distance, 1.1, EYE_HEIGHT);
      camera.position.copy(here);
      const heading = headingAt(distance + 8);
      const pitch = Math.atan(slopeAt(distance + 6)) * 0.6 - 0.05;
      camera.rotation.set(pitch, -heading, 0);
      const turn = (headingAt(distance + 8) - headingAt(distance)) * 1.5;
      bike.rotation.y = reducedMotion ? 0 : -turn;

      sky.group.position.copy(here);
      clouds.position.set(here.x, here.y - 28, here.z);
      sun.target.position.copy(here);
      // Keep the light above the horizon, so the land is lit before the sun appears.
      sun.position.set(
        here.x + sunDirection.x * 100, here.y + Math.max(30, sunDirection.y * 100), here.z + sunDirection.z * 100);

      fireflyMaterial.opacity = shownFlow * (1 - smoothstep(-0.1, 0.45, up));
      fireflies.visible = fireflyMaterial.opacity > 0.01;
      accent.color.lerpColors(lowAccent, flowAccent, shownFlow);
      moveWind(speed, dt);
      renderer.render(scene, camera);
    },
  };
}
