// Connects the page, the heart rate source, the ride rules and the 3D scene.

import "./ride.css";
import { LiveReading, pollLive, SimulatedHeart } from "./heart.ts";
import { LAP_LENGTH, lapPosition, roadAt, sectionAt } from "./route.ts";
import { createScene } from "./scene.ts";
import {
  createRide, profileProblem, stepRide, upcoming, zoneFor, zoneShare, type Profile, type Ride,
} from "./sim.ts";
import { sunrisesBy, sunsetsBy } from "./sky.ts";

const STORAGE_KEY = "daily-pulse-ride-profile";
/** Example numbers for the simulated rider, never used for a live ride. */
const SIMULATED_PROFILE: Profile = { resting: 60, max: 180, limit: 165 };
const MAX_STEP = 1 / 20;
/** Sky shown behind the start screen, just before sunrise. */
const PREVIEW_SKY = 0.17;
/** How long to show a sunrise or sunset message, in seconds of riding. */
const SKY_MESSAGE = 8;
const SIMULATOR_SPEED = 10;

function find<T extends Element = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing #${id}`);
  return element as unknown as T;
}

function setText(id: string, text: string): void {
  const element = find(id);
  if (element.textContent !== text) element.textContent = text;
}

function clockText(seconds: number): string {
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60) % 60;
  const hours = Math.floor(whole / 3600);
  const end = String(whole % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${end}` : `${minutes}:${end}`;
}

function countText(count: number, name: string): string {
  return `${count} ${name}${count === 1 ? "" : "s"}`;
}

const form = find<HTMLFormElement>("profile");
const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
const auto = find<HTMLInputElement>("auto");
const effort = find<HTMLInputElement>("effort");
const drop = find<HTMLInputElement>("drop");
const fast = find<HTMLInputElement>("fast");

const live = new LiveReading();
let simulated: SimulatedHeart | null = null;
let profile = SIMULATED_PROFILE;
let ride: Ride = createRide();
let mode: "start" | "riding" | "summary" = "start";
let wakeLock: WakeLockSentinel | null = null;

// --- Start screen ---

function loadProfile(): void {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Profile | null;
    if (!saved || profileProblem(saved)) return;
    field("resting").value = String(saved.resting);
    field("max").value = String(saved.max);
    field("limit").value = String(saved.limit);
    field("remember").checked = true;
  } catch {
    // Storage can be blocked or hold old data. The rider can still type the numbers in.
  }
}

function saveProfile(): void {
  try {
    if (field("remember").checked) localStorage.setItem(STORAGE_KEY, JSON.stringify(profile));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Remembering the numbers is optional.
  }
}

/** Fill in resting heart rate from Google Health. Demo data is never used. */
async function suggestResting(): Promise<void> {
  try {
    const response = await fetch("/api/trends?days=7");
    if (!response.ok) return;
    const data = await response.json() as { source: string; days: { resting_heart_rate: number | null }[] };
    if (data.source !== "google_health" || field("resting").value) return;
    const latest = data.days.map((day) => day.resting_heart_rate).filter((bpm) => bpm !== null).at(-1);
    if (latest === undefined) return;
    field("resting").value = String(latest);
    find("resting-note").prepend("Resting heart rate is from Google Health. ");
  } catch {
    // Optional: the rider can type it in.
  }
}

function showSensor(bpm: number | null): void {
  setText("sensor", bpm !== null ? `Live: ${bpm} bpm`
    : live.connected ? live.message
    : `${live.message.replace(/\.$/, "")}. Connect your sensor on the Daily Pulse dashboard. You can start now, and the bike will wait for a reading.`);
  find("sensor-dot").classList.toggle("on", bpm !== null);
}

function start(useSimulated: boolean): void {
  simulated = useSimulated ? new SimulatedHeart(SIMULATED_PROFILE.resting + 25) : null;
  ride = createRide();
  auto.checked = true;
  drop.checked = false;
  fast.checked = false;
  effort.disabled = true;
  mode = "riding";
  scene.setReducedMotion(field("reduced").checked);
  find("start").hidden = true;
  find("hud").hidden = false;
  find("simulator").hidden = !useSimulated;
  for (const id of ["source", "summary-source"]) {
    setText(id, useSimulated ? "Simulated heart rate" : "Live heart rate");
    find(id).classList.toggle("simulated", useSimulated);
  }
  setText("announce", "");
  find("end").focus();
  void keepAwake();
  // If full screen isn't allowed, the ride still fills the browser window.
  document.documentElement.requestFullscreen?.().catch(() => {});
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const entered: Profile = {
    resting: field("resting").valueAsNumber,
    max: field("max").valueAsNumber,
    limit: field("limit").valueAsNumber,
  };
  const problem = profileProblem(entered);
  setText("problem", problem ?? "");
  if (problem) return;
  profile = entered;
  saveProfile();
  start(false);
});

find("simulate").addEventListener("click", () => {
  profile = SIMULATED_PROFILE;
  setText("problem", "");
  start(true);
});

auto.addEventListener("change", () => {
  effort.disabled = auto.checked;
});
find("simulator").addEventListener("submit", (event) => event.preventDefault());

// --- Ending a ride ---

function leaveRide(): void {
  find("hud").hidden = true;
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

function showSummary(): void {
  mode = "summary";
  leaveRide();
  const share = zoneShare(ride);
  const sunrises = sunrisesBy(ride.sky);
  const sunsets = sunsetsBy(ride.sky);
  setText("summary-title", sunrises === 0 ? "Ride complete"
    : `You rode through ${countText(sunrises, "sunrise")}${sunsets ? ` and ${countText(sunsets, "sunset")}` : ""}`);
  setText("sum-zone", share === null ? "—" : `${Math.round(share * 100)}%`);
  setText("sum-recovery", ride.recovery === null ? "—" : `${ride.recovery} bpm`);
  setText("sum-sunrises", String(sunrises));
  setText("sum-sunsets", String(sunsets));
  setText("sum-time", clockText(ride.time));
  setText("sum-distance", `${(ride.distance / 1000).toFixed(1)} km`);
  find("summary").hidden = false;
  find("summary-title").focus();
}

find("end").addEventListener("click", showSummary);
find("again").addEventListener("click", () => {
  mode = "start";
  simulated = null;
  ride = createRide();
  find("summary").hidden = true;
  find("start").hidden = false;
  form.querySelector<HTMLButtonElement>("button[type=submit]")?.focus();
});

async function keepAwake(): Promise<void> {
  if (mode !== "riding" || wakeLock || document.visibilityState !== "visible") return;
  try {
    const lock = await navigator.wakeLock?.request("screen");
    if (!lock) return;
    if (mode !== "riding" || wakeLock) {
      await lock.release();
      return;
    }
    wakeLock = lock;
    lock.addEventListener("release", () => {
      if (wakeLock === lock) wakeLock = null;
    });
  } catch {
    // Optional: the ride still works if the screen can't be kept awake.
  }
}
document.addEventListener("visibilitychange", keepAwake);

// --- Ride display ---

function drawCourse(): void {
  const distances = Array.from({ length: 121 }, (_, i) => (i / 120) * LAP_LENGTH);
  const heights = distances.map((distance) => roadAt(distance).y);
  const low = Math.min(...heights);
  const span = Math.max(...heights) - low;
  const points = heights.map((height, i) => `${i * 5} ${(50 - ((height - low) / span) * 42).toFixed(1)}`);
  const shape = `M0 60 L${points.join(" L")} L600 60 Z`;
  find("hills").setAttribute("d", shape);
  find("ridden").setAttribute("d", shape);
}

/** Messages for screen readers. They aren't shown on screen. */
function cue(zone: { low: number; high: number }): [title: string, text: string] {
  const section = sectionAt(ride.section);
  if (ride.status === "no-signal") {
    return ["Waiting for heart rate", simulated ? "The simulated signal is off" : live.message];
  }
  // Going over the limit matters more than anything coming up.
  if (ride.status === "over-limit") return ["Ease off", `You're above your limit of ${profile.limit} bpm`];
  const next = upcoming(ride);
  if (next) {
    const target = zoneFor(next.segment, profile);
    return [`${next.segment.name} in ${Math.ceil(next.seconds)} s`, `${next.segment.hint} · ${target.low}–${target.high} bpm`];
  }
  if (ride.skyEvent && ride.time - ride.skyEvent.time < SKY_MESSAGE) {
    return ride.skyEvent.kind === "sunrise"
      ? [`Sunrise ${sunrisesBy(ride.sky)}`, "A new day. Next: chase the sunset"]
      : [`Sunset ${sunsetsBy(ride.sky)}`, "Into the night. Next: chase the sunrise"];
  }
  if (ride.status === "in-zone") return ["In the zone", ride.flow < 1 ? "Your flow is building" : "Full flow. Enjoy the ride"];
  if (ride.status === "catching-up") return [section.name, `${section.hint}. Your heart rate needs time to respond`];
  if (ride.status === "below") return ["Below the zone", `If it feels OK, build gently toward ${zone.low} bpm`];
  return ["Above the zone", `Ease back toward ${zone.high} bpm`];
}

let announced = "";
function showRide(bpm: number | null): void {
  const section = sectionAt(ride.section);
  const zone = zoneFor(section, profile);
  const [title, text] = cue(zone);
  setText("bpm", bpm === null ? "—" : String(bpm));
  setText("speed", String(Math.round(ride.speed * 3.6)));
  setText("flow-value", `${Math.round(ride.flow * 100)}%`);
  setText("section", `${section.name} · Lap ${Math.floor(ride.distance / LAP_LENGTH) + 1}`);
  setText("clock", clockText(ride.time));
  find("hud").dataset.status = ride.status;

  // Announce each new cue once, not every second of a countdown.
  const key = title.replace(/ in \d+ s$/, " coming up");
  if (key !== announced) {
    announced = key;
    setText("announce", `${key}. ${text}`);
  }

  find("flow").style.width = `${ride.flow * 100}%`;

  const progress = lapPosition(ride.distance) / LAP_LENGTH;
  find("ridden").style.clipPath = `inset(0 ${(1 - progress) * 100}% 0 0)`;
  for (const end of ["x1", "x2"]) find("here").setAttribute(end, String(progress * 600));
}

// --- Main loop ---

function advance(seconds: number, now: number): number | null {
  if (!simulated) {
    const bpm = live.read(now);
    for (let left = seconds; left > 0; left -= MAX_STEP) stepRide(ride, bpm, profile, Math.min(left, MAX_STEP));
    return bpm;
  }
  simulated.dropped = drop.checked;
  for (let left = seconds * (fast.checked ? SIMULATOR_SPEED : 1); left > 0; left -= MAX_STEP) {
    const dt = Math.min(left, MAX_STEP);
    const { low, high } = zoneFor(sectionAt(ride.section), profile);
    const manual = profile.resting + (Number(effort.value) / 100) * (profile.max - profile.resting);
    simulated.step(auto.checked ? (low + high) / 2 : manual, dt);
    stepRide(ride, simulated.read(), profile, dt);
  }
  return simulated.read();
}

let previous = performance.now();
function frame(now: number): void {
  // Keep real-time speed on slow displays, but don't jump ahead after the tab was hidden.
  const seconds = Math.min(Math.max(now - previous, 0) / 1000, 0.5);
  previous = now;

  if (mode === "riding") {
    showRide(advance(seconds, now));
  } else if (mode === "start") {
    showSensor(live.read(now));
  }

  scene.render({
    distance: ride.distance,
    speed: mode === "riding" ? ride.speed : 0,
    flow: ride.flow,
    sky: mode === "start" ? PREVIEW_SKY : ride.sky,
  }, seconds);
  requestAnimationFrame(frame);
}

function createSceneOrExplain(): ReturnType<typeof createScene> {
  try {
    return createScene(find<HTMLCanvasElement>("view"));
  } catch (error) {
    setText("problem", "Couldn't start 3D graphics. Check that WebGL is turned on in your browser.");
    for (const button of form.querySelectorAll("button")) button.disabled = true;
    throw error;
  }
}

const scene = createSceneOrExplain();
field("reduced").checked = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
field("reduced").addEventListener("change", () => scene.setReducedMotion(field("reduced").checked));
scene.setReducedMotion(field("reduced").checked);
loadProfile();
void suggestResting();
drawCourse();
pollLive(live);
requestAnimationFrame(frame);
