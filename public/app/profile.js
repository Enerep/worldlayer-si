/* Elevation profile: the whole trek as one line, with days, sleeping altitude and a scrubbable cursor. */

const NS = 'http://www.w3.org/2000/svg';
const fmt = new Intl.NumberFormat('en');

function el(name, attrs = {}, parent) {
  const node = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  parent?.append(node);
  return node;
}

export class ElevationProfile {
  /**
   * route: { distances, elevation }, days: [{ day, startDist, endDist, sleepEle }]
   * high: { distance, elevation, label }
   */
  constructor(root, tip, { route, days, high }, { onScrub, onSelect }) {
    this.root = root;
    this.tip = tip;
    this.route = route;
    this.days = days.filter(d => d.startDist != null);
    this.high = high;
    this.onScrub = onScrub;
    this.onSelect = onSelect;
    this.active = null;
    this.cursor = null;
    this.total = route.distances[route.distances.length - 1];
    let lo = Infinity, hi = -Infinity;
    for (const e of route.elevation) { lo = Math.min(lo, e); hi = Math.max(hi, e); }
    this.eMin = Math.floor((lo - 150) / 500) * 500;
    this.eMax = Math.ceil((hi + 250) / 500) * 500;
    new ResizeObserver(() => this.render()).observe(root);
    this.bindPointer();
  }

  geometry() {
    const w = this.root.clientWidth, h = this.root.clientHeight;
    const pad = { l: 8, r: 44, t: 8, b: 16 };
    const x = d => pad.l + d / this.total * (w - pad.l - pad.r);
    const y = e => pad.t + (1 - (e - this.eMin) / (this.eMax - this.eMin)) * (h - pad.t - pad.b);
    return { w, h, pad, x, y };
  }

  path(first = 0, last = this.route.distances.length - 1) {
    const { x, y } = this.g;
    const D = this.route.distances, E = this.route.elevation;
    const step = Math.max(1, Math.floor((last - first) / Math.max(1, (x(D[last]) - x(D[first])) * 2)));
    let d = '';
    for (let i = first; i <= last; i += step) d += `${d ? 'L' : 'M'}${x(D[i]).toFixed(1)} ${y(E[i]).toFixed(1)}`;
    d += `L${x(D[last]).toFixed(1)} ${y(E[last]).toFixed(1)}`;
    return d;
  }

  indexAt(distance) {
    const D = this.route.distances;
    let lo = 0, hi = D.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (D[mid] <= distance) lo = mid; else hi = mid; }
    return lo;
  }

  render() {
    const w = this.root.clientWidth, h = this.root.clientHeight;
    if (!w || !h) return;
    this.g = this.geometry();
    const { x, y, pad } = this.g;
    const svg = el('svg', { viewBox: `0 0 ${w} ${h}`, 'aria-hidden': 'true' });
    const defs = el('defs', {}, svg);
    const grad = el('linearGradient', { id: 'pf-fill', x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
    el('stop', { offset: '0', 'stop-color': '#0d1412', 'stop-opacity': '0.16' }, grad);
    el('stop', { offset: '1', 'stop-color': '#0d1412', 'stop-opacity': '0.02' }, grad);

    const bandLayer = el('g', {}, svg);
    const grid = el('g', { class: 'pf-grid' }, svg);
    for (let e = this.eMin + 500; e < this.eMax; e += 500) {
      if (e % 1000 && h < 110) continue;
      el('line', { x1: pad.l, x2: w - pad.r + 4, y1: y(e), y2: y(e) }, grid);
      el('text', { x: w - pad.r + 8, y: y(e) + 3 }, grid).textContent = fmt.format(e);
    }

    const dayLayer = el('g', { class: 'pf-days' }, svg);
    this.dayLabels = new Map();
    for (const day of this.days) {
      if (day.startDist > 0) el('line', { x1: x(day.startDist), x2: x(day.startDist), y1: pad.t, y2: h - pad.b + 2 }, dayLayer);
      const mid = (x(day.startDist) + x(day.endDist)) / 2;
      if (x(day.endDist) - x(day.startDist) >= 11) {
        const text = el('text', { x: mid, y: h - 3, 'text-anchor': 'middle' }, dayLayer);
        text.textContent = day.day;
        this.dayLabels.set(day.day, text);
      }
    }

    el('path', { class: 'pf-area', d: `${this.path()}L${x(this.total)} ${h - pad.b}L${x(0)} ${h - pad.b}Z` }, svg);
    el('path', { class: 'pf-line', d: this.path() }, svg);

    this.activeGroup = el('g', {}, svg);
    this.bandLayer = bandLayer;

    // Sleeping altitude: one point per night.
    const sleepPts = this.days.filter(d => d.sleepEle).map(d => [x(d.endDist), y(d.sleepEle)]);
    if (sleepPts.length > 1) {
      el('path', { class: 'pf-sleep', d: sleepPts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join('') }, svg);
      for (const [px, py] of sleepPts) el('circle', { class: 'pf-sleep-dot', cx: px, cy: py, r: 2.6 }, svg);
    }

    if (this.high) {
      const hx = x(this.high.distance), hy = y(this.high.elevation);
      const g = el('g', { class: 'pf-peak' }, svg);
      el('path', { d: `M${hx - 4} ${hy - 5}h8l-4 5Z` }, g);
      const t = el('text', { x: hx + (hx > w * 0.7 ? -8 : 8), y: hy - 2, 'text-anchor': hx > w * 0.7 ? 'end' : 'start' }, g);
      t.textContent = this.high.label;
    }

    this.cursorGroup = el('g', { class: 'pf-cursor' }, svg);
    this.cursorLine = el('line', { y1: pad.t, y2: h - pad.b }, this.cursorGroup);
    this.cursorDot = el('circle', { r: 5 }, this.cursorGroup);

    this.root.replaceChildren(svg);
    this.drawActive();
    this.drawCursor();
  }

  setActiveDay(day) {
    this.active = day;
    this.drawActive();
  }

  drawActive() {
    if (!this.g) return;
    this.activeGroup.replaceChildren();
    this.bandLayer.replaceChildren();
    for (const [n, label] of this.dayLabels) label.classList.toggle('is-active', n === this.active);
    const day = this.days.find(d => d.day === this.active);
    if (!day) return;
    const { x, y, pad, h } = this.g;
    el('rect', { class: 'pf-band', x: x(day.startDist), y: pad.t, width: Math.max(1, x(day.endDist) - x(day.startDist)), height: h - pad.t - pad.b, rx: 3 }, this.bandLayer);
    const first = this.indexAt(day.startDist), last = Math.max(first + 1, this.indexAt(day.endDist));
    const line = this.path(first, last);
    el('path', { class: 'pf-active-area', d: `${line}L${x(day.endDist)} ${h - pad.b}L${x(day.startDist)} ${h - pad.b}Z` }, this.activeGroup);
    el('path', { class: 'pf-active-line', d: line }, this.activeGroup);
  }

  /** Show the cursor at a distance, or hide it with null. */
  setCursor(distance, { tip = false } = {}) {
    this.cursor = distance;
    this.showTip = tip;
    this.drawCursor();
  }

  drawCursor() {
    if (!this.g || !this.cursorGroup) return;
    const on = this.cursor != null && this.cursor >= 0;
    this.cursorGroup.classList.toggle('is-on', on);
    this.tip.classList.toggle('is-on', on && this.showTip);
    if (!on) return;
    const { x, y } = this.g;
    const i = this.indexAt(this.cursor);
    const e = this.route.elevation[i];
    const cx = x(this.cursor), cy = y(e);
    this.cursorLine.setAttribute('x1', cx);
    this.cursorLine.setAttribute('x2', cx);
    this.cursorDot.setAttribute('cx', cx);
    this.cursorDot.setAttribute('cy', cy);
    if (this.showTip) {
      const day = this.days.find(d => this.cursor >= d.startDist && this.cursor <= d.endDist);
      this.tip.innerHTML = '';
      const b = document.createElement('b');
      b.textContent = `Day ${day?.day ?? ''}`;
      this.tip.append(b, ` · ${fmt.format(Math.round(e))} m · ${(this.cursor / 1000).toFixed(1)} km`);
      const left = Math.min(Math.max(cx + this.root.offsetLeft, 60), this.root.parentElement.clientWidth - 60);
      this.tip.style.left = `${left}px`;
    }
  }

  bindPointer() {
    const distanceAt = event => {
      const rect = this.root.getBoundingClientRect();
      const { pad } = this.g || this.geometry();
      const t = (event.clientX - rect.left - pad.l) / (rect.width - pad.l - pad.r);
      return Math.min(1, Math.max(0, t)) * this.total;
    };
    let down = null;
    this.root.addEventListener('pointermove', event => {
      const d = distanceAt(event);
      if (event.pointerType !== 'mouse' && !down) return;
      this.setCursor(d, { tip: true });
      this.onScrub(d);
    });
    this.root.addEventListener('pointerdown', event => {
      down = { x: event.clientX, d: distanceAt(event) };
      if (event.pointerType !== 'mouse') {
        this.setCursor(down.d, { tip: true });
        this.onScrub(down.d);
      }
    });
    this.root.addEventListener('pointerup', event => {
      if (down && Math.abs(event.clientX - down.x) < 6) {
        const d = distanceAt(event);
        const day = this.days.find(dd => d >= dd.startDist && d <= dd.endDist);
        if (day) this.onSelect(day.day);
      }
      down = null;
      if (event.pointerType !== 'mouse') { this.setCursor(null); this.onScrub(null); }
    });
    this.root.addEventListener('pointerleave', () => {
      down = null;
      this.setCursor(null);
      this.onScrub(null);
    });
  }
}
