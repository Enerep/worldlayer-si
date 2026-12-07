/* WorldLayer trek map: a real-terrain diorama with a day-by-day route, labels and a guided flyover. */

import { loadTrek } from './data.js';
import { buildModel } from './model.js';
import { Renderer } from './renderer.js';
import { Camera } from './camera.js';
import { LabelLayer } from './labels.js';
import { attachControls } from './controls.js';
import { clamp, smoothstep } from './math.js';

export const LIGHTS = {
  morning: { label: 'Morning light', azimuth: 112, elevation: 21, sun: [1.0, 0.9, 0.78], sky: [0.6, 0.7, 0.84], haze: [0.86, 0.89, 0.93], hazeDensity: 2.6e-6, exposure: 1.08, snowline: 5500 },
  midday: { label: 'Midday light', azimuth: 175, elevation: 56, sun: [1.0, 0.98, 0.95], sky: [0.58, 0.68, 0.82], haze: [0.88, 0.9, 0.92], hazeDensity: 2.2e-6, exposure: 0.96, snowline: 5500 },
  evening: { label: 'Evening light', azimuth: 252, elevation: 10, sun: [1.0, 0.7, 0.46], sky: [0.5, 0.54, 0.72], haze: [0.93, 0.85, 0.8], hazeDensity: 3.2e-6, exposure: 1.15, snowline: 5500 },
};

const COLORS = {
  accent: [1.0, 0.31, 0.17],
  accentSoft: [1.0, 0.55, 0.42],
  ink: [0.12, 0.16, 0.16],
  paper: [1.0, 0.995, 0.98],
  flight: [0.12, 0.16, 0.16],
};

const fmt = new Intl.NumberFormat('en');
const metres = value => `${fmt.format(Math.round(value))} m`;

function sunVector({ azimuth, elevation }) {
  const a = azimuth * Math.PI / 180, e = elevation * Math.PI / 180;
  return [Math.sin(a) * Math.cos(e), Math.sin(e), -Math.cos(a) * Math.cos(e)];
}

const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));

export async function createTrekMap(options) {
  const { trek, field, overlay } = await loadTrek(options.trekUrl, options.onProgress);
  const map = new TrekMap({ ...options, trek, field, overlay });
  await map.ready;
  return map;
}

export class TrekMap extends EventTarget {
  constructor({ canvas, labelRoot, trek, field, overlay, reducedMotion = false, cooperative = false, light = 'morning', meshStep }) {
    super();
    this.canvas = canvas;
    this.trek = trek;
    this.field = field;
    this.reducedMotion = reducedMotion;
    const small = Math.min(screen.width, screen.height) < 600 || (navigator.hardwareConcurrency || 8) <= 4;
    this.overlay = overlay;
    this.meshStep = meshStep ?? (small ? 3 : 2);
    this.renderer = new Renderer(canvas, field, overlay, { meshStep: this.meshStep });
    this.camera = new Camera(field);
    this.labels = new LabelLayer(labelRoot);
    this.day = null;
    this.progress = -1;
    this.tour = null;
    this.rise = reducedMotion ? 1 : 0;
    this.contours = 1;
    this.time = 0;
    this.userMoved = false;
    this.raf = 0;
    this.last = 0;
    this.frame = this.frame.bind(this);

    this.buildRoute();
    this.buildFlight();
    this.buildLabels();
    this.setLight(light, { immediate: true });
    this.resize();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.controls = attachControls(this, { cooperative });
    this.lost = false;
    canvas.addEventListener('webglcontextlost', event => {
      event.preventDefault();
      this.lost = true;
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    });
    canvas.addEventListener('webglcontextrestored', () => {
      this.renderer = new Renderer(canvas, field, this.overlay, { meshStep: this.meshStep });
      this.renderer.setRibbon('route', this.route.points, this.route.distances);
      if (this.flightRibbon) this.renderer.setRibbon('flight', ...this.flightRibbon);
      this.renderer.requestShade(this.light.sunDir, 3);
      this.lost = false;
      this.resize();
    });
    this.ready = this.start();
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  on(type, handler) { this.addEventListener(type, event => handler(event.detail)); return this; }

  // ------------------------------------------------------------------ setup

  buildRoute() {
    const { route } = this.trek, f = this.field, step = this.renderer.meshStep;
    const n = route.points.length / 2;
    const points = new Float32Array(n * 3);
    const distances = new Float32Array(route.distance);
    // A light smoothing pass removes 25 m sampling jitter but keeps switchbacks.
    const uv = Float32Array.from(route.points);
    for (let pass = 0; pass < 2; pass++) {
      const src = uv.slice();
      for (let i = 1; i < n - 1; i++) {
        for (let a = 0; a < 2; a++) uv[i * 2 + a] = src[i * 2 + a] * 0.5 + (src[(i - 1) * 2 + a] + src[(i + 1) * 2 + a]) * 0.25;
      }
    }
    for (let i = 0; i < n; i++) {
      const u = uv[i * 2], v = uv[i * 2 + 1];
      points.set(f.toWorld(u, v, f.meshSample(u, v, step)), i * 3);
    }
    this.route = { points, distances, count: n, elevation: route.elevation, length: distances[n - 1] || 0 };
    this.renderer.setRibbon('route', points, distances);
    this.days = buildModel(this.trek).days;
  }

  buildFlight() {
    const spec = this.trek.flights;
    if (!spec || !this.trek.stops[spec.airport]) return;
    const f = this.field, step = this.renderer.meshStep;
    const [u, v] = this.trek.stops[spec.airport].at;
    const start = f.toWorld(u, v, f.meshSample(u, v, step));
    const [lon, lat] = f.lonLat(start[0], start[2]);
    let dx = (spec.hub.lon - lon) * Math.cos(lat * Math.PI / 180), dz = -(spec.hub.lat - lat);
    const len = Math.hypot(dx, dz);
    dx /= len; dz /= len;
    const exits = [dx > 0 ? (f.halfX - start[0]) / dx : dx < 0 ? (-f.halfX - start[0]) / dx : Infinity,
      dz > 0 ? (f.halfZ - start[2]) / dz : dz < 0 ? (-f.halfZ - start[2]) / dz : Infinity];
    const reach = Math.min(...exits) + 9000;
    const points = [], distances = [];
    let total = 0;
    for (let i = 0; i <= 64; i++) {
      const t = i / 64;
      const p = [start[0] + dx * reach * t, start[1] + 3400 * (1 - (1 - t) ** 2.2) + 30, start[2] + dz * reach * t];
      if (i) total += Math.hypot(p[0] - points[points.length - 3], p[1] - points[points.length - 2], p[2] - points[points.length - 1]);
      points.push(...p);
      distances.push(total);
    }
    this.flightRibbon = [new Float32Array(points), new Float32Array(distances)];
    this.renderer.setRibbon('flight', ...this.flightRibbon);
    this.flight = { start, end: points.slice(-3), hub: spec.hub };
  }

  buildLabels() {
    const f = this.field, step = this.renderer.meshStep;
    const sleeps = new Map();
    this.days.forEach(day => { if (day.sleep) sleeps.set(day.sleep, [...(sleeps.get(day.sleep) || []), day.day]); });
    this.stopLabels = [];
    for (const [id, stop] of Object.entries(this.trek.stops)) {
      const [u, v] = stop.at;
      const world = f.toWorld(u, v, f.meshSample(u, v, step));
      world[1] += 25;
      const el = document.createElement('button');
      el.type = 'button';
      el.className = `wl-stop wl-stop--${stop.kind || 'place'}`;
      el.dataset.stop = id;
      const nights = sleeps.get(id);
      el.setAttribute('aria-label', `${stop.name}, ${metres(stop.ele)}`);
      el.innerHTML = '<span class="wl-stop-pin" aria-hidden="true"></span><span class="wl-stop-text"><span class="wl-stop-name"></span><span class="wl-stop-meta"></span></span>';
      el.querySelector('.wl-stop-name').textContent = stop.name;
      el.querySelector('.wl-stop-meta').textContent = metres(stop.ele);
      el.addEventListener('click', () => this.emit('stop', { id, stop, nights }));
      this.stopLabels.push(this.labels.add({ id: `stop:${id}`, world, element: el, priority: 50, showOccluded: true, stop: id }));
    }
    for (const peak of this.trek.peaks) {
      const [u, v] = peak.at;
      const world = f.toWorld(u, v, f.sample(u, v));
      world[1] += 40;
      const el = document.createElement('div');
      el.className = `wl-peak wl-peak--rank${peak.rank}`;
      el.innerHTML = '<span class="wl-peak-name"></span><span class="wl-peak-meta"></span><span class="wl-peak-tick" aria-hidden="true"></span>';
      el.querySelector('.wl-peak-name').textContent = peak.name;
      el.querySelector('.wl-peak-meta').textContent = metres(peak.ele);
      this.labels.add({ id: `peak:${peak.name}`, world, element: el, priority: peak.rank === 1 ? 70 + peak.ele / 1e4 : 30 + peak.ele / 1e4, maxDistance: peak.rank === 1 ? 0 : 52000 });
    }
    if (this.flight) {
      const el = document.createElement('div');
      el.className = 'wl-flight';
      el.innerHTML = '<span class="wl-flight-icon" aria-hidden="true">✈</span><span class="wl-flight-text"></span>';
      el.querySelector('.wl-flight-text').textContent = `${this.flight.hub.name}`;
      this.flightLabel = this.labels.add({ id: 'flight', world: this.flight.end, element: el, priority: 90, occlude: false, hidden: true });
    }
    const hiker = document.createElement('div');
    hiker.className = 'wl-hiker';
    hiker.innerHTML = '<span class="wl-hiker-halo"></span><span class="wl-hiker-dot"></span><span class="wl-hiker-tag"></span>';
    this.hiker = this.labels.add({ id: 'hiker', world: null, element: hiker, priority: 200, collide: false, anchor: 'center', showOccluded: true, hidden: true });
    this.refreshLabelStates();
  }

  refreshLabelStates() {
    const day = this.day ? this.days[this.day - 1] : null;
    const active = new Set(day ? [...(day.stops || []), day.sleep].filter(Boolean) : []);
    for (const label of this.stopLabels) {
      const on = active.has(label.stop);
      label.priority = on ? 120 : 50;
      label.element.classList.toggle('is-active', on);
      label.element.classList.toggle('is-muted', !!day && !on);
      label.element.classList.toggle('is-sleep', !!day && day.sleep === label.stop);
    }
    if (this.flightLabel) this.flightLabel.hidden = !(day && day.flight);
    this.labels.measure();
  }

  async start() {
    this.camera.updateMatrices();
    this.renderer.requestShade(this.light.sunDir, 3);
    while (this.renderer.stepShade()) await nextFrame();
    const goal = this.overviewGoal();
    if (this.reducedMotion) this.camera.jump(goal);
    else {
      this.camera.jump({ ...goal, yaw: goal.yaw - 0.75, pitch: goal.pitch + 0.18, distance: goal.distance * 1.25 });
      this.camera.flyTo(goal, 3.2);
    }
    this.requestRender();
    this.emit('ready');
  }

  // ------------------------------------------------------------------ render loop

  requestRender() {
    if (!this.raf && !this.lost) this.raf = requestAnimationFrame(this.frame);
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    this.renderer.resize(rect.width, rect.height, ratio);
    this.camera.size = [rect.width, rect.height];
    this.requestRender();
  }

  frame(now) {
    this.raf = 0;
    if (this.lost) return;
    const dt = this.last ? clamp((now - this.last) / 1000, 0, 0.05) : 1 / 60;
    this.last = Math.max(this.last, now);
    this.time += dt;
    let active = this.renderer.stepShade();
    if (this.rise < 1) {
      this.rise = Math.min(1, this.rise + dt / 2.2);
      active = true;
    }
    if (this.tour) { this.updateTour(dt); active = true; }
    this.camera.update(dt);
    if (this.camera.moving) active = true;
    this.camera.updateMatrices();
    const rise = 1 - (1 - this.rise) ** 3;
    this.renderer.render({
      viewProj: this.camera.viewProj, camPos: this.camera.eye, light: this.light, rise,
      contours: this.contours, time: this.time, ribbons: this.ribbonPasses(),
    });
    this.labels.root.classList.toggle('is-visible', this.rise > 0.85);
    if (this.hiker.world) this.updateHiker();
    this.labels.update(this.camera, this.field);
    this.emit('camera', this.camera.state);
    if (active) this.requestRender();
    else this.last = 0;
  }

  ribbonPasses() {
    const show = smoothstep(0.7, 1, this.rise);
    if (!show) return [];
    const day = this.day ? this.days[this.day - 1] : null;
    const playing = this.progress >= 0;
    const passes = [
      { name: 'route', hidden: true, width: 2.4, core: COLORS.ink, casing: COLORS.ink, coreRatio: 1, opacity: 0.28 * show, dash: 140, lift: 4 },
    ];
    if (!day || day.first == null) {
      passes.push({
        name: 'route', width: 6.5, core: playing ? COLORS.ink : COLORS.accent, done: COLORS.accent, casing: COLORS.paper,
        coreRatio: 0.52, opacity: show, progress: playing ? this.progress : -1, flow: this.tour ? 1 : 0,
      });
    } else {
      passes.push({ name: 'route', width: 4.5, core: COLORS.ink, casing: COLORS.paper, coreRatio: 0.45, opacity: 0.55 * show });
      passes.push({
        name: 'route', first: day.first, count: day.last - day.first + 1, width: 8, core: playing ? COLORS.ink : COLORS.accent,
        done: COLORS.accent, casing: COLORS.paper, coreRatio: 0.56, opacity: show, progress: playing ? this.progress : -1,
        flow: this.tour ? 1 : 0, lift: 8,
      });
    }
    if (day?.flight && this.flight) {
      passes.push({ name: 'flight', width: 3, core: COLORS.ink, casing: COLORS.paper, coreRatio: 0.5, opacity: 0.9 * show, dash: 700, lift: 0, bias: 0 });
    }
    return passes;
  }

  // ------------------------------------------------------------------ views

  overviewGoal() {
    const f = this.field, vs = f.vScale;
    const pts = [];
    for (const x of [-f.halfX, f.halfX]) for (const z of [-f.halfZ, f.halfZ]) {
      pts.push([x, (f.floor + 400) * vs, z], [x, 5200 * vs, z]);
    }
    return this.camera.frame(pts, { yaw: -0.36, pitch: 0.62, padding: 1.0, minDistance: 20000 });
  }

  dayGoal(number) {
    const day = this.days[number - 1];
    const R = this.route.points;
    const at = i => [R[i * 3], R[i * 3 + 1], R[i * 3 + 2]];
    let pts = [];
    if (day.first != null) {
      const stride = Math.max(1, Math.floor((day.last - day.first) / 60));
      for (let i = day.first; i <= day.last; i += stride) pts.push(at(i));
      pts.push(at(day.last));
    }
    if (day.flight && this.flight) {
      pts.push(this.flight.start);
      const mid = this.flight.start.map((v, a) => v + (this.flight.end[a] - v) * 0.45);
      pts.push(mid);
    }
    if (!pts.length) return this.overviewGoal();
    // Look along the direction of travel, slightly from the side.
    const a = pts[0];
    let far = a, best = 0;
    for (const p of pts) { const d = Math.hypot(p[0] - a[0], p[2] - a[2]); if (d > best) { best = d; far = p; } }
    let yaw = best > 500 ? Math.atan2(-(far[0] - a[0]), -(far[2] - a[2])) : this.camera.goal.yaw;
    yaw += 0.42;
    // Pad the frame with the surrounding terrain so short days still read in context.
    const lift = pts.map(p => [p[0], p[1] + 900, p[2]]);
    return this.camera.frame([...pts, ...lift], { yaw, pitch: 0.5, padding: 1.22, minDistance: 7000 });
  }

  showOverview({ animate = true } = {}) {
    this.stopTour();
    this.day = null;
    this.userMoved = false;
    this.refreshLabelStates();
    this.go(this.overviewGoal(), animate);
  }

  showDay(number, { animate = true } = {}) {
    if (!this.days[number - 1]) return;
    if (this.tour) this.stopTour();
    this.setProgress(-1);
    this.day = number;
    this.userMoved = false;
    this.refreshLabelStates();
    this.go(this.dayGoal(number), animate);
  }

  go(goal, animate) {
    if (!animate || this.reducedMotion) this.camera.flyTo(goal, 0);
    else this.camera.flyTo(goal, 1.9);
    this.requestRender();
  }

  /** Called when the person grabs the map. */
  interrupt() {
    this.userMoved = true;
    this.camera.cancelFlight();
    if (this.tour) this.stopTour();
    this.emit('interact');
  }

  setInsets(insets) {
    const changed = ['top', 'right', 'bottom', 'left'].some(k => Math.abs((insets[k] || 0) - this.camera.insets[k]) > 1);
    if (!changed) return;
    this.camera.insets = { top: 0, right: 0, bottom: 0, left: 0, ...insets };
    if (!this.userMoved && !this.tour) this.go(this.day ? this.dayGoal(this.day) : this.overviewGoal(), false);
    this.requestRender();
  }

  setLight(name, { immediate = false } = {}) {
    const preset = LIGHTS[name] || LIGHTS.morning;
    this.lightName = name;
    this.light = { ...preset, sunDir: sunVector(preset) };
    if (!immediate) this.renderer.requestShade(this.light.sunDir, 4);
    this.requestRender();
    this.emit('light', { name, ...preset });
  }

  zoomBy(factor) { this.interrupt(); this.controls.zoomAt(factor); }

  resetNorth() {
    this.interrupt();
    this.camera.flyTo({ yaw: 0, pitch: Math.max(this.camera.goal.pitch, 0.7) }, this.reducedMotion ? 0 : 1);
    this.requestRender();
  }

  // ------------------------------------------------------------------ progress and flyover

  pointAt(distance) {
    const D = this.route.distances, R = this.route.points, n = this.route.count;
    distance = clamp(distance, 0, D[n - 1]);
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (D[mid] <= distance) lo = mid; else hi = mid; }
    const t = D[hi] > D[lo] ? (distance - D[lo]) / (D[hi] - D[lo]) : 0;
    return [0, 1, 2].map(a => R[lo * 3 + a] + (R[hi * 3 + a] - R[lo * 3 + a]) * t);
  }

  elevationAt(distance) {
    const D = this.route.distances, E = this.route.elevation, n = this.route.count;
    distance = clamp(distance, 0, D[n - 1]);
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (D[mid] <= distance) lo = mid; else hi = mid; }
    const t = D[hi] > D[lo] ? (distance - D[lo]) / (D[hi] - D[lo]) : 0;
    return E[lo] + (E[hi] - E[lo]) * t;
  }

  dayAt(distance) {
    const walking = this.days.filter(d => d.first != null);
    return walking.find(d => distance >= d.startDist && distance < d.endDist) || walking[walking.length - 1];
  }

  /** Show the walker at a distance along the route (metres), or hide it with -1. */
  setProgress(distance) {
    this.progress = distance;
    this.hiker.hidden = distance < 0;
    this.hiker.world = distance < 0 ? null : this.pointAt(distance);
    if (this.hiker.world) this.updateHiker();
    this.requestRender();
  }

  updateHiker() {
    const tag = this.hiker.element.querySelector('.wl-hiker-tag');
    const text = metres(this.elevationAt(this.progress));
    if (tag.textContent !== text) tag.textContent = text;
  }

  play() {
    if (!this.route.count) return;
    const day = this.day ? this.days[this.day - 1] : null;
    let start = 0;
    if (day?.first != null) start = day.startDist;
    else if (this.progress > 0 && this.progress < this.route.length - 50) start = this.progress;
    this.tour = { distance: start, hold: 0.5, day: this.dayAt(start + 1).day };
    this.day = this.tour.day;
    this.refreshLabelStates();
    this.camera.rate = 2.4;
    this.setProgress(start);
    this.emit('tour', { playing: true });
    this.emit('day', { day: this.day, source: 'tour' });
    this.requestRender();
  }

  stopTour() {
    if (!this.tour) return;
    this.tour = null;
    this.camera.rate = 9;
    this.emit('tour', { playing: false });
  }

  updateTour(dt) {
    const t = this.tour;
    const day = this.days[t.day - 1];
    if (t.hold > 0) t.hold -= dt;
    else {
      const intoDay = t.distance - day.startDist, toEnd = day.endDist - t.distance;
      const speed = 1700 * (0.3 + 0.7 * smoothstep(0, 2600, toEnd)) * (0.4 + 0.6 * smoothstep(0, 1800, intoDay));
      t.distance = Math.min(day.endDist, t.distance + speed * (this.reducedMotion ? 4 : 1) * dt);
      if (t.distance >= day.endDist - 0.5) {
        const next = this.days.find(d => d.day > day.day && d.first != null);
        if (!next) {
          this.setProgress(this.route.length);
          this.stopTour();
          this.emit('tourend');
          return;
        }
        t.day = next.day;
        t.hold = 1.1;
        this.day = next.day;
        this.refreshLabelStates();
        this.emit('day', { day: next.day, source: 'tour' });
      }
    }
    this.setProgress(t.distance);
    this.emit('progress', { distance: t.distance, day: t.day });
    const p = this.pointAt(t.distance), a = this.pointAt(t.distance - 1500), b = this.pointAt(t.distance + 2200);
    const heading = Math.hypot(b[0] - a[0], b[2] - a[2]) > 200 ? Math.atan2(-(b[0] - a[0]), -(b[2] - a[2])) : this.camera.goal.yaw;
    Object.assign(this.camera.goal, { x: p[0], y: p[1], z: p[2], distance: 8200, pitch: 0.5, yaw: heading + 0.38 });
    if (this.camera.flight) this.camera.cancelFlight();
  }

  /** A PNG of the current view. */
  capture() {
    this.camera.updateMatrices();
    this.renderer.render({
      viewProj: this.camera.viewProj, camPos: this.camera.eye, light: this.light, rise: 1,
      contours: this.contours, time: this.time, ribbons: this.ribbonPasses(),
    });
    return new Promise(resolve => this.canvas.toBlob(resolve, 'image/png'));
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect();
    this.labels.clear();
    this.renderer.dispose();
  }
}
