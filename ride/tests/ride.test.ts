import assert from "node:assert/strict";
import test from "node:test";

import { LiveReading, SimulatedHeart } from "../src/heart.ts";
import { headingAt, LAP_LENGTH, roadAt, sectionAt, sectionIndexAt, segments, slopeAt } from "../src/route.ts";
import {
  createRide, profileProblem, stepRide, TUNING, upcoming, zoneFor, zoneShare,
} from "../src/sim.ts";
import { START_SKY, sunHeight, SUNRISE, sunrisesBy, SUNSET, sunsetsBy } from "../src/sky.ts";

const profile = { resting: 60, max: 180, limit: 165 };
const DT = 1 / 30;

function run(ride: ReturnType<typeof createRide>, bpm: number | null, seconds: number, who = profile) {
  for (let t = 0; t < seconds; t += DT) stepRide(ride, bpm, who, DT);
}

/** Ride three laps with a simulated rider who aims for the middle of each zone. */
function longRide() {
  const ride = createRide();
  const heart = new SimulatedHeart(90);
  const previews = new Map<number, number>();
  const laps: number[] = [];
  const events: { kind: string; time: number }[] = [];
  for (let t = 0; t < 3600 && laps.length < 3; t += DT) {
    const { low, high } = zoneFor(sectionAt(ride.section), profile);
    heart.step((low + high) / 2, DT);
    stepRide(ride, heart.read(), profile, DT);
    const next = upcoming(ride);
    if (next && !previews.has(ride.section + 1)) previews.set(ride.section + 1, next.seconds);
    if (ride.skyEvent && ride.skyEvent !== events.at(-1)) events.push(ride.skyEvent);
    if (ride.distance >= LAP_LENGTH * (laps.length + 1)) laps.push(ride.time);
  }
  return { ride, previews, laps, events };
}

test("the ride keeps going, with laps of about ten minutes", () => {
  const { ride, previews, laps } = longRide();
  assert.equal(laps.length, 3);
  laps.forEach((time, i) => {
    const took = time - (laps[i - 1] ?? 0);
    assert.ok(took > 540 && took < 690, `lap ${i + 1} took ${took.toFixed(0)} s`);
  });
  assert.ok((zoneShare(ride) ?? 0) > 0.8);
  assert.ok((ride.recovery ?? 0) > 10);
  for (let section = 1; section < segments.length * 3; section += 1) {
    const seconds = previews.get(section) ?? 0;
    assert.ok(seconds >= 20 && seconds <= 30, `section ${section} was shown ${seconds} s ahead`);
  }
});

test("sunrise and sunset take turns, about ten minutes per day", () => {
  const { ride, events } = longRide();
  assert.ok(events.length >= 5, `${events.length} events`);
  events.forEach(({ kind }, i) => assert.equal(kind, i % 2 ? "sunset" : "sunrise"));
  assert.ok(events[0].time > 90 && events[0].time < 240, `first sunrise at ${events[0].time.toFixed(0)} s`);
  for (let i = 2; i < events.length; i += 1) {
    const day = events[i].time - events[i - 2].time;
    assert.ok(day > 510 && day < 720, `a day took ${day.toFixed(0)} s`);
  }
  assert.equal(sunrisesBy(ride.sky) + sunsetsBy(ride.sky), events.length);
});

test("flow brings the next sunrise sooner, but even a resting rider gets there", () => {
  const skyAfter = (flow: number) => {
    const ride = createRide();
    ride.flow = flow;
    run(ride, 115, 30);
    return ride.sky;
  };
  assert.ok(skyAfter(1) > skyAfter(0));
  const resting = createRide();
  run(resting, 60, 900);
  assert.equal(sunrisesBy(resting.sky), 1);
});

test("the sky's horizon times and counts agree", () => {
  for (const at of [SUNRISE, SUNSET, 1 + SUNRISE]) assert.ok(Math.abs(sunHeight(at)) < 1e-9);
  assert.deepEqual([sunrisesBy(START_SKY), sunsetsBy(START_SKY)], [0, 0]);
  assert.deepEqual([sunrisesBy(0.5), sunsetsBy(0.5)], [1, 0]);
  assert.deepEqual([sunrisesBy(1), sunsetsBy(1)], [1, 1]);
});

test("harder effort is faster, but only up to the top of the zone", () => {
  const speedAt = (bpm: number) => {
    const ride = createRide();
    run(ride, bpm, 30);
    return ride.speed;
  };
  const { high } = zoneFor(segments[0], profile);
  assert.ok(speedAt(90) < speedAt(110));
  assert.equal(speedAt(high + 10), speedAt(high));
  assert.equal(speedAt(178), speedAt(high));
});

test("the descent is faster than the climb at the same heart rate", () => {
  const speedOn = (index: number) => {
    const ride = createRide();
    ride.distance = segments[index].start + 100;
    run(ride, 125, 25);
    assert.equal(ride.section, index);
    return ride.speed;
  };
  assert.ok(speedOn(2) > speedOn(1) + 2);
});

test("losing the signal stops the bike, even on the descent, and pauses scoring", () => {
  const ride = createRide();
  ride.distance = segments[2].start + 100;
  run(ride, 120, 30);
  const { time, scoredTime, flow, sky } = ride;
  run(ride, null, 20);
  assert.equal(ride.speed, 0);
  assert.equal(ride.status, "no-signal");
  assert.deepEqual([ride.time, ride.scoredTime, ride.flow, ride.sky], [time, scoredTime, flow, sky]);
  run(ride, 120, 5);
  assert.ok(ride.speed > 0);
});

test("sections carry on into the next lap, and only the first one is a warm-up", () => {
  assert.equal(sectionAt(0).name, "Warm-up");
  assert.equal(sectionAt(segments.length).name, segments[0].name);
  assert.equal(sectionAt(segments.length).start, LAP_LENGTH);
  assert.equal(sectionIndexAt(LAP_LENGTH - 0.01), segments.length - 1);
  assert.equal(sectionIndexAt(LAP_LENGTH), segments.length);
  assert.equal(sectionIndexAt(LAP_LENGTH * 2 + 1000), segments.length * 2 + 1);
});

test("recovery is measured separately on each descent", () => {
  const ride = createRide();
  ride.distance = segments[2].start + 100;
  run(ride, 150, 2);
  ride.distance = segments[5].start + 100;
  run(ride, 120, 2);
  assert.equal(ride.recovery, 0);
  run(ride, 108, 2);
  assert.equal(ride.recovery, 12);
});

test("heart rate has time to catch up before flow fades", () => {
  const ride = createRide();
  ride.flow = 0.5;
  run(ride, 70, TUNING.catchUp - 1);
  assert.equal(ride.status, "catching-up");
  assert.equal(ride.flow, 0.5);
  assert.equal(zoneShare(ride), null);
  run(ride, 70, 5);
  assert.equal(ride.status, "below");
  assert.ok(ride.flow < 0.5);
});

test("the rider's limit applies at all times and caps every target", () => {
  const ride = createRide();
  ride.flow = 0.5;
  run(ride, profile.limit + 1, 2);
  assert.equal(ride.status, "over-limit");
  assert.ok(ride.flow < 0.5);
  for (const limit of [90, 110, 130, 180]) {
    const who = { ...profile, limit };
    assert.equal(profileProblem(who), null);
    for (const segment of segments) {
      const { low, high } = zoneFor(segment, who);
      assert.ok(high <= limit && low >= who.resting && high - low >= 10);
    }
  }
});

test("rejects numbers that can't be used", () => {
  assert.equal(profileProblem(profile), null);
  for (const change of [{ resting: NaN }, { resting: 20 }, { max: 300 }, { limit: 181 }, { limit: 80 }, { max: 180.5 }]) {
    assert.ok(profileProblem({ ...profile, ...change }), JSON.stringify(change));
  }
});

test("an old reading expires, even if the server stops replying", () => {
  const reading = new LiveReading();
  assert.equal(reading.read(0), null);
  const data = { state: "connected", message: "Live", bpm: 120, samples: [{ age: 4, bpm: 120 }] };
  reading.update(data, 1000);
  reading.fail("Can't reach Daily Pulse.");
  assert.equal(reading.read(6999), 120);
  assert.equal(reading.read(7000), null);
  reading.update({ ...data, bpm: null }, 8000); // For example, no skin contact.
  assert.equal(reading.read(8001), null);
});

test("simulated heart rate lags and can drop out", () => {
  const heart = new SimulatedHeart(90);
  heart.step(150, 5);
  assert.ok(heart.read()! < 110);
  for (let i = 0; i < 120; i += 1) heart.step(150, 1);
  assert.ok(heart.read()! >= 148);
  heart.dropped = true;
  assert.equal(heart.read(), null);
});

test("the road is smooth, with wide bends, including where laps join", () => {
  for (let s = -50; s < LAP_LENGTH + 100; s += 1) {
    assert.ok(Math.abs(headingAt(s + 1) - headingAt(s)) < 1 / 250, `bend at ${s} m`);
    assert.ok(Math.abs(slopeAt(s + 1) - slopeAt(s)) < 0.004, `slope at ${s} m`);
  }
});

test("the end of a lap matches the start, so the join can't be seen", () => {
  const start = roadAt(0);
  const end = roadAt(LAP_LENGTH);
  assert.ok(Math.abs(end.y - start.y) < 0.01, `height differs by ${end.y - start.y} m`);
  for (let s = -50; s <= 600; s += 10) {
    const first = roadAt(s);
    const next = roadAt(LAP_LENGTH + s);
    for (const axis of ["x", "y", "z"] as const) {
      assert.ok(Math.abs((next[axis] - end[axis]) - (first[axis] - start[axis])) < 0.01, `${axis} at ${s} m`);
    }
  }
});
