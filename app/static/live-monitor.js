// Full-screen heart rate monitor. BPM, stats and trend are real readings. The sweeping pulse
// is a decorative animation timed to the BPM: heart rate sensors don't send ECG data.

/** Height of the simulated pulse (about -0.25 to 1) at a point in one beat (0 to 1). */
export function pulseShape(phase) {
  const bump = (center, spread, size) => size * Math.exp(-((phase - center) ** 2) / (2 * spread ** 2));
  return bump(0.18, 0.025, 0.12) + bump(0.355, 0.011, -0.14) + bump(0.39, 0.014, 1)
    + bump(0.43, 0.013, -0.28) + bump(0.64, 0.04, 0.26);
}

/** Summarise the real readings from the last minute. */
export function stats(samples) {
  if (!samples.length) return { low: "—", average: "—", high: "—" };
  const values = samples.map(({ bpm }) => bpm);
  return {
    low: Math.min(...values),
    average: Math.round(values.reduce((sum, bpm) => sum + bpm, 0) / values.length),
    high: Math.max(...values),
  };
}

/** Set up the monitor. Returns a function that updates it with the latest server data. */
export function createMonitor(root, openButton, page) {
  const find = (name) => root.querySelector(`[data-monitor="${name}"]`);
  const exitButton = find("exit");
  const canvas = find("sweep");
  const context = canvas.getContext("2d");
  const heart = find("heart");
  const clock = find("clock");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  let bpm = null;
  let open = false;
  let frame = 0;
  let previous = 0;
  let columns = []; // One height per pixel across. null leaves a gap.
  let height = 0;
  let position = 0;
  let phase = 0;
  let wakeLock = null;

  function resize() {
    const ratio = window.devicePixelRatio || 1;
    const width = Math.floor(canvas.clientWidth);
    height = canvas.clientHeight;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    columns = new Array(width).fill(null);
    position = 0;
  }

  function advance(seconds) {
    const width = columns.length;
    const speed = width / (width < 700 ? 3 : 6); // Pixels per second.
    const end = position + speed * seconds;
    for (let x = Math.floor(position) + 1; x <= end; x += 1) {
      if (bpm !== null) phase = (phase + bpm / 60 / speed) % 1;
      columns[x % width] = bpm === null ? null : pulseShape(phase);
    }
    position = end % width;
    // Clear a gap just ahead of the sweep, like a bedside monitor.
    const gap = Math.ceil(width * 0.04);
    for (let i = 1; i <= gap; i += 1) columns[(Math.floor(position) + i) % width] = null;
  }

  function draw() {
    const width = columns.length;
    const toY = (value) => height * (0.72 - value * 0.58);
    context.clearRect(0, 0, width, height);
    context.beginPath();
    let drawing = false;
    columns.forEach((value, x) => {
      if (value === null) drawing = false;
      else if (drawing) context.lineTo(x, toY(value));
      else {
        context.moveTo(x, toY(value));
        drawing = true;
      }
    });
    context.lineJoin = "round";
    context.strokeStyle = "rgba(61, 255, 142, .2)"; // Soft glow behind the line.
    context.lineWidth = 9;
    context.stroke();
    context.strokeStyle = "#3dff8e";
    context.lineWidth = 2.5;
    context.stroke();
    const head = columns[Math.floor(position)];
    if (head !== null && head !== undefined) {
      context.fillStyle = "#d8ffe7";
      context.beginPath();
      context.arc(position, toY(head), 4.5, 0, Math.PI * 2);
      context.fill();
    }
  }

  function animate(now) {
    if (!open) return;
    // Keep real-time speed on slow displays, but limit the jump after the tab was hidden.
    const seconds = Math.min(Math.max(now - previous, 0) / 1000, 1);
    previous = now;
    if (columns.length) {
      advance(seconds);
      draw();
    }
    const beat = bpm === null ? 0 : Math.exp(-(((phase - 0.42) / 0.09) ** 2));
    heart.style.transform = `scale(${1 + beat * 0.22})`;
    frame = requestAnimationFrame(animate);
  }

  function startMotion() {
    cancelAnimationFrame(frame);
    heart.style.transform = "";
    root.classList.toggle("reduced-motion", reducedMotion.matches);
    if (!open || reducedMotion.matches) return;
    resize();
    previous = performance.now();
    frame = requestAnimationFrame(animate);
  }

  async function keepAwake() {
    if (!open || wakeLock || document.visibilityState !== "visible") return;
    try {
      const lock = await navigator.wakeLock?.request("screen");
      if (!lock) return;
      if (!open || wakeLock) {
        await lock.release();
        return;
      }
      wakeLock = lock;
      lock.addEventListener("release", () => {
        if (wakeLock === lock) wakeLock = null;
      });
    } catch {
      // Optional: the monitor still works if the screen can't be kept awake.
    }
  }

  function showTime() {
    clock.textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  async function show() {
    if (open) return;
    open = true;
    root.hidden = false;
    page.inert = true; // Keep keyboard and screen reader focus inside the monitor.
    document.body.classList.add("monitor-open");
    showTime();
    startMotion();
    exitButton.focus();
    keepAwake();
    try {
      await root.requestFullscreen();
      if (!open && document.fullscreenElement === root) await document.exitFullscreen();
    } catch {
      // If full screen isn't allowed, the monitor still fills the browser window.
    }
  }

  async function hide() {
    if (!open) return;
    open = false;
    cancelAnimationFrame(frame);
    root.hidden = true;
    page.inert = false;
    document.body.classList.remove("monitor-open");
    wakeLock?.release().catch(() => {});
    wakeLock = null;
    if (document.fullscreenElement === root) await document.exitFullscreen().catch(() => {});
    // Wait for the page to return from full screen, or the browser may drop the focus.
    requestAnimationFrame(() => {
      if (!open) openButton.focus();
    });
  }

  openButton.hidden = false;
  openButton.addEventListener("click", show);
  exitButton.addEventListener("click", hide);
  root.addEventListener("fullscreenchange", () => {
    if (document.fullscreenElement !== root) hide();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") hide();
  });
  document.addEventListener("visibilitychange", keepAwake);
  reducedMotion.addEventListener("change", startMotion);
  new ResizeObserver(() => {
    if (open && !reducedMotion.matches) resize();
  }).observe(canvas);
  setInterval(() => {
    if (open) showTime();
  }, 1000);

  return ({ bpm: latest, message, samples }, path) => {
    bpm = latest;
    if (bpm === null) {
      // Remove the old pulse straight away, so it can't look like a live one.
      columns.fill(null);
      context.clearRect(0, 0, columns.length, height);
      heart.style.transform = "";
    }
    root.classList.toggle("no-signal", bpm === null);
    find("bpm").textContent = bpm ?? "—";
    const status = find("status");
    if (status.textContent !== message) status.textContent = message;
    find("trend").setAttribute("d", path);
    for (const [name, value] of Object.entries(stats(samples))) find(name).textContent = value;
  };
}
