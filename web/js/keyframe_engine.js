/* RT 3D VP Studio v0.5.8.8 */
/**
 * KeyframeAnimationEngine
 * Handles multi-track keyframe management, Catmull-Rom spline / Hermite interpolation,
 * Quaternion slerp for rotations, and timeline evaluation.
 */
export class KeyframeEngine {
  constructor(totalFrames = 120, fps = 24) {
    this.startFrame = 0;
    this.endFrame = totalFrames;
    this.totalFrames = totalFrames;
    this.fps = fps;
    this.currentFrame = 0;
    this.isPlaying = false;
    this.loop = true;
    this.autoKey = false;
    this.interpolationMode = 'smooth'; // 'smooth' | 'linear' | 'step'
    this.onFrameUpdateCallbacks = [];
  }

  onFrameUpdate(callback) {
    this.onFrameUpdateCallbacks.push(callback);
  }

  setFrame(frame) {
    const minF = this.startFrame || 0;
    this.currentFrame = Math.max(minF, Math.min(frame, this.totalFrames));
    this.notifyUpdate();
  }

  step(delta = 1) {
    const minF = this.startFrame || 0;
    const maxF = this.totalFrames;
    let nextFrame = this.currentFrame + delta;
    if (nextFrame > maxF) {
      nextFrame = this.loop ? minF : maxF;
    } else if (nextFrame < minF) {
      nextFrame = this.loop ? maxF : minF;
    }
    this.setFrame(nextFrame);
  }

  notifyUpdate() {
    for (const cb of this.onFrameUpdateCallbacks) {
      cb(this.currentFrame);
    }
  }

  /**
   * Evaluates an object's animated properties at the specified frame.
   */
  evaluateObject(objData, frame = this.currentFrame) {
    if (!objData.keyframes && !objData.denseCurves) return null;

    const res = {};
    const kfs = objData.keyframes || {};
    const dc = objData.denseCurves || {};
    const sampleDc = (arr, f, fallback, isAngle = false) => {
      if (!Array.isArray(arr) || arr.length === 0) return fallback;
      const clampedF = Math.max(0, Math.min(arr.length - 1, Number(f) || 0));
      const i0 = Math.floor(clampedF);
      const i1 = Math.min(arr.length - 1, i0 + 1);
      const v0 = arr[i0];
      const v1 = arr[i1];
      if (v0 === undefined) return fallback;
      if (v1 === undefined || i0 === i1) return v0;
      const frac = clampedF - i0;
      if (isAngle) {
        const diff = ((((v1 - v0) % 360) + 540) % 360) - 180;
        return v0 + diff * frac;
      }
      return v0 * (1 - frac) + v1 * frac;
    };

    if (kfs.position || kfs.position_x || kfs.position_y || kfs.position_z || dc.position_x || dc.position_y || dc.position_z) {
      const basePos = (kfs.position && kfs.position.length > 0) ? this.interpolateVector3(kfs.position, frame, objData.pos || [0, 4, 14]) : (objData.pos || [0, 4, 14]);
      res.position = [
        (Array.isArray(kfs.position_x) && kfs.position_x.length > 0) ? this.interpolateScalar(kfs.position_x, frame, basePos[0]) : sampleDc(dc.position_x, frame, basePos[0]),
        (Array.isArray(kfs.position_y) && kfs.position_y.length > 0) ? this.interpolateScalar(kfs.position_y, frame, basePos[1]) : sampleDc(dc.position_y, frame, basePos[1]),
        (Array.isArray(kfs.position_z) && kfs.position_z.length > 0) ? this.interpolateScalar(kfs.position_z, frame, basePos[2]) : sampleDc(dc.position_z, frame, basePos[2])
      ];
    }
    if (kfs.rotation || kfs.rotation_x || kfs.rotation_y || kfs.rotation_z || dc.rotation_x || dc.rotation_y || dc.rotation_z) {
      const baseRot = (kfs.rotation && kfs.rotation.length > 0) ? this.interpolateVector3(kfs.rotation, frame, objData.rot || [-8, 0, 0]) : (objData.rot || [-8, 0, 0]);
      res.rotation = [
        (Array.isArray(kfs.rotation_x) && kfs.rotation_x.length > 0) ? this.interpolateScalar(kfs.rotation_x, frame, baseRot[0]) : sampleDc(dc.rotation_x, frame, baseRot[0], true),
        (Array.isArray(kfs.rotation_y) && kfs.rotation_y.length > 0) ? this.interpolateScalar(kfs.rotation_y, frame, baseRot[1]) : sampleDc(dc.rotation_y, frame, baseRot[1], true),
        (Array.isArray(kfs.rotation_z) && kfs.rotation_z.length > 0) ? this.interpolateScalar(kfs.rotation_z, frame, baseRot[2]) : sampleDc(dc.rotation_z, frame, baseRot[2], true)
      ];
    }
    if (kfs.scale || kfs.scale_x || kfs.scale_y || kfs.scale_z) {
      const baseScale = (kfs.scale && kfs.scale.length > 0) ? this.interpolateVector3(kfs.scale, frame, objData.scale || [1, 1, 1]) : (objData.scale || [1, 1, 1]);
      res.scale = [
        (Array.isArray(kfs.scale_x) && kfs.scale_x.length > 0) ? this.interpolateScalar(kfs.scale_x, frame, baseScale[0]) : baseScale[0],
        (Array.isArray(kfs.scale_y) && kfs.scale_y.length > 0) ? this.interpolateScalar(kfs.scale_y, frame, baseScale[1]) : baseScale[1],
        (Array.isArray(kfs.scale_z) && kfs.scale_z.length > 0) ? this.interpolateScalar(kfs.scale_z, frame, baseScale[2]) : baseScale[2]
      ];
    }
    if (kfs.color) {
      res.color = this.interpolateColor(kfs.color, frame, objData.color || '#3498db');
    }
    if (kfs.intensity !== undefined) {
      res.intensity = this.interpolateScalar(kfs.intensity, frame, objData.intensity || 1.0);
    }
    if (Array.isArray(kfs.targetPos) && kfs.targetPos.length > 0) {  // 0.8.4: a spot / sun light's aim point over time
      res.targetPos = this.interpolateVector3(kfs.targetPos, frame, objData.targetPos || [0, 0, 0]);
    }
    if (kfs.fov !== undefined || dc.fov) {
      const baseFov = kfs.fov !== undefined ? this.interpolateScalar(kfs.fov, frame, objData.fov || 50) : (objData.fov || 50);
      res.fov = dc.fov ? sampleDc(dc.fov, frame, baseFov) : baseFov;
    }
    if (kfs.pathOffset !== undefined) {
      res.pathOffset = this.interpolateScalar(kfs.pathOffset, frame, 0);
    }

    return res;
  }

  /**
   * Sets a keyframe for a given property track on an object.
   */
  setKeyframe(objData, propertyName, value, frame = this.currentFrame, interpolation = this.interpolationMode) {
    if (!objData.keyframes) {
      objData.keyframes = {};
    }
    if (!objData.keyframes[propertyName]) {
      objData.keyframes[propertyName] = [];
    }

    const track = objData.keyframes[propertyName];
    const existingIndex = track.findIndex(k => k.frame === frame);

    const prevKey = existingIndex >= 0 ? track[existingIndex] : null;
    const keyData = {
      frame,
      value: JSON.parse(JSON.stringify(value)),
      interpolation: prevKey?.interpolation || interpolation || this.interpolationMode || 'smooth',
      tangentMode: prevKey?.tangentMode || 'auto'
    };
    if (prevKey?.slopes) keyData.slopes = [...prevKey.slopes];
    if (prevKey?.inSlopes) keyData.inSlopes = [...prevKey.inSlopes];
    if (prevKey?.outSlopes) keyData.outSlopes = [...prevKey.outSlopes];
    if (prevKey?.slope !== undefined) keyData.slope = prevKey.slope;
    if (prevKey?.inSlope !== undefined) keyData.inSlope = prevKey.inSlope;
    if (prevKey?.outSlope !== undefined) keyData.outSlope = prevKey.outSlope;

    if (existingIndex >= 0) {
      track[existingIndex] = keyData;
    } else {
      track.push(keyData);
      track.sort((a, b) => a.frame - b.frame);
    }

    if (Array.isArray(value) && value.length >= 3 && ["position", "rotation", "scale"].includes(propertyName)) {
      const suffixes = ["_x", "_y", "_z"];
      for (let c = 0; c < 3; c++) {
        const chName = propertyName + suffixes[c];
        if (Array.isArray(objData.keyframes[chName])) {
          this.setKeyframe(objData, chName, value[c], frame, interpolation);
        }
      }
    }
  }

  /**
   * Deletes a keyframe for a given property at a specific frame.
   */
  deleteKeyframe(objData, propertyName, frame = this.currentFrame) {
    if (!objData.keyframes) return false;
    let deleted = false;
    if (Array.isArray(objData.keyframes[propertyName])) {
      const track = objData.keyframes[propertyName];
      const idx = track.findIndex(k => k.frame === frame);
      if (idx >= 0) {
        track.splice(idx, 1);
        deleted = true;
      }
    }
    if (["position", "rotation", "scale"].includes(propertyName)) {
      for (const suf of ["_x", "_y", "_z"]) {
        const chName = propertyName + suf;
        if (Array.isArray(objData.keyframes[chName])) {
          const cIdx = objData.keyframes[chName].findIndex(k => k.frame === frame);
          if (cIdx >= 0) {
            objData.keyframes[chName].splice(cIdx, 1);
            deleted = true;
          }
        }
      }
    }
    return deleted;
  }

  /**
   * Checks if an object has a keyframe at the given frame.
   */
  getAutoSlopeVector3(track, idx, side = 'both') {
    const k = track[idx];
    const tMode = k.tangentMode || 'auto';
    if (tMode === 'flat') return [0, 0, 0];
    if (tMode === 'free') {
      if (side === 'in' && Array.isArray(k.inSlopes)) return k.inSlopes;
      if (side === 'out' && Array.isArray(k.outSlopes)) return k.outSlopes;
    }
    if (k.slopes && Array.isArray(k.slopes) && (tMode === 'aligned' || tMode === 'auto' || tMode === 'free')) {
      return k.slopes;
    }

    const prev = idx > 0 ? track[idx - 1] : null;
    const next = idx < track.length - 1 ? track[idx + 1] : null;

    if (tMode === 'vector') {
      if (side === 'in' && prev) {
        const dF = Math.max(1e-5, k.frame - prev.frame);
        return [(k.value[0] - prev.value[0]) / dF, (k.value[1] - prev.value[1]) / dF, (k.value[2] - prev.value[2]) / dF];
      }
      if (side === 'out' && next) {
        const dF = Math.max(1e-5, next.frame - k.frame);
        return [(next.value[0] - k.value[0]) / dF, (next.value[1] - k.value[1]) / dF, (next.value[2] - k.value[2]) / dF];
      }
    }

    let res = [0, 0, 0];
    if (prev && next) {
      const dF = next.frame - prev.frame;
      if (dF > 0) {
        res = [
          (next.value[0] - prev.value[0]) / dF,
          (next.value[1] - prev.value[1]) / dF,
          (next.value[2] - prev.value[2]) / dF
        ];
        if (tMode === 'clamped') {
          for (let c = 0; c < 3; c++) {
            const d1 = k.value[c] - prev.value[c];
            const d2 = next.value[c] - k.value[c];
            if (d1 * d2 <= 0) res[c] = 0;
          }
        }
      }
    } else if (prev) {
      const dF = k.frame - prev.frame;
      if (dF > 0) {
        res = [
          (k.value[0] - prev.value[0]) / dF,
          (k.value[1] - prev.value[1]) / dF,
          (k.value[2] - prev.value[2]) / dF
        ];
      }
    } else if (next) {
      const dF = next.frame - k.frame;
      if (dF > 0) {
        res = [
          (next.value[0] - k.value[0]) / dF,
          (next.value[1] - k.value[1]) / dF,
          (next.value[2] - k.value[2]) / dF
        ];
      }
    }
    return res;
  }

  getAutoSlopeScalar(track, idx, side = 'both') {
    const k = track[idx];
    const tMode = k.tangentMode || 'auto';
    if (tMode === 'flat') return 0;
    if (tMode === 'free') {
      if (side === 'in' && typeof k.inSlope === 'number') return k.inSlope;
      if (side === 'out' && typeof k.outSlope === 'number') return k.outSlope;
    }
    if (k.slope !== undefined && typeof k.slope === "number" && (tMode === 'aligned' || tMode === 'auto' || tMode === 'free')) {
      return k.slope;
    }

    const prev = idx > 0 ? track[idx - 1] : null;
    const next = idx < track.length - 1 ? track[idx + 1] : null;

    if (tMode === 'vector') {
      if (side === 'in' && prev) return (k.value - prev.value) / Math.max(1e-5, k.frame - prev.frame);
      if (side === 'out' && next) return (next.value - k.value) / Math.max(1e-5, next.frame - k.frame);
    }

    if (prev && next) {
      const dF = next.frame - prev.frame;
      if (dF > 0) {
        const s = (next.value - prev.value) / dF;
        if (tMode === 'clamped' && (k.value - prev.value) * (next.value - k.value) <= 0) return 0;
        return s;
      }
    } else if (prev) {
      const dF = k.frame - prev.frame;
      if (dF > 0) return (k.value - prev.value) / dF;
    } else if (next) {
      const dF = next.frame - k.frame;
      if (dF > 0) return (next.value - k.value) / dF;
    }
    return 0;
  }

  /**
   * Evaluates 12 standardized easing curves for normalized time u in [0, 1]:
   * smooth, linear, step/hold, ease, bezier, ease_in, ease_out, sine, cubic, quintic, expo, back
   */
  evaluateEasingFactor(u, mode = "smooth") {
    const t = Math.max(0, Math.min(1, u));
    switch (mode) {
      case "step":
      case "hold":
        return 0;
      case "linear":
        return t;
      case "ease":
        return t * t * (3 - 2 * t);
      case "ease_in":
        return t * t * t;
      case "ease_out": {
        const inv = 1 - t;
        return 1 - inv * inv * inv;
      }
      case "sine":
        return 0.5 * (1 - Math.cos(Math.PI * t));
      case "cubic":
        return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      case "quintic":
        return t < 0.5 ? 16 * t * t * t * t * t : 1 - Math.pow(-2 * t + 2, 5) / 2;
      case "expo":
        if (t === 0) return 0;
        if (t === 1) return 1;
        return t < 0.5 ? Math.pow(2, 20 * t - 10) / 2 : (2 - Math.pow(2, -20 * t + 10)) / 2;
      case "back": {
        const c1 = 1.70158;
        const c2 = c1 * 1.525;
        return t < 0.5
          ? (Math.pow(2 * t, 2) * ((c2 + 1) * 2 * t - c2)) / 2
          : (Math.pow(2 * t - 2, 2) * ((c2 + 1) * (t * 2 - 2) + c2) + 2) / 2;
      }
      default:
        return t;
    }
  }

  /**
   * Interpolate 3D Vector with 12 easing modes (Catmull-Rom, Bezier, Linear, Step/Hold, EaseIn/Out, Sine, Cubic, Quintic, Expo, Back)
   */
  interpolateVector3(track, frame, defaultValue) {
    if (!track || track.length === 0) return defaultValue;
    if (track.length === 1) return track[0].value;

    if (frame <= track[0].frame) return track[0].value;
    if (frame >= track[track.length - 1].frame) return track[track.length - 1].value;

    for (let i = 0; i < track.length - 1; i++) {
      const k1 = track[i];
      const k2 = track[i + 1];

      if (frame >= k1.frame && frame <= k2.frame) {
        const span = k2.frame - k1.frame;
        if (span === 0) return k1.value;

        const u = (frame - k1.frame) / span;
        const mode = k1.interpolation || this.interpolationMode || "smooth";

        if (mode === "step" || mode === "hold") {
          return k1.value;
        }

        const v1 = k1.value;
        const v2 = k2.value;

        // Smooth Catmull-Rom Cubic Hermite Spline or Bezier tangent spline
        if (mode === "smooth" || mode === "bezier") {
          const u2 = u * u;
          const u3 = u2 * u;
          const h00 = 2 * u3 - 3 * u2 + 1;
          const h10 = (u3 - 2 * u2 + u) * span;
          const h01 = -2 * u3 + 3 * u2;
          const h11 = (u3 - u2) * span;

          const s1 = this.getAutoSlopeVector3(track, i, 'out');
          const s2 = this.getAutoSlopeVector3(track, i + 1, 'in');

          return [
            h00 * v1[0] + h10 * (s1[0] || 0) + h01 * v2[0] + h11 * (s2[0] || 0),
            h00 * v1[1] + h10 * (s1[1] || 0) + h01 * v2[1] + h11 * (s2[1] || 0),
            h00 * v1[2] + h10 * (s1[2] || 0) + h01 * v2[2] + h11 * (s2[2] || 0)
          ];
        }

        const w = this.evaluateEasingFactor(u, mode);
        return [
          v1[0] + w * (v2[0] - v1[0]),
          v1[1] + w * (v2[1] - v1[1]),
          v1[2] + w * (v2[2] - v1[2])
        ];
      }
    }
    return defaultValue;
  }

  /**
   * Interpolate scalar values (intensity, FOV, progress) with 12 easing modes
   */
  interpolateScalar(track, frame, defaultValue) {
    if (!track || track.length === 0) return defaultValue;
    if (track.length === 1) return track[0].value;

    if (frame <= track[0].frame) return track[0].value;
    if (frame >= track[track.length - 1].frame) return track[track.length - 1].value;

    for (let i = 0; i < track.length - 1; i++) {
      const k1 = track[i];
      const k2 = track[i + 1];

      if (frame >= k1.frame && frame <= k2.frame) {
        const span = k2.frame - k1.frame;
        if (span === 0) return k1.value;

        const u = (frame - k1.frame) / span;
        const mode = k1.interpolation || this.interpolationMode || "smooth";

        if (mode === "step" || mode === "hold") return k1.value;

        if (mode === "smooth" || mode === "bezier") {
          const u2 = u * u;
          const u3 = u2 * u;
          const h00 = 2 * u3 - 3 * u2 + 1;
          const h10 = (u3 - 2 * u2 + u) * span;
          const h01 = -2 * u3 + 3 * u2;
          const h11 = (u3 - u2) * span;

          const s1 = this.getAutoSlopeScalar(track, i, 'out');
          const s2 = this.getAutoSlopeScalar(track, i + 1, 'in');

          return h00 * k1.value + h10 * s1 + h01 * k2.value + h11 * s2;
        }

        const w = this.evaluateEasingFactor(u, mode);
        return k1.value + w * (k2.value - k1.value);
      }
    }
    return defaultValue;
  }

  /**
   * Interpolates Hex Colors
   */
  interpolateColor(track, frame, defaultColor) {
    if (!track || track.length === 0) return defaultColor;
    if (track.length === 1) return track[0].value;

    if (frame <= track[0].frame) return track[0].value;
    if (frame >= track[track.length - 1].frame) return track[track.length - 1].value;

    for (let i = 0; i < track.length - 1; i++) {
      const k1 = track[i];
      const k2 = track[i + 1];

      if (frame >= k1.frame && frame <= k2.frame) {
        const span = k2.frame - k1.frame;
        const alpha = span === 0 ? 0 : (frame - k1.frame) / span;

        const c1 = this.hexToRgb(k1.value);
        const c2 = this.hexToRgb(k2.value);

        const r = Math.round(c1.r + alpha * (c2.r - c1.r));
        const g = Math.round(c1.g + alpha * (c2.g - c1.g));
        const b = Math.round(c1.b + alpha * (c2.b - c1.b));

        return this.rgbToHex(r, g, b);
      }
    }
    return defaultColor;
  }

  hexToRgb(hex) {
    const clean = hex.replace('#', '');
    const num = parseInt(clean, 16);
    return {
      r: (num >> 16) & 255,
      g: (num >> 8) & 255,
      b: num & 255
    };
  }

  rgbToHex(r, g, b) {
    return '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
  }
}
