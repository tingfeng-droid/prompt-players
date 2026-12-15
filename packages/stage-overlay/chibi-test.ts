/**
 * chibi-test.ts — 验证「图生 3D 的静态网格能不能进实时舞台」。
 *
 * 这个模型是从图生 3D 出来的：92 万顶点、1 个 mesh、0 骨骼、0 动画，
 * 而且网格是 8840 个互不相连的小碎片（没有焊接）。所以权重不能按顶点算，
 * 按顶点算会在碎片之间撕出大片薄片。这里的做法是：
 *   连通块 → 每块按块心算一套权重 → 块内所有顶点共用 → 块体刚性移动，不撕裂。
 *
 * 参数：?pose=idle|wave|walk  ?t=  ?freeze=1  ?dec=  ?shot=1
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

const q = new URLSearchParams(location.search);
let pose = q.get('pose') ?? 'idle';
const FREEZE = q.has('freeze');
const T0 = Number(q.get('t') ?? '1.2');
const DEC = Number(q.get('dec') ?? '0');

const hud = document.getElementById('hud') as HTMLDivElement;
const fpsEl = document.getElementById('fps') as HTMLDivElement;
const log = (s: string): void => {
  hud.textContent += `${s}\n`;
};

const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.setClearAlpha(0);
renderer.outputColorSpace = THREE.SRGBColorSpace;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(26, innerWidth / innerHeight, 0.01, 40);
camera.position.set(0, 0.62, 2.45);
camera.lookAt(0, 0.52, 0);

scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 1.6));
scene.add(new THREE.AmbientLight(0xffffff, 0.95));
const key = new THREE.DirectionalLight(0xffffff, 0.8);
key.position.set(0.8, 1.6, 1.6);
scene.add(key);
const rim = new THREE.DirectionalLight(0xbfd8ff, 0.5);
rim.position.set(-1.2, 1.0, -1.6);
scene.add(rim);

/** 骨段：名字 / 起点 / 终点 / 高斯半径 / [y下限, y上限, 硬半径]（坐标：身高=1、脚底=0） */
const SEGS: Array<[string, [number, number, number], [number, number, number], number, [number, number, number]]> = [
  ['hips', [0, 0.33, 0], [0, 0.44, 0], 0.09, [0.2, 0.5, 0.20]],
  ['spine', [0, 0.44, 0], [0, 0.5, 0], 0.08, [0.34, 0.56, 0.18]],
  ['chest', [0, 0.5, 0], [0, 0.585, 0], 0.1, [0.4, 0.64, 0.20]],
  ['neck', [0, 0.585, 0], [0, 0.62, 0], 0.05, [0.55, 0.67, 0.08]],
  ['head', [0, 0.62, 0], [0, 0.95, 0], 0.22, [0.55, 1.01, 0.45]],
  ['shoulderL', [0.15, 0.575, 0], [0.21, 0.545, 0], 0.05, [0.46, 0.63, 0.075]],
  ['upperArmL', [0.21, 0.545, 0], [0.27, 0.495, 0], 0.05, [0.42, 0.6, 0.075]],
  ['foreArmL', [0.27, 0.495, 0], [0.32, 0.44, 0], 0.045, [0.36, 0.56, 0.07]],
  ['handL', [0.32, 0.44, 0], [0.36, 0.39, 0], 0.05, [0.31, 0.5, 0.07]],
  ['shoulderR', [-0.15, 0.575, 0], [-0.21, 0.545, 0], 0.05, [0.46, 0.63, 0.075]],
  ['upperArmR', [-0.21, 0.545, 0], [-0.27, 0.495, 0], 0.05, [0.42, 0.6, 0.075]],
  ['foreArmR', [-0.27, 0.495, 0], [-0.32, 0.44, 0], 0.045, [0.36, 0.56, 0.07]],
  ['handR', [-0.32, 0.44, 0], [-0.36, 0.39, 0], 0.05, [0.31, 0.5, 0.07]],
  ['thighL', [0.095, 0.375, 0], [0.1, 0.205, 0], 0.055, [0.0, 0.45, 0.10]],
  ['shinL', [0.1, 0.205, 0], [0.1, 0.045, 0], 0.05, [0.0, 0.3, 0.09]],
  ['footL', [0.1, 0.045, 0], [0.1, 0.008, 0.055], 0.05, [0.0, 0.13, 0.08]],
  ['thighR', [-0.095, 0.375, 0], [-0.1, 0.205, 0], 0.055, [0.0, 0.45, 0.10]],
  ['shinR', [-0.1, 0.205, 0], [-0.1, 0.045, 0], 0.05, [0.0, 0.3, 0.09]],
  ['footR', [-0.1, 0.045, 0], [-0.1, 0.008, 0.055], 0.05, [0.0, 0.13, 0.08]],
];

const HIER: Array<[string, string | null, [number, number, number]]> = [
  ['root', null, [0, 0, 0]],
  ['hips', 'root', [0, 0.4, 0]],
  ['spine', 'hips', [0, 0.455, 0]],
  ['chest', 'spine', [0, 0.515, 0]],
  ['neck', 'chest', [0, 0.585, 0]],
  ['head', 'neck', [0, 0.62, 0]],
  ['shoulderL', 'chest', [0.15, 0.575, 0]],
  ['upperArmL', 'shoulderL', [0.21, 0.545, 0]],
  ['foreArmL', 'upperArmL', [0.27, 0.495, 0]],
  ['handL', 'foreArmL', [0.32, 0.44, 0]],
  ['shoulderR', 'chest', [-0.15, 0.575, 0]],
  ['upperArmR', 'shoulderR', [-0.21, 0.545, 0]],
  ['foreArmR', 'upperArmR', [-0.27, 0.495, 0]],
  ['handR', 'foreArmR', [-0.32, 0.44, 0]],
  ['thighL', 'hips', [0.095, 0.375, 0]],
  ['shinL', 'thighL', [0.1, 0.205, 0]],
  ['footL', 'shinL', [0.1, 0.045, 0]],
  ['thighR', 'hips', [-0.095, 0.375, 0]],
  ['shinR', 'thighR', [-0.1, 0.205, 0]],
  ['footR', 'shinR', [-0.1, 0.045, 0]],
];

function decimate(src: THREE.BufferGeometry, target: number): THREE.BufferGeometry {
  const pos = src.getAttribute('position') as THREE.BufferAttribute;
  const nrm = src.getAttribute('normal') as THREE.BufferAttribute | undefined;
  const uv = src.getAttribute('uv') as THREE.BufferAttribute | undefined;
  const n = pos.count;

  const cs0 = 0.01;
  const sampleN = Math.min(20000, n);
  const seen = new Set<string>();
  for (let i = 0; i < sampleN; i++) {
    const v = Math.floor((i * n) / sampleN);
    seen.add(
      `${Math.floor(pos.getX(v) / cs0)},${Math.floor(pos.getY(v) / cs0)},${Math.floor(pos.getZ(v) / cs0)}`,
    );
  }
  const uniqFull = (seen.size / sampleN) * n;
  const cs = Math.min(0.2, Math.max(0.001, Math.sqrt((uniqFull * cs0 * cs0) / target)));

  type Cell = { x: number; y: number; z: number; nx: number; ny: number; nz: number; u: number; v: number; c: number };
  const cells = new Map<string, Cell>();
  for (let i = 0; i < n; i++) {
    const px = pos.getX(i);
    const py = pos.getY(i);
    const pz = pos.getZ(i);
    const k = `${Math.floor(px / cs)},${Math.floor(py / cs)},${Math.floor(pz / cs)}`;
    let c = cells.get(k);
    if (!c) {
      c = { x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, u: 0, v: 0, c: 0 };
      cells.set(k, c);
    }
    c.x += px;
    c.y += py;
    c.z += pz;
    if (nrm) {
      c.nx += nrm.getX(i);
      c.ny += nrm.getY(i);
      c.nz += nrm.getZ(i);
    }
    if (uv) {
      c.u += uv.getX(i);
      c.v += uv.getY(i);
    }
    c.c += 1;
  }

  const keys = [...cells.keys()];
  const idOf = new Map<string, number>();
  const P: number[] = [];
  const N: number[] = [];
  const UV: number[] = [];
  keys.forEach((k, i) => {
    const c = cells.get(k) as Cell;
    idOf.set(k, i);
    P.push(c.x / c.c, c.y / c.c, c.z / c.c);
    const l = Math.hypot(c.nx, c.ny, c.nz) || 1;
    N.push(c.nx / l, c.ny / l, c.nz / l);
    UV.push(c.u / c.c, c.v / c.c);
  });

  const idxSrc = src.getIndex();
  const triCount = idxSrc ? idxSrc.count / 3 : n / 3;
  const out: number[] = [];
  for (let t = 0; t < triCount; t++) {
    const a0 = idxSrc ? idxSrc.getX(t * 3) : t * 3;
    const b0 = idxSrc ? idxSrc.getX(t * 3 + 1) : t * 3 + 1;
    const c0 = idxSrc ? idxSrc.getX(t * 3 + 2) : t * 3 + 2;
    const ka = `${Math.floor(pos.getX(a0) / cs)},${Math.floor(pos.getY(a0) / cs)},${Math.floor(pos.getZ(a0) / cs)}`;
    const kb = `${Math.floor(pos.getX(b0) / cs)},${Math.floor(pos.getY(b0) / cs)},${Math.floor(pos.getZ(b0) / cs)}`;
    const kc = `${Math.floor(pos.getX(c0) / cs)},${Math.floor(pos.getY(c0) / cs)},${Math.floor(pos.getZ(c0) / cs)}`;
    const ia = idOf.get(ka);
    const ib = idOf.get(kb);
    const ic = idOf.get(kc);
    if (ia === undefined || ib === undefined || ic === undefined) continue;
    if (ia === ib || ib === ic || ia === ic) continue;
    out.push(ia, ib, ic);
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(UV, 2));
  g.setIndex(out);
  return g;
}

const loader = new GLTFLoader();
loader.load(
  './models/maid.glb',
  (gltf) => {
    const t0 = performance.now();
    let srcMesh: THREE.Mesh | undefined;
    gltf.scene.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh && !srcMesh) srcMesh = m;
    });
    if (!srcMesh) {
      log('没有找到 mesh');
      return;
    }
    srcMesh.updateWorldMatrix(true, false);
    const geo0 = (srcMesh.geometry as THREE.BufferGeometry).clone();
    geo0.applyMatrix4(srcMesh.matrixWorld);
    const n0 = geo0.getAttribute('position').count;

    geo0.computeBoundingBox();
    const bb = geo0.boundingBox as THREE.Box3;
    const h = bb.max.y - bb.min.y;
    geo0.translate(-(bb.max.x + bb.min.x) / 2, -bb.min.y, -(bb.max.z + bb.min.z) / 2);
    geo0.scale(1 / h, 1 / h, 1 / h);

    const geo = DEC > 0 ? decimate(geo0, DEC) : geo0;
    const n1 = geo.getAttribute('position').count;

    const bones: THREE.Bone[] = [];
    const byName = new Map<string, THREE.Bone>();
    for (const [name, parent, wpos] of HIER) {
      const b = new THREE.Bone();
      b.name = name;
      const pw = parent ? (byName.get(parent) as THREE.Bone).position : new THREE.Vector3();
      b.position.set(wpos[0] - pw.x, wpos[1] - pw.y, wpos[2] - pw.z);
      byName.set(name, b);
      bones.push(b);
      if (parent) (byName.get(parent) as THREE.Bone).add(b);
    }

    // —— 连通块 ——
    const idx = geo.getIndex();
    const parentOf = new Int32Array(n1);
    for (let i = 0; i < n1; i++) parentOf[i] = i;
    const find = (x: number): number => {
      let r = x;
      while (parentOf[r] !== r) r = parentOf[r];
      while (parentOf[x] !== r) {
        const p = parentOf[x];
        parentOf[x] = r;
        x = p;
      }
      return r;
    };
    const uni = (a: number, b: number): void => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parentOf[rb] = ra;
    };
    const triN = idx ? idx.count / 3 : n1 / 3;
    for (let t = 0; t < triN; t++) {
      const a = idx ? idx.getX(t * 3) : t * 3;
      const b = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
      const c = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
      uni(a, b);
      uni(b, c);
    }

    const pa = geo.getAttribute('position').array as Float32Array;
    const rootOf = new Int32Array(n1);
    const acc = new Map<number, { x: number; y: number; z: number; n: number; y0: number; y1: number }>();
    for (let i = 0; i < n1; i++) {
      const r = find(i);
      rootOf[i] = r;
      let s = acc.get(r);
      if (!s) {
        s = { x: 0, y: 0, z: 0, n: 0, y0: 9, y1: -9 };
        acc.set(r, s);
      }
      s.x += pa[i * 3];
      s.y += pa[i * 3 + 1];
      s.z += pa[i * 3 + 2];
      s.n += 1;
      if (pa[i * 3 + 1] < s.y0) s.y0 = pa[i * 3 + 1];
      if (pa[i * 3 + 1] > s.y1) s.y1 = pa[i * 3 + 1];
    }

    // —— 每块算一套权重（块心） ——
    const segs = SEGS.map(([name, a0, b0, sigma, gate]) => {
      const ax = a0[0];
      const ay = a0[1];
      const az = a0[2];
      const bx = b0[0] - ax;
      const by = b0[1] - ay;
      const bz = b0[2] - az;
      return {
        bi: bones.findIndex((b) => b.name === name),
        ax,
        ay,
        az,
        bx,
        by,
        bz,
        l2: bx * bx + by * by + bz * bz || 1e-6,
        s2: sigma * sigma,
        y0: gate[0],
        y1: gate[1],
        rc2: gate[2] * gate[2],
        arm: /Arm|hand|shoulder/.test(name),
      };
    });

    const w4 = [0, 0, 0, 0];
    const i4 = [0, 0, 0, 0];
    const perRoot = new Map<number, { bi: number[]; w: number[] }>();
    for (const [root, s] of acc) {
      const px = s.x / s.n;
      const py = s.y / s.n;
      const pz = s.z / s.n;
      w4[0] = w4[1] = w4[2] = w4[3] = 0;
      i4[0] = i4[1] = i4[2] = i4[3] = 0;
      for (let k = 0; k < segs.length; k++) {
        const g = segs[k];
        if (py < g.y0 || py > g.y1) continue;
        if (g.arm && (s.y1 - s.y0 > 0.2 || Math.abs(pz) > 0.16)) continue;
        let t = ((px - g.ax) * g.bx + (py - g.ay) * g.by + (pz - g.az) * g.bz) / g.l2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const dx = px - (g.ax + g.bx * t);
        const dy = py - (g.ay + g.by * t);
        const dz = pz - (g.az + g.bz * t);
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > g.rc2) continue;
        const w = Math.exp(-d2 / g.s2);
        if (w > w4[0]) {
          w4[3] = w4[2];
          i4[3] = i4[2];
          w4[2] = w4[1];
          i4[2] = i4[1];
          w4[1] = w4[0];
          i4[1] = i4[0];
          w4[0] = w;
          i4[0] = g.bi;
        } else if (w > w4[1]) {
          w4[3] = w4[2];
          i4[3] = i4[2];
          w4[2] = w4[1];
          i4[2] = i4[1];
          w4[1] = w;
          i4[1] = g.bi;
        } else if (w > w4[2]) {
          w4[3] = w4[2];
          i4[3] = i4[2];
          w4[2] = w;
          i4[2] = g.bi;
        } else if (w > w4[3]) {
          w4[3] = w;
          i4[3] = g.bi;
        }
      }
      if (w4[0] <= 0) {
        const fb = py > 0.55 ? 'chest' : py > 0.36 ? 'spine' : 'hips';
        i4[0] = bones.findIndex((b) => b.name === fb);
        w4[0] = 1;
      }
      const sum = w4[0] + w4[1] + w4[2] + w4[3] || 1;
      perRoot.set(root, {
        bi: [i4[0], i4[1], i4[2], i4[3]],
        w: [w4[0] / sum, w4[1] / sum, w4[2] / sum, w4[3] / sum],
      });
    }

    const si = new Uint16Array(n1 * 4);
    const sw = new Float32Array(n1 * 4);
    for (let i = 0; i < n1; i++) {
      const p = perRoot.get(rootOf[i]);
      if (!p) continue;
      for (let k = 0; k < 4; k++) {
        si[i * 4 + k] = p.bi[k];
        sw[i * 4 + k] = p.w[k];
      }
    }

    geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
    geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));

    const cnt = new Map<string, number>();
    for (const [, p] of perRoot) {
      const nm = bones[p.bi[0]].name;
      cnt.set(nm, (cnt.get(nm) ?? 0) + 1);
    }
    const report = [
      `n0=${n0}`,
      `n1=${n1}`,
      `islands=${acc.size}`,
      `bboxY=${bb.min.y.toFixed(3)}..${bb.max.y.toFixed(3)}`,
      `bboxX=${bb.min.x.toFixed(3)}..${bb.max.x.toFixed(3)}`,
      ...bones.map((b) => `${b.name}=${cnt.get(b.name) ?? 0}`),
    ].join('\n');

    const srcMat = Array.isArray(srcMesh.material) ? srcMesh.material[0] : srcMesh.material;
    const mat = (srcMat as THREE.MeshStandardMaterial).clone();
    mat.side = THREE.DoubleSide;
    mat.shadowSide = THREE.DoubleSide;

    const mesh = new THREE.SkinnedMesh(geo, mat);
    mesh.frustumCulled = false;
    mesh.add(bones[0]);
    scene.add(mesh);
    scene.updateMatrixWorld(true);
    mesh.bind(new THREE.Skeleton(bones));
    mesh.updateMatrixWorld(true);

    const B = (nm: string): THREE.Bone => byName.get(nm) as THREE.Bone;
    const baseHipY = B('hips').position.y;

    const applyPose = (t: number): void => {
      for (const b of bones) {
        if (b.name !== 'hips') b.rotation.set(0, 0, 0);
      }
      B('hips').position.y = baseHipY + Math.sin(t * 1.7) * 0.004;
      B('spine').rotation.z = Math.sin(t * 1.1) * 0.018;
      B('chest').rotation.x = Math.sin(t * 1.3) * 0.012;
      B('neck').rotation.y = Math.sin(t * 0.6) * 0.08;
      B('head').rotation.y = Math.sin(t * 0.72 + 0.4) * 0.12;
      B('head').rotation.z = Math.sin(t * 0.9) * 0.03;

      if (pose === 'wave') {
        B('upperArmR').rotation.z = -1.55 + Math.sin(t * 6) * 0.16;
        B('foreArmR').rotation.z = -0.45 + Math.sin(t * 6 + 0.7) * 0.3;
        B('handR').rotation.z = Math.sin(t * 6 + 1.2) * 0.2;
        B('head').rotation.z = 0.06;
      } else if (pose === 'walk') {
        const s = Math.sin(t * 5);
        B('thighL').rotation.x = s * 0.5;
        B('thighR').rotation.x = -s * 0.5;
        B('shinL').rotation.x = Math.max(0, -s) * 0.5;
        B('shinR').rotation.x = Math.max(0, s) * 0.5;
        B('upperArmL').rotation.x = -s * 0.3;
        B('upperArmR').rotation.x = s * 0.3;
        B('hips').position.y = baseHipY + Math.abs(Math.cos(t * 5)) * 0.012;
        B('chest').rotation.y = s * 0.05;
      }
    };

    applyPose(FREEZE ? T0 : 0);
    scene.updateMatrixWorld(true);

    const captureShots = async (): Promise<void> => {
      const W = 900;
      const H = 1200;
      const cam = new THREE.PerspectiveCamera(26, W / H, 0.01, 40);
      cam.position.set(0, 0.62, 2.45);
      cam.lookAt(0, 0.52, 0);
      const rt = new THREE.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true });
      rt.setPixelRatio(1);
      rt.setSize(W, H);
      rt.setClearAlpha(0);
      rt.outputColorSpace = THREE.SRGBColorSpace;
      const shots: Array<[string, number]> = [
        ['idle', 1.2],
        ['wave', 0.26],
        ['walk', 0.31],
      ];
      const tf0 = performance.now();
      for (let i = 0; i < 40; i++) rt.render(scene, cam);
      const msPerFrame = (performance.now() - tf0) / 40;
      try {
        await fetch('http://127.0.0.1:8765/shot?name=report', {
          method: 'POST',
          mode: 'no-cors',
          body: `${report}\nmsPerFrame=${msPerFrame.toFixed(2)}\nfps=${(1000 / msPerFrame).toFixed(1)}`,
        });
      } catch {
        log('报告发送失败');
      }
      for (const [p, t] of shots) {
        pose = p;
        applyPose(t);
        scene.updateMatrixWorld(true);
        mesh.skeleton.update();
        rt.render(scene, cam);
        const body = rt.domElement.toDataURL('image/png');
        try {
          await fetch(`http://127.0.0.1:8765/shot?name=${p}`, { method: 'POST', mode: 'no-cors', body });
          log(`已发送 ${p}`);
        } catch {
          log(`发送 ${p} 失败`);
        }
      }
      document.title = 'SHOTS_DONE';
    };
    if (q.has('shot')) void captureShots();

    log(`原始顶点 ${n0.toLocaleString()}`);
    log(`绑定顶点 ${n1.toLocaleString()}${DEC > 0 ? `（减面目标 ${DEC.toLocaleString()}）` : '（未减面）'}`);
    log(`碎片块 ${acc.size.toLocaleString()}，按块刚性赋权`);
    log(`骨骼 ${bones.length} 根`);
    log(`构建耗时 ${Math.round(performance.now() - t0)} ms`);

    let frames = 0;
    let accT = 0;
    const clock = new THREE.Clock();
    const loop = (): void => {
      requestAnimationFrame(loop);
      const dt = clock.getDelta();
      if (!FREEZE) applyPose(clock.elapsedTime);
      renderer.render(scene, camera);
      frames += 1;
      accT += dt;
      if (accT >= 0.5) {
        const fps = Math.round(frames / accT);
        fpsEl.textContent = `${fps} fps`;
        fpsEl.style.color = fps >= 50 ? '#0a7' : fps >= 25 ? '#c80' : '#c00';
        frames = 0;
        accT = 0;
      }
    };
    if (!q.has('shot')) loop();
  },
  undefined,
  (err) => log(`载入失败 ${String(err)}`),
);

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});
