/**
 * 绑骨对照页：同一相机下渲染
 *   1) 减面后未绑骨的 qwen_low.glb（基准）
 *   2) 自动绑骨后的 qwen_rig.glb（rest / wave / walk）
 * 参数：?m=low|rig|both（默认 both）
 * 输出：POST 到 127.0.0.1:8765/shot?name=...
 */
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { ACTION_CLIPS, poseAt } from './src/stage3d/pose'

const hud = document.getElementById('hud') as HTMLDivElement
const canvas = document.getElementById('c') as HTMLCanvasElement
const W = 900, H = 1200
const q = new URLSearchParams(location.search)
const MODE = q.get('m') || 'both'

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true })
renderer.setPixelRatio(1)
renderer.setSize(W, H, false)
renderer.outputColorSpace = THREE.SRGBColorSpace

const scene = new THREE.Scene()
scene.background = new THREE.Color(0x14161c)

const cam = new THREE.PerspectiveCamera(28, W / H, 0.01, 100)
cam.position.set(0, 0.42, 2.6)
cam.lookAt(0, 0.34, -0.63)

scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 2.4))
const d1 = new THREE.DirectionalLight(0xffffff, 2.4); d1.position.set(1.4, 2.2, 2.6); scene.add(d1)
const d2 = new THREE.DirectionalLight(0xbfd4ff, 1.2); d2.position.set(-2, 1.2, 1.2); scene.add(d2)

const loader = new GLTFLoader()
const bones = new Map<string, THREE.Bone>()
const rest = new Map<string, THREE.Quaternion>()
let root: THREE.Object3D

function harden(root: THREE.Object3D) {
  root.traverse((o: any) => {
    if (o.isMesh || o.isSkinnedMesh) {
      const m = o.material
      const arr = Array.isArray(m) ? m : [m]
      for (const mm of arr) { mm.side = (q.get('ss') === 'front' ? THREE.FrontSide : THREE.DoubleSide); if (q.get('wf') === '1') { mm.wireframe = true }; mm.needsUpdate = true }
    }
    if (o.isBone) { bones.set(o.name, o); rest.set(o.name, o.quaternion.clone()) }
  })
}

/** 近景用：把相机瞄到某根骨骼（默认 0.35m 距离），便于逐部位放大验收 */
let modelH = 1
/** 近景：按“主导骨=name”的顶点在姿态下的重心来对准相机（骨骼世界坐标在混元件上不可靠） */
function aimAt(name: string, frac: number) {
  if (!cpuMesh || !cpuSkin) { const b = bones.get(name); if (!b) return; const p = new THREE.Vector3(); b.getWorldPosition(p); const d0 = modelH * frac; cam.position.set(p.x, p.y, p.z + d0); cam.lookAt(p.x, p.y, p.z); return }
  const g = cpuMesh.geometry
  const pos = g.attributes.position as THREE.BufferAttribute
  const si = cpuSkin.geometry.attributes.skinIndex as THREE.BufferAttribute
  const sw = cpuSkin.geometry.attributes.skinWeight as THREE.BufferAttribute
  const nm = cpuSkin.skeleton.bones.map((b: any) => b.name)
  const acc = new THREE.Vector3(); let n = 0
  for (let i = 0; i < pos.count; i++) {
    let bi = 0, bw = -1
    for (let k = 0; k < 4; k++) { const w = sw.getComponent(i, k); if (w > bw) { bw = w; bi = si.getComponent(i, k) } }
    if (nm[bi] !== name) continue
    acc.x += pos.getX(i); acc.y += pos.getY(i); acc.z += pos.getZ(i); n++
  }
  if (!n) return
  acc.multiplyScalar(1 / n).applyMatrix4(cpuMesh.matrixWorld)
  const dist = modelH * frac
  cam.position.set(acc.x, acc.y, acc.z + dist)
  cam.lookAt(acc.x, acc.y, acc.z)
  hud.textContent += `\naim ${name} n=${n} at (${acc.x.toFixed(2)},${acc.y.toFixed(2)},${acc.z.toFixed(2)})`
}

function frame(root: THREE.Object3D) {
  const box = new THREE.Box3().setFromObject(root)
  const c = box.getCenter(new THREE.Vector3())
  const s = box.getSize(new THREE.Vector3())
  const zf = parseFloat(q.get('zf') || '1.18')
  modelH = s.y
  const dist = s.y * 2.05 * zf
  cam.position.set(c.x, c.y, c.z + dist)
  cam.lookAt(c.x, c.y, c.z)
  hud.textContent = `h=${s.y.toFixed(3)} c=(${c.x.toFixed(2)},${c.y.toFixed(2)},${c.z.toFixed(2)})`
}

/** 混元绑骨导出的 GLB 里 inverseBindMatrices 是厘米尺度（尺度=100），
 *  而节点和网格是米，导致静置就炸。这里按当前世界矩阵重算一遍绑定矩阵。 */
function rebind(root: THREE.Object3D) {
  root.updateMatrixWorld(true)
  root.traverse((o: any) => {
    if (!o.isSkinnedMesh) return
    const sk: THREE.Skeleton = o.skeleton
    for (let i = 0; i < sk.bones.length; i++) {
      sk.boneInverses[i].copy(sk.bones[i].matrixWorld).invert()
    }
    o.bindMatrix.copy(o.matrixWorld)
    o.bindMatrixInverse.copy(o.matrixWorld).invert()
  })
}

/** 在 CPU 上按 three 的公式算一遍蒙皮，验证静置时是否等于原顶点 */
function checkSkin(root: THREE.Object3D) {
  let out = ''
  root.updateMatrixWorld(true)
  root.traverse((o: any) => {
    if (!o.isSkinnedMesh) return
    const g: THREE.BufferGeometry = o.geometry
    const pos = g.attributes.position as THREE.BufferAttribute
    const si = g.attributes.skinIndex as THREE.BufferAttribute
    const sw = g.attributes.skinWeight as THREE.BufferAttribute
    const bm = o.bindMatrix as THREE.Matrix4
    const bmi = o.bindMatrixInverse as THREE.Matrix4
    const mw = o.matrixWorld as THREE.Matrix4
    let maxd = 0
    const p = new THREE.Vector3(), v = new THREE.Vector3(), acc = new THREE.Vector3()
    const m = new THREE.Matrix4(), sk = new THREE.Matrix4()
    const n = Math.min(400, pos.count)
    for (let i = 0; i < n; i++) {
      p.fromBufferAttribute(pos, i)
      acc.set(0, 0, 0)
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(i, k)
        if (!w) continue
        const bi = si.getComponent(i, k)
        m.copy(o.skeleton.boneInverses[bi]).premultiply(o.skeleton.bones[bi].matrixWorld)
        v.copy(p).applyMatrix4(bm).applyMatrix4(m)
        acc.addScaledVector(v, w)
      }
      sk.multiplyMatrices(mw, bmi)
      acc.applyMatrix4(sk)
      const ref = p.clone().applyMatrix4(mw)
      maxd = Math.max(maxd, acc.distanceTo(ref))
    }
    out += `skin=${o.name} maxDeltaAtRest=${maxd.toFixed(4)} bones=${o.skeleton.bones.length}\n`
    out += `bindMatrix=I? ${bm.equals(new THREE.Matrix4())} meshWorld=I? ${mw.equals(new THREE.Matrix4())}\n`
  })
  fetch('http://127.0.0.1:8765/shot?name=report', { method: 'POST', mode: 'no-cors', body: out || 'no skinned mesh' })
}

/** CPU 蒙皮：把当前骨骼姿态烘到几何体上，绕开 GPU skinning，便于判断是不是渲染端的问题 */
let cpuMesh: THREE.Mesh | null = null
let cpuBase: Float32Array | null = null
let cpuSkin: any = null
function setupCpu(root: THREE.Object3D) {
  root.traverse((o: any) => {
    if (!o.isSkinnedMesh) return
    const g = o.geometry.clone()
    cpuBase = (o.geometry.attributes.position.array as Float32Array).slice()
    const m = new THREE.Mesh(g, o.material)
    m.frustumCulled = false
    o.parent.add(m)
    o.visible = false
    cpuMesh = m
    cpuSkin = o
  })
}
function bakePose() {
  if (!cpuMesh || !cpuBase || !cpuSkin) return
  const o = cpuSkin
  const g = cpuMesh.geometry as THREE.BufferGeometry
  const pos = g.attributes.position as THREE.BufferAttribute
  const arr = pos.array as Float32Array
  const si = o.geometry.attributes.skinIndex as THREE.BufferAttribute
  const sw = o.geometry.attributes.skinWeight as THREE.BufferAttribute
  const bm = o.bindMatrix as THREE.Matrix4
  const bmi = o.bindMatrixInverse as THREE.Matrix4
  const mw = o.matrixWorld as THREE.Matrix4
  const mats: THREE.Matrix4[] = o.skeleton.bones.map((b: THREE.Bone, i: number) =>
    new THREE.Matrix4().copy(o.skeleton.boneInverses[i]).premultiply(b.matrixWorld)
  )
  const p = new THREE.Vector3(), v = new THREE.Vector3(), acc = new THREE.Vector3()
  const sk = new THREE.Matrix4().multiplyMatrices(mw, bmi)
  for (let i = 0; i < pos.count; i++) {
    p.fromArray(cpuBase, i * 3)
    acc.set(0, 0, 0)
    for (let k = 0; k < 4; k++) {
      const w = sw.getComponent(i, k)
      if (!w) continue
      v.copy(p).applyMatrix4(bm).applyMatrix4(mats[si.getComponent(i, k)])
      acc.addScaledVector(v, w)
    }
    acc.applyMatrix4(bmi)
    arr[i * 3] = acc.x; arr[i * 3 + 1] = acc.y; arr[i * 3 + 2] = acc.z
  }
  pos.needsUpdate = true
  g.computeVertexNormals()
  g.computeBoundingSphere()
}

function diagPose(root: THREE.Object3D) {
  let out = ''
  root.updateMatrixWorld(true)
  root.traverse((o: any) => {
    if (!o.isSkinnedMesh) return
    const g = o.geometry
    const pos = g.attributes.position as THREE.BufferAttribute
    const si = g.attributes.skinIndex as THREE.BufferAttribute
    const sw = g.attributes.skinWeight as THREE.BufferAttribute
    const bm = o.bindMatrix as THREE.Matrix4
    const bmi = o.bindMatrixInverse as THREE.Matrix4
    const mw = o.matrixWorld as THREE.Matrix4
    const mats: THREE.Matrix4[] = o.skeleton.bones.map((b: THREE.Bone, i: number) =>
      new THREE.Matrix4().copy(o.skeleton.boneInverses[i]).premultiply(b.matrixWorld)
    )
    const p = new THREE.Vector3(), v = new THREE.Vector3(), acc = new THREE.Vector3()
    const sk = new THREE.Matrix4().multiplyMatrices(mw, bmi)
    let maxd = 0, wi = -1, cnt = 0
    let mnx = 1e9, mny = 1e9, mnz = 1e9, mxx = -1e9, mxy = -1e9, mxz = -1e9, far = 0
    const names = o.skeleton.bones.map((b: any) => b.name)
    for (let i = 0; i < pos.count; i++) {
      p.fromBufferAttribute(pos, i)
      acc.set(0, 0, 0)
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(i, k)
        if (!w) continue
        v.copy(p).applyMatrix4(bm).applyMatrix4(mats[si.getComponent(i, k)])
        acc.addScaledVector(v, w)
      }
      acc.applyMatrix4(sk)
      mnx = Math.min(mnx, acc.x); mny = Math.min(mny, acc.y); mnz = Math.min(mnz, acc.z)
      mxx = Math.max(mxx, acc.x); mxy = Math.max(mxy, acc.y); mxz = Math.max(mxz, acc.z)
      if (Math.abs(acc.x) > 1.5 || Math.abs(acc.y) > 1.5) far++
      const d = acc.distanceTo(p.clone().applyMatrix4(mw))
      if (d > 0.2) cnt++
      if (d > maxd) { maxd = d; wi = i }
    }
    out += `pose maxDisp=${maxd.toFixed(3)} over02=${cnt} worstV=${wi} far=${far}\n`
    out += `bbox ${mnx.toFixed(2)},${mny.toFixed(2)},${mnz.toFixed(2)} .. ${mxx.toFixed(2)},${mxy.toFixed(2)},${mxz.toFixed(2)}\n`
    const ws: string[] = []
    for (let k = 0; k < 4; k++) {
      const w = sw.getComponent(wi, k)
      if (w) ws.push(`${names[si.getComponent(wi, k)]}:${w.toFixed(2)}`)
    }
    out += `worst weights ${ws.join(' ')}\n`
    for (const bn of ['LeftArm', 'LeftForeArm', 'LeftHand']) {
      const bi = names.indexOf(bn)
      if (bi < 0) continue
      const m = mats[bi]
      const sc = Math.cbrt(Math.abs(m.determinant()))
      out += `${bn} skinScale=${sc.toFixed(3)} pos=${o.skeleton.bones[bi].getWorldPosition(new THREE.Vector3()).toArray().map((x: number) => x.toFixed(2)).join(',')}\n`
    }
  })
  fetch('http://127.0.0.1:8765/shot?name=report', { method: 'POST', mode: 'no-cors', body: out })
}

/** 整体位移/倾斜必须作用在“网格+骨架”共同的父节点上，转 root 骨无效 */
let holder: THREE.Group | null = null

/** 道具挂点：把任意 glb 挂到某根手骨上，跟着手一起动 */
let props: THREE.Object3D[] = []
async function attachProp(file: string, boneName: string, rotDeg: [number, number, number], scale: number, pos: [number, number, number]) {
  const b = bones.get(boneName)
  if (!b) { hud.textContent = 'no bone ' + boneName; return }
  const g = await new Promise<any>((res, rej) => loader.load('./models/' + file, res, undefined, rej))
  const o: THREE.Object3D = g.scene
  o.position.set(pos[0], pos[1], pos[2])
  o.rotation.set(THREE.MathUtils.degToRad(rotDeg[0]), THREE.MathUtils.degToRad(rotDeg[1]), THREE.MathUtils.degToRad(rotDeg[2]))
  o.scale.setScalar(scale)
  b.add(o)
  props.push(o)
}

/** 前臂自身轴向（rest 姿态下量的世界向量），用于"手腕绕前臂轴转"的标定 */
let foreAxis = { Left: new THREE.Vector3(), Right: new THREE.Vector3(), ready: false }
function measureForeAxis() {
  root.updateMatrixWorld(true)
  const pairs: Array<['Left' | 'Right', string, string]> = [['Left', 'LeftForeArm', 'LeftHand'], ['Right', 'RightForeArm', 'RightHand']]
  for (const [side, fn, hn] of pairs) {
    const fb = bones.get(fn), hb = bones.get(hn)
    if (!fb || !hb) return
    const fw = fb.getWorldPosition(new THREE.Vector3())
    const hw = hb.getWorldPosition(new THREE.Vector3())
    // 骨头 rest 时局部旋转是单位阵 ⇒ 它的局部坐标系 == 父节点坐标系。
    // 所以要把"世界里的前臂方向"换到父节点的旋转里去（去掉 root/模型的整体变换与缩放）。
    const inv = new THREE.Matrix4().copy(fb.parent!.matrixWorld).invert()
    const dir = hw.sub(fw).transformDirection(inv).normalize()
    foreAxis[side].copy(dir)
  }
  foreAxis.ready = true
  hud.textContent += `\nforeAxis L=${foreAxis.Left.toArray().map((v) => v.toFixed(3))} R=${foreAxis.Right.toArray().map((v) => v.toFixed(3))}`
}

function load(url: string, doRebind = false) {
  return new Promise<void>((res) => {
    loader.load(url, (g) => {
      root = g.scene
      scene.add(root)
      harden(root)
      holder = new THREE.Group()
      holder.name = 'holder'
      while (root.children.length) holder.add(root.children[0])
      root.add(holder)
      if (doRebind) rebind(root)
      if (q.get('bare') === '1') {
        const swaps: any[] = []
        root.traverse((o: any) => { if (o.isSkinnedMesh) swaps.push(o) })
        for (const sm of swaps) {
          const m = new THREE.Mesh(sm.geometry, sm.material)
          m.matrixAutoUpdate = true
          sm.parent.add(m)
          sm.visible = false
        }
      }
      checkSkin(root)
      if (q.get('bones') === '1') boneColors(root)
      if (q.get('cpu') === '1') setupCpu(root)
      if (q.get('hide')) {
        const hideIdx = q.get('hide')!.split(',').map(Number)
        let k = -1
        root.traverse((o: any) => { if (o.isSkinnedMesh) { k++; if (hideIdx.includes(k)) o.visible = false } })
      }
      measureForeAxis()
      frame(root)
      res()
    })
  })
}

/** 用主权重给顶点上色，直接看出每块肉跟着哪根骨 */
function boneColors(root: THREE.Object3D) {
  let map = ''
  root.traverse((o: any) => {
    if (!o.isSkinnedMesh) return
    const g = o.geometry
    const si = g.attributes.skinIndex as THREE.BufferAttribute
    const sw = g.attributes.skinWeight as THREE.BufferAttribute
    const n = g.attributes.position.count
    const col = new Float32Array(n * 3)
    const c = new THREE.Color()
    for (let i = 0; i < n; i++) {
      let best = 0, bw = -1
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(i, k)
        if (w > bw) { bw = w; best = si.getComponent(i, k) }
      }
      c.setHSL((best * 0.137) % 1, 0.75, 0.55)
      col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3))
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide }))
    o.parent.add(m)
    o.visible = false
    o.skeleton.bones.forEach((b: any, i: number) => {
      c.setHSL((i * 0.137) % 1, 0.75, 0.55)
      map += `${i}:${b.name}=#${c.getHexString()} `
    })
  })
  fetch('http://127.0.0.1:8765/shot?name=report', { method: 'POST', mode: 'no-cors', body: map })
}

/** 姿态拉丝诊断：按当前姿态算每条边的伸长，报最差的几条连同权重 */
function strainReport() {
  let out = ''
  root.updateMatrixWorld(true)
  root.traverse((o: any) => {
    if (!o.isSkinnedMesh) return
    const g = o.geometry
    const pos = g.attributes.position as THREE.BufferAttribute
    const idx = g.index as THREE.BufferAttribute
    const si = g.attributes.skinIndex as THREE.BufferAttribute
    const sw = g.attributes.skinWeight as THREE.BufferAttribute
    const bm = o.bindMatrix as THREE.Matrix4
    const bmi = o.bindMatrixInverse as THREE.Matrix4
    const mw = o.matrixWorld as THREE.Matrix4
    const names = o.skeleton.bones.map((b: any) => b.name)
    const mats = o.skeleton.bones.map((b: any, i: number) =>
      new THREE.Matrix4().copy(o.skeleton.boneInverses[i]).premultiply(b.matrixWorld))
    const n = pos.count
    const posed = new Float32Array(n * 3)
    const p = new THREE.Vector3(), v = new THREE.Vector3(), acc = new THREE.Vector3()
    const sk = new THREE.Matrix4().multiplyMatrices(mw, bmi)
    for (let i = 0; i < n; i++) {
      p.fromBufferAttribute(pos, i)
      acc.set(0, 0, 0)
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(i, k)
        if (!w) continue
        v.copy(p).applyMatrix4(bm).applyMatrix4(mats[si.getComponent(i, k)])
        acc.addScaledVector(v, w)
      }
      acc.applyMatrix4(bmi)
      posed[i * 3] = acc.x; posed[i * 3 + 1] = acc.y; posed[i * 3 + 2] = acc.z
    }
    const rows: { d: number; a: number; b: number }[] = []
    for (let t = 0; t < idx.count; t += 3) {
      for (let e = 0; e < 3; e++) {
        const a = idx.getX(t + e), b = idx.getX(t + (e + 1) % 3)
        const r0 = Math.hypot(pos.getX(a) - pos.getX(b), pos.getY(a) - pos.getY(b), pos.getZ(a) - pos.getZ(b))
        const r1 = Math.hypot(posed[a * 3] - posed[b * 3], posed[a * 3 + 1] - posed[b * 3 + 1], posed[a * 3 + 2] - posed[b * 3 + 2])
        rows.push({ d: Math.abs(r1 - r0) * 1000, a, b })
      }
    }
    rows.sort((x, y) => y.d - x.d)
    out += `top edges (${rows.length} total)\n`
    for (const r of rows.slice(0, 8)) {
      const wa: string[] = [], wb: string[] = []
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(r.a, k); if (w > 0.001) wa.push(`${names[si.getComponent(r.a, k)]}:${w.toFixed(2)}`)
        const w2 = sw.getComponent(r.b, k); if (w2 > 0.001) wb.push(`${names[si.getComponent(r.b, k)]}:${w2.toFixed(2)}`)
      }
      out += `  ${r.d.toFixed(1)}mm  A(${pos.getX(r.a).toFixed(3)},${pos.getY(r.a).toFixed(3)},${pos.getZ(r.a).toFixed(3)}) [${wa.join(' ')}]  B(${pos.getX(r.b).toFixed(3)},${pos.getY(r.b).toFixed(3)},${pos.getZ(r.b).toFixed(3)}) [${wb.join(' ')}]\n`
    }
  })
  fetch('http://127.0.0.1:8765/shot?name=strain', { method: 'POST', mode: 'no-cors', body: out })
}

const Z = new THREE.Vector3(0, 0, 1), X = new THREE.Vector3(1, 0, 0), Y = new THREE.Vector3(0, 1, 0)
const ANG = parseFloat(q.get('ang') || '1')
/** 头部限幅：Q 版脸是 2D 贴图画在 3D 头上，转动超 ±15° 必然露“平面脸” */
const HEAD_LIM = { x: 0.20, y: 0.26, z: 0.26 } // 弧度：俯仰 ±11.5°，左右/歪头 ±15°
function rot(name: string, axis: THREE.Vector3, ang: number) {
  const b = bones.get(name); if (!b) return
  let a = ang * ANG
  if (name === 'Head') {
    const lim = axis === X ? HEAD_LIM.x : axis === Y ? HEAD_LIM.y : HEAD_LIM.z
    a = Math.max(-lim, Math.min(lim, a))
  }
  b.rotateOnAxis(axis, a)
}
function resetPose() {
  for (const [n, q] of rest) bones.get(n)!.quaternion.copy(q)
  if (holder) { holder.rotation.set(0, 0, 0); holder.position.set(0, 0, 0) }
  for (const b of bones.values()) b.updateMatrixWorld(true)
}
function pose(k: string) {
  resetPose()
  if (k === 'wave') {
    const only = q.get('only') || ''
    const sgn = parseFloat(q.get('wz') || '1.5')
    if (!only || only.includes('arm')) rot('LeftArm', Z, sgn)
    if (!only || only.includes('fore')) rot('LeftForeArm', Z, sgn * 0.233)
    if (!only || only.includes('head')) { rot('Head', Z, 0.10); rot('Head', Y, 0.14) }
  }
  if (k === 'walk') {
    rot('LeftUpLeg', X, 0.55); rot('RightUpLeg', X, -0.55)
    rot('LeftArm', X, -0.45); rot('RightArm', X, 0.45)
  }
  if (k === 'armsup') {
    rot('LeftArm', Z, 2.0); rot('RightArm', Z, -2.0)
    rot('LeftForeArm', Z, 0.5); rot('RightForeArm', Z, -0.5)
    rot('Head', Z, -0.12)
  }
  if (k === 'legwide') {
    rot('LeftUpLeg', X, 0.9); rot('RightUpLeg', X, -0.9)
    rot('LeftArm', X, -1.2); rot('RightArm', X, 1.2)
    rot('Head', Z, 0.35)
  }
  if (k === 'twist') {
    rot('Spine2', Y, 0.6); rot('Spine1', Y, 0.3); rot('Head', Y, -0.5)
    rot('LeftArm', X, -1.0); rot('RightArm', X, 0.6)
  }
  if (k === 'lookl') { rot('Spine2', Y, 0.06); rot('Head', Y, 0.26); rot('Head', Z, 0.05) }
  if (k === 'lookr') { rot('Spine2', Y, -0.06); rot('Head', Y, -0.26); rot('Head', Z, -0.05) }
  if (k === 'lookup') { rot('Head', X, 0.16); rot('Head', Y, 0.04) }
  if (k === 'handfix') {
    const hx = parseFloat(q.get('hx') || '0'), hy = parseFloat(q.get('hy') || '0'), hz = parseFloat(q.get('hz') || '0')
    for (const s of ['Left', 'Right']) {
      rot(s + 'Hand', X, hx); rot(s + 'Hand', Y, hy); rot(s + 'Hand', Z, hz)
    }
  }
  if (k === 'handdown') {
    const hx = parseFloat(q.get('hx') || '0'), hy = parseFloat(q.get('hy') || '0'), hz = parseFloat(q.get('hz') || '0')
    rot('LeftArm', Z, 1.5); rot('RightArm', Z, -1.5)
    for (const s of ['Left', 'Right']) {
      rot(s + 'Hand', X, hx); rot(s + 'Hand', Y, hy); rot(s + 'Hand', Z, hz)
    }
  }
  if (k === 'armdown') {
    const az = parseFloat(q.get('az') || '0.75')
    const fx = parseFloat(q.get('fx') || '0'), fy = parseFloat(q.get('fy') || '0'), fz = parseFloat(q.get('fz') || '0')
    rot('LeftArm', Z, -az); rot('RightArm', Z, az)
    for (const s of ['Left', 'Right']) {
      rot(s + 'ForeArm', X, fx); rot(s + 'ForeArm', Y, fy); rot(s + 'ForeArm', Z, fz)
    }
  }
  if (k === 'bluff') {
    rot('RightArm', Z, 0.907); rot('RightForeArm', Z, 0.384)
    rot('Head', Z, 0.157); rot('Spine2', Y, -0.105)
  }
  if (k === 'clipnow') {
    // 直接套生产姿态库的 clip，验证 pose.ts 里的数值在真实骨骼上长什么样
    const id = q.get('id') || 'pray_shield'
    const clip = ACTION_CLIPS[id] || ACTION_CLIPS['pray_shield']
    const ms = parseFloat(q.get('t2') || '0')
    const p = poseAt(clip, ms)
    const fxo = q.get('fxo')
    const azo = q.get('azo')
    for (const br of p.bones) {
      const b = bones.get(br.bone)
      if (!b) continue
      let radians = br.radians
      if (fxo !== null && br.bone.endsWith('ForeArm') && br.axis === 'x') radians = parseFloat(fxo)
      if (azo !== null && br.bone.endsWith('Arm') && br.axis === 'z') radians = Math.sign(br.radians) * parseFloat(azo)
      const axis = br.axis === 'x' ? X : br.axis === 'y' ? Y : Z
      b.rotateOnAxis(axis, radians)
    }
    // 手腕绕前臂自身轴旋转（标定用）：tw=角度（度），左右同号
    const tw = parseFloat(q.get('tw') || '0')
    if (tw && foreAxis.ready) {
      const rad = (tw * Math.PI) / 180
      bones.get('LeftForeArm')?.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(foreAxis.Left, rad))
      bones.get('RightForeArm')?.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(foreAxis.Right, rad))
    }
  }
  if (k === 'localarm') {
    // 复刻 actor.ts 的乘法顺序：restQuat * Euler(delta)，验证局部轴向
    const ax = parseFloat(q.get('ax') || '0'), ay = parseFloat(q.get('ay') || '0'), az = parseFloat(q.get('az') || '0')
    const e = new THREE.Euler(ax, ay, az, 'XYZ')
    for (const s of ['Left', 'Right']) {
      const b = bones.get(s + 'Arm'); if (!b) continue
      b.quaternion.multiply(new THREE.Quaternion().setFromEuler(e))
    }
  }
  if (k === 'armz') {
    // 肩/肘都用局部 Z（镜像取反），找“手臂收到身侧”的组合
    const a = parseFloat(q.get('a') || '-0.75'), f = parseFloat(q.get('f') || '0')
    const L = bones.get('LeftArm'), R = bones.get('RightArm')
    const LF = bones.get('LeftForeArm'), RF = bones.get('RightForeArm')
    L?.rotateOnAxis(Z, a); R?.rotateOnAxis(Z, -a)
    if (f) { LF?.rotateOnAxis(Z, f); RF?.rotateOnAxis(Z, -f) }
  }
  if (k === 'armx') {
    // 双臂同向 X（前后摆），验证 grok 待机“手放到马尾前面”
    const a = parseFloat(q.get('a') || '-0.35'), f = parseFloat(q.get('f') || '0')
    for (const s of ['Left', 'Right']) {
      bones.get(s + 'Arm')?.rotateOnAxis(X, a)
      if (f) bones.get(s + 'ForeArm')?.rotateOnAxis(X, f)
    }
  }
  if (k === 'foreonly') {
    const fa = parseFloat(q.get('fa') || '0'), fz = parseFloat(q.get('fz2') || '0')
    const LF = bones.get('LeftForeArm'), RF = bones.get('RightForeArm')
    if (fa) { LF?.rotateOnAxis(X, fa); RF?.rotateOnAxis(X, fa) }
    if (fz) { LF?.rotateOnAxis(Z, fz); RF?.rotateOnAxis(Z, -fz) }
  }
  if (k === 'shz') {
    const a = parseFloat(q.get('a') || '0.17')
    bones.get('LeftShoulder')?.rotateOnAxis(Z, a)
    bones.get('RightShoulder')?.rotateOnAxis(Z, -a)
  }
  if (k === 'sharm') {
    const sh = parseFloat(q.get('sh') || '-0.17'), ar = parseFloat(q.get('ar') || '-0.35')
    bones.get('LeftShoulder')?.rotateOnAxis(Z, sh)
    bones.get('RightShoulder')?.rotateOnAxis(Z, -sh)
    bones.get('LeftArm')?.rotateOnAxis(Z, ar)
    bones.get('RightArm')?.rotateOnAxis(Z, -ar)
  }
  if (k === 'bothfront') {
    const ax = parseFloat(q.get('ax') || '-0.6'), fx = parseFloat(q.get('fx') || '-0.3')
    rot('LeftArm', X, ax); rot('RightArm', X, ax)
    rot('LeftForeArm', X, fx); rot('RightForeArm', X, fx)
  }
  if (k === 'nod') { rot('Head', X, -0.18); rot('Spine1', X, -0.03) }
  if (k === 'tilt') { rot('Head', Z, 0.24); rot('Head', Y, 0.08) }
  if (k === 'idlelean') { rot('Spine1', X, 0.04); rot('Spine2', Z, 0.05); rot('Head', Z, 0.07); rot('Head', X, 0.04) }
  if (k === 'swing') {
    // 剑从上举挥到斜下：大臂前抬 + 手腕带剑 + 躯干小幅度配合（头仍限幅）
    rot('Spine2', Y, -0.18); rot('Spine1', Y, -0.08)
    rot('RightArm', X, -1.9); rot('RightArm', Z, -0.35)
    rot('RightForeArm', X, -0.5)
    rot('Head', Y, -0.10)
    rot('LeftUpLeg', X, 0.18); rot('RightUpLeg', X, -0.14)
  }
  if (k === 'swingdown') {
    rot('Spine2', Y, 0.22); rot('Spine1', Y, 0.10)
    rot('RightArm', X, 0.55); rot('RightArm', Z, -0.55)
    rot('RightForeArm', X, 0.25)
    rot('Head', Y, 0.08); rot('Head', X, -0.10)
    rot('LeftUpLeg', X, -0.16); rot('RightUpLeg', X, 0.20)
  }
  if (k === 'guard') {
    rot('RightArm', X, -1.15); rot('RightArm', Z, -0.30)
    rot('RightForeArm', X, -0.85)
    rot('LeftArm', X, -0.75); rot('LeftArm', Z, 0.55)
    rot('Head', X, -0.06)
  }
  if (k === 'dragtilt') {
    if (holder) { holder.rotation.set(0.22, 0, 0.10); holder.position.set(0, 0.02, 0) }
    rot('LeftArm', Z, 1.5); rot('RightArm', Z, -1.5)
    rot('LeftUpLeg', X, 0.30); rot('RightUpLeg', X, 0.16)
    rot('LeftLeg', X, -0.45); rot('RightLeg', X, -0.22)
    rot('Head', Z, -0.12)
  }
  if (k === 'dragged') {
    rot('root', X, 0.22)
    rot('LeftArm', Z, 2.5); rot('RightArm', Z, -2.5)
    rot('LeftForeArm', Z, 0.35); rot('RightForeArm', Z, -0.35)
    rot('LeftUpLeg', X, 0.35); rot('RightUpLeg', X, 0.12)
    rot('LeftLeg', X, -0.55); rot('RightLeg', X, -0.30)
    rot('Head', Y, 0.18); rot('Head', Z, -0.10)
  }
  // ===== 第三方复核第二组（渲染/姿态/尺寸）追加：仅新增条目，未改动上方任何已有姿态 =====
  // rv_ 前缀别名：旋转逻辑与同名基础姿态完全一致，仅为让截图名带 rv_、避免覆盖 _setup_logs 旧图
  if (k === 'rv_rest') {
    // 等同 rest：resetPose() 后无额外旋转
  }
  if (k === 'rv_wave') {
    rot('LeftArm', Z, 1.5)
    rot('LeftForeArm', Z, 1.5 * 0.233)
    rot('Head', Z, 0.10); rot('Head', Y, 0.14)
  }
  if (k === 'rv_armsup') {
    rot('LeftArm', Z, 2.0); rot('RightArm', Z, -2.0)
    rot('LeftForeArm', Z, 0.5); rot('RightForeArm', Z, -0.5)
    rot('Head', Z, -0.12)
  }
  if (k === 'rv_legwide') {
    rot('LeftUpLeg', X, 0.9); rot('RightUpLeg', X, -0.9)
    rot('LeftArm', X, -1.2); rot('RightArm', X, 1.2)
    rot('Head', Z, 0.35)
  }
  if (k === 'rv_twist') {
    rot('Spine2', Y, 0.6); rot('Spine1', Y, 0.3); rot('Head', Y, -0.5)
    rot('LeftArm', X, -1.0); rot('RightArm', X, 0.6)
  }
  if (k === 'rv_dragtilt') {
    if (holder) { holder.rotation.set(0.22, 0, 0.10); holder.position.set(0, 0.02, 0) }
    rot('LeftArm', Z, 1.5); rot('RightArm', Z, -1.5)
    rot('LeftUpLeg', X, 0.30); rot('RightUpLeg', X, 0.16)
    rot('LeftLeg', X, -0.45); rot('RightLeg', X, -0.22)
    rot('Head', Z, -0.12)
  }
  // 自加极端姿态 1：双臂上抬约 150°（2.62rad，自下垂位计），前臂保持伸直、头不转
  if (k === 'rv_arm150') {
    rot('LeftArm', Z, 2.62); rot('RightArm', Z, -2.62)
  }
  // 自加极端姿态 2：左右腿侧劈各约 70°（±1.22rad 绕 Z 轴，直腿、手臂自然下垂）
  if (k === 'rv_split70') {
    rot('LeftUpLeg', Z, 1.22); rot('RightUpLeg', Z, -1.22)
  }
  // 道具链路复核用：右手持剑的三个姿态（rest 下垂 / guard 前抬 / swing 高举），逻辑同已有条目
  if (k === 'rv_prop_rest') {
    // 等同 rest：resetPose() 后无额外旋转，剑随右手自然下垂
  }
  if (k === 'rv_prop_guard') {
    rot('RightArm', X, -1.15); rot('RightArm', Z, -0.30)
    rot('RightForeArm', X, -0.85)
    rot('Head', X, -0.06)
  }
  if (k === 'rv_prop_swing') {
    rot('Spine2', Y, -0.18); rot('Spine1', Y, -0.08)
    rot('RightArm', X, -1.9); rot('RightArm', Z, -0.35)
    rot('RightForeArm', X, -0.5)
    rot('Head', Y, -0.10)
    rot('LeftUpLeg', X, 0.18); rot('RightUpLeg', X, -0.14)
  }
  // ===== 第三轮 v3 复验追加：v3_ 前缀条目，旋转与 rv_ 同名姿态完全一致，仅新增、未改上方任何条目 =====
  if (k === 'v3_rest') {
    // 等同 rest：resetPose() 后无额外旋转
  }
  if (k === 'v3_wave') {
    rot('LeftArm', Z, 1.5)
    rot('LeftForeArm', Z, 1.5 * 0.233)
    rot('Head', Z, 0.10); rot('Head', Y, 0.14)
  }
  if (k === 'v3_dragtilt') {
    if (holder) { holder.rotation.set(0.22, 0, 0.10); holder.position.set(0, 0.02, 0) }
    rot('LeftArm', Z, 1.5); rot('RightArm', Z, -1.5)
    rot('LeftUpLeg', X, 0.30); rot('RightUpLeg', X, 0.16)
    rot('LeftLeg', X, -0.45); rot('RightLeg', X, -0.22)
    rot('Head', Z, -0.12)
  }
  if (k === 'v3_armsup') {
    rot('LeftArm', Z, 2.0); rot('RightArm', Z, -2.0)
    rot('LeftForeArm', Z, 0.5); rot('RightForeArm', Z, -0.5)
    rot('Head', Z, -0.12)
  }
  if (k === 'v3_arm150') {
    rot('LeftArm', Z, 2.62); rot('RightArm', Z, -2.62)
  }
  if (k === 'v3_split70') {
    rot('LeftUpLeg', Z, 1.22); rot('RightUpLeg', Z, -1.22)
  }
  if (k === 'v3_prop_rest') {
    // 等同 rest：剑随右手自然下垂
  }
  if (k === 'v3_prop_guard') {
    rot('RightArm', X, -1.15); rot('RightArm', Z, -0.30)
    rot('RightForeArm', X, -0.85)
    rot('Head', X, -0.06)
  }
  if (k === 'v3_prop_swing') {
    rot('Spine2', Y, -0.18); rot('Spine1', Y, -0.08)
    rot('RightArm', X, -1.9); rot('RightArm', Z, -0.35)
    rot('RightForeArm', X, -0.5)
    rot('Head', Y, -0.10)
    rot('LeftUpLeg', X, 0.18); rot('RightUpLeg', X, -0.14)
  }
  for (const b of bones.values()) b.updateMatrixWorld(true)
}
async function shot(name: string) {
  renderer.render(scene, cam)
  const body = renderer.domElement.toDataURL('image/png')
  // 8765 的本地截图服务不是每次都在跑；失败不能把整页的渲染流程打断
  // （以前 await fetch 抛错 → run() 直接进 catch，后面的 add 姿态一个都没渲到）。
  try {
    await fetch(`http://127.0.0.1:8765/shot?name=${name}`, { method: 'POST', mode: 'no-cors', body })
  } catch {
    /* 没有本地服务就只留 canvas，外层用 toDataURL 取图 */
  }
}

async function run() {
  if (MODE === 'fbx') {
    const { FBXLoader } = await import('three/examples/jsm/loaders/FBXLoader.js')
    const g = await new Promise<any>((res, rej) => new FBXLoader().load('./models/' + (q.get('f') || 'qwen_rig_full.fbx'), res, undefined, rej))
    root = g
    scene.add(root)
    harden(root)
    checkSkin(root)
    frame(root)
    renderer.render(scene, cam)
    await shot('cmp-fbx-rest')
    hud.textContent = 'DONE'
    document.title = 'DONE'
    return
  }
  if (MODE === 'low' || MODE === 'both') {
    await load('./models/qwen_low.glb')
    renderer.render(scene, cam)
    await shot('cmp-low')
    scene.remove(root)
  }
  if (MODE === 'rig' || MODE === 'both') {
    await load('./models/' + (q.get('f') || 'qwen_rig.glb'), q.get('rebind') === '1')
    const pf = q.get('prop')
    if (pf) {
      const rv = (q.get('pr') || '0,0,0').split(',').map(Number)
      const pv = (q.get('pp') || '0,0,0').split(',').map(Number)
      await attachProp(pf, q.get('hand') || 'RightHand', [rv[0], rv[1], rv[2]], parseFloat(q.get('ps') || '1'), [pv[0], pv[1], pv[2]])
      frame(root)
    }
    const one = q.get('one')
    const loopPoses = one ? [one] : ['rest', 'wave', 'walk']
    for (const k of loopPoses) {
      pose(k)
      if (k === 'wave' && q.get('diag') === '1') diagPose(root)
      if (k === 'wave' && q.get('strain') === '1') strainReport()
      bakePose()
      if (q.get('aim')) aimAt(q.get('aim')!, parseFloat(q.get('adist') || '0.35'))
      renderer.render(scene, cam)
      await shot(`cmp-rig-${k}`)
    }
    const extra = (q.get('add') || '').split(',').filter(Boolean)
    for (const k of extra) {
      pose(k)
      bakePose()
      if (q.get('aim')) aimAt(q.get('aim')!, parseFloat(q.get('adist') || '0.35'))
      renderer.render(scene, cam)
      await shot(`cmp-rig-${k}`)
    }
  }
  hud.textContent = 'DONE'
  document.title = 'DONE'
}
run().catch((e) => {
  fetch('http://127.0.0.1:8765/shot?name=report', { method: 'POST', mode: 'no-cors', body: 'ERR: ' + (e && e.stack ? e.stack : String(e)) })
  hud.textContent = 'ERR ' + e
})
