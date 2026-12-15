/**
 * vrm-demo.ts — 3D 路线验证页。
 * ?n=6 时同屏加载 6 个 VRM，用来测"六人同台"的真实帧率。
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, type VRM } from '@pixiv/three-vrm';

const COUNT = Math.max(1, Math.min(8, Number(new URLSearchParams(location.search).get('n') ?? '1')));
const hud = document.getElementById('hud') as HTMLDivElement;
const fpsEl = document.getElementById('fps') as HTMLDivElement;
const log = (s: string): void => {
  hud.textContent += `\n${s}`;
};

const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.setClearAlpha(0);
renderer.outputColorSpace = THREE.SRGBColorSpace;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(30, innerWidth / innerHeight, 0.1, 40);

scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 2.2));
const key = new THREE.DirectionalLight(0xffffff, 1.6);
key.position.set(0.6, 2.0, 1.4);
scene.add(key);

const vrms: VRM[] = [];
const SPACING = 0.62;
const loader = new GLTFLoader().register((parser) => new VRMLoaderPlugin(parser));

function frameAll(): void {
  const box = new THREE.Box3();
  for (const v of vrms) box.expandByObject(v.scene);
  if (box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const dist = Math.max(size.x * 0.62, size.y * 0.72) + 0.6;
  camera.position.set(center.x, center.y + size.y * 0.16, dist);
  camera.lookAt(center.x, center.y + size.y * 0.16, 0);
}

let pending = COUNT;
for (let i = 0; i < COUNT; i++) {
  const x = (i - (COUNT - 1) / 2) * SPACING;
  loader.load(
    './models/VRM1_Constraint_Twist_Sample.vrm',
    (gltf) => {
      const vrm = gltf.userData.vrm as VRM;
      VRMUtils.removeUnnecessaryVertices(gltf.scene);
      VRMUtils.combineSkeletons(gltf.scene);
      vrm.scene.traverse((o) => {
        o.frustumCulled = false;
      });
      vrm.scene.position.x = x;
      vrm.scene.rotation.y = -0.18 + i * 0.072;
      scene.add(vrm.scene);
      vrms.push(vrm);

      if (i === 0) {
        const head = vrm.humanoid?.getNormalizedBoneNode('head');
        const exps = Object.keys(vrm.expressionManager?.expressionMap ?? {});
        log(`载入 ${COUNT} 个，单人高 ${new THREE.Box3().setFromObject(vrm.scene).getSize(new THREE.Vector3()).y.toFixed(2)} m`);
        log(`骨骼: ${head ? 'head 有' : 'head 无'}`);
        log(`表情: ${exps.slice(0, 8).join(', ')}`);
        log(`springBone: ${vrm.springBoneManager ? '有' : '无'}`);
      }
      pending -= 1;
      if (pending === 0) frameAll();
    },
    undefined,
    (err) => log(`载入失败: ${String(err)}`),
  );
}

const clock = new THREE.Clock();
let fpsFrames = 0;
let fpsAcc = 0;
const blink: number[] = Array.from({ length: COUNT }, () => Math.random() * 3);

function animate(): void {
  requestAnimationFrame(animate);
  const dt = clock.getDelta();
  const t = clock.elapsedTime;

  vrms.forEach((vrm, i) => {
    blink[i] -= dt;
    if (blink[i] < 0) {
      vrm.expressionManager?.setValue('blink', 1);
      setTimeout(() => vrm.expressionManager?.setValue('blink', 0), 110);
      blink[i] = 2.6 + Math.random() * 3.6;
    }
    // 全员持续张嘴：最坏情况，六个人同时在说话
    vrm.expressionManager?.setValue('aa', 0.3 + 0.4 * Math.abs(Math.sin(t * 7 + i)));
    vrm.scene.position.y = Math.sin(t * 1.6 + i) * 0.004;
    vrm.springBoneManager?.update(dt);
    vrm.update(dt);
  });

  renderer.render(scene, camera);

  fpsFrames += 1;
  fpsAcc += dt;
  if (fpsAcc >= 0.5) {
    const fps = Math.round(fpsFrames / fpsAcc);
    fpsEl.textContent = `${fps} fps`;
    fpsEl.style.color = fps >= 50 ? '#0a7' : fps >= 30 ? '#c80' : '#c00';
    fpsFrames = 0;
    fpsAcc = 0;
  }
}
animate();

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});
