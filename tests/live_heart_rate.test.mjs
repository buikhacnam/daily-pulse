import assert from "node:assert/strict";
import test from "node:test";

import { chartPath, STALE_SECONDS, WINDOW_SECONDS } from "../app/static/live-heart-rate.js";
import { pulseShape, stats } from "../app/static/live-monitor.js";

test("draws the chart from 60 seconds ago to now", () => {
  assert.equal(chartPath([], 600, 120), "");
  assert.equal(chartPath([{ age: WINDOW_SECONDS, bpm: 70 }, { age: 59, bpm: 70 }], 600, 120),
    "M0.0 60.0 L10.0 60.0");
});

test("breaks the line at gaps and stays inside the chart", () => {
  const path = chartPath([{ age: STALE_SECONDS + 1, bpm: 60 }, { age: 0, bpm: 180 }], 600, 120);
  assert.equal(path.match(/M/g).length, 2);
  for (const [, y] of path.matchAll(/[ML]\S+ (\S+)/g)) assert.ok(Number(y) >= 0 && Number(y) <= 120);
});

test("the simulated pulse has one main peak and joins smoothly between beats", () => {
  const points = Array.from({ length: 1000 }, (_, i) => pulseShape(i / 1000));
  const peak = points.indexOf(Math.max(...points)) / 1000;
  assert.ok(Math.abs(peak - 0.39) < 0.01);
  assert.ok(Math.max(...points) <= 1.05 && Math.min(...points) >= -0.35);
  assert.ok(Math.abs(pulseShape(0) - pulseShape(1)) < 0.001);
});

test("monitor stats use only real readings", () => {
  assert.deepEqual(stats([]), { low: "—", average: "—", high: "—" });
  assert.deepEqual(stats([{ bpm: 70 }, { bpm: 75 }, { bpm: 81 }]), { low: 70, average: 75, high: 81 });
});
