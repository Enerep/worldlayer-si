/* Load a baked trek: trek.json, a Terrarium heightmap and a feature overlay. */

import { clamp } from './math.js';

/** Fetch a file, reporting bytes received. */
async function fetchBytes(url, expected, onProgress) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not load ${url.pathname} (${response.status})`);
  const total = Number(response.headers.get('content-length')) || expected || 0;
  if (!response.body) return new Uint8Array(await response.arrayBuffer());
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    onProgress(received, Math.max(total, received));
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

/**
 * Decode an 8-bit PNG without the browser's image pipeline, so colour management
 * can never alter the encoded heights.
 */
export async function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8, width = 0, height = 0, colorType = 0;
  const idat = [];
  while (pos < bytes.length) {
    const length = view.getUint32(pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    if (type === 'IHDR') {
      width = view.getUint32(pos + 8);
      height = view.getUint32(pos + 12);
      if (bytes[pos + 16] !== 8 || bytes[pos + 20] !== 0) throw new Error('Unsupported PNG');
      colorType = bytes[pos + 17];
    } else if (type === 'IDAT') {
      idat.push(bytes.subarray(pos + 8, pos + 8 + length));
    } else if (type === 'IEND') break;
    pos += 12 + length;
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  const stream = new Blob(idat).stream().pipeThrough(new DecompressionStream('deflate'));
  const raw = new Uint8Array(await new Response(stream).arrayBuffer());
  const stride = width * bpp;
  const out = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const src = y * (stride + 1) + 1, dst = y * stride, up = dst - stride, filter = raw[src - 1];
    if (filter === 0) { out.set(raw.subarray(src, src + stride), dst); continue; }
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[dst + x - bpp] : 0;
      const b = y ? out[up + x] : 0;
      let predictor = 0;
      if (filter === 1) predictor = a;
      else if (filter === 2) predictor = b;
      else if (filter === 3) predictor = (a + b) >> 1;
      else {
        const c = y && x >= bpp ? out[up + x - bpp] : 0;
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[dst + x] = raw[src + x] + predictor;
    }
  }
  return { width, height, channels: bpp, data: out };
}

/** Real-world terrain in a local, metre-based frame: x east, y up, z south. */
export class HeightField {
  constructor(trek, heights) {
    const t = trek.terrain;
    this.width = t.width;
    this.height = t.height;
    this.mpp = t.metresPerPixel;
    this.vScale = t.verticalScale || 1;
    this.min = t.min;
    this.max = t.max;
    this.zoom = t.zoom;
    this.origin = t.origin;
    this.heights = heights;
    this.floor = this.min - 1100;
    this.halfX = (this.width - 1) / 2 * this.mpp;
    this.halfZ = (this.height - 1) / 2 * this.mpp;
  }

  sample(u, v) {
    u = clamp(u, 0, this.width - 1.0001);
    v = clamp(v, 0, this.height - 1.0001);
    const i = u | 0, j = v | 0, fu = u - i, fv = v - j, w = this.width, h = this.heights;
    const k = j * w + i;
    return (h[k] * (1 - fu) + h[k + 1] * fu) * (1 - fv) + (h[k + w] * (1 - fu) + h[k + w + 1] * fu) * fv;
  }

  /** Height on the rendered mesh (same triangulation as the GPU) so overlays sit exactly on it. */
  meshSample(u, v, step) {
    const W = this.width, H = this.height;
    u = clamp(u, 0, W - 1);
    v = clamp(v, 0, H - 1);
    const c = Math.min(Math.floor(u / step), Math.ceil((W - 1) / step) - 1);
    const r = Math.min(Math.floor(v / step), Math.ceil((H - 1) / step) - 1);
    const u0 = c * step, u1 = Math.min(u0 + step, W - 1), v0 = r * step, v1 = Math.min(v0 + step, H - 1);
    const fx = (u - u0) / (u1 - u0 || 1), fy = (v - v0) / (v1 - v0 || 1);
    const at = (x, y) => this.heights[y * W + x];
    const h00 = at(u0, v0), h10 = at(u1, v0), h01 = at(u0, v1), h11 = at(u1, v1);
    return fx + fy <= 1
      ? h00 + (h10 - h00) * fx + (h01 - h00) * fy
      : h11 + (h01 - h11) * (1 - fx) + (h10 - h11) * (1 - fy);
  }

  toWorld(u, v, elevation = this.sample(u, v)) {
    return [u * this.mpp - this.halfX, elevation * this.vScale, v * this.mpp - this.halfZ];
  }

  toGrid(x, z) {
    return [(x + this.halfX) / this.mpp, (z + this.halfZ) / this.mpp];
  }

  heightAt(x, z) {
    const [u, v] = this.toGrid(x, z);
    return this.sample(u, v) * this.vScale;
  }

  contains(x, z) {
    return Math.abs(x) <= this.halfX && Math.abs(z) <= this.halfZ;
  }

  lonLat(x, z) {
    const [u, v] = this.toGrid(x, z);
    const size = 256 * 2 ** this.zoom;
    const px = this.origin[0] + u + 0.5, py = this.origin[1] + v + 0.5;
    const lon = px / size * 360 - 180;
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * py / size))) * 180 / Math.PI;
    return [lon, lat];
  }

  /** First hit of a ray with the terrain surface, or null. */
  raycast(origin, dir) {
    const lo = [-this.halfX, this.floor * this.vScale, -this.halfZ];
    const hi = [this.halfX, this.max * this.vScale + 10, this.halfZ];
    let tEnter = 0, tExit = Infinity;
    for (let a = 0; a < 3; a++) {
      if (Math.abs(dir[a]) < 1e-9) {
        if (origin[a] < lo[a] || origin[a] > hi[a]) return null;
        continue;
      }
      let t0 = (lo[a] - origin[a]) / dir[a], t1 = (hi[a] - origin[a]) / dir[a];
      if (t0 > t1) [t0, t1] = [t1, t0];
      tEnter = Math.max(tEnter, t0);
      tExit = Math.min(tExit, t1);
    }
    if (tEnter > tExit) return null;
    const at = t => [origin[0] + dir[0] * t, origin[1] + dir[1] * t, origin[2] + dir[2] * t];
    let prev = tEnter, t = tEnter;
    for (let i = 0; i < 600 && t <= tExit; i++) {
      const p = at(t);
      const gap = p[1] - this.heightAt(p[0], p[2]);
      if (gap < 0) {
        let a = prev, b = t;
        for (let k = 0; k < 24; k++) {
          const m = (a + b) / 2, q = at(m);
          if (q[1] - this.heightAt(q[0], q[2]) < 0) b = m; else a = m;
        }
        return at(b);
      }
      prev = t;
      t += clamp(gap * 0.4, this.mpp * 0.5, 1500);
    }
    return null;
  }

  /** True when terrain blocks the straight line between two world points. */
  occluded(from, to, samples = 40) {
    for (let i = 1; i < samples; i++) {
      const t = i / samples;
      const x = from[0] + (to[0] - from[0]) * t, z = from[2] + (to[2] - from[2]) * t;
      if (!this.contains(x, z)) continue;
      const y = from[1] + (to[1] - from[1]) * t;
      if (this.heightAt(x, z) > y + 4) return true;
    }
    return false;
  }
}

/** Load trek.json and its terrain files. Progress is reported from 0 to 1. */
export async function loadTrek(url, onProgress = () => {}) {
  const base = new URL(url, location.href);
  const response = await fetch(base);
  if (!response.ok) throw new Error(`Could not load the trek (${response.status})`);
  const trek = await response.json();
  const t = trek.terrain;
  const files = [t.heights, t.overlay].map(file => new URL(file, base));
  const expected = t.bytes || [0, 0];
  const received = [0, 0], totals = [...expected];
  const report = () => onProgress(received.reduce((a, b) => a + b) / Math.max(1, totals.reduce((a, b) => a + b)));
  const [heightBytes, overlayBytes] = await Promise.all(files.map((file, i) =>
    fetchBytes(file, expected[i], (got, total) => { received[i] = got; totals[i] = total; report(); })));
  const [heightImage, overlayImage] = await Promise.all([decodePng(heightBytes), decodePng(overlayBytes)]);
  const heights = new Float32Array(t.width * t.height);
  const d = heightImage.data, ch = heightImage.channels;
  for (let i = 0; i < heights.length; i++) heights[i] = d[i * ch] * 256 + d[i * ch + 1] + d[i * ch + 2] / 256 - 32768;
  return { trek, field: new HeightField(trek, heights), overlay: overlayImage };
}
