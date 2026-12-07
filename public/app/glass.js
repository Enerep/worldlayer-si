/*
 * Liquid glass: an edge-refraction filter for small floating controls.
 * Browsers that cannot apply SVG filters to backdrops keep the frosted glass from CSS.
 * Set data-lg-blur on an element to frost it more, for glass over busy content.
 */

const NS = 'http://www.w3.org/2000/svg';
let counter = 0;

function supported() {
  const brands = navigator.userAgentData?.brands || [];
  const chromium = brands.some(b => /Chromium|Google Chrome|Microsoft Edge/.test(b.brand));
  return chromium
    && CSS.supports('backdrop-filter', 'url(#a)')
    && !matchMedia('(prefers-reduced-transparency: reduce)').matches;
}

/** A displacement map for a rounded rectangle: pixels near the rim bend towards the centre. */
function displacementMap(width, height, radius, bezel) {
  const scale = 2;
  const w = Math.max(2, Math.round(width * scale)), h = Math.max(2, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  const image = ctx.createImageData(w, h);
  const r = Math.min(radius, width / 2, height / 2);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const px = (i + 0.5) / scale, py = (j + 0.5) / scale;
      // Signed distance to the rounded rectangle (negative inside).
      const qx = Math.abs(px - width / 2) - (width / 2 - r), qy = Math.abs(py - height / 2) - (height / 2 - r);
      const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
      const inside = Math.min(Math.max(qx, qy), 0);
      const dist = -(outside + inside - r);
      let nx = 0, ny = 0;
      if (dist < bezel) {
        // Outward normal of the nearest edge.
        let gx = Math.max(qx, 0), gy = Math.max(qy, 0);
        if (!gx && !gy) { if (qx > qy) gx = 1; else gy = 1; }
        const len = Math.hypot(gx, gy) || 1;
        const t = Math.max(0, 1 - dist / bezel);
        const strength = t * t * (3 - 2 * t);
        nx = gx / len * Math.sign(px - width / 2) * strength;
        ny = gy / len * Math.sign(py - height / 2) * strength;
      }
      const k = (j * w + i) * 4;
      image.data[k] = 128 - nx * 127;
      image.data[k + 1] = 128 - ny * 127;
      image.data[k + 2] = 128;
      image.data[k + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas.toDataURL();
}

function buildFilter(defs, id, width, height, radius) {
  defs.querySelector(`#${id}`)?.remove();
  const filter = document.createElementNS(NS, 'filter');
  filter.id = id;
  for (const [k, v] of Object.entries({ x: 0, y: 0, width, height, filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse', 'color-interpolation-filters': 'sRGB' })) {
    filter.setAttribute(k, v);
  }
  const map = displacementMap(width, height, radius, Math.min(14, Math.min(width, height) * 0.3));
  filter.innerHTML = `
    <feImage href="${map}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="none" result="map"/>
    <feDisplacementMap in="SourceGraphic" in2="map" scale="15" xChannelSelector="R" yChannelSelector="G" result="dr"/>
    <feColorMatrix in="dr" type="matrix" values="1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0" result="r"/>
    <feDisplacementMap in="SourceGraphic" in2="map" scale="13" xChannelSelector="R" yChannelSelector="G" result="dg"/>
    <feColorMatrix in="dg" type="matrix" values="0 0 0 0 0 0 1 0 0 0 0 0 0 0 0 0 0 0 1 0" result="g"/>
    <feDisplacementMap in="SourceGraphic" in2="map" scale="11" xChannelSelector="R" yChannelSelector="G" result="db"/>
    <feColorMatrix in="db" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0 0 1 0" result="b"/>
    <feBlend in="r" in2="g" mode="screen" result="rg"/>
    <feBlend in="rg" in2="b" mode="screen"/>`;
  defs.append(filter);
}

export function enableRefraction(elements) {
  if (!supported() || !elements.length) return;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.style.position = 'absolute';
  const defs = document.createElementNS(NS, 'defs');
  svg.append(defs);
  document.body.append(svg);
  const observer = new ResizeObserver(entries => {
    for (const entry of entries) {
      const node = entry.target;
      const width = Math.round(node.offsetWidth), height = Math.round(node.offsetHeight);
      if (!width || !height) continue;
      const key = `${width}x${height}`;
      if (node.dataset.lgSize === key) continue;
      node.dataset.lgSize = key;
      node.dataset.lgId ||= `lg-${++counter}`;
      const radius = parseFloat(getComputedStyle(node).borderTopLeftRadius) || height / 2;
      buildFilter(defs, node.dataset.lgId, width, height, radius);
      const value = `blur(${node.dataset.lgBlur || '1.5px'}) url(#${node.dataset.lgId}) saturate(185%) brightness(1.04)`;
      node.style.backdropFilter = value;
      node.style.webkitBackdropFilter = value;
      node.classList.add('lg-on');
    }
  });
  for (const node of elements) observer.observe(node);
}
