// ---------------------------------------------------------------------------
// Shared constants: a 19 m x 41 m strip of shoreline at 8 cm x 16 cm
// ---------------------------------------------------------------------------
const SIMC = { NX: 240, NY: 256, DX: 0.08, DY: 0.16, Z0: -14.4 };
const LY = SIMC.NY * SIMC.DY;
const ISLETS = [[-430, -800, 150], [360, -840, 110], [1150, -520, 190], [-1250, -380, 160], [80, -900, 70]];

// ---------------------------------------------------------------------------
// Bathymetry (JS mirror of the GLSL terrain function)
// ---------------------------------------------------------------------------
function sstep(a, b, x) { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); }
function seaDepth(s) {
  let dep = 0.9 * (1 - Math.exp(-s / 6.75)) + 0.012 * Math.min(s, 140);
  dep += 9 * sstep(120, 420, s);
  dep = dep + (0.35 - dep) * sstep(600, 800, s);
  dep += 70 * sstep(900, 1060, s);
  return dep;
}
function landElev(t) { return 1.2 * (1 - Math.exp(-t / 9)) + 0.012 * Math.min(t, 60); }
function terrainH(x, z) {
  const m = Math.max(Math.abs(x) - 42, 0);
  const d = 0.0025 * m * m - z;
  const W = 105 - 0.0105 * x * x;
  const dd = Math.min(-d, W + d);
  let e = dd >= 0 ? landElev(dd) : -seaDepth(-dd);
  const k = 6.283185307 / LY;
  e += 0.03 * Math.exp(-(d * d) / 12.25) * Math.cos(3 * k * x)
     + 0.04 * Math.exp(-(d * d) / 100) * Math.sin(k * x + 1.3)
     + 0.06 * Math.exp(-((d - 9) * (d - 9)) / 16) * Math.sin(2 * k * x + 0.5);
  for (const I of ISLETS) {
    const q = Math.hypot(x - I[0], z - I[1]) / I[2];
    e = Math.max(e, 1.5 * (1 - q * q));
  }
  return e;
}

// ---------------------------------------------------------------------------
// Weakly dispersive Boussinesq-type solver (Peregrine-style u_xxt term solved
// implicitly, switched off where waves break so bores dissipate as shocks),
// on a staggered grid with wetting and drying after Stelling & Duinmeijer.
// Suspended sand is entrained, carried and dropped, and reshapes the bed.
// i = cross-shore (towards land), j = alongshore (periodic)
// ---------------------------------------------------------------------------
const WAVES = [ // period s, amplitude m, alongshore mode, phase
  [4.6, 0.030, 0, 0.0], [3.9, 0.024, 1, 1.7], [5.4, 0.020, -1, 4.1],
  [3.3, 0.016, 2, 2.9], [6.3, 0.014, -2, 5.3], [2.7, 0.010, 3, 0.6],
];
function waveNumber(om, h) { return Math.sqrt(om * om / (9.81 * h - om * om * h * h / 3)); }
function createSim(NX, NY, dx, dy, Z0) {
  const G = 9.81, N = NX * NY, NU = NX + 1;
  const b = new Float32Array(N), b0 = new Float32Array(N), h = new Float32Array(N), hn = new Float32Array(N);
  let U_ = new Float32Array(NU * NY), UN_ = new Float32Array(NU * NY);
  let V_ = new Float32Array(N), VN_ = new Float32Array(N);
  const qx = new Float32Array(NU * NY), qy = new Float32Array(N);
  const rU = new Float32Array(NU * NY), aU = new Float32Array(NU * NY), fU = new Float32Array(NU * NY);
  const rV = new Float32Array(N), aV = new Float32Array(N), fV = new Float32Array(N);
  const M = Math.max(NU, NY) + 2, cp = new Float64Array(M), dp = new Float64Array(M), zp = new Float64Array(M);
  let F_ = new Float32Array(N), F2_ = new Float32Array(N);
  let S_ = new Float32Array(N), S2_ = new Float32Array(N);
  const wet = new Float32Array(N), brk = new Float32Array(N), bk = new Float32Array(N), dm = new Float32Array(N);
  const zr = new Float32Array(N);
  const texA = new Float32Array(N * 4), texB = new Float32Array(N * 4), texC = new Float32Array(N * 4);
  const EPS = 2e-4, CF = 0.012, UMAX = 4.5, KF = 0.03, KH = 0.02;
  const KE = 5e-4, WS = 0.035, UCR2 = 0.12, MORF = 8, DMAX = 0.10, CMAX = 0.06, RELAX = 1 / 150;
  const Ly = NY * dy;
  const sim = { NX, NY, dx, dy, Z0, b, b0, h, texA, texB, texC, time: 0, tide: 0, waveScale: 1, tideTarget: 0, waveTarget: 1, energy: 0, dispersion: 1 };
  for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) {
    const c = j * NX + i;
    b0[c] = b[c] = terrainH((j + 0.5) * dy, Z0 + (i + 0.5) * dx);
    h[c] = Math.max(0, -b[c]);
    wet[c] = b[c] < 0.16 ? 1 : (b[c] < 0.3 ? 0.7 * (0.3 - b[c]) / 0.14 : 0);
  }
  const h0 = -b[0];
  const comps = WAVES.map(w => {
    const om = 2 * Math.PI / w[0], k = waveNumber(om, h0), kx = 2 * Math.PI * w[2] / Ly;
    return { a: w[1], om, kx, ph: w[3], cr: (om / k) / Math.sqrt(G * h0) };
  });
  sim.h0 = h0;

  sim.step = function (dt) {
    // tide and swell settings are approached gradually: a real tide does not step, and a step would launch a bore
    { const dT = sim.tideTarget - sim.tide, mT = 0.012 * dt; sim.tide += dT > mT ? mT : (dT < -mT ? -mT : dT);
      const dW = sim.waveTarget - sim.waveScale, mW = 0.4 * dt; sim.waveScale += dW > mW ? mW : (dW < -mW ? -mW : dW); }
    const t = sim.time, tide = sim.tide, ws = sim.waveScale * Math.min(1, t / 4), disp = sim.dispersion;
    const idx = 1 / dx, idy = 1 / dy, idt = 1 / dt;
    const u = U_, v = V_, un = UN_, vn = VN_;
    const ax0 = disp / (3 * dx * dx), ay0 = disp / (3 * dy * dy);
    // dispersion mask per cell: off in the swash, where the wave is large against the depth, and on
    // steep fronts; once a wave breaks the mask stays off for about a second and spreads to its neighbours
    const E0 = sim.e0 || 0.3, E1 = sim.e1 || 0.6, bdec = dt / 1.2;
    for (let j = 0; j < NY; j++) {
      const row = j * NX, rm = (j === 0 ? NY - 1 : j - 1) * NX, rp = (j === NY - 1 ? 0 : j + 1) * NX;
      for (let i = 0; i < NX; i++) {
        const c = row + i, hv = h[c];
        let m = 1;
        if (hv > 0.05) {
          const zc = b[c] + hv, el = zc - tide, still = hv - el;
          let e = el / (still > 0.03 ? still : 0.03); if (e < 0) e = -e;
          const iw = i > 0 ? c - 1 : c, ie = i < NX - 1 ? c + 1 : c;
          const sx = Math.abs(b[ie] + h[ie] - b[iw] - h[iw]) * 0.5 * idx, sy = Math.abs(b[rp + i] + h[rp + i] - b[rm + i] - h[rm + i]) * 0.5 * idy;
          const sl = sx > sy ? sx : sy;
          const a = e < E0 ? 0 : (e > E1 ? 1 : (e - E0) / (E1 - E0)), q = sl < 0.15 ? 0 : (sl > 0.3 ? 1 : (sl - 0.15) / 0.15);
          m = a > q ? a : q;
          if (hv < 0.15) { const sh = (0.15 - hv) * 10; if (sh > m) m = sh; }
        }
        const old = bk[c] - bdec;
        bk[c] = m > old ? m : old;
      }
    }
    for (let j = 0; j < NY; j++) {
      const row = j * NX, rm = (j === 0 ? NY - 1 : j - 1) * NX, rp = (j === NY - 1 ? 0 : j + 1) * NX;
      for (let i = 0; i < NX; i++) {
        const c = row + i; let m = bk[c], q;
        if (i > 0 && (q = bk[c - 1]) > m) m = q; if (i < NX - 1 && (q = bk[c + 1]) > m) m = q;
        if (i > 1 && (q = bk[c - 2]) > m) m = q; if (i < NX - 2 && (q = bk[c + 2]) > m) m = q;
        if ((q = bk[rm + i]) > m) m = q; if ((q = bk[rp + i]) > m) m = q;
        dm[c] = m >= 1 ? 0 : 1 - m;
      }
    }
    // ---- explicit accelerations on x faces, then the implicit dispersive solve along each row
    for (let j = 0; j < NY; j++) {
      const row = j * NX, rowU = j * NU;
      const jm = (j === 0 ? NY - 1 : j - 1), jp = (j === NY - 1 ? 0 : j + 1);
      const rowUm = jm * NU, rowUp = jp * NU, rowp = jp * NX;
      { // offshore weakly-reflective wavemaker
        const x = (j + 0.5) * dy; let zin = 0, uin = 0;
        for (let m = 0; m < comps.length; m++) { const c = comps[m], w = c.a * Math.cos(c.kx * x - c.om * t + c.ph); zin += w; uin += w * c.cr; }
        zin *= ws; uin *= ws;
        const hc = Math.max(h[row], 0.05);
        const ub = Math.sqrt(G / hc) * (uin + zin - (b[row] + h[row] - tide));
        rU[rowU] = (ub - u[rowU]) * idt; aU[rowU] = 0; fU[rowU] = 0;
        qx[rowU] = Math.max(tide + zin - b[row], 0.05);       // upstream depth, used below
        rU[rowU + NX] = -u[rowU + NX] * idt; aU[rowU + NX] = 0; fU[rowU + NX] = 0;
      }
      for (let i = 1; i < NX; i++) {
        const r = row + i, l = r - 1, f = rowU + i;
        const bl = b[l], br = b[r], zl = bl + h[l], zrr = br + h[r];
        const bm = bl > br ? bl : br;
        const uo = u[f];
        if ((zl > zrr ? zl : zrr) - bm <= EPS) { rU[f] = -uo * idt; aU[f] = 0; fU[f] = 0; continue; }
        const vb = 0.25 * (v[l] + v[r] + v[rowp + i - 1] + v[rowp + i]);
        const dudx = uo > 0 ? (uo - u[f - 1]) * idx : (u[f + 1] - uo) * idx;
        const dudy = vb > 0 ? (uo - u[rowUm + i]) * idy : (u[rowUp + i] - uo) * idy;
        rU[f] = -(uo * dudx + vb * dudy + G * (zrr - zl) * idx);
        const hs = 0.5 * (h[l] + h[r]);
        fU[f] = dt * CF * Math.sqrt(uo * uo + vb * vb) / (hs < 1e-3 ? 1e-3 : hs);
        // dispersion acts on non-breaking waves only
        { const sw = dm[l] < dm[r] ? dm[l] : dm[r]; aU[f] = ax0 * hs * hs * sw; }
      }
      // Thomas algorithm: -a x[i-1] + (1+2a) x[i] - a x[i+1] = r, ends fixed
      let xprev = rU[rowU]; cp[0] = 0; dp[0] = xprev;
      for (let i = 1; i < NX; i++) {
        const a = aU[rowU + i], den = 1 + 2 * a + a * cp[i - 1];
        cp[i] = -a / den; dp[i] = (rU[rowU + i] + a * dp[i - 1]) / den;
      }
      let xn = rU[rowU + NX];
      for (let i = NX - 1; i >= 1; i--) { xn = dp[i] - cp[i] * xn; rU[rowU + i] = xn; }
      // final velocity, friction, upwind flux
      {
        const ub = u[rowU] + dt * rU[rowU];
        un[rowU] = ub; qx[rowU] = ub * (ub > 0 ? qx[rowU] : h[row]);
        un[rowU + NX] = 0; qx[rowU + NX] = 0;
      }
      for (let i = 1; i < NX; i++) {
        const r = row + i, l = r - 1, f = rowU + i;
        const bl = b[l], br = b[r], zl = bl + h[l], zrr = br + h[r];
        const bm = bl > br ? bl : br;
        if ((zl > zrr ? zl : zrr) - bm <= EPS) { un[f] = 0; qx[f] = 0; continue; }
        let us = u[f] + dt * rU[f];
        // where dispersion is on it filters out the upwind damping too, so grid-scale ripples
        // are removed by a fourth-order filter that leaves the resolved waves alone
        if (aU[f] > 0 && i > 1 && i < NX - 1) us -= KF * (u[f - 2] - 4 * u[f - 1] + 6 * u[f] - 4 * u[f + 1] + u[f + 2]);
        us /= 1 + fU[f];
        if (us > UMAX) us = UMAX; else if (us < -UMAX) us = -UMAX; else if (us < 1e-5 && us > -1e-5) us = 0;
        const hf = us > 0 ? zl - bm : zrr - bm;
        if (hf <= 0) { un[f] = 0; qx[f] = 0; } else { un[f] = us; qx[f] = us * hf; }
        // same filter on the surface, written as a flux so volume is conserved
        if (aU[f] > 0 && i > 1 && i < NX - 1) qx[f] += KH * dx * idt * (-(b[l - 1] + h[l - 1]) + 3 * zl - 3 * zrr + (b[r + 1] + h[r + 1]));
      }
    }
    // ---- y faces (face j lies between row j-1 and j)
    for (let j = 0; j < NY; j++) {
      const row = j * NX, jm = (j === 0 ? NY - 1 : j - 1), jp = (j === NY - 1 ? 0 : j + 1);
      const rowm = jm * NX, rowp = jp * NX, rowU = j * NU, rowUm = jm * NU;
      for (let i = 0; i < NX; i++) {
        const r = row + i, l = rowm + i;
        const bl = b[l], br = b[r], zl = bl + h[l], zrr = br + h[r];
        const bm = bl > br ? bl : br;
        const vo = v[r];
        if ((zl > zrr ? zl : zrr) - bm <= EPS) { rV[r] = -vo * idt; aV[r] = 0; fV[r] = 0; continue; }
        const ub = 0.25 * (u[rowU + i] + u[rowU + i + 1] + u[rowUm + i] + u[rowUm + i + 1]);
        const dvdy = vo > 0 ? (vo - v[l]) * idy : (v[rowp + i] - vo) * idy;
        const dvdx = ub > 0 ? (i > 0 ? (vo - v[r - 1]) * idx : 0) : (i < NX - 1 ? (v[r + 1] - vo) * idx : 0);
        rV[r] = -(vo * dvdy + ub * dvdx + G * (zrr - zl) * idy);
        const hs = 0.5 * (h[l] + h[r]);
        fV[r] = dt * CF * Math.sqrt(vo * vo + ub * ub) / (hs < 1e-3 ? 1e-3 : hs);
        { const sw = dm[l] < dm[r] ? dm[l] : dm[r]; aV[r] = ay0 * hs * hs * sw; }
      }
    }
    // cyclic tridiagonal solve down each column (Sherman-Morrison)
    for (let i = 0; i < NX; i++) {
      let any = false;
      for (let j = 0; j < NY; j++) if (aV[j * NX + i] > 0) { any = true; break; }
      if (any) {
        const n = NY, a0 = aV[i], an = aV[(n - 1) * NX + i];
        const gam = -(1 + 2 * a0);
        // modified diagonal: first and last rows
        let bb = 1 + 2 * a0 - gam;
        cp[0] = -a0 / bb; dp[0] = rV[i] / bb; zp[0] = gam / bb;
        for (let j = 1; j < n; j++) {
          const a = aV[j * NX + i];
          let diag = 1 + 2 * a; if (j === n - 1) diag -= an * a0 / gam;
          const den = diag + a * cp[j - 1];
          cp[j] = -a / den;
          dp[j] = (rV[j * NX + i] + a * dp[j - 1]) / den;
          zp[j] = ((j === n - 1 ? -an : 0) + a * zp[j - 1]) / den;
        }
        for (let j = n - 2; j >= 0; j--) { dp[j] -= cp[j] * dp[j + 1]; zp[j] -= cp[j] * zp[j + 1]; }
        const fact = (dp[0] - a0 * dp[n - 1] / gam) / (1 + zp[0] - a0 * zp[n - 1] / gam);
        for (let j = 0; j < n; j++) rV[j * NX + i] = dp[j] - fact * zp[j];
      }
    }
    for (let j = 0; j < NY; j++) {
      const row = j * NX, rowm = (j === 0 ? NY - 1 : j - 1) * NX;
      const rowm2 = ((j + NY - 2) % NY) * NX, rowp = ((j + 1) % NY) * NX, rowp2 = ((j + 2) % NY) * NX;
      for (let i = 0; i < NX; i++) {
        const r = row + i, l = rowm + i;
        const bl = b[l], br = b[r], zl = bl + h[l], zrr = br + h[r];
        const bm = bl > br ? bl : br;
        if ((zl > zrr ? zl : zrr) - bm <= EPS) { vn[r] = 0; qy[r] = 0; continue; }
        let vs = v[r] + dt * rV[r];
        if (aV[r] > 0) vs -= KF * (v[rowm2 + i] - 4 * v[l] + 6 * v[r] - 4 * v[rowp + i] + v[rowp2 + i]);
        vs /= 1 + fV[r];
        if (vs > UMAX) vs = UMAX; else if (vs < -UMAX) vs = -UMAX; else if (vs < 1e-5 && vs > -1e-5) vs = 0;
        const hf = vs > 0 ? zl - bm : zrr - bm;
        if (hf <= 0) { vn[r] = 0; qy[r] = 0; } else { vn[r] = vs; qy[r] = vs * hf; }
        if (aV[r] > 0) qy[r] += KH * dy * idt * (-(b[rowm2 + i] + h[rowm2 + i]) + 3 * zl - 3 * zrr + (b[rowp + i] + h[rowp + i]));
      }
    }
    // ---- continuity, breaking detection
    let energy = 0;
    for (let j = 0; j < NY; j++) {
      const row = j * NX, rowU = j * NU, rowp = (j === NY - 1 ? 0 : j + 1) * NX;
      for (let i = 0; i < NX; i++) {
        const c = row + i, f = rowU + i;
        const dh = -dt * ((qx[f + 1] - qx[f]) * idx + (qy[rowp + i] - qy[c]) * idy);
        let hv = h[c] + dh;
        if (b[c] > tide - 0.03 && hv < 0.004) hv -= dt * 0.0012;   // infiltration into the sand
        if (hv < 1e-6) hv = 0;
        const rate = dh * idt;
        if (rate > 0.02 && hv > 0.004) {
          const cph = Math.sqrt(G * (hv > 0.012 ? hv : 0.012));
          const thr = 0.26 * cph * (1 + 7 * hv);
          const s = (rate - thr) / (0.35 * cph);
          if (s > 0) { const sv = s > 1 ? 1 : s; if (sv > brk[c]) brk[c] = sv; energy += sv; }
        }
        if (!(hv < 4)) sim.bad = true;   // NaN or runaway: the driver restarts the solver
        h[c] = hv;
      }
    }
    sim.energy = energy / NY;
    U_ = un; UN_ = u; V_ = vn; VN_ = v;
    sim.time += dt;
  };

  // ---- once per rendered frame: foam and sand transport, bed change, wetness, pack textures
  sim.post = function (dt) {
    const tide = sim.tide, u = U_, v = V_, foam = F_, foam2 = F2_, sed = S_, sed2 = S2_;
    const kDecay = Math.exp(-dt / 2.3), kDry = Math.exp(-dt / 1.3);
    for (let j = 0; j < NY; j++) {
      const row = j * NX, rowU = j * NU, rowp = (j === NY - 1 ? 0 : j + 1) * NX;
      for (let i = 0; i < NX; i++) {
        const c = row + i, hv = h[c];
        let fo, cs = 0;
        if (hv > 0.003) {
          const uc = 0.5 * (u[rowU + i] + u[rowU + i + 1]), vc = 0.5 * (v[c] + v[rowp + i]);
          let fi = i - uc * dt / dx, fj = j - vc * dt / dy;
          if (fi < 0) fi = 0; else if (fi > NX - 1.001) fi = NX - 1.001;
          const i0 = fi | 0, tx = fi - i0;
          let j0 = Math.floor(fj); const ty = fj - j0;
          j0 = ((j0 % NY) + NY) % NY; const j1 = j0 === NY - 1 ? 0 : j0 + 1;
          const a = j0 * NX + i0, bb = j1 * NX + i0;
          const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
          fo = (foam[a] * w00 + foam[a + 1] * w10 + foam[bb] * w01 + foam[bb + 1] * w11) * kDecay;
          const s = brk[c];
          if (s > 0) fo += (1 - fo) * Math.min(1, s * dt * 9);
          const sp = Math.abs(uc);
          if (hv < 0.05 && sp > 0.5 && fo < 0.42) fo += (0.42 - fo) * Math.min(1, (sp - 0.5) * dt * 1.6);
          wet[c] = 1;
          texB[c * 4 + 2] = uc; texB[c * 4 + 3] = vc;
          // sand: pick-up by bed shear and breaking turbulence, settling, Exner bed update
          cs = sed[a] * w00 + sed[a + 1] * w10 + sed[bb] * w01 + sed[bb + 1] * w11;
          const dev = b[c] - b0[c];
          const ex = uc * uc + vc * vc - UCR2;
          let E = (ex > 0 ? KE * ex : 0) * (1 + 5 * s) + 0.004 * s * (hv < 0.4 ? 1 : 0.4 / hv);
          if (dev < -0.5 * DMAX) E *= Math.max(0, 2 + 2 * dev / DMAX);
          if (i < 6) E = 0;
          let D = WS * cs;
          if (dev > 0.5 * DMAX) D *= Math.max(0, 2 - 2 * dev / DMAX);
          let S = cs * hv + (E - D) * dt;
          if (S < 0) { D += S / dt; S = 0; }
          cs = S / hv;
          if (cs > CMAX) { D += (cs - CMAX) * hv / dt; cs = CMAX; }
          const db = (D - E) * dt * MORF;
          b[c] += db; h[c] = Math.max(0, hv - db);
        } else {
          fo = foam[c] * kDry; if (fo < 1e-4) fo = 0;
          // sheen drains fast, dampness lingers; lower on the beach stays saturated longer
          const w = wet[c], elev = b[c] - tide;
          const rate = w > 0.72 ? (0.06 + 0.5 * Math.max(0, Math.min(1, elev / 0.25))) * 0.28 : 0.004;
          wet[c] = Math.max(0, w - rate * dt);
          texB[c * 4 + 2] = 0; texB[c * 4 + 3] = 0;
          if (sed[c] > 0) b[c] += Math.min(sed[c] * hv * MORF, 0.002);   // stranded load settles out
        }
        foam2[c] = fo < 1e-4 ? 0 : fo; sed2[c] = cs < 1e-6 ? 0 : cs; brk[c] = 0;
      }
    }
    F_ = foam2; F2_ = foam; S_ = sed2; S2_ = sed;
    // damp sand wicks a few cells outward, so the wet line is a soft gradient rather than a row of grid cells
    for (let j = 0; j < NY; j++) {
      const row = j * NX, rm = (j === 0 ? NY - 1 : j - 1) * NX, rp = (j === NY - 1 ? 0 : j + 1) * NX;
      for (let i = 1; i < NX - 1; i++) {
        const c = row + i; let w = wet[c]; if (w >= 0.7) continue;
        // only sand the water has already left wicks, and slowly, so dampness never runs ahead of an incoming wave
        const a1 = h[c - 1] > 0.003 ? 0 : wet[c - 1], a2 = h[c + 1] > 0.003 ? 0 : wet[c + 1];
        const b1 = h[rm + i] > 0.003 ? 0 : wet[rm + i], b2 = h[rp + i] > 0.003 ? 0 : wet[rp + i];
        let m = (a1 > a2 ? a1 : a2) - 0.25;
        const q = (b1 > b2 ? b1 : b2) - 0.42;
        if (q > m) m = q; if (m > 0.7) m = 0.7;
        if (m > w) { w += 0.9 * dt; wet[c] = w < m ? w : m; }
      }
    }
    // moving sand relaxes sharp relief (avalanching / bedload smoothing of the deviation from the base profile)
    const kx = 0.02 * dt / (dx * dx), ky = 0.03 * dt / (dy * dy);
    const rl = RELAX * dt;
    for (let c = 0; c < N; c++) hn[c] = b[c] - b0[c];
    for (let j = 0; j < NY; j++) {
      const row = j * NX, rm = (j === 0 ? NY - 1 : j - 1) * NX, rp = (j === NY - 1 ? 0 : j + 1) * NX;
      for (let i = 1; i < NX - 1; i++) {
        const c = row + i; if (wet[c] < 0.9) continue;
        const d0 = hn[c]; if (d0 === 0 && hn[c - 1] === 0 && hn[c + 1] === 0) continue;
        const act = 0.25 + Math.min(1, Math.abs(texB[c * 4 + 2]) * 2);
        b[c] += act * (kx * (hn[c - 1] + hn[c + 1] - 2 * d0) + ky * (hn[rm + i] + hn[rp + i] - 2 * d0)) - d0 * rl;
      }
    }

    // render surface: extrapolate water level six cells into dry ground so the mesh meets the sand cleanly
    const DRY = 1e-3;
    let iDry = NX;
    for (let j = 0, c = 0; j < NY; j++) for (let i = 0; i < NX; i++, c++) { if (h[c] > DRY) zr[c] = b[c] + h[c]; else { zr[c] = -1e9; if (i < iDry) iDry = i; } }
    const iA = Math.max(0, iDry - 2);
    for (let pass = 0; pass < 6; pass++) {
      for (let j = 0; j < NY; j++) {
        const row = j * NX, rm = (j === 0 ? NY - 1 : j - 1) * NX, rp = (j === NY - 1 ? 0 : j + 1) * NX;
        for (let i = iA; i < NX; i++) {
          const c = row + i; if (zr[c] > -1e8) continue;
          let s = 0, n = 0, q;
          if (i > 0 && (q = zr[c - 1]) > -1e8 && q < 1e8) { s += q; n++; }
          if (i < NX - 1 && (q = zr[c + 1]) > -1e8 && q < 1e8) { s += q; n++; }
          if ((q = zr[rm + i]) > -1e8 && q < 1e8) { s += q; n++; }
          if ((q = zr[rp + i]) > -1e8 && q < 1e8) { s += q; n++; }
          hn[c] = n ? s / n : -2e9;
        }
      }
      for (let j = 0; j < NY; j++) for (let i = iA, c = j * NX + iA; i < NX; i++, c++) if (zr[c] < -1e8 && hn[c] > -1e9) zr[c] = hn[c];
    }
    for (let c = 0; c < N; c++) if (zr[c] < -1e8) zr[c] = b[c] - 0.25;
    const i2x = 0.5 / dx, i2y = 0.5 / dy;
    for (let j = 0; j < NY; j++) {
      const row = j * NX, rm = (j === 0 ? NY - 1 : j - 1) * NX, rp = (j === NY - 1 ? 0 : j + 1) * NX;
      for (let i = 0; i < NX; i++) {
        const c = row + i, o = c * 4, z0 = zr[c];
        const lim = 0.06; // ignore the artificial cliff where the extrapolated surface ends
        let zw = i > 0 ? zr[c - 1] : z0, ze = i < NX - 1 ? zr[c + 1] : z0, zs = zr[rm + i], zn = zr[rp + i];
        if (zw < z0 - lim) zw = z0; if (ze < z0 - lim) ze = z0; if (zs < z0 - lim) zs = z0; if (zn < z0 - lim) zn = z0;
        if (zw > z0 + lim) zw = z0; if (ze > z0 + lim) ze = z0; if (zs > z0 + lim) zs = z0; if (zn > z0 + lim) zn = z0;
        texA[o] = z0;
        texA[o + 1] = (zw + ze - 2 * z0) / (dx * dx) + (zs + zn - 2 * z0) / (dy * dy);
        texA[o + 2] = foam2[c];
        { // 3x3 binomial blur of wetness
          const cw = i > 0 ? c - 1 : c, ce = i < NX - 1 ? c + 1 : c, dw = cw - c, de = ce - c;
          const w0 = wet[c];
          if (h[c] > 0.003) texA[o + 3] = 1;
          else { // submerged neighbours do not bleed wetness onto dry sand ahead of the water
            const g = n => h[n] > 0.003 ? w0 : wet[n];
            texA[o + 3] = 0.25 * w0 + 0.125 * (g(cw) + g(ce) + g(rm + i) + g(rp + i)) + 0.0625 * (g(rm + i + dw) + g(rm + i + de) + g(rp + i + dw) + g(rp + i + de));
          }
        }
        texB[o] = (ze - zw) * i2x;      // d zeta / dz (cross-shore)
        texB[o + 1] = (zn - zs) * i2y;  // d zeta / dx (alongshore)
        const iw = i > 0 ? c - 1 : c, ie = i < NX - 1 ? c + 1 : c;
        texC[o] = b[c] - b0[c];
        texC[o + 1] = sed2[c];
        texC[o + 2] = ((b[ie] - b0[ie]) - (b[iw] - b0[iw])) * i2x;
        texC[o + 3] = ((b[rp + i] - b0[rp + i]) - (b[rm + i] - b0[rm + i])) * i2y;
      }
    }
  };
  return sim;
}
