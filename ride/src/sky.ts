// The day cycle. 0 is midnight, 0.5 is midday and 1 is the next midnight. It keeps counting up,
// so 1.25 is during the second day. No Three.js here.

/** Meters for a full day at a sky rate of 1. At full flow, that's about 10 minutes of riding. */
export const SKY_LENGTH = 6200;
/** Rides start a couple of minutes before the first sunrise. */
export const START_SKY = 0.07;
/** Raises the sun's path, so nights are shorter than days. */
const LONGER_DAYS = 0.35;

export const SUNRISE = Math.acos(LONGER_DAYS) / (2 * Math.PI);
export const SUNSET = 1 - SUNRISE;

export type SkyEvent = "sunrise" | "sunset";

/** Height of the sun: 0 on the horizon, about -0.65 at midnight and 1.35 at midday. */
export function sunHeight(sky: number): number {
  return LONGER_DAYS - Math.cos(sky * 2 * Math.PI);
}

/** More flow moves the sky along faster. */
export function skyRate(flow: number): number {
  return 0.7 + 0.6 * flow;
}

export function sunrisesBy(sky: number): number {
  return Math.floor(sky - SUNRISE) + 1;
}

export function sunsetsBy(sky: number): number {
  return Math.floor(sky - SUNSET) + 1;
}
