// ---------------------------------------------------------------------------
// GLSL
// ---------------------------------------------------------------------------
const GLSL_COMMON = `
#define PI 3.14159265
uniform float uTime;
uniform float uSimTime;
uniform vec3 uSunDir;
uniform vec3 uSunE;
uniform vec3 uSkyE;
uniform sampler2D tSky;
uniform float uTide;
uniform float uWind;
uniform vec3 uCam;
float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*.1031); p3 += dot(p3,p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }
float vnoise(vec2 p){ vec2 i=floor(p), f=fract(p); f=f*f*(3.-2.*f);
  return mix(mix(hash12(i),hash12(i+vec2(1,0)),f.x), mix(hash12(i+vec2(0,1)),hash12(i+vec2(1,1)),f.x), f.y); }
float fbm(vec2 p){ float a=.5,s=0.; for(int i=0;i<5;i++){ s+=a*vnoise(p); p=p*2.03+vec2(17.1,9.7); a*=.5;} return s; }
vec2 skyUV(vec3 d){ return vec2(atan(d.z,d.x)/(2.*PI)+.5, sqrt(clamp(d.y,0.,1.))); }
vec3 skyL(vec3 d, float lod){ return textureLod(tSky, skyUV(d), lod).rgb; }
vec3 hazeMix(vec3 col, vec3 V, float dist){
  vec3 hc = skyL(normalize(vec3(-V.x, 0.03, -V.z)), 5.);
  return mix(col, hc, 1.-exp(-dist/26000.));
}
`;

const GLSL_TERRAIN = `
const vec3 ISLETS[5] = vec3[5](vec3(-430.,-800.,150.), vec3(360.,-840.,110.), vec3(1150.,-520.,190.), vec3(-1250.,-380.,160.), vec3(80.,-900.,70.));
float seaDepth(float s){
  float dep=.9*(1.-exp(-s/6.75))+.012*min(s,140.);
  dep+=9.*smoothstep(120.,420.,s);
  dep=mix(dep,.35,smoothstep(600.,800.,s));
  dep+=70.*smoothstep(900.,1060.,s);
  return dep;
}
float landElev(float t){ return 1.2*(1.-exp(-t/9.))+.012*min(t,60.); }
// returns bed elevation; dd = signed distance inland from the nearest shore of the main island (negative = offshore)
float terrainH(vec2 p, out float dd){
  float m = max(abs(p.x)-42.,0.);
  float d = 0.0025*m*m - p.y;
  float W = 105. - 0.0105*p.x*p.x;
  dd = min(-d, W+d);
  float e = dd>=0. ? landElev(dd) : -seaDepth(-dd);
  float kc = 6.283185307/${LY.toFixed(4)};
  e += 0.03*exp(-d*d/12.25)*cos(3.*kc*p.x)
     + 0.04*exp(-d*d/100.)*sin(kc*p.x+1.3)
     + 0.06*exp(-(d-9.)*(d-9.)/16.)*sin(2.*kc*p.x+0.5);
  for(int i=0;i<5;i++){ float q = length(p-ISLETS[i].xy)/ISLETS[i].z; e = max(e, 1.5*(1.-q*q)); }
  return e;
}
`;

const GLSL_SIM = `
uniform sampler2D tSimA;
uniform sampler2D tSimB;
uniform sampler2D tSimC;
uniform vec4 uWave[6];
uniform float uWaveA[6];
const float SIM_Z0=${SIMC.Z0.toFixed(3)}, SIM_DX=${SIMC.DX.toFixed(4)}, SIM_DY=${SIMC.DY.toFixed(4)};
const int SIM_NX=${SIMC.NX}, SIM_NY=${SIMC.NY};
void simCoord(vec2 p, out ivec4 ij, out vec2 f){
  vec2 g = vec2((p.y-SIM_Z0)/SIM_DX-.5, p.x/SIM_DY-.5);
  vec2 fl = floor(g); f = g-fl;
  int i0 = int(fl.x);
  float jj = fl.y - float(SIM_NY)*floor(fl.y/float(SIM_NY));
  int j0 = int(jj+0.5);
  int j1 = j0+1; if(j1>=SIM_NY) j1=0;
  ij = ivec4(clamp(i0,0,SIM_NX-1), clamp(i0+1,0,SIM_NX-1), j0, j1);
}
vec4 simTex(sampler2D t, ivec4 ij, vec2 f){
  return mix(mix(texelFetch(t,ivec2(ij.x,ij.z),0), texelFetch(t,ivec2(ij.y,ij.z),0), f.x),
             mix(texelFetch(t,ivec2(ij.x,ij.w),0), texelFetch(t,ivec2(ij.y,ij.w),0), f.x), f.y);
}
float patchW(vec2 p){ return smoothstep(SIM_Z0, SIM_Z0+4., p.y) * (1.-smoothstep(41.,58.,abs(p.x))); }
float farWave(vec2 p, out vec2 grad){
  float off = max(SIM_Z0-p.y, 0.)/300.;
  float fade = 1./(1.+off*off);
  float z=0.; grad=vec2(0.);
  for(int i=0;i<6;i++){
    float ph = uWave[i].x*p.x + uWave[i].y*(p.y-SIM_Z0) - uWave[i].z*uSimTime + uWave[i].w;
    z += uWaveA[i]*cos(ph);
    grad -= uWaveA[i]*sin(ph)*uWave[i].xy;
  }
  grad *= fade;
  return z*fade + uTide;
}
`;

const GLSL_RIPPLE = `
uniform sampler2D tRipple;
uniform float uRipQS;
// one band of wind ripples; returns (slope.x, slope.z, laplacian)
vec3 ripLayer(vec2 p, float L, float amp, float sp, float ang, float bias){
  float c=cos(ang), s=sin(ang);
  vec2 q = vec2(c*p.x+s*p.y, -s*p.x+c*p.y)/L;
  float tt = uTime*sp/L;
  vec3 a = texture(tRipple, q - vec2(tt, tt*0.13), bias).xyz;
  vec3 b = texture(tRipple, q*1.0 + vec2(0.37,0.61) - vec2(tt*0.62, -tt*0.21), bias).xyz;
  vec3 r = (a+b)*0.7071;
  return vec3(c*r.x - s*r.y, s*r.x + c*r.y, r.z*uRipQS/L) * amp;
}
vec3 ripples(vec2 p, float bias){
  vec3 r = ripLayer(p, 1.9, 0.050, 0.70, 0.9, bias);
  r += ripLayer(p, 0.53, 0.036, 0.38, 1.7, bias);
  r += ripLayer(p, 7.3, 0.055, 1.35, 1.15, bias);
  r += ripLayer(p, 37., 0.040, 2.6, 1.0, bias);
  return r*uWind;
}
`;

const GLSL_SHADOW = `
uniform sampler2D tShadow;
uniform mat4 uShadowMat;
float shadowAt(vec3 wp){
  vec4 s = uShadowMat*vec4(wp,1.);
  vec2 uv = s.xy*.5+.5;
  if(uv.x<0.002||uv.x>0.998||uv.y<0.002||uv.y>0.998) return 1.;
  vec2 e = vec2(1.6/2048.);
  float m = texture(tShadow, uv).r*2.;
  m += texture(tShadow, uv+vec2(e.x,e.y*.4)).r + texture(tShadow, uv-vec2(e.x,e.y*.4)).r;
  m += texture(tShadow, uv+vec2(-e.x*.4,e.y)).r + texture(tShadow, uv-vec2(-e.x*.4,e.y)).r;
  return m/6.;
}
`;

// ---------------- sky ----------------
const GLSL_ATMOS = `
const float RE=6360e3, RA=6440e3, HR=8000., HM=1200.;
const vec3 BR=vec3(5.8e-6,13.5e-6,33.1e-6);
const float BM=7e-6;
const vec3 BO=vec3(0.65e-6,1.881e-6,0.085e-6);
float raySphere(vec3 o, vec3 d, float r){ float b=dot(o,d), c=dot(o,o)-r*r; float h=b*b-c; return h<0. ? -1. : -b+sqrt(h); }
vec3 atmosphere(vec3 dir, vec3 sun, float I0){
  vec3 o = vec3(0., RE+3., 0.);
  float t1 = raySphere(o, dir, RA);
  const int NS=34, NL=6;
  float odR=0., odM=0., odO=0.; vec3 sumR=vec3(0.), sumM=vec3(0.);
  float tPrev=0.;
  for(int i=0;i<NS;i++){
    float f = (float(i)+1.)/float(NS);
    float t = t1*f*f; float ds = t-tPrev; float tm = 0.5*(t+tPrev); tPrev=t;
    vec3 p = o+dir*tm; float h = length(p)-RE;
    float dR = exp(-h/HR)*ds, dM = exp(-h/HM)*ds;
    odR+=dR; odM+=dM; odO += max(0., 1.-abs(h-25000.)/15000.)*ds;
    float tl = raySphere(p, sun, RA); float dl = tl/float(NL);
    float lR=0., lM=0., lO=0.;
    for(int j=0;j<NL;j++){ vec3 q = p+sun*(float(j)+.5)*dl; float hq = max(length(q)-RE, 0.); lR+=exp(-hq/HR)*dl; lM+=exp(-hq/HM)*dl; lO+=max(0.,1.-abs(hq-25000.)/15000.)*dl; }
    vec3 tau = BR*(odR-0.5*dR+lR) + 1.1*BM*(odM-0.5*dM+lM) + BO*(odO+lO);
    vec3 att = exp(-tau);
    sumR += dR*att; sumM += dM*att;
  }
  float mu = dot(dir,sun);
  float pR = 3./(16.*PI)*(1.+mu*mu);
  float g = 0.76;
  float pM = 3./(8.*PI)*((1.-g*g)*(1.+mu*mu))/((2.+g*g)*pow(1.+g*g-2.*g*mu,1.5));
  // 1.22: cheap stand-in for multiple scattering
  // second term: isotropic stand-in for multiple scattering (whitens the horizon)
  return I0*1.7*(sumR*BR*pR + sumM*BM*pM + (sumR*BR + sumM*BM)*0.05*(0.35+0.65*smoothstep(-0.05,0.4,sun.y)));
}
`;

const GLSL_CLOUDS = `
uniform vec2 uCloudOff;
float fbmC(vec2 p, int oct){ float a=.5,s=0.,n=0.; for(int i=0;i<oct;i++){ s+=a*vnoise(p); n+=a; p=p*2.07+vec2(31.3,7.9); a*=.5;} return s/n; }
// how far the noise field rises above the local coverage threshold (positive inside a cloud)
float cloudField(vec2 q, float elev, int oct){
  float big = vnoise(q*0.19+vec2(7.3,1.9));
  q += 0.30*vec2(vnoise(q*1.7+3.), vnoise(q*1.7+11.));
  float cov = mix(0.80, 0.585, smoothstep(0.35,0.9,big)) + 0.20*smoothstep(0.16,0.5,elev);
  return fbmC(q, oct) - cov;
}
float shellDist(float y, float H){ const float R=6371e3; return sqrt(R*R*y*y + 2.*R*H + H*H) - R*y; }
// trade-wind cumulus: a slab marched as a height field, flat bases and domed tops
vec4 cloudLayer(vec3 d, vec3 atm, int oct, float jitter){
  if(d.y<0.006) return vec4(0.);
  const float H0=850., H1=1750.; const int NSTEP=30;
  float t0 = shellDist(d.y,H0), t1 = shellDist(d.y,H1);
  float dt = (t1-t0)/float(NSTEP);
  float T = 1.; vec3 acc = vec3(0.);
  vec3 sunC = uSunE*0.30;
  vec3 shade = uSkyE*0.24 + uSunE*0.075;
  float mu = max(dot(d,uSunDir),0.);
  vec2 sdir = normalize(uSunDir.xz+1e-4)*0.16;
  for(int i=0;i<NSTEP;i++){
    float hf = (float(i)+jitter)/float(NSTEP);
    float t = t0 + hf*(t1-t0);
    vec2 q = d.xz*t*0.00085 + uCloudOff;
    float f = cloudField(q, d.y, oct);
    if(f<=0.) continue;
    float top = 0.05 + 0.85*sqrt(clamp(f*5.5, 0., 1.));
    float dens = smoothstep(0., 0.3, top-hf) * smoothstep(0.,0.03,f);
    if(dens<=0.) continue;
    float fs = cloudField(q+sdir, d.y, oct-1);
    float lit = clamp(0.42 + 0.6*hf/top + (f-fs)*5.*(0.3+0.7*(1.-uSunDir.y)), 0., 1.);
    vec3 c = mix(shade, sunC, lit) + uSunE*0.35*pow(mu,20.)*(1.-smoothstep(0.,0.12,f));
    float a = 1.-exp(-dens*dt*0.0085);
    acc += T*a*c; T *= 1.-a;
    if(T<0.04) break;
  }
  float alpha = 1.-T;
  if(alpha<0.002) return vec4(0.);
  vec3 col = acc/alpha;
  col = mix(atm, col, exp(-t0/65000.));
  return vec4(col, alpha*smoothstep(0.006,0.03,d.y));
}
`;

const VS_FULL = `
varying vec2 vUv;
void main(){ vUv = uv; gl_Position = vec4(position.xy, 1., 1.); }
`;

const FS_ATM_BAKE = `
${GLSL_COMMON}
${GLSL_ATMOS}
${GLSL_CLOUDS}
uniform float uI0;
uniform float uWithClouds;
uniform float uJit;
uniform sampler2D tAtm;
varying vec2 vUv;
void main(){
  float y = vUv.y*vUv.y; float az = (vUv.x-.5)*2.*PI; float r = sqrt(max(1.-y*y,0.));
  vec3 dir = vec3(cos(az)*r, y, sin(az)*r);
  vec3 col;
  if(uWithClouds<0.5){ col = atmosphere(dir, uSunDir, uI0); }
  else {
    col = texture(tAtm, vUv).rgb;
    vec4 c = cloudLayer(dir, col, 5, fract(hash12(gl_FragCoord.xy) + uJit));
    col = mix(col, c.rgb, c.a);
    gl_FragColor = vec4(col, c.a); return;
  }
  gl_FragColor = vec4(col,1.);
}
`;

const FS_SKY = `
${GLSL_COMMON}
uniform mat4 uInvViewProj;
varying vec2 vUv;
void main(){
  vec4 h = uInvViewProj*vec4(vUv*2.-1., 1., 1.);
  vec3 dir = normalize(h.xyz/h.w - uCam);
  vec3 dd = dir; dd.y = max(dd.y, 0.0005); dd = normalize(dd);
  vec4 sky = textureLod(tSky, skyUV(dd), 0.);
  vec3 col = sky.rgb;
  // sun disc with limb darkening, hidden by cloud
  float ang = acos(clamp(dot(dir,uSunDir),-1.,1.));
  float disc = 1.-smoothstep(0.0044,0.0050,ang);
  float limb = 1.-0.6*(1.-sqrt(max(1.-pow(ang/0.005,2.),0.)));
  col += disc*limb*uSunE*600.*step(0.,dir.y)*(1.-sky.a);
  if(dir.y<0.) col = mix(col, col*vec3(0.25,0.4,0.55), smoothstep(0.,-0.05,dir.y));
  gl_FragColor = vec4(col,1.);
}
`;

// ---------------- terrain ----------------
const VS_GRID_TERRAIN = `
uniform float uSimTime; uniform float uTide;
${GLSL_TERRAIN}
${GLSL_SIM}
varying vec3 vWorld;
void main(){
  float dd; float y = terrainH(position.xz, dd);
  float w = patchW(position.xz);
  if(w>0.){ ivec4 ij; vec2 f; simCoord(position.xz,ij,f); y += simTex(tSimC,ij,f).x*w; }
  vec4 wp = vec4(position.x, y, position.z, 1.);
  vWorld = wp.xyz;
  gl_Position = projectionMatrix*viewMatrix*wp;
}
`;

const FS_TERRAIN = `
${GLSL_COMMON}
${GLSL_TERRAIN}
${GLSL_SIM}
${GLSL_RIPPLE}
${GLSL_SHADOW}
uniform vec3 uAbs;
uniform float uTurb;
varying vec3 vWorld;

float microH(vec2 p, float dist, float wetZone, float under){
  // every octave fades out before its wavelength reaches the pixel footprint
  float fp = max(length(dFdx(p)), length(dFdy(p)));
  #define BAND(freq) (1.-smoothstep(0.12,0.35,fp*(freq)))
  float h = 0.;
  float dry = 1.-wetZone;
  h += dry*(0.030*vnoise(p*1.7)*BAND(1.7) + 0.014*vnoise(p*5.3+3.)*BAND(5.3) + 0.004*vnoise(p*23.)*BAND(23.));
  float fr = BAND(12.);
  if(fr>0.) h += under*fr*0.0016*sin((p.y + 0.35*vnoise(p*0.9) + 0.05*vnoise(p*6.))*6.2832/0.085);
  h += under*BAND(1.6)*0.010*sin((p.y + 1.4*vnoise(p*0.33) + 0.2*vnoise(p*1.9))*6.2832/0.62);
  return h;
}

void main(){
  vec2 p = vWorld.xz;
  vec3 Vv = uCam - vWorld; float dist = length(Vv); vec3 V = Vv/dist;
  float dd, d1;
  float y = terrainH(p, dd);
  float e = max(0.12, dist*0.004);
  vec2 slope = vec2(terrainH(p+vec2(e,0.),d1)-y, terrainH(p+vec2(0.,e),d1)-y)/e;

  // water surface above this point, bed change and suspended sand from the solver
  float w = patchW(p); vec2 gF; float zeta = farWave(p,gF);
  vec4 A = vec4(0.), B = vec4(0.), C = vec4(0.);
  if(w>0.){ ivec4 ij; vec2 f; simCoord(p,ij,f); A = simTex(tSimA,ij,f); B = simTex(tSimB,ij,f); C = simTex(tSimC,ij,f)*w; zeta = mix(zeta, A.x, w); }
  y += C.x; slope += 0.6*vec2(C.w, C.z);
  vec3 N = normalize(vec3(-slope.x, 1., -slope.y));
  vec2 vel = vec2(B.w,B.z)*w;
  float depth = zeta - y;
  float wet = mix(1.-smoothstep(0.08,0.26,y-uTide), A.w, w);
  if(dd<-2.) wet = 1.;
  // break the wet line up at grain scale
  if(wet<0.98) wet = clamp(wet + (0.6*vnoise(p*2.7)+0.4*vnoise(p*9.3)-0.5)*0.45*smoothstep(0.,0.2,wet), 0., 1.);
  float foamS = A.z*w, lapS = A.y*w;
  float under = smoothstep(0.,0.02,depth);
  float damp = smoothstep(0.0,0.55,wet);
  float sheen = smoothstep(0.72,1.,wet);

  // micro relief via screen-space derivative bump
  float mh = microH(p, dist, max(damp,under), smoothstep(0.04,0.3,depth));
  vec3 dpx = dFdx(vWorld), dpy = dFdy(vWorld);
  float dhx = dFdx(mh), dhy = dFdy(mh);
  vec3 r1 = cross(dpy,N), r2 = cross(N,dpx); float det = dot(dpx,r1);
  vec3 Nb = normalize(abs(det)*N - sign(det)*(dhx*r1+dhy*r2));

  // ---- albedo
  float g1 = vnoise(p*310.), g2 = vnoise(p*37.), g3 = fbm(p*0.6);
  float fg = 1.-smoothstep(3.,12.,dist);
  vec3 sand = vec3(0.875,0.815,0.69);
  sand *= 0.93 + 0.10*g3 + fg*0.10*(g1-0.5) + 0.05*(g2-0.5);
  sand = mix(sand, vec3(0.93,0.80,0.70), 0.25*smoothstep(0.45,0.8,vnoise(p*0.23+11.)));
  // shell and coral fragments, thicker along the wrack line
  float wr = exp(-pow((y-uTide-0.42)/0.09,2.));
  vec2 sc = p*38.; vec2 si = floor(sc);
  float sp = hash12(si);
  vec2 so = fract(sc) - 0.2 - 0.6*vec2(hash12(si+7.3), hash12(si+19.1));
  float spk = step(0.975-0.10*wr, sp)*(1.-smoothstep(0.02,0.05+0.12*fract(sp*57.), length(so*vec2(1.,0.6+0.8*fract(sp*13.)))))*(1.-smoothstep(4.,14.,dist));
  sand = mix(sand, mix(vec3(0.98,0.96,0.92), vec3(0.42,0.33,0.26), step(0.5,fract(sp*91.7))), spk*0.8);
  sand = mix(sand, sand*vec3(0.80,0.74,0.64), wr*0.35*smoothstep(0.35,0.7,vnoise(p*vec2(0.9,7.))));
  // ground cover behind the beach
  float veg = smoothstep(15.,24.,dd + 6.*(fbm(p*0.22)-0.5));
  vec3 litter = mix(vec3(0.30,0.24,0.15), vec3(0.085,0.15,0.035), smoothstep(0.35,0.6,fbm(p*1.3+4.)));
  sand = mix(sand, litter*(0.7+0.6*g2), veg);
  // sheets of grains streaming along the bed under the swash
  float spd = length(vel);
  if(spd>0.08 && depth>0. && depth<0.4){
    vec2 fd = vel/spd; vec2 q = vec2(dot(p,fd), dot(p,vec2(-fd.y,fd.x)));
    float t0 = fract(uTime*0.6), t1 = fract(uTime*0.6+0.5);
    float n0 = vnoise(vec2(q.x*2.5 - spd*(t0-0.5)*3., q.y*16.)), n1 = vnoise(vec2(q.x*2.5 - spd*(t1-0.5)*3. + 7.3, q.y*16.+3.1));
    float st = mix(n1, n0, 1.-abs(2.*t0-1.)) - 0.5;
    float fpx = max(length(dFdx(p)), length(dFdy(p)));
    sand *= 1. + 0.10*st*smoothstep(0.15,0.8,spd)*smoothstep(0.01,0.04,depth)*(1.-smoothstep(0.1,0.4,depth))*(1.-smoothstep(0.004,0.012,fpx));
  }
  vec3 wetAlb = pow(sand, vec3(2.3))*0.86;
  // coral heads and seagrass in the lagoon
  float s = -dd;
  float cm = smoothstep(0.56,0.70, fbm(p*0.045+vec2(3.1,8.2))) * smoothstep(38.,75.,s) * (1.-smoothstep(560.,660.,s));
  cm *= 0.55+0.45*smoothstep(0.3,0.6,vnoise(p*0.6));
  float reefFlat = smoothstep(640.,800.,s)*(1.-smoothstep(930.,1000.,s));
  cm = max(cm, reefFlat*smoothstep(0.35,0.6,fbm(p*0.06)));
  vec3 coral = mix(vec3(0.17,0.13,0.07), vec3(0.10,0.13,0.06), vnoise(p*0.9));

  vec3 alb = mix(sand, wetAlb, damp);
  vec3 albU = mix(wetAlb, sand*0.92, smoothstep(0.,0.6,depth));
  albU = mix(albU, coral, cm);
  alb = mix(alb, albU, under);

  // ---- light
  float sh = shadowAt(vWorld);
  float ndl = max(dot(Nb,uSunDir),0.);
  vec3 E;
  vec3 Eair = uSunE*ndl*sh + uSkyE*(0.6+0.4*Nb.y);
  if(depth>0.){
    vec3 sr = refract(-uSunDir, vec3(0.,1.,0.), 1./1.34);
    float dz = max(depth,0.);
    float dsun = dz/max(-sr.y,0.3);
    vec2 pc = p + sr.xz/max(-sr.y,0.3)*dz;
    float bias = log2(1.+dz*16.)*0.9;
    float lap = ripples(pc, bias).z;
    float lapSim = 0.;
    if(w>0.){ ivec4 ij; vec2 f; simCoord(pc,ij,f); vec4 A2 = simTex(tSimA,ij,f); lapSim = clamp(A2.y,-6.,6.)*w; foamS = A2.z*w; }
    float D = 0.25*dsun;
    float detc = 1. + D*(lap*1.0 + lapSim);
    float c = 1./(abs(detc) + 0.30 + 0.07*dz);
    c = min(c, 3.0)*0.95;
    c = mix(1., c, smoothstep(0.,0.06,dz));
    float Tf = 1.-(0.02+0.98*pow(1.-max(uSunDir.y,0.),5.));
    float sig = C.y*uTurb;
    c = mix(1., c, exp(-sig*dz*2.));
    vec3 Ew = (uSunE*ndl*exp(-uAbs*dsun)*c*sh*(1.-0.55*foamS)*Tf + uSkyE*exp(-uAbs*dz)*0.92)*exp(-sig*dsun);
    E = mix(Eair, Ew, under);
  } else E = Eair;
  vec3 col = alb/PI*E;

  // sparkle of dry grains
  float gl = step(0.9965, hash12(floor(p*420.)+floor(V.xz*9.)))*fg*(1.-damp)*(1.-veg);
  col += gl*uSunE*sh*0.35;

  // ---- glassy film left by the backwash
  float film = max(sheen, 0.4*damp)*(1.-smoothstep(0.,0.012,depth))*(1.-veg);
  if(film>0.001){
    vec3 Ns = normalize(mix(Nb, N, 0.65));
    float nv = max(dot(Ns,V),0.02);
    float F = 0.02+0.98*pow(1.-nv,5.);
    vec3 R = reflect(-V,Ns); R.y = abs(R.y);
    vec3 refl = skyL(R, mix(6.5, 2.5, sheen));
    vec3 Hh = normalize(V+uSunDir); float nh = max(dot(Ns,Hh),0.);
    float a2 = mix(0.03, 0.0036, sheen); float Dg = a2/(PI*pow(nh*nh*(a2-1.)+1.,2.));
    vec3 spec = min(uSunE*Dg*F/(4.*max(nv,0.1)), vec3(60.))*sh;
    col = mix(col, refl, F*film*0.9) + spec*film;
  }
  // foam stranded on the sand
  float fo = foamS*(1.-smoothstep(0.,0.02,depth));
  if(fo>0.01){
    float pat = 0.5*(1.-abs(2.*vnoise(p*9.)-1.)) + 0.5*vnoise(p*31.);
    float m = smoothstep(1.08-fo*1.02, 1.24-fo*1.02, pat);
    vec3 fc = (uSunE*max(uSunDir.y,0.)*sh + uSkyE)*0.80/PI;
    col = mix(col, fc, m*0.9);
  }
  col = hazeMix(col, V, dist);
  gl_FragColor = vec4(col,1.);
}
`;

// ---------------- water ----------------
const VS_WATER = `
uniform float uSimTime; uniform float uTide;
${GLSL_SIM}
varying vec3 vWorld;
varying float vViewDepth;
void main(){
  vec2 p = position.xz; float w = patchW(p); vec2 g; float z = farWave(p,g);
  if(w>0.){ ivec4 ij; vec2 f; simCoord(p,ij,f); z = mix(z, simTex(tSimA,ij,f).x, w); }
  vec4 wp = vec4(p.x, z, p.y, 1.);
  vWorld = wp.xyz;
  vec4 mv = viewMatrix*wp; vViewDepth = -mv.z;
  gl_Position = projectionMatrix*mv;
}
`;

const FS_WATER = `
${GLSL_COMMON}
${GLSL_TERRAIN}
${GLSL_SIM}
${GLSL_RIPPLE}
${GLSL_SHADOW}
uniform sampler2D tScene;
uniform sampler2D tDepth;
uniform vec2 uRes;
uniform vec2 uNearFar;
uniform mat4 uViewProj;
uniform vec3 uAbs;
uniform vec3 uScat;
uniform float uTurb;
varying vec3 vWorld;
varying float vViewDepth;

float viewDepth(float d){ return uNearFar.x*uNearFar.y/(uNearFar.y - d*(uNearFar.y-uNearFar.x)); }
float foamPat(vec2 p){
  float a = 1.-abs(2.*vnoise(p*9.)-1.);
  float b = 1.-abs(2.*vnoise(p*23.+3.1)-1.);
  float c = 1.-abs(2.*vnoise(p*61.+8.7)-1.);
  return a*a*0.42 + b*b*0.33 + c*0.25;
}
void main(){
  vec2 p = vWorld.xz;
  float dd, d1;
  float floorY = terrainH(p, dd);
  float w = patchW(p);
  vec4 A = vec4(0.), B = vec4(0.), C = vec4(0.);
  ivec4 ij; vec2 fij;
  if(w>0.){ simCoord(p,ij,fij); C = simTex(tSimC,ij,fij)*w; }
  floorY += C.x;
  float depth = vWorld.y - floorY;
  if(depth<=0.) discard;
  vec2 suv = gl_FragCoord.xy/uRes;
  vec3 Vv = uCam - vWorld; float dist = length(Vv); vec3 V = Vv/dist;

  vec2 gF; farWave(p,gF);
  if(w>0.){ A = simTex(tSimA,ij,fij); B = simTex(tSimB,ij,fij); }
  vec2 grad = mix(gF, vec2(B.y,B.x), w);
  float foam = A.z*w; vec2 vel = vec2(B.w,B.z)*w;

  float shallow = smoothstep(0.,0.3,depth);
  vec3 rp = ripples(p - vel*0.15, 0.);
  vec2 rs = rp.xy*(0.12+0.88*shallow);
  vec3 N = normalize(vec3(-(grad.x+rs.x), 1., -(grad.y+rs.y)));
  float nvr = dot(N,V); if(nvr<0.04) N = normalize(N + V*(0.04-nvr));
  float nv = max(dot(N,V),0.02);
  float F = 0.02+0.98*pow(1.-nv,5.);

  // ---- refraction: trace the bent ray to the bed and look the bed up in the opaque pass
  vec3 T = refract(-V, N, 1./1.34);
  float ty = max(-T.y, 0.18);
  float tl = depth/ty;
  vec3 hit = vWorld + T*tl;
  float d2 = max(vWorld.y - terrainH(hit.xz, d1) - C.x, 0.);
  tl = 0.5*(depth+d2)/ty; hit = vWorld + T*tl;
  vec4 hc = uViewProj*vec4(hit,1.);
  vec2 huv = hc.xy/hc.w*.5+.5;
  if(hc.w<=0. || huv.x<0.001 || huv.x>0.999 || huv.y<0.001 || huv.y>0.999 || viewDepth(texture(tDepth,huv).x) < vViewDepth-0.05) huv = suv;
  vec3 bed = texture(tScene, huv).rgb;
  // suspended sand: extra extinction plus sand-coloured light scattered back out of the cloud
  float sig = C.y*uTurb;
  vec3 tr = exp(-(uAbs+sig)*tl);
  vec3 Ed = uSunE*max(uSunDir.y,0.)*0.95 + uSkyE;
  vec3 body = uScat*Ed/PI;
  vec3 cloud = vec3(0.78,0.70,0.55)*Ed/PI*0.62*exp(-uAbs*tl*0.8);
  vec3 under = bed*tr + body*(1.-exp(-uAbs*tl*1.7)) + cloud*(1.-exp(-sig*tl*1.6));

  // ---- reflection
  float farK = smoothstep(40.,900.,dist);
  vec3 R = reflect(-V,N); R.y = abs(R.y); R = normalize(R + vec3(0., 0.07*farK, 0.));
  vec3 refl = skyL(R, 2.+2.*farK);
  float sh = shadowAt(vWorld);
  vec3 Hh = normalize(V+uSunDir); float nh = max(dot(N,Hh),0.);
  float al = mix(0.03, 0.17, smoothstep(3.,600.,dist)); float a2 = al*al;
  float Dg = a2/(PI*pow(nh*nh*(a2-1.)+1.,2.));
  float Fs = 0.02+0.98*pow(1.-max(dot(V,Hh),0.),5.);
  vec3 spec = min(uSunE*Dg*Fs/(4.*max(nv,0.08)), vec3(90.))*sh*step(0.,uSunDir.y);
  vec3 col = mix(under, refl, F) + spec;

  // ---- foam
  float t0 = fract(uTime*0.35), t1 = fract(uTime*0.35+0.5);
  float pat = mix(foamPat(p - vel*(t1-0.5)*1.4 + 5.3), foamPat(p - vel*(t0-0.5)*1.4), 1.-abs(2.*t0-1.));
  float s = -dd;
  float reef = smoothstep(835.,890.,s)*(1.-smoothstep(905.,975.,s));
  if(reef>0.){
    float ang = atan(p.y, p.x)*200.;
    float band = vnoise(vec2((s-uTime*2.2)*0.045, ang*0.3)) * (0.6+0.4*vnoise(vec2(ang*2., uTime*0.2)));
    foam = max(foam, reef*smoothstep(0.25,0.6,band));
    pat = mix(pat, 0.9, 0.7);
  }
  float fm = smoothstep(1.08-foam*1.02, 1.24-foam*1.02, pat)*smoothstep(0.04,0.16,foam);
  vec3 fc = (uSunE*max(uSunDir.y,0.)*(0.35+0.65*sh) + uSkyE)*0.82/PI;
  col = mix(col, fc, fm*0.95);

  // ---- vanishing edge of the film
  float edge = smoothstep(0.0, 0.012, depth);
  col = mix(texture(tScene,suv).rgb, col, edge);
  col = hazeMix(col, V, dist);
  gl_FragColor = vec4(col,1.);
}
`;

const FS_COPY_DEPTH = `
uniform sampler2D tScene; uniform sampler2D tDepth; varying vec2 vUv;
void main(){ gl_FragColor = texture(tScene,vUv); gl_FragDepth = texture(tDepth,vUv).x; }
`;

// ---------------- vegetation ----------------
const VS_PALM = `
uniform float uTime; uniform float uWind;
attribute vec4 aInfo;
varying vec2 vUv; varying vec3 vN; varying vec4 vInfo; varying vec3 vWorld;
void main(){
  mat4 m = modelMatrix*instanceMatrix;
  vec4 wp = m*vec4(position,1.);
  vec3 base = m[3].xyz;
  float ph = base.x*0.37+base.z*0.21;
  float hrel = clamp((wp.y-base.y)/9.,0.,1.4);
  vec2 wd = vec2(0.6,0.8);
  float gust = sin(uTime*0.6+ph)+0.5*sin(uTime*1.37+ph*1.7);
  wp.xz += wd*hrel*hrel*0.09*gust*uWind;
  if(aInfo.x>0.5 && aInfo.x<1.5){
    float s = aInfo.y;
    float f = sin(uTime*1.9+aInfo.z*6.28+ph)+0.6*sin(uTime*3.1+aInfo.z*11.+ph);
    wp.y += s*0.15*f*uWind; wp.xz += wd*s*0.10*f*uWind;
    wp.y += abs(uv.x)*(0.3+s)*0.045*sin(uTime*5.+aInfo.z*20.+uv.y*9.)*uWind;
  }
  vUv = uv; vInfo = aInfo; vWorld = wp.xyz;
  vN = normalize(mat3(m)*normal);
  gl_Position = projectionMatrix*viewMatrix*wp;
}
`;
const FS_PALM = `
${GLSL_COMMON}
uniform float uShadowPass;
varying vec2 vUv; varying vec3 vN; varying vec4 vInfo; varying vec3 vWorld;
void main(){
  float kind = vInfo.x;
  vec3 N = normalize(vN); if(!gl_FrontFacing) N = -N;
  vec3 alb; float trans = 0.; float ao = 1.;
  if(kind<0.5){
    float rings = 0.72+0.28*sin(vUv.y*42.+sin(vUv.x*3.)*1.3);
    alb = vec3(0.34,0.29,0.23)*rings*(0.75+0.5*vnoise(vUv*vec2(5.,26.)));
    ao = 1.-0.5*smoothstep(0.82,1.,vInfo.y);
  } else if(kind<1.5){
    float au = abs(vUv.x);
    float lv = vUv.y*36. - au*3.0;
    float id = floor(lv), fr = fract(lv);
    float lenL = 0.72+0.28*hash12(vec2(id, vInfo.z*17.));
    float wL = 0.44*(1.-pow(min(au/lenL,1.),1.6));
    float fw = fwidth(lv);
    bool leaf = au<lenL && abs(fr-.5)<wL;
    if(fw>0.7) leaf = au<lenL*0.95 && hash12(gl_FragCoord.xy)<0.62;
    if(!(leaf || au<0.04)) discard;
    float age = vInfo.w;
    alb = mix(vec3(0.20,0.27,0.035), vec3(0.060,0.150,0.020), smoothstep(0.05,0.45,age));
    alb = mix(alb, vec3(0.30,0.24,0.08), smoothstep(0.86,1.,age));
    alb *= 0.85+0.3*hash12(vec2(id,3.));
    if(au<0.04) alb = vec3(0.22,0.25,0.07);
    trans = 1.; ao = mix(0.45,1.,smoothstep(0.,0.45,vUv.y));
  } else { alb = vec3(0.16,0.20,0.05); ao = 0.6; }
  if(uShadowPass>0.5){ gl_FragColor = vec4(0.,0.,0.,1.); return; }
  vec3 Vv = uCam-vWorld; float dist = length(Vv); vec3 V = Vv/dist;
  float ndl = dot(N,uSunDir);
  vec3 E = uSunE*max(ndl,0.)*ao + uSkyE*(0.55+0.45*N.y)*ao
         + uSunE*max(uSunDir.y,0.)*0.22*vec3(0.9,0.82,0.66)*(0.5-0.5*N.y);
  vec3 col = alb/PI*E;
  col += trans*alb*vec3(1.5,1.9,0.5)/PI*uSunE*max(-ndl,0.)*0.5*ao;
  vec3 Hh = normalize(V+uSunDir);
  col += trans*uSunE*pow(max(dot(N,Hh),0.),48.)*0.05*step(0.,ndl);
  col = hazeMix(col, V, dist);
  gl_FragColor = vec4(col,1.);
}
`;
const VS_SHRUB = `
uniform float uTime; uniform float uWind;
attribute vec4 aInfo;
varying vec2 vUv; varying vec3 vN; varying vec4 vInfo; varying vec3 vWorld;
void main(){
  mat4 m = modelMatrix*instanceMatrix;
  vec4 wp = m*vec4(position,1.);
  vec3 n = normalize(mat3(m)*normal);
  if(aInfo.x>0.5){
    // individual leaves tremble; the bush itself stays put
    float fl = sin(uTime*(2.4+aInfo.z*2.2)+aInfo.z*40.+wp.x*1.3)+0.5*sin(uTime*5.7+aInfo.z*17.);
    wp.xyz += n*uv.y*uv.y*0.011*fl*uWind;
  }
  vUv = uv; vInfo = aInfo; vWorld = wp.xyz; vN = n;
  gl_Position = projectionMatrix*viewMatrix*wp;
}
`;
const FS_SHRUB = `
${GLSL_COMMON}
uniform float uShadowPass;
varying vec2 vUv; varying vec3 vN; varying vec4 vInfo; varying vec3 vWorld;
void main(){
  vec3 alb; float ao = 1., trans = 0., gloss = 0.;
  if(vInfo.x<0.5){ float cn = vnoise(vWorld.xz*13.+vWorld.y*9.); alb = mix(vec3(0.012,0.022,0.008), vec3(0.035,0.075,0.016), smoothstep(0.35,0.75,cn)); ao = 0.55; }
  else {
    // obovate leaf: widest near the rounded tip, tapering to the stem
    float u = abs(vUv.x-.5)*2., v = vUv.y;
    float wv = pow(sin(3.14159*pow(v,0.60)),0.7)*0.96;
    if(u>wv) discard;
    alb = mix(vec3(0.045,0.115,0.018), vec3(0.150,0.300,0.045), vInfo.w);
    alb = mix(alb, vec3(0.30,0.40,0.10), (1.-smoothstep(0.02,0.10,u))*0.45);
    alb *= 0.9+0.2*v;
    ao = mix(0.30,1.,vInfo.y); trans = 1.; gloss = 1.;
  }
  if(uShadowPass>0.5){ gl_FragColor = vec4(0.,0.,0.,1.); return; }
  vec3 N = normalize(vN); if(!gl_FrontFacing) N = -N;
  vec3 Vv = uCam-vWorld; float dist = length(Vv); vec3 V = Vv/dist;
  float ndl = dot(N,uSunDir);
  vec3 E = uSunE*max(ndl,0.)*ao + uSkyE*(0.5+0.5*N.y)*ao
         + uSunE*max(uSunDir.y,0.)*0.2*vec3(0.9,0.82,0.66)*(0.5-0.5*N.y)*ao;
  vec3 col = alb/PI*E;
  col += trans*alb*vec3(1.4,1.9,0.5)/PI*uSunE*max(-ndl,0.)*0.45*ao;
  vec3 Hh = normalize(V+uSunDir);
  col += gloss*uSunE*pow(max(dot(N,Hh),0.),70.)*0.22*ao*step(0.,ndl);
  vec3 Rr = reflect(-V,N); Rr.y = abs(Rr.y);
  col += gloss*skyL(Rr, 6.)*0.04*ao;
  col = hazeMix(col, V, dist);
  gl_FragColor = vec4(col,1.);
}
`;

// ---------------- post ----------------
const FS_BRIGHT = `
uniform sampler2D tColor; uniform float uThresh; varying vec2 vUv;
void main(){ vec3 c = min(texture(tColor,vUv).rgb, vec3(300.)); float l = max(c.r,max(c.g,c.b)); gl_FragColor = vec4(c*max(l-uThresh,0.)/max(l,1e-4),1.); }
`;
const FS_COMPOSITE = `
uniform sampler2D tColor; uniform sampler2D tBloom; uniform float uExposure; uniform float uTime; varying vec2 vUv;
float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*.1031); p3 += dot(p3,p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }
vec3 aces(vec3 x){ return clamp((x*(2.51*x+0.03))/(x*(2.43*x+0.59)+0.14),0.,1.); }
void main(){
  vec3 c = texture(tColor,vUv).rgb;
  vec3 b = textureLod(tBloom,vUv,1.).rgb*0.30 + textureLod(tBloom,vUv,2.).rgb*0.25 + textureLod(tBloom,vUv,3.).rgb*0.2 + textureLod(tBloom,vUv,4.).rgb*0.15 + textureLod(tBloom,vUv,5.5).rgb*0.10;
  c += b*0.09;
  c *= uExposure;
  vec2 q = vUv-.5; c *= 1.-0.28*dot(q,q)*1.6;
  c = aces(c);
  c = pow(c, vec3(1./2.2));
  c += (hash12(gl_FragCoord.xy+fract(uTime)*91.)-.5)/255.;
  gl_FragColor = vec4(c, dot(c,vec3(0.299,0.587,0.114)));
}
`;
const FS_FXAA = `
uniform sampler2D tColor; uniform vec2 uInvRes; varying vec2 vUv;
void main(){
  vec3 rgbM = texture(tColor,vUv).rgb;
  float lM = texture(tColor,vUv).a;
  float lNW = texture(tColor,vUv+vec2(-1.,-1.)*uInvRes).a, lNE = texture(tColor,vUv+vec2(1.,-1.)*uInvRes).a;
  float lSW = texture(tColor,vUv+vec2(-1.,1.)*uInvRes).a, lSE = texture(tColor,vUv+vec2(1.,1.)*uInvRes).a;
  float lMin = min(lM,min(min(lNW,lNE),min(lSW,lSE))), lMax = max(lM,max(max(lNW,lNE),max(lSW,lSE)));
  vec2 dir = vec2(-((lNW+lNE)-(lSW+lSE)), ((lNW+lSW)-(lNE+lSE)));
  float red = max((lNW+lNE+lSW+lSE)*0.03125, 1./128.);
  float rcp = 1./(min(abs(dir.x),abs(dir.y))+red);
  dir = clamp(dir*rcp, -8., 8.)*uInvRes;
  vec3 a = 0.5*(texture(tColor,vUv+dir*(1./3.-.5)).rgb + texture(tColor,vUv+dir*(2./3.-.5)).rgb);
  vec3 b = a*0.5 + 0.25*(texture(tColor,vUv-dir*.5).rgb + texture(tColor,vUv+dir*.5).rgb);
  float lB = dot(b,vec3(0.299,0.587,0.114));
  gl_FragColor = vec4((lB<lMin||lB>lMax) ? a : b, 1.);
}
`;
