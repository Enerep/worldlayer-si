/* Orbit camera with damping, cinematic flights and UI-aware framing. */

import { angleDelta, clamp, damp, easeInOut, invert, lerp, lookAt, mat4, multiply, perspective } from './math.js';

const KEYS = ['x', 'y', 'z', 'distance', 'yaw', 'pitch'];

export class Camera {
  constructor(field) {
    this.field = field;
    this.fov = 30 * Math.PI / 180;
    this.state = { x: 0, y: 3000, z: 0, distance: 90000, yaw: -0.4, pitch: 0.62 };
    this.goal = { ...this.state };
    this.flight = null;
    this.rate = 9;
    this.insets = { top: 0, right: 0, bottom: 0, left: 0 };
    this.size = [1, 1];
    this.limits = { minDistance: 1800, maxDistance: 170000, minPitch: 0.1, maxPitch: 1.48 };
    this.view = mat4();
    this.projection = mat4();
    this.viewProj = mat4();
    this.inverse = mat4();
    this.eye = [0, 0, 0];
  }

  get moving() {
    if (this.flight) return true;
    return KEYS.some(k => Math.abs((k === 'yaw' ? angleDelta(this.state[k], this.goal[k]) : this.goal[k] - this.state[k]))
      > (k === 'distance' ? this.state.distance * 1e-4 : k === 'yaw' || k === 'pitch' ? 1e-4 : 0.5));
  }

  clampGoal() {
    const g = this.goal, L = this.limits, f = this.field;
    g.distance = clamp(g.distance, L.minDistance, L.maxDistance);
    g.pitch = clamp(g.pitch, L.minPitch, L.maxPitch);
    g.x = clamp(g.x, -f.halfX, f.halfX);
    g.z = clamp(g.z, -f.halfZ, f.halfZ);
  }

  jump(goal) {
    Object.assign(this.goal, goal);
    this.clampGoal();
    Object.assign(this.state, this.goal);
    this.flight = null;
  }

  /** Fly to a view, pulling back mid-flight when travelling far. */
  flyTo(goal, duration = 1.8) {
    const from = { ...this.state };
    const to = { ...this.state, ...goal };
    to.yaw = from.yaw + angleDelta(from.yaw, to.yaw);
    Object.assign(this.goal, to);
    this.clampGoal();
    Object.assign(to, this.goal);
    const travel = Math.hypot(to.x - from.x, to.z - from.z);
    const arc = Math.max(0, travel * 0.55 - Math.min(from.distance, to.distance) * 0.25);
    this.flight = duration > 0 ? { from, to, t: 0, duration, arc } : null;
    if (!this.flight) Object.assign(this.state, to);
  }

  cancelFlight() {
    if (!this.flight) return;
    this.flight = null;
    Object.assign(this.goal, this.state);
  }

  update(dt) {
    if (this.flight) {
      const fl = this.flight;
      fl.t = Math.min(1, fl.t + dt / fl.duration);
      const e = easeInOut(fl.t);
      for (const k of KEYS) this.state[k] = lerp(fl.from[k], fl.to[k], e);
      this.state.distance += fl.arc * Math.sin(Math.PI * e);
      if (fl.t >= 1) this.flight = null;
    } else {
      for (const k of KEYS) {
        if (k === 'yaw') this.state.yaw += angleDelta(this.state.yaw, this.goal.yaw) * (1 - Math.exp(-this.rate * dt));
        else this.state[k] = damp(this.state[k], this.goal[k], this.rate, dt);
      }
    }
    this.keepAboveGround();
  }

  keepAboveGround() {
    const s = this.state;
    for (let i = 0; i < 8; i++) {
      const eye = this.eyeFor(s);
      const ground = this.field.contains(eye[0], eye[2]) ? this.field.heightAt(eye[0], eye[2]) : this.field.floor;
      if (eye[1] > ground + 250) break;
      s.pitch = Math.min(this.limits.maxPitch, s.pitch + 0.03);
      this.goal.pitch = Math.max(this.goal.pitch, s.pitch);
    }
  }

  eyeFor(s) {
    const cp = Math.cos(s.pitch);
    return [s.x + s.distance * cp * Math.sin(s.yaw), s.y + s.distance * Math.sin(s.pitch), s.z + s.distance * cp * Math.cos(s.yaw)];
  }

  /** Free area of the viewport (not covered by UI) as fractions of the full size. */
  freeArea() {
    const [w, h] = this.size, i = this.insets;
    const fw = Math.max(0.2, (w - i.left - i.right) / w), fh = Math.max(0.2, (h - i.top - i.bottom) / h);
    return { fw, fh, cx: (i.left - i.right) / w, cy: (i.bottom - i.top) / h };
  }

  updateMatrices() {
    const s = this.state, [w, h] = this.size;
    this.eye = this.eyeFor(s);
    lookAt(this.view, this.eye, [s.x, s.y, s.z]);
    const near = clamp(s.distance * 0.02, 20, 2500);
    const far = s.distance * 3 + 260000;
    const area = this.freeArea();
    perspective(this.projection, this.fov, w / h, near, far, area.cx, area.cy);
    multiply(this.viewProj, this.projection, this.view);
    invert(this.inverse, this.viewProj);
  }

  /** A goal that frames world points within the free area of the viewport. */
  frame(points, { yaw = this.goal.yaw, pitch = this.goal.pitch, padding = 1.12, minDistance = 3500 } = {}) {
    let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (const p of points) for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], p[a]); max[a] = Math.max(max[a], p[a]); }
    const c = min.map((v, a) => (v + max[a]) / 2);
    const cp = Math.cos(pitch);
    const back = [cp * Math.sin(yaw), Math.sin(pitch), cp * Math.cos(yaw)];
    const right = [Math.cos(yaw), 0, -Math.sin(yaw)];
    const up = [back[1] * right[2] - back[2] * right[1], back[2] * right[0] - back[0] * right[2], back[0] * right[1] - back[1] * right[0]];
    const [w, h] = this.size, area = this.freeArea();
    const tanY = Math.tan(this.fov / 2) * area.fh, tanX = Math.tan(this.fov / 2) * (w / h) * area.fw;
    let distance = minDistance;
    for (const p of points) {
      const d = [p[0] - c[0], p[1] - c[1], p[2] - c[2]];
      const toward = d[0] * back[0] + d[1] * back[1] + d[2] * back[2];
      const r = Math.abs(d[0] * right[0] + d[2] * right[2]);
      const u = Math.abs(d[0] * up[0] + d[1] * up[1] + d[2] * up[2]);
      distance = Math.max(distance, toward + r * padding / tanX, toward + u * padding / tanY);
    }
    return { x: c[0], y: c[1], z: c[2], distance, yaw, pitch };
  }
}
