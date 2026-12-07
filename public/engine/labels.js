/* HTML labels pinned to world positions, with terrain occlusion and collision avoidance. */

import { project } from './math.js';

export class LabelLayer {
  constructor(root) {
    this.root = root;
    this.items = [];
    this.occlusionTick = 0;
  }

  /**
   * item: { id, world, element, priority, anchor: 'bottom'|'center', collide = true,
   *         maxDistance, minDistance, occlude = true }
   */
  add(item) {
    const entry = { collide: true, occlude: true, anchor: 'bottom', priority: 0, hidden: false, occluded: false, ...item };
    entry.element.classList.add('wl-label');
    this.root.append(entry.element);
    this.items.push(entry);
    this.measure(entry);
    return entry;
  }

  get(id) { return this.items.find(item => item.id === id); }

  measure(entry = null) {
    for (const item of entry ? [entry] : this.items) {
      const box = item.element.getBoundingClientRect();
      item.size = [box.width || item.element.offsetWidth || 1, box.height || item.element.offsetHeight || 1];
    }
  }

  /** Project, occlude and de-clutter every label for the current camera. */
  update(camera, field, { forceOcclusion = false } = {}) {
    const [w, h] = camera.size;
    const eye = camera.eye;
    const checkOcclusion = forceOcclusion || (this.occlusionTick++ % 2 === 0);
    const placed = [];
    const ordered = [...this.items].sort((a, b) => b.priority - a.priority);
    for (const item of ordered) {
      if (item.hidden || !item.world) { this.apply(item, null); continue; }
      const p = project(camera.viewProj, item.world, w, h);
      const distance = Math.hypot(item.world[0] - eye[0], item.world[1] - eye[1], item.world[2] - eye[2]);
      let show = p.visible && p.x > -40 && p.x < w + 40 && p.y > -40 && p.y < h + 40;
      if (show && item.maxDistance && distance > item.maxDistance) show = false;
      if (show && item.occlude && checkOcclusion) item.occluded = field.occluded(item.world, eye);
      if (show && item.occlude && item.occluded) show = item.showOccluded ? 'dim' : false;
      if (show && item.collide) {
        const [iw, ih] = item.size;
        const box = item.anchor === 'center'
          ? [p.x - iw / 2, p.y - ih / 2, p.x + iw / 2, p.y + ih / 2]
          : [p.x - iw / 2, p.y - ih, p.x + iw / 2, p.y];
        if (placed.some(b => box[0] < b[2] + 4 && box[2] > b[0] - 4 && box[1] < b[3] + 2 && box[3] > b[1] - 2)) show = false;
        else placed.push(box);
      }
      this.apply(item, show ? p : null, show === 'dim');
    }
  }

  apply(item, p, dim = false) {
    const el = item.element;
    if (!p) {
      if (!el.classList.contains('is-hidden')) el.classList.add('is-hidden');
      return;
    }
    el.classList.remove('is-hidden');
    el.classList.toggle('is-dim', dim);
    el.style.transform = `translate3d(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px, 0)`;
  }

  clear() {
    for (const item of this.items) item.element.remove();
    this.items = [];
  }
}
