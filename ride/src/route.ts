// The road: what each section asks of the rider, and where the road goes. No Three.js here.

export interface Segment {
  name: string;
  /** Meters from the start of the route. */
  start: number;
  end: number;
  /** Rise over run: 0.06 is a 6% climb. */
  slope: number;
  /** Target effort, as a share of the range between resting and max heart rate. */
  low: number;
  high: number;
  /** Shown before the section starts and while heart rate catches up. */
  hint: string;
}

// Climbs and descents cancel out, so each lap ends at the height it started.
const plan: (Omit<Segment, "start" | "end"> & { length: number })[] = [
  { name: "Valley road", length: 900, slope: 0, low: 0.35, high: 0.55, hint: "Settle into an easy rhythm" },
  { name: "Forest climb", length: 700, slope: 0.045, low: 0.55, high: 0.72, hint: "Build up gradually" },
  { name: "Forest descent", length: 700, slope: -0.045, low: 0.4, high: 0.6, hint: "Ease off and let the hill carry you" },
  { name: "Ridge road", length: 700, slope: 0, low: 0.45, high: 0.65, hint: "Hold a steady effort" },
  { name: "Summit climb", length: 800, slope: 0.06, low: 0.6, high: 0.78, hint: "Build up gradually" },
  { name: "Long descent", length: 1000, slope: -0.048, low: 0.4, high: 0.6, hint: "Ease off and recover" },
];

let nextStart = 0;
/** One lap of the route. */
export const segments: Segment[] = plan.map(({ length, ...part }) => {
  const start = nextStart;
  nextStart += length;
  return { ...part, start, end: nextStart };
});

export const LAP_LENGTH = nextStart;
/** Extra road on each side of the lap, so you can't see the join when the view jumps back to the start. */
export const ROAD_BEFORE = 60;
export const ROAD_AFTER = 700;

/** Distance over which one slope changes into the next. */
const BLEND = 80;

export function smoothstep(from: number, to: number, value: number): number {
  const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
}

/** Position within the current lap. */
export function lapPosition(distance: number): number {
  return ((distance % LAP_LENGTH) + LAP_LENGTH) % LAP_LENGTH;
}

/** Sections are counted from the start of the ride and keep counting on later laps. */
export function sectionIndexAt(distance: number): number {
  const position = lapPosition(distance);
  return Math.floor(distance / LAP_LENGTH) * segments.length + segments.findIndex(({ end }) => position < end);
}

/** A section, with its start and end measured from the start of the ride. */
export function sectionAt(index: number): Segment {
  const segment = segments[index % segments.length];
  const offset = Math.floor(index / segments.length) * LAP_LENGTH;
  const section = { ...segment, start: segment.start + offset, end: segment.end + offset };
  return index === 0 ? { ...section, name: "Warm-up", hint: "Start easy and find a rhythm" } : section;
}

export function slopeAt(distance: number): number {
  const position = lapPosition(distance);
  const blend = (at: number) => smoothstep(at - BLEND / 2, at + BLEND / 2, position);
  // The change between laps is split across the end of one lap and the start of the next.
  const lapChange = segments[0].slope - segments[segments.length - 1].slope;
  let slope = segments[0].slope + lapChange * (blend(0) - 1 + blend(LAP_LENGTH));
  for (let i = 1; i < segments.length; i += 1) {
    slope += (segments[i].slope - segments[i - 1].slope) * blend(segments[i].start);
  }
  return slope;
}

/** Wide bends. Whole numbers of waves per lap make the end line up with the start. */
export function headingAt(distance: number): number {
  const angle = (lapPosition(distance) / LAP_LENGTH) * 2 * Math.PI;
  return 0.3 * Math.sin(angle * 4) + 0.15 * Math.sin(angle * 7);
}

export interface RoadPoint {
  x: number;
  y: number;
  z: number;
  heading: number;
}

// Add up the road in 1-meter steps once, then interpolate between them.
const table: RoadPoint[] = [];
{
  let x = 0;
  let y = 0;
  let z = 0;
  for (let distance = -ROAD_BEFORE; distance <= LAP_LENGTH + ROAD_AFTER; distance += 1) {
    const heading = headingAt(distance);
    table.push({ x, y, z, heading });
    x += Math.sin(heading);
    y += slopeAt(distance);
    z -= Math.cos(heading);
  }
}

/** A point on one lap or the extra road around it. Use `lapPosition` first for a ride distance. */
export function roadAt(distance: number): RoadPoint {
  const at = Math.min(table.length - 1, Math.max(0, distance + ROAD_BEFORE));
  const index = Math.min(table.length - 2, Math.floor(at));
  const mix = at - index;
  const a = table[index];
  const b = table[index + 1];
  return {
    x: a.x + (b.x - a.x) * mix,
    y: a.y + (b.y - a.y) * mix,
    z: a.z + (b.z - a.z) * mix,
    heading: a.heading + (b.heading - a.heading) * mix,
  };
}
