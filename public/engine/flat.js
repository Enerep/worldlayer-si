/*
 * A 2D fallback for browsers without WebGL 2: shaded relief, the route, stops and the walker.
 * It has the same interface and events as TrekMap, so the page around it does not change.
 */

import { HeightField, decodePng } from './data.js';
import { buildModel, fetchTrek } from './model.js';
import { clamp, damp, smoothstep } from './math.js';

const ACCENT = '#ff4f2b', ACCENT_DARK = '#c2340f', INK = '#17201d';
const RELIEF_STEP = 1;      // relief pixels per terrain sample (2 halves the memory)
const MARGIN = 48;          // relief pixels kept around the map for its shadow

export async function createFlatMap({ canvas, trekUrl, trek = null, onProgress = () => {}, reducedMotion = false, cooperative = false }) {
  trek ||= await fetchTrek(trekUrl);
  const url = new URL(trek.terrain.heights, new URL(trekUrl, location.href));
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not load ${url.pathname} (${response.status})`);
  const png = await decodePng(new Uint8Array(await response.arrayBuffer()));
  onProgress(1);
  const heights = new Float32Array(trek.terrain.width * trek.terrain.height);
  const d = png.data, ch = png.channels;
  for (let i = 0; i < heights.length; i++) heights[i] = d[i * ch] * 256 + d[i * ch + 1] - 32768;
  return new FlatMap({ canvas, trek, field: new HeightField(trek, heights), reducedMotion, cooperative });
}

const RAMP = [[1800, [70, 94, 60]], [2900, [104, 114, 74]], [3800, [138, 124, 86]], [4600, [146, 129, 106]], [5300, [134, 126, 118]]];

function ramp(h) {
  if (h <= RAMP[0][0]) return RAMP[0][1];
  for (let i = 1; i < RAMP.length; i++) {
    if (h <= RAMP[i][0]) {
      const t = (h - RAMP[i - 1][0]) / (RAMP[i][0] - RAMP[i - 1][0]);
      return RAMP[i - 1][1].map((c, k) => c + (RAMP[i][1][k] - c) * t);
    }
  }
  return RAMP[RAMP.length - 1][1];
}

class FlatMap extends EventTarget {
  constructor({ canvas, trek, field, reducedMotion, cooperative }) {
    super();
    Object.assign(this, buildModel(trek));
    this.flat = true;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.field = field;
    this.reducedMotion = reducedMotion;
    this.cooperative = cooperative;
    this.lightName = 'morning';
    this.insets = { top: 0, right: 0, bottom: 0, left: 0 };
    this.view = { cx: field.width / 2, cy: field.height / 2, scale: 0.5 };
    this.goal = { ...this.view };
    this.day = null;
    this.progress = -1;
    this.tour = null;
    this.relief = this.makeRelief();
    this.frame = this.frame.bind(this);
    this.raf = 0;
    this.last = 0;
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.bindPointer();
    this.resize();
    this.go(this.overviewGoal(), false);
    this.ready = Promise.resolve();
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  on(type, handler) { this.addEventListener(type, event => handler(event.detail)); return this; }

  /** Shaded relief with snow, baked once with a soft shadow around it. */
  makeRelief() {
    const f = this.field, s = RELIEF_STEP;
    const w = Math.ceil(f.width / s), h = Math.ceil(f.height / s);
    const H = (x, y) => f.heights[clamp(y, 0, f.height - 1) * f.width + clamp(x, 0, f.width - 1)];
    const sun = [-0.5, -0.62, 0.6];
    const image = new ImageData(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const gx = x * s, gy = y * s;
        const dx = (H(gx + s, gy) - H(gx - s, gy)) / (2 * s * f.mpp);
        const dy = (H(gx, gy + s) - H(gx, gy - s)) / (2 * s * f.mpp);
        const len = Math.hypot(dx, dy, 1);
        const light = 0.36 + 0.86 * Math.max(0, (-dx * sun[0] - dy * sun[1] + sun[2]) / len);
        const elevation = H(gx, gy), steep = 1 - 1 / len;
        const snow = smoothstep(5200, 5900, elevation + dy * 260) * (1 - smoothstep(0.32, 0.55, steep));
        const color = ramp(elevation).map((c, k) => c + ([240, 243, 247][k] - c) * snow);
        const i = (y * w + x) * 4;
        image.data[i] = Math.min(255, color[0] * light);
        image.data[i + 1] = Math.min(255, color[1] * light);
        image.data[i + 2] = Math.min(255, color[2] * light * 1.04);
        image.data[i + 3] = 255;
      }
    }
    const tile = document.createElement('canvas');
    tile.width = w;
    tile.height = h;
    tile.getContext('2d').putImageData(image, 0, 0);
    const out = document.createElement('canvas');
    out.width = w + MARGIN * 2;
    out.height = h + MARGIN * 2;
    const ctx = out.getContext('2d');
    ctx.shadowColor = 'rgba(12, 24, 30, 0.34)';
    ctx.shadowBlur = 36;
    ctx.shadowOffsetY = 14;
    ctx.drawImage(tile, MARGIN, MARGIN);
    return out;
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    this.size = [rect.width, rect.height];
    this.ratio = Math.min(devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(rect.width * this.ratio);
    this.canvas.height = Math.round(rect.height * this.ratio);
    this.draw();
  }

  // ------------------------------------------------------------------ views

  fit(us, vs, padding = 1.25) {
    const [w, h] = this.size || [1, 1], i = this.insets;
    const fw = Math.max(80, w - i.left - i.right), fh = Math.max(80, h - i.top - i.bottom);
    const minU = Math.min(...us), maxU = Math.max(...us), minV = Math.min(...vs), maxV = Math.max(...vs);
    const scale = Math.min(fw / Math.max(60, (maxU - minU) * padding), fh / Math.max(60, (maxV - minV) * padding));
    return { cx: (minU + maxU) / 2, cy: (minV + maxV) / 2, scale: clamp(scale, 0.15, 6) };
  }

  overviewGoal() { return this.fit([0, this.field.width], [0, this.field.height], 1.04); }

  dayGoal(number) {
    const day = this.days[number - 1];
    const P = this.trek.route.points;
    if (day?.first == null) {
      const at = this.trek.stops[this.trek.flights?.airport]?.at || [this.field.width / 2, this.field.height / 2];
      return this.fit([at[0] - 160, at[0] + 60], [at[1] - 90, at[1] + 90]);
    }
    const us = [], vs = [];
    for (let i = day.first; i <= day.last; i += 3) { us.push(P[i * 2]); vs.push(P[i * 2 + 1]); }
    return this.fit(us, vs, 1.6);
  }

  go(goal, animate = true) {
    Object.assign(this.goal, goal);
    if (!animate || this.reducedMotion) Object.assign(this.view, goal);
    this.requestRender();
  }

  showOverview({ animate = true } = {}) {
    this.stopTour();
    this.day = null;
    this.setProgress(-1);
    this.go(this.overviewGoal(), animate);
  }

  showDay(number, { animate = true } = {}) {
    if (!this.days[number - 1]) return;
    this.stopTour();
    this.setProgress(-1);
    this.day = number;
    this.go(this.dayGoal(number), animate);
  }

  setInsets(insets) {
    this.insets = { top: 0, right: 0, bottom: 0, left: 0, ...insets };
    if (!this.tour) this.go(this.day ? this.dayGoal(this.day) : this.overviewGoal(), false);
  }

  setLight() {}
  resetNorth() { this.showOverview(); }
  zoomBy(factor) { this.interrupt(); this.goal.scale = clamp(this.goal.scale / factor, 0.15, 6); this.requestRender(); }
  interrupt() { this.stopTour(); this.emit('interact'); }

  // ------------------------------------------------------------------ progress and flyover

  pointAt(distance) {
    const D = this.route.distances, P = this.trek.route.points, n = this.route.count;
    distance = clamp(distance, 0, D[n - 1]);
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (D[mid] <= distance) lo = mid; else hi = mid; }
    const t = D[hi] > D[lo] ? (distance - D[lo]) / (D[hi] - D[lo]) : 0;
    return [P[lo * 2] + (P[hi * 2] - P[lo * 2]) * t, P[lo * 2 + 1] + (P[hi * 2 + 1] - P[lo * 2 + 1]) * t, lo];
  }

  dayAt(distance) {
    const walking = this.days.filter(d => d.first != null);
    return walking.find(d => distance >= d.startDist && distance < d.endDist) || walking[walking.length - 1];
  }

  setProgress(distance) { this.progress = distance; this.requestRender(); }

  play() {
    if (!this.route.count) return;
    const day = this.day ? this.days[this.day - 1] : null;
    const start = day?.first != null ? day.startDist : 0;
    this.tour = { distance: start, day: this.dayAt(start + 1).day, hold: 0.5 };
    this.day = this.tour.day;
    this.setProgress(start);
    this.emit('tour', { playing: true });
    this.emit('day', { day: this.day, source: 'tour' });
  }

  stopTour() {
    if (!this.tour) return;
    this.tour = null;
    this.emit('tour', { playing: false });
  }

  updateTour(dt) {
    const t = this.tour, day = this.days[t.day - 1];
    if (t.hold > 0) t.hold -= dt;
    else {
      const intoDay = t.distance - day.startDist, toEnd = day.endDist - t.distance;
      const speed = 1700 * (0.3 + 0.7 * smoothstep(0, 2600, toEnd)) * (0.4 + 0.6 * smoothstep(0, 1800, intoDay));
      t.distance = Math.min(day.endDist, t.distance + speed * (this.reducedMotion ? 4 : 1) * dt);
      if (t.distance >= day.endDist - 0.5) {
        const next = this.days.find(d => d.day > day.day && d.first != null);
        if (!next) {
          this.progress = this.route.length;
          this.stopTour();
          this.emit('tourend');
          return;
        }
        t.day = next.day;
        t.hold = 1.1;
        this.day = next.day;
        this.emit('day', { day: next.day, source: 'tour' });
      }
    }
    this.progress = t.distance;
    this.emit('progress', { distance: t.distance, day: t.day });
    const [u, v] = this.pointAt(t.distance);
    Object.assign(this.goal, { cx: u, cy: v, scale: Math.max(this.goal.scale, 2.2) });
  }

  capture() {
    this.draw();
    return new Promise(resolve => this.canvas.toBlob(resolve, 'image/png'));
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect();
  }

  // ------------------------------------------------------------------ drawing

  requestRender() { if (!this.raf) this.raf = requestAnimationFrame(this.frame); }

  frame(now) {
    this.raf = 0;
    const dt = this.last ? clamp((now - this.last) / 1000, 0, 0.05) : 1 / 60;
    this.last = Math.max(this.last, now);
    if (this.tour) this.updateTour(dt);
    let moving = !!this.tour;
    for (const k of ['cx', 'cy', 'scale']) {
      this.view[k] = damp(this.view[k], this.goal[k], this.tour ? 3 : 7, dt);
      if (Math.abs(this.view[k] - this.goal[k]) > (k === 'scale' ? 1e-3 : 0.05)) moving = true;
      else this.view[k] = this.goal[k];
    }
    this.draw();
    if (moving) this.requestRender();
    else this.last = 0;
  }

  origin() {
    const [w, h] = this.size, i = this.insets;
    return [i.left + (w - i.left - i.right) / 2, i.top + (h - i.top - i.bottom) / 2];
  }

  toScreen(u, v) {
    const [ox, oy] = this.origin(), s = this.view.scale;
    return [ox + (u - this.view.cx) * s, oy + (v - this.view.cy) * s];
  }

  toGrid(x, y) {
    const [ox, oy] = this.origin(), s = this.view.scale;
    return [(x - ox) / s + this.view.cx, (y - oy) / s + this.view.cy];
  }

  draw() {
    if (!this.size) return;
    const ctx = this.ctx, [w, h] = this.size, s = this.view.scale;
    ctx.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const [x0, y0] = this.toScreen(-0.5 - MARGIN * RELIEF_STEP, -0.5 - MARGIN * RELIEF_STEP);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.relief, x0, y0, this.relief.width * RELIEF_STEP * s, this.relief.height * RELIEF_STEP * s);

    const P = this.trek.route.points, n = this.route.count;
    const day = this.day ? this.days[this.day - 1] : null;
    const line = (first, last, width, color, casing) => {
      if (last <= first) return;
      ctx.beginPath();
      for (let i = first; i <= last; i++) {
        const [x, y] = this.toScreen(P[i * 2], P[i * 2 + 1]);
        if (i === first) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      if (casing) { ctx.strokeStyle = casing; ctx.lineWidth = width + 3.5; ctx.stroke(); }
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
    };

    this.drawFlight(ctx);
    if (!day || day.first == null) line(0, n - 1, 3.4, ACCENT, 'rgba(255,255,255,0.92)');
    else {
      line(0, n - 1, 2, 'rgba(23,32,29,0.5)');
      line(day.first, day.last, 4.6, ACCENT, '#fff');
    }
    if (this.progress >= 0 && day?.first != null) {
      const [, , index] = this.pointAt(this.progress);
      line(day.first, clamp(index + 1, day.first, day.last), 4.6, ACCENT_DARK);
    }

    this.drawMarkers(ctx, day);

    if (this.progress >= 0) {
      const [x, y] = this.toScreen(...this.pointAt(this.progress));
      ctx.beginPath();
      ctx.arc(x, y, 11, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,79,43,0.22)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y, 6.5, 0, Math.PI * 2);
      ctx.fillStyle = ACCENT;
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 3;
      ctx.stroke();
      ctx.fill();
    }
  }

  drawFlight(ctx) {
    const day = this.day ? this.days[this.day - 1] : null;
    const airport = this.trek.stops[this.trek.flights?.airport];
    if (!airport || (day && !day.flight)) return;
    const [x, y] = this.toScreen(...airport.at);
    ctx.save();
    ctx.setLineDash([2, 7]);
    ctx.lineCap = 'round';
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = 'rgba(23,32,29,0.55)';
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x - 140, y - 30, x - 260, y + 40);
    ctx.stroke();
    ctx.restore();
  }

  /** Stop and peak markers, then their labels in priority order, skipping any that would overlap. */
  drawMarkers(ctx, day) {
    const active = new Set(day ? [...(day.stops || []), day.sleep] : []);
    const fmt = new Intl.NumberFormat('en');
    const labels = [];
    for (const peak of this.trek.peaks || []) {
      if (peak.rank > 1 && this.view.scale < 1.2) continue;
      const [x, y] = this.toScreen(...peak.at);
      ctx.beginPath();
      ctx.moveTo(x, y - 6);
      ctx.lineTo(x + 5, y + 2);
      ctx.lineTo(x - 5, y + 2);
      ctx.closePath();
      ctx.fillStyle = INK;
      ctx.strokeStyle = 'rgba(255,255,255,0.9)';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fill();
      labels.push({ text: `${peak.name} ${fmt.format(peak.ele)}`, x, y: y - 14, sides: ['above'], weight: 600, size: 11, priority: (peak.rank > 1 ? 30 : 60) + peak.ele / 1e4 });
    }
    for (const [id, stop] of Object.entries(this.trek.stops)) {
      const on = day ? active.has(id) : ['village', 'airport', 'camp'].includes(stop.kind);
      const [x, y] = this.toScreen(...stop.at);
      ctx.beginPath();
      ctx.arc(x, y, on ? 5 : 3.5, 0, Math.PI * 2);
      ctx.fillStyle = day && id === day.sleep ? ACCENT : INK;
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.fill();
      if (on) labels.push({ text: stop.name, x, y, sides: ['right', 'left'], weight: id === day?.sleep ? 700 : 600, size: 12, priority: id === day?.sleep ? 100 : day ? 80 : 50 + stop.ele / 1e4 });
    }
    const [w, h] = this.size, placed = [];
    const hits = box => placed.some(b => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]);
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    for (const label of labels.sort((a, b) => b.priority - a.priority)) {
      ctx.font = `${label.weight} ${label.size}px Space, ui-sans-serif, system-ui, sans-serif`;
      const width = ctx.measureText(label.text).width, half = label.size * 0.65;
      for (const side of label.sides) {
        const left = side === 'right' ? label.x + 9 : side === 'left' ? label.x - 9 - width : label.x - width / 2;
        const box = [left - 3, label.y - half, left + width + 3, label.y + half];
        if (box[2] < 0 || box[0] > w || box[3] < 0 || box[1] > h || hits(box)) continue;
        placed.push(box);
        ctx.textAlign = 'left';
        ctx.lineWidth = 4;
        ctx.strokeStyle = 'rgba(255,255,255,0.92)';
        ctx.strokeText(label.text, left, label.y);
        ctx.fillStyle = INK;
        ctx.fillText(label.text, left, label.y);
        break;
      }
    }
  }

  // ------------------------------------------------------------------ input

  bindPointer() {
    const c = this.canvas;
    const pointers = new Map();
    let pinch = 0, moved = 0;
    const local = e => { const r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    c.addEventListener('pointerdown', e => {
      pointers.set(e.pointerId, local(e));
      c.setPointerCapture(e.pointerId);
      moved = 0;
      if (pointers.size === 2) { const [a, b] = [...pointers.values()]; pinch = Math.hypot(a[0] - b[0], a[1] - b[1]); }
    });
    c.addEventListener('pointermove', e => {
      const p = local(e);
      if (pointers.has(e.pointerId)) {
        const prev = pointers.get(e.pointerId);
        pointers.set(e.pointerId, p);
        if (pointers.size === 1) {
          if (this.cooperative && e.pointerType === 'touch') { this.emit('cooperative'); return; }
          moved += Math.hypot(p[0] - prev[0], p[1] - prev[1]);
          if (moved > 3) this.interrupt();
          this.goal.cx -= (p[0] - prev[0]) / this.view.scale;
          this.goal.cy -= (p[1] - prev[1]) / this.view.scale;
          this.view.cx = this.goal.cx;
          this.view.cy = this.goal.cy;
        } else if (pointers.size === 2) {
          const [a, b] = [...pointers.values()];
          const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
          if (pinch) this.zoomAt((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, d / pinch);
          pinch = d;
          moved = 99;
        }
        this.requestRender();
        return;
      }
      if (e.pointerType !== 'mouse') return;
      const [u, v] = this.toGrid(...p);
      if (u < 0 || v < 0 || u > this.field.width - 1 || v > this.field.height - 1) { this.emit('hover', null); return; }
      const world = this.field.toWorld(u, v);
      this.emit('hover', { elevation: this.field.sample(u, v), lonLat: this.field.lonLat(world[0], world[2]) });
    });
    const end = e => { pointers.delete(e.pointerId); pinch = 0; };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') this.emit('hover', null); });
    c.addEventListener('wheel', e => {
      if (this.cooperative && !(e.ctrlKey || e.metaKey) && !document.fullscreenElement) { this.emit('cooperative'); return; }
      e.preventDefault();
      const [x, y] = local(e);
      this.zoomAt(x, y, Math.exp(-e.deltaY * 0.002));
    }, { passive: false });
    c.addEventListener('dblclick', e => { const [x, y] = local(e); this.zoomAt(x, y, 2); });
    c.addEventListener('click', e => {
      if (moved > 3) return;
      const [px, py] = local(e);
      for (const [id, stop] of Object.entries(this.trek.stops)) {
        const [x, y] = this.toScreen(...stop.at);
        if (Math.hypot(x - px, y - py) < 14) { this.emit('stop', { id, stop }); return; }
      }
    });
  }

  /** Zoom by a factor while keeping the point under (x, y) still. */
  zoomAt(x, y, factor) {
    this.interrupt();
    const [u, v] = this.toGrid(x, y);
    const scale = clamp(this.view.scale * factor, 0.15, 6);
    const [ox, oy] = this.origin();
    Object.assign(this.view, { scale, cx: u - (x - ox) / scale, cy: v - (y - oy) / scale });
    Object.assign(this.goal, this.view);
    this.requestRender();
  }
}
