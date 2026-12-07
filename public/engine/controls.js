/* Pointer, touch, wheel and keyboard input for the orbit camera. */

import { clamp, unproject } from './math.js';

export function attachControls(map, { cooperative = false } = {}) {
  const { canvas, camera, field } = map;
  const pointers = new Map();
  let gesture = null;
  let hoverFrame = 0;

  const local = event => {
    const rect = canvas.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  };
  const groundAt = (x, y) => {
    camera.updateMatrices();
    const ray = unproject(camera.inverse, x, y, camera.size[0], camera.size[1]);
    return field.raycast(ray.origin, ray.dir);
  };
  const begin = () => { map.interrupt(); };

  function panBy(dx, dy) {
    const g = camera.goal;
    const scale = g.distance * Math.tan(camera.fov / 2) * 2 / camera.size[1];   // metres per pixel at the target
    const sin = Math.sin(g.yaw), cos = Math.cos(g.yaw);
    const right = -dx * scale;
    const forward = dy * scale / Math.max(0.35, Math.sin(g.pitch));
    g.x += right * cos - forward * sin;
    g.z += -right * sin - forward * cos;
    g.x = clamp(g.x, -field.halfX, field.halfX);
    g.z = clamp(g.z, -field.halfZ, field.halfZ);
  }

  function settleTarget() {
    const g = camera.goal;
    if (field.contains(g.x, g.z)) g.y = field.heightAt(g.x, g.z);
  }

  function zoomAt(factor, x, y) {
    const g = camera.goal;
    const hit = x != null ? groundAt(x, y) : null;
    const next = clamp(g.distance * factor, camera.limits.minDistance, camera.limits.maxDistance);
    const applied = next / g.distance;
    if (hit) {
      g.x += (hit[0] - g.x) * (1 - applied);
      g.y += (hit[1] - g.y) * (1 - applied);
      g.z += (hit[2] - g.z) * (1 - applied);
    }
    g.distance = next;
    camera.clampGoal();
    map.requestRender();
  }

  canvas.addEventListener('contextmenu', event => event.preventDefault());

  canvas.addEventListener('pointerdown', event => {
    if (cooperative && event.pointerType === 'touch' && pointers.size === 0) {
      pointers.set(event.pointerId, local(event));
      return;
    }
    canvas.setPointerCapture?.(event.pointerId);
    pointers.set(event.pointerId, local(event));
    begin();
    const pan = event.button === 2 || event.shiftKey || event.ctrlKey || event.metaKey;
    gesture = pointers.size >= 2 ? 'multi' : pan ? 'pan' : 'orbit';
    canvas.classList.add('is-dragging');
  });

  canvas.addEventListener('pointermove', event => {
    const point = local(event);
    if (!pointers.has(event.pointerId)) {
      if (event.pointerType === 'mouse' && !hoverFrame) {
        hoverFrame = requestAnimationFrame(() => {
          hoverFrame = 0;
          const hit = groundAt(point[0], point[1]);
          map.emit('hover', hit ? { world: hit, elevation: hit[1] / field.vScale, lonLat: field.lonLat(hit[0], hit[2]), x: point[0], y: point[1] } : null);
        });
      }
      return;
    }
    const prev = pointers.get(event.pointerId);
    if (cooperative && event.pointerType === 'touch' && pointers.size < 2) {
      map.emit('cooperative');
      pointers.set(event.pointerId, point);
      return;
    }
    if (pointers.size >= 2) {
      const before = [...pointers.values()];
      pointers.set(event.pointerId, point);
      const after = [...pointers.values()];
      const mid = pts => [(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2];
      const span = pts => Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]);
      const angle = pts => Math.atan2(pts[1][1] - pts[0][1], pts[1][0] - pts[0][0]);
      const m0 = mid(before), m1 = mid(after);
      const g = camera.goal;
      g.distance = clamp(g.distance * span(before) / Math.max(1, span(after)), camera.limits.minDistance, camera.limits.maxDistance);
      g.yaw -= angle(after) - angle(before);
      const vertical = (after[0][1] - before[0][1] + after[1][1] - before[1][1]) / 2;
      const together = Math.sign(after[0][1] - before[0][1]) === Math.sign(after[1][1] - before[1][1]);
      if (together && Math.abs(vertical) > Math.abs(m1[0] - m0[0]) * 1.5) g.pitch = clamp(g.pitch + vertical * 0.006, camera.limits.minPitch, camera.limits.maxPitch);
      else panBy(m1[0] - m0[0], m1[1] - m0[1]);
      map.requestRender();
      return;
    }
    const dx = point[0] - prev[0], dy = point[1] - prev[1];
    pointers.set(event.pointerId, point);
    const g = camera.goal;
    if (gesture === 'pan') panBy(dx, dy);
    else {
      g.yaw -= dx * 0.0055;
      g.pitch = clamp(g.pitch + dy * 0.0045, camera.limits.minPitch, camera.limits.maxPitch);
    }
    map.requestRender();
  });

  const end = event => {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    if (pointers.size === 0) {
      if (gesture === 'pan' || gesture === 'multi') settleTarget();
      gesture = null;
      canvas.classList.remove('is-dragging');
      map.requestRender();
    } else if (pointers.size === 1) gesture = 'orbit';
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('pointerleave', event => { if (event.pointerType === 'mouse') map.emit('hover', null); });

  canvas.addEventListener('wheel', event => {
    if (cooperative && !(event.ctrlKey || event.metaKey) && !document.fullscreenElement) {
      map.emit('cooperative');
      return;
    }
    event.preventDefault();
    begin();
    const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    const [x, y] = local(event);
    zoomAt(Math.exp(clamp(delta, -120, 120) * (event.ctrlKey ? 0.01 : 0.0022)), x, y);
  }, { passive: false });

  canvas.addEventListener('dblclick', event => {
    begin();
    const [x, y] = local(event);
    zoomAt(event.shiftKey ? 2 : 0.45, x, y);
  });

  canvas.addEventListener('keydown', event => {
    const g = camera.goal;
    const step = event.shiftKey ? 0.25 : 0.1;
    let handled = true;
    switch (event.key) {
      case 'ArrowLeft': g.yaw += step; break;
      case 'ArrowRight': g.yaw -= step; break;
      case 'ArrowUp': g.pitch = clamp(g.pitch + step / 2, camera.limits.minPitch, camera.limits.maxPitch); break;
      case 'ArrowDown': g.pitch = clamp(g.pitch - step / 2, camera.limits.minPitch, camera.limits.maxPitch); break;
      case '+': case '=': zoomAt(0.8); break;
      case '-': case '_': zoomAt(1.25); break;
      default: handled = false;
    }
    if (handled) { event.preventDefault(); begin(); map.requestRender(); }
  });

  return { zoomAt, panBy };
}
