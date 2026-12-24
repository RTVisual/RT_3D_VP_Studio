/* RT 3D VP Studio v0.7.1 — video-model conditioning helpers
 *
 *  - OpenPose COCO-18 keypoints (+ standard controlnet_aux drawing) from the OMNICAM humanoid rig
 *  - Per-shot locked depth range (no per-frame renormalisation → no flicker), measured from real pixels
 *  - Scene probe: exact per-frame camera matrices, per-object 2D boxes / centers / visibility,
 *    and OpenPose keypoints, returned with every Shots out render so Python never re-evaluates the scene.
 */

import { modelBox } from './codemodel_kit.js?v=0.9.3&r=2';

export const COCO18_NAMES = [
  'nose', 'neck', 'r_shoulder', 'r_elbow', 'r_wrist', 'l_shoulder', 'l_elbow', 'l_wrist',
  'r_hip', 'r_knee', 'r_ankle', 'l_hip', 'l_knee', 'l_ankle', 'r_eye', 'l_eye', 'r_ear', 'l_ear'
];
// controlnet_aux / OpenPose body limb sequence (0-indexed) and colours
const OP_LIMBS = [
  [1, 2], [1, 5], [2, 3], [3, 4], [5, 6], [6, 7], [1, 8], [8, 9], [9, 10],
  [1, 11], [11, 12], [12, 13], [1, 0], [0, 14], [14, 16], [0, 15], [15, 17]
];
const OP_COLORS = [
  [255, 0, 0], [255, 85, 0], [255, 170, 0], [255, 255, 0], [170, 255, 0], [85, 255, 0],
  [0, 255, 0], [0, 255, 85], [0, 255, 170], [0, 255, 255], [0, 170, 255], [0, 85, 255],
  [0, 0, 255], [85, 0, 255], [170, 0, 255], [255, 0, 255], [255, 0, 170], [255, 0, 85]
];
const NON_RENDER_TYPES = new Set([
  'camera', 'camera_ref', 'light', 'grid', 'null', 'camera_trajectory_curve',
  'trajectory_control_point', 'trajectory_tangent_handle', 'camera_bg'
]);

class VPConditioningModule {
  // ---------------------------------------------------------------- OpenPose
  /** World-space COCO-18 joints for a humanoid record, or null when the rig is not humanoid. */
  getOpenPoseJoints3D(rec) {
    const THREE = this.THREE;
    if (!rec || !Array.isArray(rec.bones) || rec.bones.length === 0 || typeof this.mapHumanoidRigBones !== 'function') return null;
    const rig = this.mapHumanoidRigBones(rec) || {};
    if (!rig.head || !rig.leftUpperArm || !rig.rightUpperArm || !rig.leftUpperLeg || !rig.rightUpperLeg) return null;
    (rec.rig || rec.mesh)?.updateMatrixWorld(true);
    const wp = (slot) => (rig[slot] ? rig[slot].getWorldPosition(new THREE.Vector3()) : null);
    const head = wp('head');
    const lSh = wp('leftUpperArm');
    const rSh = wp('rightUpperArm');
    const lHip = wp('leftUpperLeg');
    const rHip = wp('rightUpperLeg');
    const hips = wp('hips') || lHip.clone().add(rHip).multiplyScalar(0.5);
    const neck = lSh.clone().add(rSh).multiplyScalar(0.5);
    const up = head.clone().sub(hips);
    if (up.lengthSq() < 1e-8) return null;
    up.normalize();
    const right = rSh.clone().sub(lSh); // character's own right side
    const s = Math.max(1e-3, right.length());
    right.normalize();
    const fwd = new THREE.Vector3().crossVectors(up, right).normalize();
    const faceC = head.clone().addScaledVector(up, 0.30 * s);
    const at = (base, u, f, r) => base.clone().addScaledVector(up, u * s).addScaledVector(fwd, f * s).addScaledVector(right, r * s);
    const j = new Array(18).fill(null);
    j[0] = at(faceC, 0.0, 0.28, 0.0);
    j[1] = neck;
    j[2] = rSh; j[3] = wp('rightLowerArm'); j[4] = wp('rightHand');
    j[5] = lSh; j[6] = wp('leftLowerArm'); j[7] = wp('leftHand');
    j[8] = rHip; j[9] = wp('rightLowerLeg'); j[10] = wp('rightFoot');
    j[11] = lHip; j[12] = wp('leftLowerLeg'); j[13] = wp('leftFoot');
    j[14] = at(faceC, 0.10, 0.22, 0.09);
    j[15] = at(faceC, 0.10, 0.22, -0.09);
    j[16] = at(faceC, 0.0, 0.0, 0.22);
    j[17] = at(faceC, 0.0, 0.0, -0.22);
    return { joints: j, fwd, right, faceC };
  }

  /** OpenPose person dict ({pose_keypoints_2d:[x,y,c]*18}) in pixel coordinates for `camMesh`. */
  projectOpenPosePerson(j3, camMesh, W, H) {
    const THREE = this.THREE;
    const camPos = camMesh.getWorldPosition(new THREE.Vector3());
    const toCam = camPos.clone().sub(j3.faceC).normalize();
    const facing = j3.fwd.dot(toCam);
    const sideR = j3.right.dot(toCam);
    const kp = [];
    const viewMat = camMesh.matrixWorldInverse;
    for (let i = 0; i < 18; i++) {
      const p = j3.joints[i];
      if (!p) { kp.push(0, 0, 0); continue; }
      const camSpace = p.clone().applyMatrix4(viewMat);
      const ndc = p.clone().project(camMesh);
      const x = (ndc.x + 1) * 0.5 * W;
      const y = (1 - ndc.y) * 0.5 * H;
      let c = (camSpace.z < 0 && x >= 0 && x < W && y >= 0 && y < H) ? 1 : 0;
      if ((i === 0 || i === 14 || i === 15) && facing < -0.15) c = 0; // face turned away
      if (i === 16 && sideR < -0.55) c = 0; // far-side ears
      if (i === 17 && sideR > 0.55) c = 0;
      kp.push(c ? x : 0, c ? y : 0, c);
    }
    return { pose_keypoints_2d: kp };
  }

  collectOpenPosePeople(camMesh, W, H) {
    const people = [];
    for (const [, rec] of this.sceneManager.sceneObjects.entries()) {
      if (!rec || rec.parentId) continue;
      const root = rec.rig || rec.mesh;
      if (!root || !root.visible || !Array.isArray(rec.bones) || rec.bones.length === 0) continue;
      const j3 = this.getOpenPoseJoints3D(rec);
      if (!j3) continue;
      const person = this.projectOpenPosePerson(j3, camMesh, W, H);
      person.object_id = rec.data?.id || null;
      person.name = rec.data?.name || null;
      people.push(person);
    }
    return people;
  }

  /** Standard OpenPose rendering (controlnet_aux draw_bodypose): black canvas, 0.6-dimmed limbs, full-colour joints. */
  drawOpenPoseToCtx(ctx, people, W, H) {
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, W, H);
    const sc = Math.max(1, Math.min(W, H) / 512);
    const stick = 4 * sc;
    for (const person of people) {
      const k = person.pose_keypoints_2d;
      for (let li = 0; li < OP_LIMBS.length; li++) {
        const [a, b] = OP_LIMBS[li];
        if (!k[a * 3 + 2] || !k[b * 3 + 2]) continue;
        const ax = k[a * 3], ay = k[a * 3 + 1], bx = k[b * 3], by = k[b * 3 + 1];
        const mx = (ax + bx) / 2, my = (ay + by) / 2;
        const len = Math.hypot(ax - bx, ay - by) / 2;
        const ang = Math.atan2(by - ay, bx - ax);
        const col = OP_COLORS[li];
        ctx.fillStyle = `rgb(${Math.floor(col[0] * 0.6)},${Math.floor(col[1] * 0.6)},${Math.floor(col[2] * 0.6)})`;
        ctx.beginPath();
        ctx.ellipse(mx, my, Math.max(0.5, len), stick, ang, 0, Math.PI * 2);
        ctx.fill();
      }
      for (let i = 0; i < 18; i++) {
        if (!k[i * 3 + 2]) continue;
        const col = OP_COLORS[i];
        ctx.fillStyle = `rgb(${col[0]},${col[1]},${col[2]})`;
        ctx.beginPath();
        ctx.arc(k[i * 3], k[i * 3 + 1], 4 * sc, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // ---------------------------------------------------------------- depth
  /** Ensure the shared depth material uniforms exist (mode/pack added in v0.7.1). */
  ensureDepthUniforms() {
    const sm = this.sceneManager;
    if (!sm.depthRangeUniforms) {
      sm.depthRangeUniforms = { uDepthNear: { value: 0.8 }, uDepthFar: { value: 32.0 } };
    }
    const u = sm.depthRangeUniforms;
    if (!u.uDepthMode) u.uDepthMode = { value: 0.0 };
    if (!u.uDepthPack) u.uDepthPack = { value: 0.0 };
    return u;
  }

  /** Measure the visible depth span of the given camera poses by rendering packed metric depth at low resolution. */
  async measureVisibleDepthRange(cameraPoses, renderOneFrame) {
    const THREE = this.THREE;
    const sm = this.sceneManager;
    const r = sm.renderer;
    const u = this.ensureDepthUniforms();
    const saved = { near: u.uDepthNear.value, far: u.uDepthFar.value, mode: u.uDepthMode.value, pack: u.uDepthPack.value };
    const pw = 160, ph = 90;
    if (!this._depthProbeRT || this._depthProbeRT.width !== pw) {
      // 0.8.7: THREE.RenderTarget also works on the WebGPU renderer (WebGLRenderTarget is its WebGL subclass)
      this._depthProbeRT = new (r.isWebGPURenderer ? THREE.RenderTarget : THREE.WebGLRenderTarget)(pw, ph, {
        minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
        format: THREE.RGBAFormat, type: THREE.UnsignedByteType, depthBuffer: true
      });
    }
    let buf = new Uint8Array(pw * ph * 4);
    let maxZ = 0;
    const zs = [];
    for (const pose of cameraPoses) {
      const camMesh = renderOneFrame(pose);
      if (!camMesh) continue;
      const farLimit = Math.max(1, Math.min(camMesh.far || 1000, 2000));
      sm._lockedDepthRange = { near: 0.01, far: farLimit };
      u.uDepthNear.value = 0.01; u.uDepthFar.value = farLimit; u.uDepthMode.value = 2.0; u.uDepthPack.value = 1.0;
      sm.setOffscreenPassMaterialMode('depth', camMesh);
      sm.setSplatPassMode?.('depth');
      await sm.prepareGaussianSplats?.(camMesh);
      const prevAspect = camMesh.aspect;
      r.setRenderTarget(this._depthProbeRT);
      r.setClearColor(0x000000, 1.0);
      r.clear(true, true, false);
      // like the depth pass itself: no fog (it mixes the packed depth with the fog colour) and no background — a
      // scene module re-applies both in every update
      const fog = sm.scene.fog, bg = sm.scene.background, bgNode = sm.scene.backgroundNode;
      sm.scene.fog = null; sm.scene.background = null; sm.scene.backgroundNode = null;
      // 0.9: depth needs no shadow maps (WebGL redraws them on every render otherwise)
      const sAuto = r.shadowMap?.autoUpdate;
      if (!r.isWebGPURenderer && r.shadowMap) r.shadowMap.autoUpdate = false;
      try { r.render(sm.scene, camMesh); } finally {
        sm.scene.fog = fog; sm.scene.background = bg; sm.scene.backgroundNode = bgNode;
        if (!r.isWebGPURenderer && r.shadowMap) r.shadowMap.autoUpdate = sAuto;
      }
      if (r.isWebGPURenderer) buf = await r.readRenderTargetPixelsAsync(this._depthProbeRT, 0, 0, pw, ph);  // row order irrelevant: min/max only
      else r.readRenderTargetPixels(this._depthProbeRT, 0, 0, pw, ph, buf);
      r.setRenderTarget(null);
      camMesh.aspect = prevAspect;
      for (let i = 0; i < pw * ph; i++) {
        if (buf[i * 4 + 2] < 128) continue; // background
        const z = ((buf[i * 4] * 256 + buf[i * 4 + 1]) / 65535) * farLimit;
        if (z <= 1e-4) continue;
        zs.push(z);
        if (z > maxZ) maxZ = z;
      }
    }
    u.uDepthNear.value = saved.near; u.uDepthFar.value = saved.far; u.uDepthMode.value = saved.mode; u.uDepthPack.value = saved.pack;
    sm._lockedDepthRange = null;
    if (!zs.length || maxZ <= 0) return { near: 0.5, far: 50.0, measured: false };
    // near: 0.5th percentile, so a few pixels of glass / a pole brushing the lens don't push everything else to black
    // (those pixels clip to white); far: the true maximum, because 0 means background and must stay free
    zs.sort((x, y) => x - y);
    const near = Math.max(0.05, zs[Math.floor(zs.length * 0.005)] * 0.92);
    const far = Math.max(near + 0.5, maxZ * 1.04);
    return { near, far, measured: true };
  }

  /**
   * 0.8.7: a depth range for every frame of an output video, like a camera's auto exposure. One range per video
   * (0.7.1) came out almost black for shots that travel from a bus interior (0.3 m) to a harbour (150 m): disparity
   * 0.05 at 6 m. Each frame is probed (measureVisibleDepthRange); near is smoothed in log space (Gaussian, ~0.5 s)
   * so the image never flickers, far is the maximum over ±1 s (disparity hardly depends on far, but nothing real may
   * fall to 0 = background). A cut (camera change, pose or FOV jump) restarts the smoothing.
   * seq = frames in render order [{plan, frame}]. Returns {near, far, measured, frames: [[near, far], ...] (per seq
   * entry), cuts: [seq index, ...]}.
   * 0.9: `wanted` (a Set of seq indices, e.g. the one frame of a preview): only those frames' ranges are computed. Every
   * pose is still taken (cheap, so the cuts are the same), but only the frames their smoothing windows reach are probed
   * (a render + read-back each), on demand: a 1-frame preview probes ~2 s of frames instead of the whole timeline. The
   * wanted frames' ranges are exactly those of the full computation; `frames` holds only them.
   */
  async measureDepthTrack(seq, applyFrameState, fps = 24, wanted = null) {
    const THREE = this.THREE;
    const raw = new Array(seq.length), poses = [];  // raw[i]: undefined = not probed, null = saw nothing
    const pos = new THREE.Vector3(), dir = new THREE.Vector3(), q = new THREE.Vector3(), qd = new THREE.Vector3();
    const poseOf = (cam) => {
      cam.updateMatrixWorld(true);
      cam.getWorldPosition(pos); cam.getWorldDirection(dir);
      return { p: pos.toArray(), d: dir.toArray(), fov: cam.fov || 50 };
    };
    const probe = async (i) => {
      let pose = null;
      const r = await this.measureVisibleDepthRange([seq[i]], (x) => {
        const cam = applyFrameState(x.plan, x.frame);
        if (cam) pose = poseOf(cam);
        return cam;
      });
      raw[i] = r.measured ? r : null;
      return pose;
    };
    if (wanted) for (const it of seq) { const cam = applyFrameState(it.plan, it.frame); poses.push(cam ? poseOf(cam) : null); }
    else for (let i = 0; i < seq.length; i++) poses.push(await probe(i));
    const at = async (j) => { if (raw[j] === undefined) await probe(j); return raw[j]; };
    const steps = [];
    for (let i = 1; i < poses.length; i++) if (poses[i] && poses[i - 1]) steps.push(q.fromArray(poses[i].p).distanceTo(qd.fromArray(poses[i - 1].p)));
    steps.sort((x, y) => x - y);
    const jump = Math.max(0.5, 8 * (steps[Math.floor(steps.length / 2)] || 0));
    const cuts = [0];
    for (let i = 1; i < seq.length; i++) {
      const a = poses[i - 1], b = poses[i];
      if (seq[i].plan !== seq[i - 1].plan || !a || !b || q.fromArray(a.p).distanceTo(qd.fromArray(b.p)) > jump
          || q.fromArray(a.d).angleTo(qd.fromArray(b.d)) > 25 * Math.PI / 180 || Math.abs(a.fov - b.fov) > 8) cuts.push(i);
    }
    cuts.push(seq.length);
    const unmeasured = { near: 0.5, far: 50.0, measured: false, frames: seq.map(() => [0.5, 50.0]), cuts: cuts.slice(0, -1) };
    let first;  // the sequence's first measured frame: what a segment that saw nothing at all borrows
    const firstOk = async () => {
      if (first === undefined) { first = null; for (let i = 0; i < seq.length && !first; i++) first = await at(i); }
      return first;
    };
    // frames that saw nothing (all background) borrow the nearest measured frame of the segment
    const fills = new Map();
    const fillAt = async (j, s, e) => {
      if (fills.has(j)) return fills.get(j);
      let r = await at(j);
      for (let d = 1; !r && d < e - s; d++) r = (j - d >= s ? await at(j - d) : null) || (j + d < e ? await at(j + d) : null);
      r = r || await firstOk();
      fills.set(j, r);
      return r;
    };
    const sigma = Math.max(1, 0.5 * fps), half = Math.ceil(fps);
    const frames = new Array(seq.length);
    let k = 0;
    for (const i of (wanted ? [...wanted].sort((a, b) => a - b) : seq.keys())) {
      while (cuts[k + 1] <= i) k++;
      const s = cuts[k], e = cuts[k + 1];
      let w = 0, acc = 0, far = 0;
      for (let j = Math.max(s, i - 3 * Math.ceil(sigma)); j < Math.min(e, i + 3 * Math.ceil(sigma) + 1); j++) {
        const f = await fillAt(j, s, e);
        if (!f) return unmeasured;  // nothing measured in the whole sequence
        const g = Math.exp(-((j - i) ** 2) / (2 * sigma * sigma));
        w += g; acc += g * Math.log(f.near);
      }
      for (let j = Math.max(s, i - half); j < Math.min(e, i + half + 1); j++) far = Math.max(far, (await fillAt(j, s, e)).far);
      const near = Math.exp(acc / w);
      frames[i] = [near, Math.max(near + 0.5, far)];
    }
    const got = frames.filter(Boolean);
    if (!got.length) return unmeasured;
    return { near: Math.min(...got.map(f => f[0])), far: Math.max(...got.map(f => f[1])), measured: true, frames, cuts: cuts.slice(0, -1) };
  }

  // ---------------------------------------------------------------- asset scale
  /** World-space bounding-box size of an object record ([x, y, z] metres), or null. */
  getObjectWorldSize(rec) {
    const THREE = this.THREE;
    const root = rec?.rig || rec?.mesh;
    if (!root) return null;
    root.updateMatrixWorld(true);
    const box = modelBox(THREE, root);
    if (box.isEmpty()) return null;
    const sz = box.getSize(new THREE.Vector3());
    return [sz.x, sz.y, sz.z].map(v => Math.round(v * 1000) / 1000);
  }

  /** v0.7.1: bring an imported model to real-world metres.
   *  targetHeight: explicit height in metres; otherwise autoUnits guesses cm / mm / inch exports from the bbox height
   *  (a 170-unit tall character is almost certainly centimetres). Returns {applied, factor, size_before, size_after}. */
  normalizeObjectScale(rec, { targetHeight = null, autoUnits = true } = {}) {
    const before = this.getObjectWorldSize(rec);
    if (!before) return { applied: false, reason: 'empty bounding box' };
    const h = Math.max(before[1], 1e-6);
    const longest = Math.max(...before);
    let factor = 1;
    let reason = '';
    if (targetHeight && targetHeight > 0) {
      factor = targetHeight / h;
      reason = `target_height ${targetHeight} m`;
    } else if (autoUnits) {
      if (longest > 3000) { factor = 0.001; reason = 'auto: millimetres'; }
      else if (longest > 150) { factor = 0.01; reason = 'auto: centimetres'; }
      else if (longest > 45 && longest <= 150 && h > 40) { factor = 0.0254; reason = 'auto: inches'; }
      else if (longest < 0.02) { factor = 100; reason = 'auto: hundredths'; }
    }
    if (factor === 1) return { applied: false, reason: 'already metric', size: before };
    const root = rec.rig || rec.mesh;
    const sc = Array.isArray(rec.data.scale) ? rec.data.scale : [root.scale.x, root.scale.y, root.scale.z];
    rec.data.scale = sc.map(v => v * factor);
    root.scale.set(rec.data.scale[0], rec.data.scale[1], rec.data.scale[2]);
    rec.data.importScaleFactor = (rec.data.importScaleFactor || 1) * factor;
    rec.data.userModifiedTransform = true;
    root.updateMatrixWorld(true);
    return { applied: true, factor, reason, size_before: before, size_after: this.getObjectWorldSize(rec) };
  }

  // ---------------------------------------------------------------- probe
  /** Per-object 2D box / center / depth / visibility for the current camera pose (top-level renderable objects). */
  probeObjects2D(camMesh, W, H, colorMap) {
    const THREE = this.THREE;
    const box = new THREE.Box3();
    const corner = new THREE.Vector3();
    const viewMat = camMesh.matrixWorldInverse;
    const out = [];
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (!rec || !rec.data || rec.parentId || id === 'grid_default') continue;
      const t = rec.data.type;
      if (NON_RENDER_TYPES.has(t)) continue;
      const root = rec.rig || rec.mesh;
      if (!root || !root.visible) continue;
      root.updateMatrixWorld(true);
      box.setFromObject(root);
      if (box.isEmpty()) continue;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, anyFront = false;
      for (let c = 0; c < 8; c++) {
        corner.set(c & 1 ? box.max.x : box.min.x, c & 2 ? box.max.y : box.min.y, c & 4 ? box.max.z : box.min.z);
        const zc = corner.clone().applyMatrix4(viewMat).z;
        if (zc < 0) anyFront = true;
        const ndc = corner.project(camMesh);
        const px = (ndc.x + 1) * 0.5 * W, py = (1 - ndc.y) * 0.5 * H;
        x0 = Math.min(x0, px); y0 = Math.min(y0, py); x1 = Math.max(x1, px); y1 = Math.max(y1, py);
      }
      const center = box.getCenter(new THREE.Vector3());
      const cz = -center.clone().applyMatrix4(viewMat).z;
      const cN = center.clone().project(camMesh);
      const cx = (cN.x + 1) * 0.5 * W, cy = (1 - cN.y) * 0.5 * H;
      const cl = [Math.max(0, x0), Math.max(0, y0), Math.min(W, x1), Math.min(H, y1)];
      const visible = anyFront && cl[2] > cl[0] && cl[3] > cl[1];
      const size = box.getSize(new THREE.Vector3());
      out.push({
        id,
        name: rec.data.name || id,
        type: t,
        color: colorMap?.[rec.data.name || id]?.colorPassHex || null,
        prompt: rec.data.prompt || '',
        bbox: visible ? cl.map(v => Math.round(v * 10) / 10) : null,
        bbox_raw: anyFront ? [x0, y0, x1, y1].map(v => Math.round(v * 10) / 10) : null,
        center: [Math.round(cx * 10) / 10, Math.round(cy * 10) / 10],
        depth: Math.round(cz * 1000) / 1000,
        visible,
        world_center: [center.x, center.y, center.z].map(v => Math.round(v * 1000) / 1000),
        world_size: [size.x, size.y, size.z].map(v => Math.round(v * 1000) / 1000)
      });
    }
    return out;
  }
}

export function applyVPConditioningMixin(TargetClass) {
  for (const key of Object.getOwnPropertyNames(VPConditioningModule.prototype)) {
    if (key !== 'constructor') TargetClass.prototype[key] = VPConditioningModule.prototype[key];
  }
}
