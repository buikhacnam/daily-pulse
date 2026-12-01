// Shows live heart rate from the local Daily Pulse server, which handles Bluetooth.

import { createMonitor } from "./live-monitor.js";

export const WINDOW_SECONDS = 60;
export const STALE_SECONDS = 10;

/** Build an SVG path for the last minute, leaving gaps where readings stopped. */
export function chartPath(samples, width, height) {
  if (!samples.length) return "";
  const values = samples.map(({ bpm }) => bpm);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const span = Math.max(20, high - low + 4);
  const floor = (low + high - span) / 2;
  return samples.map(({ age, bpm }, i) => {
    const x = width * (1 - age / WINDOW_SECONDS);
    const y = height * (1 - (bpm - floor) / span);
    const gap = i === 0 || samples[i - 1].age - age > STALE_SECONDS;
    return `${gap ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
  }).join(" ");
}

function setup(card) {
  const find = (name) => card.querySelector(`[data-live="${name}"]`);
  const button = find("button");
  const status = find("status");
  const value = find("bpm");
  const line = find("line");
  const range = find("range");
  const devices = find("devices");
  const { width, height } = line.ownerSVGElement.viewBox.baseVal;

  const updateMonitor = createMonitor(
    document.querySelector("#live-monitor"), find("fullscreen"), document.querySelector(".app-shell"));

  let state = "idle";
  let latest = 0; // Ignores responses that arrive after a newer request was sent.
  let acting = false;
  let timer = null;
  let shownDevices = "[]";

  function setStatus(text) {
    // Avoid making screen readers repeat an unchanged status.
    if (status.textContent !== text) status.textContent = text;
  }

  function showDevices(list) {
    const key = JSON.stringify(list);
    if (key === shownDevices) return; // Keep keyboard focus while nothing has changed.
    shownDevices = key;
    devices.replaceChildren(...list.map(({ id, name }) => {
      const choice = document.createElement("button");
      choice.type = "button";
      choice.className = "connect-button secondary";
      choice.textContent = name;
      choice.addEventListener("click", () => act("connect", { device_id: id }));
      return choice;
    }));
  }

  function render(data) {
    state = data.state;
    card.dataset.state = state;
    value.textContent = data.bpm ?? "—";
    setStatus(data.message);
    showDevices(data.devices);
    button.textContent = {
      idle: data.devices.length ? "Scan again" : "Connect live HR",
      scanning: "Cancel",
      connecting: "Cancel",
      connected: "Disconnect",
    }[state];
    button.classList.toggle("secondary", state !== "idle");
    button.disabled = false;
    const path = chartPath(data.samples, width, height);
    line.setAttribute("d", path);
    updateMonitor(data, path);
    const values = data.samples.map(({ bpm }) => bpm);
    range.textContent = values.length
      ? `Range ${Math.min(...values)}–${Math.max(...values)} bpm` : "No readings yet";
  }

  function unavailable(text) {
    value.textContent = "—";
    line.setAttribute("d", "");
    range.textContent = "No readings";
    showDevices([]);
    button.disabled = true;
    setStatus(text);
    updateMonitor({ bpm: null, message: text, samples: [] }, "");
  }

  async function request(path = "", options = {}) {
    const current = ++latest;
    try {
      const response = await fetch(`/api/live-heart-rate${path}`, {
        cache: "no-store", signal: AbortSignal.timeout(15_000), ...options,
      });
      const data = await response.json();
      if (current !== latest) return;
      if (response.ok) render(data);
      else if (response.status === 403) unavailable("Live heart rate only works at http://localhost:8765 on the computer running Daily Pulse.");
      else if (response.status >= 500) unavailable("Daily Pulse had a problem. Check the server.");
      // For 404 and 409, the next update shows the current state.
    } catch {
      if (current === latest) unavailable("Can't reach Daily Pulse. Check that it's running.");
    }
  }

  async function poll() {
    if (!acting) await request();
    clearTimeout(timer);
    timer = setTimeout(poll, state === "idle" ? 3000 : 1000);
  }

  async function act(action, body) {
    if (acting) return;
    acting = true;
    await request(`/${action}`, {
      method: "POST",
      ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    acting = false;
    clearTimeout(timer);
    timer = setTimeout(poll, 500);
  }

  button.addEventListener("click", () => act(state === "idle" ? "scan" : "stop"));
  poll();
}

if (typeof document !== "undefined") {
  const card = document.querySelector("#live-heart-rate");
  if (card) setup(card);
}
