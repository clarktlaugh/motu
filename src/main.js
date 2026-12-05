// ---------------------------------------------------------------------------
// Scene assembly
// ---------------------------------------------------------------------------
(function () {
'use strict';
const { NX, NY, DX, DY, Z0 } = SIMC;
const $ = id => document.getElementById(id);
const canvas = $('view');
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
  if (!renderer.capabilities.isWebGL2) throw new Error('WebGL2 required');
} catch (err) {
  $('loading').textContent = 'This simulation needs WebGL 2, which this browser or device does not provide.';
  return;
}
renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
renderer.autoClear = false;
const gl = renderer.getContext();

const params = { time: 10.25, waves: 1, tide: 0, wind: 1 };
const state = { simTime: 0, energy: 0, ready: false, tide: 0, waves: 1 };

// ---- shared uniforms
const U = {
  uTime: { value: 0 }, uSimTime: { value: 0 }, uSunDir: { value: new THREE.Vector3(0, 1, 0) },
  uSunE: { value: new THREE.Vector3(1, 1, 1) }, uSkyE: { value: new THREE.Vector3(1, 1, 1) },
  tSky: { value: null }, tAtm: { value: null }, uTide: { value: 0 }, uWind: { value: 1 }, uCam: { value: new THREE.Vector3() },
  tSimA: { value: null }, tSimB: { value: null }, tSimC: { value: null }, uTurb: { value: 140 }, uWave: { value: [] }, uWaveA: { value: [] },
  tRipple: { value: null }, uRipQS: { value: 1 }, tShadow: { value: null }, uShadowMat: { value: new THREE.Matrix4() },
  uAbs: { value: new THREE.Vector3(0.40, 0.062, 0.024) }, uScat: { value: new THREE.Vector3(0.004, 0.026, 0.085) },
  uCloudOff: { value: new THREE.Vector2(3.7, 1.2) }, uShadowPass: { value: 0 },
  tScene: { value: null }, tDepth: { value: null }, uRes: { value: new THREE.Vector2(1, 1) },
  uNearFar: { value: new THREE.Vector2(0.2, 40000) }, uViewProj: { value: new THREE.Matrix4() }, uInvViewProj: { value: new THREE.Matrix4() },
};
const pick = (...names) => { const o = {}; for (const n of names) o[n] = U[n]; return o; };
const COMMON = ['uTime', 'uSimTime', 'uSunDir', 'uSunE', 'uSkyE', 'tSky', 'uTide', 'uWind', 'uCam'];
const SIMU = ['tSimA', 'tSimB', 'tSimC', 'uWave', 'uWaveA'];

// ---- simulation textures
const simTexA = new THREE.DataTexture(new Float32Array(NX * NY * 4), NX, NY, THREE.RGBAFormat, THREE.FloatType);
const simTexB = new THREE.DataTexture(new Float32Array(NX * NY * 4), NX, NY, THREE.RGBAFormat, THREE.FloatType);
const simTexC = new THREE.DataTexture(new Float32Array(NX * NY * 4), NX, NY, THREE.RGBAFormat, THREE.FloatType);
for (const t of [simTexA, simTexB, simTexC]) { t.minFilter = t.magFilter = THREE.NearestFilter; t.needsUpdate = true; }
U.tSimA.value = simTexA; U.tSimB.value = simTexB; U.tSimC.value = simTexC;

// wave components (must mirror createSim)
const h0 = -terrainH(0.5 * DY, Z0 + 0.5 * DX);
const comps = WAVES.map(w => {
  const om = 2 * Math.PI / w[0], k = waveNumber(om, h0), kx = 2 * Math.PI * w[2] / LY;
  return { a: w[1], v: new THREE.Vector4(kx, Math.sqrt(Math.max(k * k - kx * kx, 1e-6)), om, w[3]) };
});
U.uWave.value = comps.map(c => c.v);
U.uWaveA.value = comps.map(c => c.a);

// ---- wind-ripple texture: slopes, laplacian, height of a tileable random sea
(function () {
  const S = 256, n = S * S, H = new Float32Array(n), Hx = new Float32Array(n), Hy = new Float32Array(n), Lp = new Float32Array(n);
  let seed = 1234567; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const cs = [];
  for (let m = 0; m < 84; m++) {
    const kk = 3 + 45 * Math.pow(rnd(), 1.6);
    const th = (rnd() + rnd() + rnd() - 1.5) * 1.5;
    const kx = Math.round(kk * Math.cos(th)), ky = Math.round(kk * Math.sin(th));
    const k = Math.hypot(kx, ky) || 1;
    cs.push([kx * 2 * Math.PI, ky * 2 * Math.PI, Math.pow(k, -1.55), rnd() * 6.283]);
  }
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const u = x / S, v = y / S, i = y * S + x; let h = 0, hx = 0, hy = 0, lp = 0;
    for (let m = 0; m < cs.length; m++) {
      const c = cs[m], ph = c[0] * u + c[1] * v + c[3], co = Math.cos(ph), si = Math.sin(ph);
      h += c[2] * co; hx -= c[2] * si * c[0]; hy -= c[2] * si * c[1]; lp -= c[2] * co * (c[0] * c[0] + c[1] * c[1]);
    }
    H[i] = h; Hx[i] = hx; Hy[i] = hy; Lp[i] = lp;
  }
  const rms = a => { let s = 0; for (let i = 0; i < n; i++) s += a[i] * a[i]; return Math.sqrt(s / n); };
  const sS = Math.sqrt((rms(Hx) ** 2 + rms(Hy) ** 2) / 2), sQ = rms(Lp), sH = rms(H);
  const data = new Uint16Array(n * 4), hf = THREE.DataUtils.toHalfFloat;
  for (let i = 0; i < n; i++) { data[i * 4] = hf(Hx[i] / sS); data[i * 4 + 1] = hf(Hy[i] / sS); data[i * 4 + 2] = hf(Lp[i] / sQ); data[i * 4 + 3] = hf(H[i] / sH); }
  const t = new THREE.DataTexture(data, S, S, THREE.RGBAFormat, THREE.HalfFloatType);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true; t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy()); t.needsUpdate = true;
  U.tRipple.value = t; U.uRipQS.value = sQ / sS;
})();

// ---- render targets
const HF = THREE.HalfFloatType;
function rt(w, h, opt) { return new THREE.WebGLRenderTarget(w, h, Object.assign({ type: HF, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false }, opt)); }
const rtAtm = rt(256, 128, {}); rtAtm.texture.wrapS = THREE.RepeatWrapping;
const SKY_W = 2048, SKY_H = 512, SKY_STRIPS = 8;
const rtSky = rt(SKY_W, SKY_H, { generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter }); rtSky.texture.wrapS = THREE.RepeatWrapping;
const rtShadow = rt(2048, 2048, { type: THREE.UnsignedByteType });
U.tAtm.value = rtAtm.texture; U.tSky.value = rtSky.texture; U.tShadow.value = rtShadow.texture;
let rtScene, rtWater, rtBloom, rtLDR;

// ---- fullscreen helpers
const quadGeo = new THREE.PlaneGeometry(2, 2);
const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
function fsPass(fs, uniforms, extra) {
  const mat = new THREE.ShaderMaterial(Object.assign({ vertexShader: VS_FULL, fragmentShader: fs, uniforms, depthTest: false, depthWrite: false }, extra));
  const mesh = new THREE.Mesh(quadGeo, mat); mesh.frustumCulled = false;
  const scene = new THREE.Scene(); scene.add(mesh);
  return { scene, mat, mesh };
}
const atmPass = fsPass(FS_ATM_BAKE, Object.assign(pick(...COMMON, 'uCloudOff'), { tAtm: { value: null }, tSky: { value: null }, uI0: { value: 22 }, uWithClouds: { value: 0 }, uJit: { value: 0 } }));
const cloudPass = fsPass(FS_ATM_BAKE, Object.assign(pick(...COMMON, 'uCloudOff'), { tAtm: { value: null }, tSky: { value: null }, uI0: { value: 22 }, uWithClouds: { value: 1 }, uJit: { value: 0 } }),
  { blending: THREE.CustomBlending, blendSrc: THREE.ConstantAlphaFactor, blendDst: THREE.OneMinusConstantAlphaFactor, blendEquation: THREE.AddEquation, blendAlpha: 1 });
const brightPass = fsPass(FS_BRIGHT, { tColor: { value: null }, uThresh: { value: 6 } });
const compPass = fsPass(FS_COMPOSITE, { tColor: { value: null }, tBloom: { value: null }, uExposure: { value: 0.2 }, uTime: U.uTime });
const fxaaPass = fsPass(FS_FXAA, { tColor: { value: null }, uInvRes: { value: new THREE.Vector2() } });

// ---- camera
const camera = new THREE.PerspectiveCamera(58, 1, 0.2, 40000);
const view = { x: -9, y: 1.75, z: 4.2, yaw: -1.17, pitch: -0.10 };

// ---- opaque scene
const scene = new THREE.Scene();
const skyMesh = new THREE.Mesh(quadGeo, new THREE.ShaderMaterial({ vertexShader: VS_FULL, fragmentShader: FS_SKY, uniforms: pick(...COMMON, 'uInvViewProj'), depthTest: true, depthFunc: THREE.LessEqualDepth, depthWrite: false }));
skyMesh.frustumCulled = false; skyMesh.renderOrder = 10; scene.add(skyMesh);

function axis(f0, f1, step, growth, min, max) {
  const a = []; const n = Math.round((f1 - f0) / step);
  for (let i = 0; i <= n; i++) a.push(f0 + i * step);
  let s = step, v = f1; while (v < max) { s *= growth; v += s; a.push(Math.min(v, max)); }
  s = step; v = f0; while (v > min) { s *= growth; v -= s; a.unshift(Math.max(v, min)); }
  return a;
}
const gridGeo = (function () {
  const xs = axis(-LY, LY, 0.32, 1.10, -30000, 30000), zs = axis(Z0, Z0 + NX * DX, DX, 1.09, -30000, 500);
  const nx = xs.length, nz = zs.length, pos = new Float32Array(nx * nz * 3), idx = new Uint32Array((nx - 1) * (nz - 1) * 6);
  let k = 0; for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) { pos[k++] = xs[i]; pos[k++] = 0; pos[k++] = zs[j]; }
  k = 0; for (let j = 0; j < nz - 1; j++) for (let i = 0; i < nx - 1; i++) { const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1; idx[k++] = a; idx[k++] = c; idx[k++] = b; idx[k++] = b; idx[k++] = c; idx[k++] = d; }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setIndex(new THREE.BufferAttribute(idx, 1));
  return g;
})();
const terrain = new THREE.Mesh(gridGeo, new THREE.ShaderMaterial({ vertexShader: VS_GRID_TERRAIN, fragmentShader: FS_TERRAIN,
  uniforms: pick(...COMMON, ...SIMU, 'tRipple', 'uRipQS', 'tShadow', 'uShadowMat', 'uAbs', 'uTurb') }));
terrain.frustumCulled = false; scene.add(terrain);

// ---- palms
let seed = 77; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
function buildPalm() {
  const P = [], Nn = [], UV = [], IN = [], IX = [];
  const push = (p, n, u, v, a, b, c, d) => { P.push(p[0], p[1], p[2]); Nn.push(n[0], n[1], n[2]); UV.push(u, v); IN.push(a, b, c, d); return P.length / 3 - 1; };
  const Hh = 7.5 + rnd() * 4, lean = 2 + rnd() * 3.5, wob = (rnd() - 0.5) * 1.2;
  const tp = t => [lean * (1 - Math.pow(1 - t, 1.9)), Hh * t, wob * Math.sin(t * 3.1) * 0.4];
  const nSeg = 14, nRad = 8;
  for (let s = 0; s <= nSeg; s++) {
    const t = s / nSeg, c = tp(t), c2 = tp(Math.min(1, t + 0.01)), c1 = tp(Math.max(0, t - 0.01));
    const T = new THREE.Vector3(c2[0] - c1[0], c2[1] - c1[1], c2[2] - c1[2]).normalize();
    const A = new THREE.Vector3(0, 0, 1).cross(T).normalize(), B = T.clone().cross(A);
    const r = 0.17 - 0.06 * t + 0.14 * Math.exp(-t * 16);
    for (let k = 0; k <= nRad; k++) {
      const a = k / nRad * 6.2832, nx = A.x * Math.cos(a) + B.x * Math.sin(a), ny = A.y * Math.cos(a) + B.y * Math.sin(a), nz = A.z * Math.cos(a) + B.z * Math.sin(a);
      push([c[0] + nx * r, c[1] + ny * r - 0.3, c[2] + nz * r], [nx, ny, nz], a, t * Hh, 0, t, 0, 0);
    }
  }
  for (let s = 0; s < nSeg; s++) for (let k = 0; k < nRad; k++) { const a = s * (nRad + 1) + k, b = a + 1, c = a + nRad + 1, d = c + 1; IX.push(a, b, c, b, d, c); }
  const top = tp(1); top[1] -= 0.3;
  const nF = 21;
  for (let k = 0; k < nF; k++) {
    const age = k / (nF - 1), az = k * 2.39996 + rnd() * 0.5;
    let el = 1.3 - 1.85 * Math.pow(age, 0.85) + (rnd() - 0.5) * 0.25;
    const len = (2.6 + 2.1 * Math.min(1, age * 3)) * (0.9 + 0.25 * rnd()), ph = rnd();
    const rad = [Math.cos(az), 0, Math.sin(az)], side = [-rad[2], 0, rad[0]];
    const nS = 10; let c = [top[0], top[1], top[2]]; const Wm = 0.60 + 0.12 * rnd();
    const base = P.length / 3;
    for (let s = 0; s <= nS; s++) {
      const t = s / nS, e = el - (0.2 + 1.55 * Math.pow(t, 1.35)) * (0.55 + 0.45 * age);
      const tg = [rad[0] * Math.cos(e), Math.sin(e), rad[2] * Math.cos(e)];
      if (s > 0) { c = [c[0] + tg[0] * len / nS, c[1] + tg[1] * len / nS, c[2] + tg[2] * len / nS]; }
      const nr = [-rad[0] * Math.sin(e), Math.cos(e), -rad[2] * Math.sin(e)];
      const wdt = Wm * Math.pow(Math.sin(Math.PI * (0.07 + 0.9 * t)), 0.55), al = 0.45 + 0.55 * t;
      const ca = Math.cos(al), sa = Math.sin(al);
      const wl = [-side[0] * ca - nr[0] * sa, -side[1] * ca - nr[1] * sa, -side[2] * ca - nr[2] * sa];
      const wr = [side[0] * ca - nr[0] * sa, side[1] * ca - nr[1] * sa, side[2] * ca - nr[2] * sa];
      const nl = [nr[0] * ca - side[0] * sa, nr[1] * ca - side[1] * sa, nr[2] * ca - side[2] * sa];
      const nrr = [nr[0] * ca + side[0] * sa, nr[1] * ca + side[1] * sa, nr[2] * ca + side[2] * sa];
      push([c[0] + wl[0] * wdt, c[1] + wl[1] * wdt, c[2] + wl[2] * wdt], nl, -1, t, 1, t * t, ph, age);
      push(c, nl, 0, t, 1, t * t, ph, age);
      push(c, nrr, 0, t, 1, t * t, ph, age);
      push([c[0] + wr[0] * wdt, c[1] + wr[1] * wdt, c[2] + wr[2] * wdt], nrr, 1, t, 1, t * t, ph, age);
    }
    for (let s = 0; s < nS; s++) { const a = base + s * 4; IX.push(a, a + 1, a + 4, a + 1, a + 5, a + 4, a + 2, a + 3, a + 6, a + 3, a + 7, a + 6); }
  }
  for (let k = 0; k < 5; k++) { // coconuts
    const az = rnd() * 6.283, cx = top[0] + Math.cos(az) * 0.28, cy = top[1] - 0.35 - rnd() * 0.2, cz = top[2] + Math.sin(az) * 0.28, r = 0.13;
    const base = P.length / 3, nu = 7, nv = 5;
    for (let j = 0; j <= nv; j++) for (let i = 0; i <= nu; i++) { const th = j / nv * Math.PI, phh = i / nu * 6.2832; const n = [Math.sin(th) * Math.cos(phh), Math.cos(th), Math.sin(th) * Math.sin(phh)]; push([cx + n[0] * r, cy + n[1] * r * 1.2, cz + n[2] * r], n, 0, 0, 2, 1, 0, 0); }
    for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) { const a = base + j * (nu + 1) + i, b = a + 1, c = a + nu + 1, d = c + 1; IX.push(a, b, c, b, d, c); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(Nn, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(UV, 2)); g.setAttribute('aInfo', new THREE.Float32BufferAttribute(IN, 4)); g.setIndex(IX);
  return g;
}
const palmMat = new THREE.ShaderMaterial({ vertexShader: VS_PALM, fragmentShader: FS_PALM, uniforms: pick(...COMMON, 'uShadowPass'), side: THREE.DoubleSide });
const shrubMat = new THREE.ShaderMaterial({ vertexShader: VS_SHRUB, fragmentShader: FS_SHRUB, uniforms: pick(...COMMON, 'uShadowPass'), side: THREE.DoubleSide });
// beach naupaka: rosettes of waxy leaves on the tips of a domed bush, around a dark core
function buildShrub() {
  const P = [], Nn = [], UV = [], IN = [], IX = [];
  const push = (p, n, u, v, a, b, c, d) => { P.push(p[0], p[1], p[2]); Nn.push(n[0], n[1], n[2]); UV.push(u, v); IN.push(a, b, c, d); return P.length / 3 - 1; };
  const nu = 10, nv = 5, rc = 0.62;
  for (let j = 0; j <= nv; j++) for (let i = 0; i <= nu; i++) { const th = j / nv * 1.75, ph = i / nu * 6.2832; const n = [Math.sin(th) * Math.cos(ph), Math.cos(th), Math.sin(th) * Math.sin(ph)]; push([n[0] * rc, n[1] * rc, n[2] * rc], n, 0, 0, 0, 0, 0, 0); }
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) { const a = j * (nu + 1) + i, b = a + 1, c = a + nu + 1, d = c + 1; IX.push(a, c, b, b, c, d); }
  const V3 = THREE.Vector3, ax = new V3(), t1 = new V3(), t2 = new V3(), dl = new V3(), side = new V3(), nr = new V3(), tip = new V3(), tmp = new V3();
  const nR = 175;
  for (let r = 0; r < nR; r++) {
    const y = -0.14 + 1.14 * rnd(), az = rnd() * 6.2832, hr = Math.sqrt(Math.max(0, 1 - y * y));
    ax.set(Math.cos(az) * hr, y, Math.sin(az) * hr).normalize();
    const lump = rnd(), inner = r % 4 === 0, rr = inner ? 0.60 + 0.12 * rnd() : 0.80 + 0.26 * lump;
    tip.copy(ax).multiplyScalar(rr);
    t1.set(-ax.z, 0, ax.x); if (t1.lengthSq() < 1e-4) t1.set(1, 0, 0); t1.normalize(); t2.crossVectors(ax, t1);
    const nL = 7 + ((rnd() * 3) | 0), a0 = rnd() * 6.2832, out = inner ? 0.12 : Math.min(1, 0.35 + 0.45 * lump + 0.3 * (y + 0.14));
    for (let k = 0; k < nL; k++) {
      const a = a0 + k / nL * 6.2832 + (rnd() - 0.5) * 0.5, open = 0.7 + 0.6 * rnd();
      dl.copy(ax).multiplyScalar(Math.cos(open)).addScaledVector(t1, Math.cos(a) * Math.sin(open)).addScaledVector(t2, Math.sin(a) * Math.sin(open)).normalize();
      side.crossVectors(ax, dl).normalize(); nr.crossVectors(side, dl).normalize(); if (nr.dot(ax) < 0) nr.negate();
      const L = 0.115 + 0.06 * rnd(), w = L * 0.52, ph = rnd(), tint = rnd();
      const b0 = tmp.copy(tip).addScaledVector(ax, -0.04);
      const base = P.length / 3;
      for (let q = 0; q < 2; q++) for (let e = 0; e < 2; e++) {
        const px = b0.x + dl.x * L * q + side.x * w * (e - 0.5) - ax.x * L * 0.14 * q, py = b0.y + dl.y * L * q + side.y * w * (e - 0.5) - ax.y * L * 0.14 * q, pz = b0.z + dl.z * L * q + side.z * w * (e - 0.5) - ax.z * L * 0.14 * q;
        push([px, py, pz], [nr.x, nr.y, nr.z], e, q, 1, out, ph, tint);
      }
      IX.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(Nn, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(UV, 2)); g.setAttribute('aInfo', new THREE.Float32BufferAttribute(IN, 4)); g.setIndex(IX);
  return g;
}
const casters = new THREE.Group(); scene.add(casters);
(function () {
  const inland = (x, z) => { const m = Math.max(Math.abs(x) - 42, 0), d = 0.0025 * m * m - z, W = 105 - 0.0105 * x * x; return Math.min(-d, W + d); };
  const lists = [[], [], [], []];
  const add = (x, z, rot, sc, v) => lists[v].push([x, z, rot, sc]);
  const sea = Math.PI / 2;
  // hero palms leaning out over the beach
  [[4, 11.5, sea + 0.25, 1.05, 0], [13, 13, sea - 0.35, 0.95, 1], [-3, 14, sea + 0.9, 1.1, 2], [24, 11.8, sea + 0.1, 1.0, 3], [31, 14.5, sea - 0.6, 1.15, 0],
   [-16, 12.5, sea - 0.2, 1.0, 1], [-27, 14, sea + 0.5, 1.2, 3], [41, 13.4, sea + 0.4, 0.9, 2], [-39, 12.8, sea + 0.05, 1.0, 0], [18, 17, sea + 1.2, 1.2, 2], [-9, 18, sea - 0.9, 1.25, 3]].forEach(p => add(...p));
  for (let n = 0; n < 90; n++) {
    const x = (rnd() - 0.5) * 190, z = 15 + rnd() * 85;
    if (inland(x, z) < 14) continue;
    add(x, z, rnd() * 6.283, 0.85 + 0.5 * rnd(), (rnd() * 4) | 0);
  }
  for (const I of ISLETS) { const cnt = Math.round(I[2] * 0.16); for (let n = 0; n < cnt; n++) { const a = rnd() * 6.283, r = Math.sqrt(rnd()) * I[2] * 0.72; add(I[0] + Math.cos(a) * r, I[1] + Math.sin(a) * r * 0.8, rnd() * 6.283, 0.9 + 0.4 * rnd(), (rnd() * 4) | 0); } }
  const M = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);
  lists.forEach(list => {
    const mesh = new THREE.InstancedMesh(buildPalm(), palmMat, list.length);
    list.forEach((p, i) => { q.setFromAxisAngle(up, p[2]); M.compose(new THREE.Vector3(p[0], terrainH(p[0], p[1]), p[1]), q, new THREE.Vector3(p[3], p[3], p[3])); mesh.setMatrixAt(i, M); });
    mesh.frustumCulled = false; casters.add(mesh);
  });
  // shrubs: clumps of bushes in a ragged front along the vegetation line, thinning out behind it
  const sl = [[], [], []];
  for (let n = 0; n < 150; n++) {
    const x = (rnd() - 0.5) * 150, z = 12.6 + Math.pow(rnd(), 2.2) * 40, dd = inland(x, z);
    if (dd < 12.4) continue;
    const cnt = 1 + ((rnd() * 3.4) | 0);
    for (let k = 0; k < cnt; k++) {
      const ox = k ? (rnd() - 0.5) * 1.9 : 0, oz = k ? (rnd() - 0.2) * 1.5 : 0, sc = 0.7 + rnd() * 0.55;
      sl[(rnd() * 3) | 0].push([x + ox, z + oz, sc * (0.95 + 0.25 * rnd()), sc * (0.7 + 0.25 * rnd()), sc * (0.95 + 0.25 * rnd()), rnd() * 6.283]);
    }
  }
  for (const I of ISLETS) for (let n = 0; n < I[2] * 0.08; n++) { const a = rnd() * 6.283, r = Math.sqrt(rnd()) * I[2] * 0.75; sl[n % 3].push([I[0] + Math.cos(a) * r, I[1] + Math.sin(a) * r * 0.8, 4 + rnd() * 4, 2 + rnd() * 1.5, 4 + rnd() * 4, 0]); }
  window.__shrubs = sl[0].length + sl[1].length + sl[2].length;
  sl.forEach(list => {
    const sm = new THREE.InstancedMesh(buildShrub(), shrubMat, list.length);
    list.forEach((p, i) => { q.setFromAxisAngle(up, p[5]); M.compose(new THREE.Vector3(p[0], terrainH(p[0], p[1]) + 0.02, p[1]), q, new THREE.Vector3(p[2], p[3], p[4])); sm.setMatrixAt(i, M); });
    sm.frustumCulled = false; casters.add(sm);
  });
})();

// ---- water scene
const waterScene = new THREE.Scene();
const copyMesh = new THREE.Mesh(quadGeo, new THREE.ShaderMaterial({ vertexShader: VS_FULL, fragmentShader: FS_COPY_DEPTH, uniforms: pick('tScene', 'tDepth'), depthTest: true, depthFunc: THREE.AlwaysDepth, depthWrite: true }));
copyMesh.frustumCulled = false; copyMesh.renderOrder = -10; waterScene.add(copyMesh);
const water = new THREE.Mesh(gridGeo, new THREE.ShaderMaterial({ vertexShader: VS_WATER, fragmentShader: FS_WATER,
  uniforms: pick(...COMMON, ...SIMU, 'tRipple', 'uRipQS', 'tShadow', 'uShadowMat', 'uAbs', 'uScat', 'uTurb', 'tScene', 'tDepth', 'uRes', 'uNearFar', 'uViewProj') }));
water.frustumCulled = false; waterScene.add(water);

// ---- shadow camera (sun's view of the grove)
const shadowCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 2000);
const shadowScene = new THREE.Scene();
function updateShadowCam(sun) {
  const c = new THREE.Vector3(0, 6, 34);
  shadowCam.position.copy(c).addScaledVector(sun, 600); shadowCam.up.set(0, 1, 0); shadowCam.lookAt(c); shadowCam.updateMatrixWorld();
  const inv = shadowCam.matrixWorldInverse.copy(shadowCam.matrixWorld).invert();
  let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9; const v = new THREE.Vector3();
  for (const x of [-75, 75]) for (const y of [0, 17]) for (const z of [2, 70]) { v.set(x, y, z).applyMatrix4(inv); x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x); y0 = Math.min(y0, v.y); y1 = Math.max(y1, v.y); }
  shadowCam.left = x0; shadowCam.right = x1; shadowCam.bottom = y0; shadowCam.top = y1; shadowCam.near = 1; shadowCam.far = 2000; shadowCam.updateProjectionMatrix();
  U.uShadowMat.value.multiplyMatrices(shadowCam.projectionMatrix, inv);
}

// ---- sun & sky state
const I0 = 22; let skyDirty = true;
function sunTransmittance(sun) {
  const RE = 6360e3, RA = 6440e3, o = [0, RE + 3, 0];
  const b = o[1] * sun.y, c = o[1] * o[1] - RA * RA, t1 = -b + Math.sqrt(b * b - c);
  let oR = 0, oM = 0, oO = 0; const n = 48, ds = t1 / n;
  for (let i = 0; i < n; i++) { const t = (i + 0.5) * ds, px = sun.x * t, py = o[1] + sun.y * t, pz = sun.z * t, h = Math.max(Math.hypot(px, py, pz) - RE, 0); oR += Math.exp(-h / 8000) * ds; oM += Math.exp(-h / 1200) * ds; oO += Math.max(0, 1 - Math.abs(h - 25000) / 15000) * ds; }
  return [Math.exp(-(5.8e-6 * oR + 7.7e-6 * oM + 0.65e-6 * oO)), Math.exp(-(13.5e-6 * oR + 7.7e-6 * oM + 1.881e-6 * oO)), Math.exp(-(33.1e-6 * oR + 7.7e-6 * oM + 0.085e-6 * oO))];
}
function updateSun() {
  const th = (params.time - 6) / 12 * Math.PI, tau = 0.40;
  const s = U.uSunDir.value.set(Math.cos(th), Math.sin(th) * Math.cos(tau), Math.sin(th) * Math.sin(tau)).normalize();
  const sr = new THREE.Vector3(s.x, Math.max(s.y, 0.012), s.z).normalize();
  const T = sunTransmittance(sr), vis = Math.min(1, Math.max(0, (s.y + 0.03) / 0.06));
  U.uSunE.value.set(I0 * T[0] * vis, I0 * T[1] * vis, I0 * T[2] * vis);
  // sky irradiance: fitted against the baked atmosphere (blue zenith, warm low sun)
  const e = Math.max(s.y, 0), k = I0 * (0.035 + 0.11 * Math.pow(e, 0.6));
  U.uSkyE.value.set(k * (0.42 + 0.25 * (1 - e)), k * (0.66 + 0.05 * (1 - e)), k * 1.0);
  updateShadowCam(s);
  const lum = 0.8 / Math.PI * ((U.uSunE.value.x * 0.25 + U.uSunE.value.y * 0.65 + U.uSunE.value.z * 0.1) * Math.max(s.y, 0) + U.uSkyE.value.y);
  compPass.mat.uniforms.uExposure.value = 0.47 / Math.max(lum, 0.85);
  brightPass.mat.uniforms.uThresh.value = 1.6 / compPass.mat.uniforms.uExposure.value;
  skyDirty = true;
}

// ---- resize
let W = 1, Hh = 1;
function resize() {
  const cw = canvas.clientWidth || window.innerWidth, ch = canvas.clientHeight || window.innerHeight;
  let pr = Math.min(window.devicePixelRatio || 1, 2);
  const maxPix = 2.2e6; if (cw * ch * pr * pr > maxPix) pr = Math.sqrt(maxPix / (cw * ch));
  const w = Math.max(2, Math.round(cw * pr)), h = Math.max(2, Math.round(ch * pr));
  if (w === W && h === Hh) return;
  W = w; Hh = h;
  renderer.setPixelRatio(1); renderer.setSize(w, h, false);
  for (const r of [rtScene, rtWater, rtBloom, rtLDR]) if (r) r.dispose();
  rtScene = rt(w, h, { depthBuffer: true }); rtScene.depthTexture = new THREE.DepthTexture(w, h, THREE.FloatType);
  rtScene.depthTexture.minFilter = rtScene.depthTexture.magFilter = THREE.NearestFilter;
  rtWater = rt(w, h, { depthBuffer: true });
  rtBloom = rt(w >> 1, h >> 1, { generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
  rtLDR = rt(w, h, { type: THREE.UnsignedByteType });
  U.tScene.value = rtScene.texture; U.tDepth.value = rtScene.depthTexture; U.uRes.value.set(w, h);
  camera.aspect = w / h; camera.fov = w > h ? 56 : 72; camera.updateProjectionMatrix();
  fxaaPass.mat.uniforms.uInvRes.value.set(1 / w, 1 / h);
}

// ---- simulation driver (worker, with a main-thread fallback)
let worker = null, localSim = null, pendingTick = false, bufA = new ArrayBuffer(NX * NY * 16), bufB = new ArrayBuffer(NX * NY * 16), bufC = new ArrayBuffer(NX * NY * 16), simAcc = 0;
function applyFrame(A, B, C, time, energy) {
  simTexA.image.data.set(A); simTexB.image.data.set(B); simTexC.image.data.set(C); simTexA.needsUpdate = simTexB.needsUpdate = simTexC.needsUpdate = true;
  state.simTime = time; state.energy = energy;
}
function startSim(done) {
  const PRE = window.__beachPre || 660;
  try {
    const src = `const SIMC=${JSON.stringify(SIMC)};const LY=${LY};const ISLETS=${JSON.stringify(ISLETS)};const WAVES=${JSON.stringify(WAVES)};\n${sstep}\n${seaDepth}\n${landElev}\n${terrainH}\n${waveNumber}\n${createSim}\n` +
      `let sim=null;onmessage=function(e){const m=e.data;
        if(m.type==='init'){sim=createSim(m.NX,m.NY,m.dx,m.dy,m.Z0);for(let k=0;k<m.pre;k++){sim.step(1/120);sim.step(1/120);if(k%3===2)sim.post(1/20);if(k%60===0)postMessage({type:'progress',p:k/m.pre});}sim.post(1/60);postMessage({type:'ready'});}
        else if(m.type==='tick'){if(sim.bad){sim=createSim(sim.NX,sim.NY,sim.dx,sim.dy,sim.Z0);sim.tide=m.tide;sim.time=4;}sim.tideTarget=m.tide;sim.waveTarget=m.waves;for(let k=0;k<m.n*2;k++)sim.step(1/120);sim.post(m.n/60);
          const A=new Float32Array(m.A),B=new Float32Array(m.B),C=new Float32Array(m.C);A.set(sim.texA);B.set(sim.texB);C.set(sim.texC);postMessage({type:'frame',A:A.buffer,B:B.buffer,C:C.buffer,time:sim.time,energy:sim.energy,tide:sim.tide,waves:sim.waveScale},[A.buffer,B.buffer,C.buffer]);}};`;
    worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    worker.onmessage = e => {
      const m = e.data;
      if (m.type === 'progress') $('bar').style.transform = `scaleX(${m.p})`;
      else if (m.type === 'ready') done();
      else if (m.type === 'frame') { applyFrame(new Float32Array(m.A), new Float32Array(m.B), new Float32Array(m.C), m.time, m.energy); state.tide = m.tide; state.waves = m.waves; bufA = m.A; bufB = m.B; bufC = m.C; pendingTick = false; }
    };
    worker.onerror = () => { worker = null; fallback(); };
    worker.postMessage({ type: 'init', NX, NY, dx: DX, dy: DY, Z0, pre: PRE });
  } catch (err) { worker = null; fallback(); }
  function fallback() {
    if (localSim) return;
    localSim = createSim(NX, NY, DX, DY, Z0); let k = 0;
    (function chunk() { const t0 = performance.now(); while (k < PRE && performance.now() - t0 < 40) { localSim.step(1 / 120); localSim.step(1 / 120); if (k % 3 === 2) localSim.post(1 / 20); k++; }
      $('bar').style.transform = `scaleX(${k / PRE})`; if (k < PRE) setTimeout(chunk, 0); else { localSim.post(1 / 60); done(); } })();
  }
}
function tickSim(dt) {
  // fixed 1/60 s frames of two 1/120 s solver steps (one step per frame would break the CFL limit at high tide), decoupled from the display's refresh rate
  simAcc = Math.min(simAcc + dt, 3 / 60);
  if (simAcc < 1 / 60) return;
  if (worker) {
    if (pendingTick) return; pendingTick = true;
    const n = Math.min(2, Math.floor(simAcc * 60 + 1e-6)); simAcc -= n / 60;
    worker.postMessage({ type: 'tick', n, tide: params.tide, waves: params.waves, A: bufA, B: bufB, C: bufC }, [bufA, bufB, bufC]);
  } else if (localSim) {
    simAcc -= 1 / 60;
    if (localSim.bad) { localSim = createSim(NX, NY, DX, DY, Z0); localSim.tide = params.tide; localSim.time = 4; }
    localSim.tideTarget = params.tide; localSim.waveTarget = params.waves; localSim.step(1 / 120); localSim.step(1 / 120); localSim.post(1 / 60); state.tide = localSim.tide; state.waves = localSim.waveScale;
    applyFrame(localSim.texA, localSim.texB, localSim.texC, localSim.time, localSim.energy);
  }
}

// ---- controls
const keys = {};
addEventListener('keydown', e => { if (e.target.tagName === 'INPUT') return; keys[e.code] = true; });
addEventListener('keyup', e => { keys[e.code] = false; });
const ptrs = new Map(); let pinch = 0;
canvas.addEventListener('pointerdown', e => { canvas.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, [e.clientX, e.clientY]); pinch = 0; });
canvas.addEventListener('pointermove', e => {
  const p = ptrs.get(e.pointerId); if (!p) return;
  const dx = e.clientX - p[0], dy = e.clientY - p[1]; p[0] = e.clientX; p[1] = e.clientY;
  if (ptrs.size === 1) { const k = 0.0032 * (camera.fov / 56); view.yaw -= dx * k; view.pitch = Math.max(-1.3, Math.min(1.2, view.pitch - dy * k)); }
  else if (ptrs.size === 2) { const a = [...ptrs.values()], d = Math.hypot(a[0][0] - a[1][0], a[0][1] - a[1][1]); if (pinch) walk((d - pinch) * 0.03, 0); pinch = d; }
});
const up = e => { ptrs.delete(e.pointerId); pinch = 0; };
canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
canvas.addEventListener('wheel', e => { e.preventDefault(); walk(-e.deltaY * 0.004, 0); }, { passive: false });
function walk(f, s) {
  const cy = Math.cos(view.yaw), sy = Math.sin(view.yaw);
  view.x += -sy * f + cy * s; view.z += -cy * f - sy * s;
  view.x = Math.max(-30, Math.min(30, view.x)); view.z = Math.max(-12.5, Math.min(26, view.z));
}
function updateCamera(dt) {
  const sp = (keys.ShiftLeft || keys.ShiftRight ? 9 : 3) * dt;
  let f = 0, s = 0;
  if (keys.KeyW || keys.ArrowUp) f += sp; if (keys.KeyS || keys.ArrowDown) f -= sp;
  if (keys.KeyD || keys.ArrowRight) s += sp; if (keys.KeyA || keys.ArrowLeft) s -= sp;
  if (f || s) walk(f, s);
  if (keys.KeyE || keys.Space) view.y += sp; if (keys.KeyQ || keys.KeyC) view.y -= sp;
  const ground = Math.max(terrainH(view.x, view.z), state.tide + 0.15);
  view.y = Math.max(ground + 0.3, Math.min(40, view.y));
  camera.position.set(view.x, view.y, view.z);
  camera.rotation.set(view.pitch, view.yaw, 0, 'YXZ');
  camera.updateMatrixWorld(); camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  U.uCam.value.copy(camera.position);
  U.uViewProj.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  U.uInvViewProj.value.copy(U.uViewProj.value).invert();
}

// ---- UI
function fmtTime(t) { const h = Math.floor(t), m = Math.round((t - h) * 60); return `${String(h + (m === 60 ? 1 : 0)).padStart(2, '0')}:${String(m === 60 ? 0 : m).padStart(2, '0')}`; }
function readout() {
  const hs = 4 * Math.sqrt(WAVES.reduce((s, w) => s + w[1] * w[1], 0) / 2) * params.waves;
  $('o-time').textContent = fmtTime(params.time);
  $('o-waves').textContent = (hs * 100).toFixed(0) + ' cm';
  $('o-tide').textContent = (params.tide >= 0 ? '+' : '−') + Math.abs(params.tide * 100).toFixed(0) + ' cm';
  $('o-wind').textContent = (params.wind * 7).toFixed(0) + ' kn';
}
[['time', v => { params.time = v; updateSun(); }], ['waves', v => { params.waves = v; }], ['tide', v => { params.tide = v; }], ['wind', v => { params.wind = v; }]].forEach(([id, fn]) => {
  const el = $('s-' + id); el.addEventListener('input', () => { fn(parseFloat(el.value)); readout(); }); fn(parseFloat(el.value));
});
readout();
$('toggle').addEventListener('click', () => { const p = $('panel'); const c = p.classList.toggle('closed'); $('toggle').setAttribute('aria-expanded', String(!c)); });

// sound: filtered noise whose loudness follows the energy of the breaking waves in the solver
let audio = null;
$('sound').addEventListener('click', () => {
  if (!audio) {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const len = ctx.sampleRate * 3, buf = ctx.createBuffer(1, len, ctx.sampleRate), d = buf.getChannelData(0);
      let b0 = 0; for (let i = 0; i < len; i++) { const w = Math.random() * 2 - 1; b0 = 0.985 * b0 + 0.015 * w; d[i] = b0 * 5 + w * 0.12; }
      const src = ctx.createBufferSource(); src.buffer = buf; src.loop = true;
      const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 700;
      const hp = ctx.createBiquadFilter(); hp.type = 'bandpass'; hp.frequency.value = 2600; hp.Q.value = 0.4;
      const g1 = ctx.createGain(), g2 = ctx.createGain(), master = ctx.createGain();
      src.connect(lp); lp.connect(g1); src.connect(hp); hp.connect(g2); g1.connect(master); g2.connect(master); master.connect(ctx.destination);
      g1.gain.value = 0.1; g2.gain.value = 0.0; master.gain.value = 0.8; src.start();
      audio = { ctx, g1, g2, on: true };
    } catch (err) { $('sound').textContent = 'Sound unavailable'; return; }
  } else { audio.on = !audio.on; if (audio.on) audio.ctx.resume(); else audio.ctx.suspend(); }
  $('sound').textContent = audio.on ? 'Sound on' : 'Sound off'; $('sound').setAttribute('aria-pressed', String(audio.on));
});

// ---- frame
let last = performance.now(), tAcc = 0, eSm = 0, frames = 0;
function renderFrame(now) {
  const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000)); last = now; tAcc += dt;
  resize();
  if (state.ready) tickSim(dt);
  updateCamera(dt);
  U.uTime.value = tAcc; U.uSimTime.value = state.simTime; U.uTide.value = state.tide; U.uWind.value = params.wind;
  for (let i = 0; i < comps.length; i++) U.uWaveA.value[i] = comps[i].a * state.waves;
  U.uCloudOff.value.set(3.7 + tAcc * 0.004, 1.2 + tAcc * 0.0025);

  if (skyDirty) { atmPass.mat.uniforms.uWithClouds.value = 0; atmPass.mat.uniforms.tAtm.value = null; renderer.setRenderTarget(rtAtm); renderer.render(atmPass.scene, orthoCam); skyDirty = false; frames = 0; }
  // clouds are marched into a panorama, one strip per frame (all of it when the sun moves)
  // each pass is jittered along the ray and blended into the history, so the marching steps average out
  cloudPass.mat.uniforms.tAtm.value = rtAtm.texture; cloudPass.mat.uniforms.uJit.value = (frames * 0.618034) % 1;
  if (frames === 0) { rtSky.scissorTest = false; cloudPass.mat.blendAlpha = 1; }
  else { const sw = SKY_W / SKY_STRIPS; rtSky.scissorTest = true; rtSky.scissor.set((frames % SKY_STRIPS) * sw, 0, sw, SKY_H); cloudPass.mat.blendAlpha = 0.2; }
  renderer.setRenderTarget(rtSky); renderer.render(cloudPass.scene, orthoCam);
  frames++;

  // palm shadows as seen from the sun
  U.uShadowPass.value = 1; scene.remove(casters); shadowScene.add(casters);
  renderer.setRenderTarget(rtShadow); renderer.setClearColor(0xffffff, 1); renderer.clear(); renderer.render(shadowScene, shadowCam);
  shadowScene.remove(casters); scene.add(casters); U.uShadowPass.value = 0;

  renderer.setRenderTarget(rtScene); renderer.setClearColor(0x000000, 1); renderer.clear(); renderer.render(scene, camera);
  renderer.setRenderTarget(rtWater); renderer.clear(); renderer.render(waterScene, camera);
  brightPass.mat.uniforms.tColor.value = rtWater.texture; renderer.setRenderTarget(rtBloom); renderer.render(brightPass.scene, orthoCam);
  compPass.mat.uniforms.tColor.value = rtWater.texture; compPass.mat.uniforms.tBloom.value = rtBloom.texture;
  renderer.setRenderTarget(rtLDR); renderer.render(compPass.scene, orthoCam);
  fxaaPass.mat.uniforms.tColor.value = rtLDR.texture; renderer.setRenderTarget(null); renderer.render(fxaaPass.scene, orthoCam);

  if (audio && audio.on) { eSm += (Math.min(1, state.energy / 3.5) - eSm) * Math.min(1, dt * 5); const t = audio.ctx.currentTime; audio.g2.gain.setTargetAtTime(0.02 + 0.5 * eSm, t, 0.08); audio.g1.gain.setTargetAtTime(0.10 + 0.35 * eSm, t, 0.15); }
}
function loop(now) { renderFrame(now); requestAnimationFrame(loop); }
window.__beach = { params, view, state, renderFrame, updateSun, U, simTexA, simTexC };
resize(); updateSun();
startSim(() => { state.ready = true; $('loading').classList.add('done'); });
requestAnimationFrame(loop);
})();
