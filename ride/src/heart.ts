// Where heart rate comes from: the local Daily Pulse server, or a simulated rider for testing.

/** Same limit as the server: a reading older than this is never used. */
export const STALE_SECONDS = 10;
const POLL_MS = 1000;
const TIMEOUT_MS = 4000;

export interface LiveData {
  state: string;
  message: string;
  bpm: number | null;
  samples: { age: number; bpm: number }[];
}

/** Holds the latest reading and drops it once it's too old, even if the server stops replying. */
export class LiveReading {
  message = "Checking for your heart rate sensor…";
  connected = false;
  private bpm: number | null = null;
  private expires = 0;

  /** `askedAt` is when the request was sent, so a slow reply can't make a reading look newer. */
  update(data: LiveData, askedAt: number): void {
    this.message = data.message;
    this.connected = data.state === "connected";
    const latest = data.samples.at(-1);
    this.bpm = data.bpm !== null && latest ? data.bpm : null;
    this.expires = latest ? askedAt + (STALE_SECONDS - latest.age) * 1000 : 0;
  }

  fail(message: string): void {
    this.message = message;
    this.connected = false;
  }

  read(now: number): number | null {
    return now < this.expires ? this.bpm : null;
  }
}

/** Check the server once a second. Each check finishes before the next one starts. */
export function pollLive(reading: LiveReading): void {
  async function poll(): Promise<void> {
    const askedAt = performance.now();
    try {
      const response = await fetch("/api/live-heart-rate", {
        cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.ok) reading.update(await response.json() as LiveData, askedAt);
      else if (response.status === 403) reading.fail("Open this page at http://localhost:8765 on the computer running Daily Pulse.");
      else reading.fail("Daily Pulse had a problem. Check the server.");
    } catch {
      reading.fail("Can't reach Daily Pulse. Check that it's running.");
    }
    setTimeout(poll, POLL_MS);
  }
  void poll();
}

/** A pretend rider whose heart rate responds slowly, like a real one. */
export class SimulatedHeart {
  dropped = false;
  private bpm: number;
  private clock = 0;

  constructor(start: number) {
    this.bpm = start;
  }

  /** `goal` is the heart rate this effort would eventually reach. */
  step(goal: number, dt: number): void {
    this.clock += dt;
    const lag = goal > this.bpm ? 22 : 32; // Heart rate falls more slowly than it rises.
    this.bpm += (goal - this.bpm) * (1 - Math.exp(-dt / lag));
  }

  read(): number | null {
    return this.dropped ? null : Math.round(this.bpm + Math.sin(this.clock / 3));
  }
}
