/**
 * avatar-lab.ts — 验证"不捏脸也能出六个角色"。
 * 同一副 VRM 骨架，靠代码改材质色 + 缩放头骨，做出六个可区分的角色。
 * 颜色来源：2D 原画取样（发/帽/肤/衣）+ 品牌色近似（瞳）。
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, type VRM } from '@pixiv/three-vrm';

type Palette = {
  id: string;
  name: string;
  base: 'A' | 'B' | 'C';
  hair: string;
  iris: string;
  cloth: string;
  bottom?: string;
  shoe?: string;
  headScale?: number;
};

/** 六人配色：hair / iris / cloth 都直接写 hex，改色不靠眼睛判断 */
const CAST: Palette[] = [
  { id: 'qwen',     name: '千问',   base: 'A', hair: '#909DE1', iris: '#4A62C8', cloth: '#F5F3FA', bottom: '#DCD4F0', shoe: '#34386F', headScale: 1.34 },
  { id: 'deepseek', name: '深度求索', base: 'B', hair: '#3E548F', iris: '#5F7BD8', cloth: '#303868', bottom: '#2A3054', shoe: '#20263F', headScale: 1.22 },
  { id: 'claude',   name: 'Claude',  base: 'C', hair: '#D97757', iris: '#4E7D6A', cloth: '#F2EAE2', bottom: '#E0D3C6', shoe: '#8A6A55', headScale: 1.20 },
  { id: 'gemini',   name: 'Gemini',  base: 'A', hair: '#6E6BC0', iris: '#3F8FC4', cloth: '#F7F1FA', bottom: '#DFD3EE', shoe: '#5A4E86', headScale: 1.26 },
  { id: 'gpt',      name: 'GPT',     base: 'B', hair: '#E6E6E6', iris: '#10A37F', cloth: '#303048', bottom: '#26263A', shoe: '#1C1C2C', headScale: 1.18 },
  { id: 'grok',     name: 'Grok',    base: 'C', hair: '#6B4A32', iris: '#C89A50', cloth: '#302830', bottom: '#241E26', shoe: '#171318', headScale: 1.24 },
];

const MODEL = (b: string): string => `./models/bases/AvatarSample_${b}.vrm`;
const SPACING = 0.60;

const hud = document.getElementById('hud') as HTMLDivElement;
const fpsEl = document.getElementById('fps') as HTMLDivElement;
const legendEl = document.getElementById('legend') as HTMLDivElement;
const say = (s: string): void => {
  hud.textContent += `${s}\n`;
};

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color('#14161c');
const camera = new THREE.PerspectiveCamera(30, innerWidth / innerHeight, 0.1, 60);
scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 2.1));
const key = new THREE.DirectionalLight(0xffffff, 1.7);
key.position.set(0.8, 2.2, 1.6);
scene.add(key);
const rim = new THREE.DirectionalLight(0x9ab4ff, 0.9);
rim.position.set(-1.4, 1.2, -1.2);
scene.add(rim);

/** 把贴图去色后乘目标色：保留发丝明暗，只换色相（VRoid 的颜色是画在贴图里的） */
const texCache = new Map<string, THREE.Texture>();
function recolorMap(src: THREE.Texture | null, hex: string): THREE.Texture | null {
  if (!src) return src;
  const key = `${src.uuid}|${hex}`;
  const hit = texCache.get(key);
  if (hit) return hit;
  const img = src.image as HTMLImageElement | ImageBitmap | HTMLCanvasElement | undefined;
  const w = (img as HTMLCanvasElement | undefined)?.width ?? 0;
  const h = (img as HTMLCanvasElement | undefined)?.height ?? 0;
  if (!img || !w || !h) return src;
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d');
  if (!ctx) return src;
  ctx.drawImage(img as CanvasImageSource, 0, 0);
  const id = ctx.getImageData(0, 0, w, h);
  const c = new THREE.Color(hex);
  const d = id.data;
  for (let i = 0; i < d.length; i += 4) {
    const L = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) / 255;
    // 抬一个亮度底座：原贴图偏暗，纯乘会看不出色相
    const Lm = 0.42 + 0.58 * Math.pow(L, 0.85);
    d[i] = Math.min(255, 255 * Lm * c.r);
    d[i + 1] = Math.min(255, 255 * Lm * c.g);
    d[i + 2] = Math.min(255, 255 * Lm * c.b);
  }
  ctx.putImageData(id, 0, 0);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = src.colorSpace;
  tex.flipY = src.flipY;
  tex.wrapS = src.wrapS;
  tex.wrapT = src.wrapT;
  tex.needsUpdate = true;
  texCache.set(key, tex);
  return tex;
}

/** 按材质名改色：`_HAIR` / `EyeIris` / `_CLOTH` 都是 VRoid 的固定命名 */
function applyPalette(vrm: VRM, p: Palette): string[] {
  const hits: string[] = [];
  vrm.scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!(mesh as THREE.Mesh).isMesh) return;
    const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of list) {
      const mat = m as THREE.MeshStandardMaterial;
      const n = mat.name || '';
      let target: string | undefined;
      if (/_HAIR/i.test(n)) target = p.hair;
      else if (/EyeIris/i.test(n)) target = p.iris;
      else if (/_CLOTH/i.test(n)) {
        if (/Shoes/i.test(n)) target = p.shoe ?? p.cloth;
        else if (/Bottoms/i.test(n)) target = p.bottom ?? p.cloth;
        else target = p.cloth;
      }
      if (target) {
        mat.map = recolorMap(mat.map, target);
        mat.color.set('#ffffff');
        // MToon 的阴影像素由 shadeColorFactor 决定，不同步改会一片死黑
        const mt = mat as unknown as {
          shadeColorFactor?: THREE.Color;
          shadeMultiplyTexture?: THREE.Texture | null;
        };
        if (mt.shadeColorFactor) mt.shadeColorFactor.copy(new THREE.Color(target).multiplyScalar(0.78));
        if (mt.shadeMultiplyTexture) mt.shadeMultiplyTexture = null;
        mat.needsUpdate = true;
        hits.push(n);
      }
    }
  });
  return [...new Set(hits)];
}

const loader = new GLTFLoader().register((parser) => new VRMLoaderPlugin(parser));
const vrms: VRM[] = [];

function frameAll(): void {
  const box = new THREE.Box3();
  for (const v of vrms) box.expandByObject(v.scene);
  if (box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const vFov = (camera.fov * Math.PI) / 180;
  const distH = size.y / 2 / Math.tan(vFov / 2);
  const distW = size.x / 2 / Math.tan(Math.atan(Math.tan(vFov / 2) * camera.aspect));
  const dist = Math.max(distH, distW) * 1.02;
  camera.position.set(center.x, center.y, dist);
  camera.lookAt(center.x, center.y, 0);
}

let pending = CAST.length;
CAST.forEach((pal, i) => {
  loader.load(
    MODEL(pal.base),
    (gltf) => {
      const vrm = gltf.userData.vrm as VRM;
      VRMUtils.removeUnnecessaryVertices(gltf.scene);
      VRMUtils.combineSkeletons(gltf.scene);
      vrm.scene.traverse((o) => (o.frustumCulled = false));

      const touched = applyPalette(vrm, pal);

      // Q 版靠缩放头骨，不改网格：raw 骨骼缩放会带走头发/五官
      const head = vrm.humanoid?.getRawBoneNode('head');
      if (head && pal.headScale) head.scale.setScalar(pal.headScale);

      vrm.scene.position.x = (i - (CAST.length - 1) / 2) * SPACING;
      // VRM0 模型默认朝 -Z，镜头在 +Z，必须转过来才是正面
      vrm.scene.rotation.y = Math.PI + (-0.10 + i * 0.04);
      scene.add(vrm.scene);
      vrms.push(vrm);

      if (i === 0) {
        say(`基座：AvatarSample_${pal.base}.vrm（A/B/C 三款交替）`);
        say(`骨骼数：${Object.keys(vrm.humanoid?.humanBones ?? {}).length}  材质命中：${touched.length} 个`);
        say(`改色命中：${touched.slice(0, 8).join(', ')}`);
        say(`表情：${Object.keys(vrm.expressionManager?.expressionMap ?? {}).join(', ').slice(0, 110)}`);
      } else {
        say(`… ${pal.name} 就绪`);
      }

      pending -= 1;
      if (pending === 0) {
        frameAll();
        legendEl.innerHTML = CAST.map(
          (c) => `<div class="card">${c.name}
            <div class="dots">
              <span class="dot" style="background:${c.hair}"></span>
              <span class="dot" style="background:${c.iris}"></span>
              <span class="dot" style="background:${c.cloth}"></span>
            </div></div>`,
        ).join('');
      }
    },
    undefined,
    (err) => {
      say(`载入失败：${String(err)}`);
      pending -= 1;
    },
  );
});

const clock = new THREE.Clock();
let frames = 0;
let acc = 0;
const blinkAt = CAST.map(() => 1.5 + Math.random() * 3);

function tick(): void {
  requestAnimationFrame(tick);
  const dt = clock.getDelta();
  const t = clock.elapsedTime;

  vrms.forEach((vrm, i) => {
    const ex = vrm.expressionManager;
    if (ex) {
      // 交替说话/沉默，证明口型是原生 blendshape，不靠贴图
      const speaking = Math.sin(t * 0.9 + i * 1.7) > 0.1;
      ex.setValue('aa', speaking ? 0.18 + 0.42 * Math.abs(Math.sin(t * 8.5 + i)) : 0);
      // 表情轮换，证明情绪可驱动
      ex.setValue('relaxed', 0.28 + 0.22 * Math.sin(t * 0.7 + i));
      // 用连续量控制眨眼，避免定时器在无头渲染里把眼睛卡在闭眼
      const b = Math.sin(t * 0.55 + i * 1.7);
      ex.setValue('blink', b > 0.988 ? 1 : 0);
    }
    vrm.scene.position.y = Math.sin(t * 1.5 + i * 0.6) * 0.004;
    vrm.springBoneManager?.update(dt);
    vrm.update(dt);
  });

  renderer.render(scene, camera);
  frames += 1;
  acc += dt;
  if (acc >= 0.5) {
    const fps = Math.round(frames / acc);
    fpsEl.textContent = `${fps} fps`;
    fpsEl.style.color = fps >= 50 ? '#7fe07f' : fps >= 30 ? '#e8c060' : '#e06060';
    frames = 0;
    acc = 0;
  }
}
tick();

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});
