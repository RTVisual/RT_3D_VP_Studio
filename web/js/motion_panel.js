/* RT 3D VP Studio — S4 (0.8.2): camera motion for a shot without a ComfyUI 🎥Camera Control node.
 * No side effects at import time (ComfyUI imports every web/js/*.js into its own page).
 * 0.8.5: the inspector "Motion / 运镜" row is gone; the motion is set by agents (set_shot_motion op) only.
 *
 * The motion is the same control packet a Camera Control node produces (same motion scripts, strength, speed, target),
 * embedded in the shot under its own port name `studio_motion`. Both hosts already apply embedded packets (editor:
 * track_manager.js; kernel: rt_vp/stage.py build_stage), so the shot moves the same in the studio, in ComfyUI's
 * viewport and in Shots out — no node needed. A connected Camera Control node keeps its own port; both apply.
 */

export const STUDIO_PORT = 'studio_motion';

// key -> [label, short description]; keys are the motion_script values of nodes.py CameraControlNode.MOTION_SCRIPTS
export const MOTION_PRESETS = {
  dolly_in: ['推镜', '向目标推近'],
  dolly_out: ['拉镜', '从目标拉远'],
  orbit: ['环绕', '围着目标转'],
  pan_left: ['左摇', '机位不动，镜头向左摇'],
  pan_right: ['右摇', '机位不动，镜头向右摇'],
  pedestal: ['升降', '机位垂直升起'],
  tilt_up: ['上仰', '镜头向上仰'],
  tilt_down: ['下俯', '镜头向下俯'],
  follow: ['跟随', '跟着目标移动'],
  hitchcock: ['希区柯克变焦', '推镜同时拉焦距，背景压缩'],
  shake: ['手持晃动', '轻微的手持抖动'],
  handheld_breath: ['呼吸感手持', '很慢的手持起伏'],
  impact_shake: ['冲击震动', '短促的强烈震动'],
  pov_head: ['第一人称', '模拟头部视角的晃动'],
  wide_to_closeup: ['全景推近景', '从全景推到近景'],
  medium_to_closeup: ['中景推近景', '从中景推到近景'],
  ots_left_to_right: ['过肩左移右', '过肩镜头从左移到右'],
  low_to_eye_orbit: ['低角度升至平视环绕', '从低角度升到平视并环绕'],
};
export const MOTION_KEYS = Object.keys(MOTION_PRESETS);

const num = (v, d, lo, hi) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};

export function shotMotion(shot) {
  return (shot?.embeddedControlPackets || []).find(p => p && p._portName === STUDIO_PORT) || null;
}

/** spec -> packet (Camera Control format). target: object id or name; default the camera's look-at target. */
export function buildMotionPacket(app, shot, spec) {
  const script = String(spec.motion || spec.motion_script || '').split(/[\s(（]/)[0];
  if (!MOTION_PRESETS[script]) throw new Error(`unknown motion "${script}" (${MOTION_KEYS.join(', ')})`);
  const camRec = app.sceneManager.sceneObjects.get(shot.cameraId);
  const tKey = spec.target ?? camRec?.data?.targetObjectId ?? null;
  const tRec = tKey ? (app.sceneManager.sceneObjects.get(tKey) || app.resolveEntityByIdOrName?.(tKey)) : null;
  let pos = [0, 1.22, 0];
  if (tRec?.mesh) {
    const T = app.THREE || window.THREE;
    const v = new T.Vector3();
    tRec.mesh.getWorldPosition(v);
    pos = [+v.x.toFixed(4), +v.y.toFixed(4), +v.z.toFixed(4)];
  } else if (Array.isArray(tRec?.data?.pos)) pos = tRec.data.pos.slice(0, 3).map(Number);
  const target = { id: tRec?.data?.id || '', name: tRec?.data?.name || 'target', pos };
  const start = spec.start !== undefined ? parseInt(spec.start, 10) : (shot._fullSrcStart ?? shot.start ?? 0);
  const end = spec.end !== undefined ? parseInt(spec.end, 10) : (shot._fullSrcEnd ?? shot.end ?? start + 1);
  return {
    _portName: STUDIO_PORT, node_id: 'studio', start, end,
    target, target_id: target.id, target_name: target.name, target_pos: target.pos,
    value_override: false, motion_script: script, motion_override: !!(spec.override ?? spec.motion_override),
    strength: num(spec.strength, 1, 0.1, 10), speed: num(spec.speed, 1, 0.1, 10), channels: {},
  };
}

/** Set (spec) or remove (spec null / motion 'none') the studio motion of a shot. -> packet or null */
export function applyShotMotion(app, shot, spec) {
  const others = (shot.embeddedControlPackets || []).filter(p => p && p._portName !== STUDIO_PORT);
  const off = !spec || spec.motion === 'none' || spec.motion === '' || spec.motion === null;
  const pkt = off ? null : buildMotionPacket(app, shot, spec);
  const list = pkt ? [...others, pkt] : others;
  if (list.length) shot.embeddedControlPackets = list; else delete shot.embeddedControlPackets;
  // with ports (a connected Camera Control), only listed ports apply: list this one too
  if (Array.isArray(shot.appliedPorts) && shot.appliedPorts.length) {
    shot.appliedPorts = shot.appliedPorts.filter(p => p !== STUDIO_PORT);
    if (pkt) shot.appliedPorts.push(STUDIO_PORT);
  }
  app.recomputeCameraShotBindingsForCamera?.(shot.cameraId);
  app.renderCameraShotsTracks?.();
  app.sceneManager.render?.();
  return pkt;
}
