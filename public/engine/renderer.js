/* WebGL2 renderer for a terrain diorama with draped route ribbons. */

import * as shaders from './shaders.js';

function createProgram(gl, vsSource, fsSource, name) {
  const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(`${name} shader: ${gl.getShaderInfoLog(shader)}`);
    }
    return shader;
  };
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl.VERTEX_SHADER, vsSource));
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fsSource));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`${name} program: ${gl.getProgramInfoLog(program)}`);

  const setters = {};
  let unit = 0;
  const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < count; i++) {
    const info = gl.getActiveUniform(program, i);
    const loc = gl.getUniformLocation(program, info.name);
    const T = info.type;
    if (T === gl.SAMPLER_2D) {
      const slot = unit++;
      setters[info.name] = texture => { gl.activeTexture(gl.TEXTURE0 + slot); gl.bindTexture(gl.TEXTURE_2D, texture); gl.uniform1i(loc, slot); };
    } else if (T === gl.FLOAT) setters[info.name] = v => gl.uniform1f(loc, v);
    else if (T === gl.FLOAT_VEC2) setters[info.name] = v => gl.uniform2fv(loc, v);
    else if (T === gl.FLOAT_VEC3) setters[info.name] = v => gl.uniform3fv(loc, v);
    else if (T === gl.FLOAT_VEC4) setters[info.name] = v => gl.uniform4fv(loc, v);
    else if (T === gl.INT) setters[info.name] = v => gl.uniform1i(loc, v);
    else if (T === gl.INT_VEC2) setters[info.name] = v => gl.uniform2iv(loc, v);
    else if (T === gl.FLOAT_MAT4) setters[info.name] = v => gl.uniformMatrix4fv(loc, false, v);
  }
  return {
    program,
    attrib: nameOf => gl.getAttribLocation(program, nameOf),
    use(values) {
      gl.useProgram(program);
      for (const key in values) setters[key]?.(values[key]);
    },
  };
}

function texture(gl, { width, height, internal, format, type, data, filter = gl.LINEAR, mipmaps = false }) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage2D(gl.TEXTURE_2D, 0, internal, width, height, 0, format, type, data);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmaps ? gl.LINEAR_MIPMAP_LINEAR : filter);
  if (mipmaps && data) gl.generateMipmap(gl.TEXTURE_2D);
  return tex;
}

export class Renderer {
  constructor(canvas, field, overlay, { meshStep = 2 } = {}) {
    const gl = canvas.getContext('webgl2', {
      antialias: true, alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: false, powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = gl;
    this.canvas = canvas;
    this.field = field;
    this.meshStep = meshStep;
    this.ribbons = new Map();
    this.anisotropy = gl.getExtension('EXT_texture_filter_anisotropic');

    this.programs = {
      shade: createProgram(gl, shaders.shadeVS, shaders.shadeFS, 'shade'),
      terrain: createProgram(gl, shaders.terrainVS, shaders.terrainFS, 'terrain'),
      wall: createProgram(gl, shaders.wallVS, shaders.wallFS, 'wall'),
      ground: createProgram(gl, shaders.groundVS, shaders.groundFS, 'ground'),
      ribbon: createProgram(gl, shaders.ribbonVS, shaders.ribbonFS, 'ribbon'),
    };

    const { width, height } = field;
    this.heightTex = texture(gl, { width, height, internal: gl.R32F, format: gl.RED, type: gl.FLOAT, data: field.heights, filter: gl.NEAREST });
    this.overlayTex = texture(gl, {
      width: overlay.width, height: overlay.height, internal: overlay.channels === 4 ? gl.RGBA8 : gl.RGB8,
      format: overlay.channels === 4 ? gl.RGBA : gl.RGB, type: gl.UNSIGNED_BYTE, data: overlay.data, mipmaps: true,
    });
    this.setAnisotropy(this.overlayTex);
    this.shadeTex = [0, 1].map(() => {
      const tex = texture(gl, { width, height, internal: gl.RGBA8, format: gl.RGBA, type: gl.UNSIGNED_BYTE, data: null, mipmaps: true });
      this.setAnisotropy(tex);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { tex, fbo };
    });
    this.front = 0;
    this.shadeJob = null;
    this.emptyVao = gl.createVertexArray();

    this.buildTerrainMesh();
    this.buildWalls();
  }

  setAnisotropy(tex) {
    if (!this.anisotropy) return;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameterf(gl.TEXTURE_2D, this.anisotropy.TEXTURE_MAX_ANISOTROPY_EXT,
      Math.min(8, gl.getParameter(this.anisotropy.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
  }

  buildTerrainMesh() {
    const gl = this.gl, { width, height } = this.field, step = this.meshStep;
    const cols = Math.ceil((width - 1) / step) + 1, rows = Math.ceil((height - 1) / step) + 1;
    const indices = new Uint32Array((cols - 1) * (rows - 1) * 6);
    let k = 0;
    for (let r = 0; r < rows - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const a = r * cols + c, b = a + 1, d = a + cols, e = d + 1;
        indices[k++] = a; indices[k++] = d; indices[k++] = b;
        indices[k++] = b; indices[k++] = d; indices[k++] = e;
      }
    }
    this.mesh = { vao: gl.createVertexArray(), count: indices.length, grid: [cols, rows] };
    gl.bindVertexArray(this.mesh.vao);
    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
  }

  buildWalls() {
    const gl = this.gl, { width: W, height: H } = this.field, step = this.meshStep;
    const along = n => { const out = []; for (let i = 0; i < n - 1; i += step) out.push(i); out.push(n - 1); return out; };
    const sides = [
      { pts: along(W).map(u => [u, 0]), normal: [0, 0, -1] },
      { pts: along(H).map(v => [W - 1, v]), normal: [1, 0, 0] },
      { pts: along(W).map(u => [u, H - 1]), normal: [0, 0, 1] },
      { pts: along(H).map(v => [0, v]), normal: [-1, 0, 0] },
    ];
    const data = [], indices = [];
    for (const side of sides) {
      const start = data.length / 6;
      for (const [u, v] of side.pts) {
        data.push(u, v, 1, ...side.normal);
        data.push(u, v, 0, ...side.normal);
      }
      for (let i = 0; i < side.pts.length - 1; i++) {
        const a = start + i * 2;
        indices.push(a, a + 1, a + 2, a + 2, a + 1, a + 3);
      }
    }
    const program = this.programs.wall;
    this.walls = { vao: gl.createVertexArray(), count: indices.length };
    gl.bindVertexArray(this.walls.vao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
    const bind = (name, size, offset) => {
      const loc = program.attrib(name);
      if (loc < 0) return;
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 24, offset);
    };
    bind('aTexel', 2, 0);
    bind('aTop', 1, 8);
    bind('aNormal', 3, 12);
    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(indices), gl.STATIC_DRAW);
    gl.bindVertexArray(null);
  }

  /** Upload a polyline (Float32Array of xyz) with per-point distances as a screen-space ribbon. */
  setRibbon(name, points, distances) {
    const gl = this.gl, n = points.length / 3;
    const old = this.ribbons.get(name);
    if (old) { gl.deleteVertexArray(old.vao); gl.deleteBuffer(old.vbo); gl.deleteBuffer(old.ibo); }
    if (n < 2) { this.ribbons.delete(name); return; }
    const stride = 11, data = new Float32Array(n * 2 * stride);
    const p = i => { const j = Math.min(n - 1, Math.max(0, i)) * 3; return [points[j], points[j + 1], points[j + 2]]; };
    for (let i = 0; i < n; i++) {
      const cur = p(i), prev = p(i - 1), next = p(i + 1);
      for (let s = 0; s < 2; s++) {
        data.set([...cur, ...prev, ...next, s ? 1 : -1, distances[i]], (i * 2 + s) * stride);
      }
    }
    const indices = new Uint32Array((n - 1) * 6);
    for (let i = 0; i < n - 1; i++) {
      const a = i * 2;
      indices.set([a, a + 1, a + 2, a + 1, a + 3, a + 2], i * 6);
    }
    const program = this.programs.ribbon;
    const ribbon = { vao: gl.createVertexArray(), vbo: gl.createBuffer(), ibo: gl.createBuffer(), points: n };
    gl.bindVertexArray(ribbon.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, ribbon.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    const bind = (attr, size, offset) => {
      const loc = program.attrib(attr);
      if (loc < 0) return;
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride * 4, offset * 4);
    };
    bind('aPosition', 3, 0);
    bind('aPrev', 3, 3);
    bind('aNext', 3, 6);
    bind('aSide', 1, 9);
    bind('aDistance', 1, 10);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ribbon.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.ribbons.set(name, ribbon);
  }

  /** Start recomputing lighting textures; the work is spread over a few frames. */
  requestShade(sunDir, bands = 6) {
    this.shadeJob = { sunDir: [...sunDir], band: 0, bands, target: 1 - this.front };
  }

  /** Advance the lighting job. Returns true while work remains. */
  stepShade() {
    const job = this.shadeJob;
    if (!job) return false;
    const gl = this.gl, { width, height, mpp, vScale } = this.field;
    const target = this.shadeTex[job.target];
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.viewport(0, 0, width, height);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.enable(gl.SCISSOR_TEST);
    const y0 = Math.floor(height * job.band / job.bands), y1 = Math.floor(height * (job.band + 1) / job.bands);
    gl.scissor(0, y0, width, y1 - y0);
    this.programs.shade.use({ uHeight: this.heightTex, uSize: [width, height], uMpp: mpp, uVScale: vScale, uSunDir: job.sunDir, uMode: 0 });
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    job.band++;
    if (job.band >= job.bands) {
      gl.bindTexture(gl.TEXTURE_2D, target.tex);
      gl.generateMipmap(gl.TEXTURE_2D);
      this.front = job.target;
      this.shadeJob = null;
      return false;
    }
    return true;
  }

  resize(cssWidth, cssHeight, ratio) {
    const w = Math.max(1, Math.round(cssWidth * ratio)), h = Math.max(1, Math.round(cssHeight * ratio));
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    this.cssSize = [cssWidth, cssHeight];
  }

  /**
   * Draw one frame.
   * frame: { viewProj, camPos, light, rise, contours, ribbons: [{ name, first, count, ...style }] }
   */
  render(frame) {
    const gl = this.gl, f = this.field;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const L = frame.light;
    const lightUniforms = {
      uSunDir: L.sunDir, uSunColor: L.sun, uSkyColor: L.sky, uHazeColor: L.haze, uCamPos: frame.camPos,
      uHazeDensity: L.hazeDensity, uExposure: L.exposure,
    };
    const common = {
      uViewProj: frame.viewProj, uHeight: this.heightTex, uSize: [f.width, f.height], uMpp: f.mpp,
      uVScale: f.vScale, uFloor: f.floor, uRise: frame.rise,
    };

    // Soft contact shadow under the floating block.
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    this.programs.ground.use({
      uViewProj: frame.viewProj, uCenter: [0, (f.floor - 1400) * f.vScale, 0], uHalf: [f.halfX * 1.45, f.halfZ * 1.4],
      uStrength: 0.24 * frame.rise,
    });
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.disable(gl.CULL_FACE);

    this.programs.terrain.use({
      ...common, ...lightUniforms, uGrid: this.mesh.grid, uStep: this.meshStep, uShade: this.shadeTex[this.front].tex,
      uOverlay: this.overlayTex, uSnowline: L.snowline, uContours: frame.contours,
    });
    gl.bindVertexArray(this.mesh.vao);
    gl.drawElements(gl.TRIANGLES, this.mesh.count, gl.UNSIGNED_INT, 0);

    this.programs.wall.use({ ...common, ...lightUniforms });
    gl.bindVertexArray(this.walls.vao);
    gl.drawElements(gl.TRIANGLES, this.walls.count, gl.UNSIGNED_INT, 0);

    // Ribbons: blended, no depth writes. Each entry can be a hidden-line or a visible pass.
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    const ratio = this.canvas.width / (this.cssSize?.[0] || this.canvas.width);
    for (const pass of frame.ribbons) {
      const ribbon = this.ribbons.get(pass.name);
      if (!ribbon) continue;
      const first = Math.max(0, pass.first ?? 0);
      const last = Math.min(ribbon.points - 1, first + (pass.count ?? ribbon.points) - 1);
      if (last <= first) continue;
      gl.depthFunc(pass.hidden ? gl.GREATER : gl.LEQUAL);
      this.programs.ribbon.use({
        uViewProj: frame.viewProj, uViewport: [this.canvas.width, this.canvas.height], uWidth: pass.width * ratio,
        uLift: pass.lift ?? 6, uDepthBias: pass.bias ?? 0.0006, uCore: pass.core, uDone: pass.done ?? pass.core,
        uCasing: pass.casing, uCoreRatio: pass.coreRatio ?? 0.55, uOpacity: pass.opacity ?? 1,
        uProgress: pass.progress ?? -1, uDash: pass.dash ?? 0, uTime: frame.time, uFlow: pass.flow ?? 0,
      });
      gl.bindVertexArray(ribbon.vao);
      gl.drawElements(gl.TRIANGLES, (last - first) * 6, gl.UNSIGNED_INT, first * 6 * 4);
    }
    gl.depthMask(true);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(null);
  }

  dispose() {
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
