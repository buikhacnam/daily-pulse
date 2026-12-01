// Ride rules: heart rate + slope + time → speed, flow and time of day. No Three.js or page code here.

import { sectionAt, sectionIndexAt, slopeAt, type Segment } from "./route.ts";
import { SKY_LENGTH, skyRate, START_SKY, sunrisesBy, sunsetsBy, type SkyEvent } from "./sky.ts";

export interface Profile {
  resting: number;
  max: number;
  /** The rider's own upper limit. Targets never go above it. */
  limit: number;
}

export interface Zone {
  low: number;
  high: number;
}

/** Tune how the ride feels here. Speeds are in m/s and times are in seconds. */
export const TUNING = {
  baseSpeed: 2.5,
  effortSpeed: 9.5,
  slopeSpeed: 45, // A 6% slope changes the target speed by 2.7 m/s.
  minSpeed: 1.5,
  maxSpeed: 14,
  effortSmoothing: 4,
  momentum: 5,
  coastBraking: 0.9, // m/s², used after the signal is lost.
  catchUp: 35, // Time for heart rate to respond to a new section.
  signalCatchUp: 15,
  flowRise: 40,
  flowFade: 90,
  previewSeconds: 25,
};

/** Narrowest target, as a share of the heart rate range. */
const MIN_ZONE = 0.15;

export type Status = "no-signal" | "over-limit" | "in-zone" | "catching-up" | "below" | "above";

export interface Ride {
  distance: number;
  speed: number;
  /** Smoothed effort that drives the bike. */
  effort: number;
  /** 0 to 1. Rises in the target zone and fades slowly outside it. */
  flow: number;
  /** Time of day, which keeps counting up. See sky.ts. */
  sky: number;
  /** The latest sunrise or sunset, and the riding time when it happened. */
  skyEvent: { kind: SkyEvent; time: number } | null;
  /** Riding time. Doesn't include time without a signal. */
  time: number;
  zoneTime: number;
  scoredTime: number;
  catchUpLeft: number;
  /** Counted from the start of the ride, across laps. */
  section: number;
  status: Status;
  /** Highest reading so far on this descent, and the biggest drop after a peak on any descent. */
  descentPeak: number;
  recovery: number | null;
}

export function createRide(): Ride {
  return {
    distance: 0, speed: 0, effort: 0, flow: 0, sky: START_SKY, skyEvent: null, time: 0, zoneTime: 0, scoredTime: 0,
    catchUpLeft: TUNING.catchUp, section: 0, status: "no-signal",
    descentPeak: 0, recovery: null,
  };
}

/** Return what's wrong with the rider's numbers, or null if they can be used. */
export function profileProblem({ resting, max, limit }: Profile): string | null {
  if (![resting, max, limit].every(Number.isInteger)) return "Enter all three numbers as whole numbers.";
  if (resting < 30 || resting > 120) return "Resting heart rate should be between 30 and 120.";
  if (max < 100 || max > 230) return "Max heart rate should be between 100 and 230.";
  if (limit > max) return "Your upper limit can't be higher than your max heart rate.";
  if (limit < resting + 30) return "Your upper limit should be at least 30 bpm above your resting heart rate.";
  return null;
}

export function effortFor(bpm: number, { resting, max }: Profile): number {
  return Math.min(1, Math.max(0, (bpm - resting) / (max - resting)));
}

/** Target range in bpm, moved down if needed to stay within the rider's limit. */
export function zoneFor(segment: Segment, profile: Profile): Zone {
  const high = Math.min(segment.high, effortFor(profile.limit, profile));
  const low = Math.max(0, Math.min(segment.low, high - MIN_ZONE));
  const toBpm = (effort: number) => Math.round(profile.resting + effort * (profile.max - profile.resting));
  return { low: toBpm(low), high: Math.min(toBpm(high), profile.limit) };
}

/** The next section and the seconds until it starts, if it's coming up soon. */
export function upcoming(ride: Ride): { segment: Segment; seconds: number } | null {
  if (ride.status === "no-signal" || ride.speed < 1) return null;
  const next = sectionAt(ride.section + 1);
  const seconds = (next.start - ride.distance) / ride.speed;
  return seconds <= TUNING.previewSeconds ? { segment: next, seconds } : null;
}

/** Share of scored time spent in the zone, or null if nothing has been scored. */
export function zoneShare({ zoneTime, scoredTime }: Ride): number | null {
  return scoredTime > 0 ? zoneTime / scoredTime : null;
}

/** Move the ride forward. `bpm` is null when there's no current reading. */
export function stepRide(ride: Ride, bpm: number | null, profile: Profile, dt: number): void {
  if (dt <= 0) return;

  if (bpm === null) {
    // Without a reading, even a descent slows to a stop. Scoring and the sky pause.
    ride.speed = Math.max(0, ride.speed - TUNING.coastBraking * dt);
    ride.distance += ride.speed * dt;
    ride.status = "no-signal";
    ride.effort = 0;
    ride.catchUpLeft = Math.max(ride.catchUpLeft, TUNING.signalCatchUp);
    enterSection(ride);
    return;
  }

  enterSection(ride);
  const section = sectionAt(ride.section);
  const zone = zoneFor(section, profile);

  // Going above the target doesn't make the bike any faster.
  const target = effortFor(Math.min(bpm, zone.high), profile);
  ride.effort += (target - ride.effort) * (1 - Math.exp(-dt / TUNING.effortSmoothing));
  const wanted = TUNING.baseSpeed + TUNING.effortSpeed * ride.effort - TUNING.slopeSpeed * slopeAt(ride.distance);
  const goal = Math.min(TUNING.maxSpeed, Math.max(TUNING.minSpeed, wanted));
  ride.speed += (goal - ride.speed) * (1 - Math.exp(-dt / TUNING.momentum));

  const moved = ride.speed * dt;
  ride.distance += moved;
  ride.time += dt;

  score(ride, bpm, zone, profile, dt);
  ride.catchUpLeft = Math.max(0, ride.catchUpLeft - dt);
  moveSky(ride, moved);

  if (section.slope < 0) {
    ride.descentPeak = Math.max(ride.descentPeak, bpm);
    ride.recovery = Math.max(ride.recovery ?? 0, ride.descentPeak - bpm);
  }
}

function enterSection(ride: Ride): void {
  const index = sectionIndexAt(ride.distance);
  if (index === ride.section) return;
  ride.section = index;
  ride.catchUpLeft = TUNING.catchUp;
  ride.descentPeak = 0;
}

function moveSky(ride: Ride, moved: number): void {
  const before = ride.sky;
  ride.sky += (moved * skyRate(ride.flow)) / SKY_LENGTH;
  if (sunrisesBy(ride.sky) > sunrisesBy(before)) ride.skyEvent = { kind: "sunrise", time: ride.time };
  if (sunsetsBy(ride.sky) > sunsetsBy(before)) ride.skyEvent = { kind: "sunset", time: ride.time };
}

function score(ride: Ride, bpm: number, zone: Zone, { limit }: Profile, dt: number): void {
  if (bpm > limit) ride.status = "over-limit"; // The limit still applies while heart rate catches up.
  else if (bpm >= zone.low && bpm <= zone.high) ride.status = "in-zone";
  else if (ride.catchUpLeft > 0) ride.status = "catching-up";
  else ride.status = bpm < zone.low ? "below" : "above";

  if (ride.status === "catching-up") return;
  ride.scoredTime += dt;
  if (ride.status === "in-zone") {
    ride.zoneTime += dt;
    ride.flow = Math.min(1, ride.flow + dt / TUNING.flowRise);
  } else {
    ride.flow = Math.max(0, ride.flow - dt / TUNING.flowFade);
  }
}
