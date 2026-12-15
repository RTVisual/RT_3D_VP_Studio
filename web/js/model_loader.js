/* RT 3D VP Studio v0.5.8.8 */
import { jsonSafeMaterials } from './materials.js?v=0.8.6&r=1';

class ModelLoaderModule {
  cleanBaseName(p) {
    if (!p || typeof p !== 'string') return '';
    let s = p.trim();
    if (s.includes('file=')) {
      try {
        const q = s.split('?')[1] || '';
        const params = new URLSearchParams(q);
        if (params.get('file')) s = decodeURIComponent(params.get('file'));
      } catch (e) {}
    } else {
      try { s = decodeURIComponent(s.split('?')[0]); } catch (e) { s = s.split('?')[0]; }
    }
    const b = s.replace(/\\/g, '/').split('/').pop().trim().toLowerCase();
    return b.replace(/\.(fbx|obj|gltf|glb|usd|usda|ply|splat)$/i, '').replace(/\.\d+$/, '').trim();
  }

  createCameraBackgroundFromFile(file) {
    if (!file) return null;
    const baseName = (file.name || 'Background').replace(/\.[^/.]+$/, '');
    const desiredName = this.sceneManager.getUniqueName(`BG_${baseName}`);
    const rec = this.sceneManager.createCameraBackgroundPlane({
      name: desiredName,
      fileName: file.name || 'background.png'
    });
    if (rec) {
      this.applyFileToCameraBackground(file, rec.data.id);
      this.gizmoManager.attachToObject(rec.data.id);
      this.updateOutliner();
      this.updateInspector();
      this.notifyChange();
    }
    return rec;
  }

  applyFileToCameraBackground(file, targetId) {
    if (!file || !targetId) return;
    const rec = this.sceneManager.sceneObjects.get(targetId);
    if (!rec || rec.data.type !== 'camera_bg') return;

    rec.data.fileName = file.name || 'background.png';
    const reader = new FileReader();
    reader.onload = (ev) => {
      const dataUrl = ev.target?.result;
      if (typeof dataUrl === 'string') {
        this.sceneManager.setCameraBackgroundTexture(targetId, dataUrl, file.name);
        if (this.sceneManager.selectedObjectId === targetId) {
          this.renderEntitySpecificParams(rec);
        }
        this.notifyChange();
      }
    };
    reader.readAsDataURL(file);

    // Also upload to server in background so large background images have a persistent server URL
    try {
      const fd = new FormData();
      fd.append('file', file);
      fetch('/rt_3d_vp/upload_3d', { method: 'POST', body: fd })
        .then(r => r.json())
        .then(data => {
          if (data && data.status === 'ok' && data.url) {
            rec.data.imageUrl = data.url;
            this.notifyChange();
          }
        })
        .catch(() => {});
    } catch (e) {}
  }

  _computeSplatCenterAndRadius(positions, count) {
    if (!positions || count <= 0) return { centerOffset: [0, 0, 0], sceneRadius: 10.0 };
    const step = Math.max(1, Math.floor(count / 2000));
    const xs = [], ys = [], zs = [];
    for (let i = 0; i < count; i += step) {
      const x = positions[i * 3 + 0], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        xs.push(x); ys.push(y); zs.push(z);
      }
    }
    if (xs.length === 0) return { centerOffset: [0, 0, 0], sceneRadius: 10.0 };
    xs.sort((a, b) => a - b);
    ys.sort((a, b) => a - b);
    zs.sort((a, b) => a - b);
    const mid = xs.length >> 1;
    const cx = xs[mid], cy = ys[mid], cz = zs[mid];
    const p10 = Math.floor(xs.length * 0.1), p90 = Math.floor(xs.length * 0.9);
    const spanX = Math.abs(xs[p90] - xs[p10]);
    const spanY = Math.abs(ys[p90] - ys[p10]);
    const spanZ = Math.abs(zs[p90] - zs[p10]);
    const radius = Math.max(1.0, Math.hypot(spanX, spanY, spanZ));
    return {
      centerOffset: [parseFloat(cx.toFixed(4)), parseFloat(cy.toFixed(4)), parseFloat(cz.toFixed(4))],
      sceneRadius: parseFloat(radius.toFixed(2))
    };
  }

  parseSplatBuffer(arrayBuffer) {
    if (!arrayBuffer || arrayBuffer.byteLength < 32) return null;
    const stride = 32;
    const rawCount = Math.floor(arrayBuffer.byteLength / stride);
    if (rawCount <= 0) return null;

    const dv = new DataView(arrayBuffer);
    const u8 = new Uint8Array(arrayBuffer);

    const positions = new Float32Array(rawCount * 3);
    const colors = new Float32Array(rawCount * 3);
    const opacities = new Float32Array(rawCount);
    const scales = new Float32Array(rawCount);
    const scalesVec3 = new Float32Array(rawCount * 3);
    const quats = new Float32Array(rawCount * 4);

    let validCount = 0;
    for (let i = 0; i < rawCount; i++) {
      const uBase = i * 32;
      const px = dv.getFloat32(uBase + 0, true);
      const py = dv.getFloat32(uBase + 4, true);
      const pz = dv.getFloat32(uBase + 8, true);
      if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) continue;

      const rawSx = dv.getFloat32(uBase + 12, true);
      const rawSy = dv.getFloat32(uBase + 16, true);
      const rawSz = dv.getFloat32(uBase + 20, true);
      const sx = Math.max(0.001, Math.min(5.0, Number.isFinite(rawSx) ? Math.abs(rawSx) : 0.05));
      const sy = Math.max(0.001, Math.min(5.0, Number.isFinite(rawSy) ? Math.abs(rawSy) : 0.05));
      const sz = Math.max(0.001, Math.min(5.0, Number.isFinite(rawSz) ? Math.abs(rawSz) : 0.05));

      const qwRaw = (u8[uBase + 28] - 128.0) / 128.0;
      const qxRaw = (u8[uBase + 29] - 128.0) / 128.0;
      const qyRaw = (u8[uBase + 30] - 128.0) / 128.0;
      const qzRaw = (u8[uBase + 31] - 128.0) / 128.0;
      const qLen = Math.hypot(qxRaw, qyRaw, qzRaw, qwRaw);

      const idx3 = validCount * 3;
      const idx4 = validCount * 4;
      positions[idx3 + 0] = px;
      positions[idx3 + 1] = py;
      positions[idx3 + 2] = pz;

      scalesVec3[idx3 + 0] = sx;
      scalesVec3[idx3 + 1] = sy;
      scalesVec3[idx3 + 2] = sz;
      scales[validCount] = (sx + sy + sz) / 3.0;

      if (qLen > 1e-5) {
        quats[idx4 + 0] = qxRaw / qLen;
        quats[idx4 + 1] = qyRaw / qLen;
        quats[idx4 + 2] = qzRaw / qLen;
        quats[idx4 + 3] = qwRaw / qLen;
      } else {
        quats[idx4 + 0] = 0; quats[idx4 + 1] = 0; quats[idx4 + 2] = 0; quats[idx4 + 3] = 1;
      }

      colors[idx3 + 0] = u8[uBase + 24] / 255.0;
      colors[idx3 + 1] = u8[uBase + 25] / 255.0;
      colors[idx3 + 2] = u8[uBase + 26] / 255.0;
      opacities[validCount] = u8[uBase + 27] / 255.0;
      validCount++;
    }

    if (validCount <= 0) return null;
    const posSlice = validCount === rawCount ? positions : positions.subarray(0, validCount * 3);
    const colSlice = validCount === rawCount ? colors : colors.subarray(0, validCount * 3);
    const opSlice = validCount === rawCount ? opacities : opacities.subarray(0, validCount);
    const scSlice = validCount === rawCount ? scales : scales.subarray(0, validCount);
    const sc3Slice = validCount === rawCount ? scalesVec3 : scalesVec3.subarray(0, validCount * 3);
    const qSlice = validCount === rawCount ? quats : quats.subarray(0, validCount * 4);
    const meta = this._computeSplatCenterAndRadius(posSlice, validCount);

    return {
      count: validCount,
      positions: posSlice,
      colors: colSlice,
      opacities: opSlice,
      scales: scSlice,
      scalesVec3: sc3Slice,
      quats: qSlice,
      centerOffset: meta.centerOffset,
      sceneRadius: meta.sceneRadius,
      defaultFlipY: true
    };
  }

  parsePlyBuffer(arrayBuffer) {
    if (!arrayBuffer || arrayBuffer.byteLength < 16) return null;
    const u8 = new Uint8Array(arrayBuffer);
    const maxHeaderSearch = Math.min(u8.length, 32768);
    const headerText = new TextDecoder("ascii").decode(u8.subarray(0, maxHeaderSearch));
    const endMatch = headerText.match(/end_header\r?\n/);
    if (!endMatch) return null;

    const headerByteLen = endMatch.index + endMatch[0].length;
    const headerLines = headerText.slice(0, endMatch.index).split(/\r?\n/);
    // v0.7.1: point clouds written by 📹Camera Solver (VGGT) are already in Stage world coordinates
    const worldAligned = headerLines.some(l => l.trim() === 'comment rt_vp_world_aligned');

    let isBinary = false;
    let isBigEndian = false;
    let vertexCount = 0;
    let currentElement = "";
    const vertexProps = [];

    const typeSizeMap = {
      char: 1, int8: 1, uchar: 1, uint8: 1,
      short: 2, int16: 2, ushort: 2, uint16: 2,
      int: 4, int32: 4, uint: 4, uint32: 4,
      float: 4, float32: 4,
      double: 8, float64: 8
    };

    for (const rawLine of headerLines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("comment")) continue;
      const parts = line.split(/\s+/);
      if (parts[0] === "format") {
        if (parts[1] === "binary_little_endian") isBinary = true;
        else if (parts[1] === "binary_big_endian") { isBinary = true; isBigEndian = true; }
      } else if (parts[0] === "element") {
        currentElement = parts[1];
        if (currentElement === "vertex") {
          vertexCount = parseInt(parts[2], 10) || 0;
        }
      } else if (parts[0] === "property" && currentElement === "vertex") {
        if (parts[1] === "list") continue;
        const pType = parts[1].toLowerCase();
        const pName = parts[2];
        const sz = typeSizeMap[pType] || 4;
        vertexProps.push({ name: pName, type: pType, size: sz });
      }
    }

    if (vertexCount <= 0 || vertexProps.length === 0) return null;

    let offsetAcc = 0;
    const propMap = {};
    for (const p of vertexProps) {
      p.offset = offsetAcc;
      propMap[p.name] = p;
      offsetAcc += p.size;
    }
    const vertexStride = offsetAcc;

    const positions = new Float32Array(vertexCount * 3);
    const colors = new Float32Array(vertexCount * 3);
    const opacities = new Float32Array(vertexCount);
    const scales = new Float32Array(vertexCount);
    const scalesVec3 = new Float32Array(vertexCount * 3);
    const quats = new Float32Array(vertexCount * 4);

    const SH_C0 = 0.28209479177387814;
    const hasSH = ("f_dc_0" in propMap) && ("f_dc_1" in propMap) && ("f_dc_2" in propMap);
    const hasRGB = ("red" in propMap) || ("r" in propMap);
    const hasScale = ("scale_0" in propMap);
    const hasOpacity = ("opacity" in propMap);
    const hasRot = ("rot_0" in propMap) && ("rot_1" in propMap) && ("rot_2" in propMap) && ("rot_3" in propMap);
    // v0.7.1: keep higher-order spherical harmonics (view-dependent colour). f_rest_* is channel-major.
    let restCount = 0;
    while (("f_rest_" + restCount) in propMap) restCount++;
    let shCoeffs = Math.floor(restCount / 3); // 3 / 8 / 15 -> SH degree 1 / 2 / 3
    const SH_FLOAT_BUDGET = 48 * 1024 * 1024; // ~192 MB of SH data at most
    while (shCoeffs > 0 && vertexCount * shCoeffs * 3 > SH_FLOAT_BUDGET) {
      shCoeffs = shCoeffs >= 15 ? 8 : (shCoeffs >= 8 ? 3 : 0);
    }
    const shDegree = shCoeffs >= 15 ? 3 : (shCoeffs >= 8 ? 2 : (shCoeffs >= 3 ? 1 : 0));
    shCoeffs = shDegree === 3 ? 15 : (shDegree === 2 ? 8 : (shDegree === 1 ? 3 : 0));
    const fileCoeffs = Math.floor(restCount / 3);
    const shDC = (hasSH && shDegree > 0) ? new Float32Array(vertexCount * 3) : null;
    const shRest = (hasSH && shDegree > 0) ? new Float32Array(vertexCount * shCoeffs * 3) : null;
    const restProps = [];
    for (let k = 0; k < restCount; k++) restProps.push(propMap["f_rest_" + k]);

    if (isBinary) {
      const dv = new DataView(arrayBuffer, headerByteLen);
      const little = !isBigEndian;
      const maxAvailVerts = Math.min(vertexCount, Math.floor((arrayBuffer.byteLength - headerByteLen) / vertexStride));

      const readProp = (base, prop) => {
        if (!prop) return 0;
        const idx = base + prop.offset;
        switch (prop.type) {
          case "float":
          case "float32": return dv.getFloat32(idx, little);
          case "double":
          case "float64": return dv.getFloat64(idx, little);
          case "uchar":
          case "uint8": return dv.getUint8(idx);
          case "char":
          case "int8": return dv.getInt8(idx);
          case "ushort":
          case "uint16": return dv.getUint16(idx, little);
          case "short":
          case "int16": return dv.getInt16(idx, little);
          case "uint":
          case "uint32": return dv.getUint32(idx, little);
          case "int":
          case "int32": return dv.getInt32(idx, little);
          default: return dv.getFloat32(idx, little);
        }
      };

      const pxP = propMap["x"], pyP = propMap["y"], pzP = propMap["z"];
      const f0P = propMap["f_dc_0"], f1P = propMap["f_dc_1"], f2P = propMap["f_dc_2"];
      const rP = propMap["red"] || propMap["r"], gP = propMap["green"] || propMap["g"], bP = propMap["blue"] || propMap["b"];
      const opP = propMap["opacity"] || propMap["alpha"];
      const s0P = propMap["scale_0"], s1P = propMap["scale_1"], s2P = propMap["scale_2"];
      const q0P = propMap["rot_0"], q1P = propMap["rot_1"], q2P = propMap["rot_2"], q3P = propMap["rot_3"];

      let validCount = 0;
      for (let i = 0; i < maxAvailVerts; i++) {
        const base = i * vertexStride;
        const px = readProp(base, pxP);
        const py = readProp(base, pyP);
        const pz = readProp(base, pzP);
        if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) continue;

        const idx3 = validCount * 3;
        const idx4 = validCount * 4;
        positions[idx3 + 0] = px;
        positions[idx3 + 1] = py;
        positions[idx3 + 2] = pz;

        if (hasSH) {
          const dc0 = readProp(base, f0P), dc1 = readProp(base, f1P), dc2 = readProp(base, f2P);
          colors[idx3 + 0] = Math.max(0, Math.min(1, 0.5 + SH_C0 * dc0));
          colors[idx3 + 1] = Math.max(0, Math.min(1, 0.5 + SH_C0 * dc1));
          colors[idx3 + 2] = Math.max(0, Math.min(1, 0.5 + SH_C0 * dc2));
          if (shDC) {
            shDC[idx3 + 0] = dc0; shDC[idx3 + 1] = dc1; shDC[idx3 + 2] = dc2;
            const rb = validCount * shCoeffs * 3;
            for (let ch = 0; ch < 3; ch++) {
              for (let j = 0; j < shCoeffs; j++) {
                shRest[rb + ch * shCoeffs + j] = readProp(base, restProps[ch * fileCoeffs + j]);
              }
            }
          }
        } else if (hasRGB) {
          let r = readProp(base, rP), g = readProp(base, gP), b = readProp(base, bP);
          if (rP && (rP.type === "uchar" || rP.type === "uint8" || r > 1.0)) {
            r /= 255.0; g /= 255.0; b /= 255.0;
          }
          colors[idx3 + 0] = Math.max(0, Math.min(1, r));
          colors[idx3 + 1] = Math.max(0, Math.min(1, g));
          colors[idx3 + 2] = Math.max(0, Math.min(1, b));
        } else {
          colors[idx3 + 0] = 0.22; colors[idx3 + 1] = 0.74; colors[idx3 + 2] = 0.97;
        }

        if (hasOpacity && opP) {
          const rawOp = readProp(base, opP);
          const opVal = (opP.type === "uchar" || opP.type === "uint8")
            ? (rawOp / 255.0)
            : (1.0 / (1.0 + Math.exp(-rawOp)));
          opacities[validCount] = Number.isFinite(opVal) ? Math.max(0, Math.min(1, opVal)) : 0.85;
        } else {
          opacities[validCount] = 0.85;
        }

        if (hasScale && s0P) {
          const sx = Math.exp(Math.max(-12, Math.min(4, readProp(base, s0P) || -3)));
          const sy = s1P ? Math.exp(Math.max(-12, Math.min(4, readProp(base, s1P) || -3))) : sx;
          const sz = s2P ? Math.exp(Math.max(-12, Math.min(4, readProp(base, s2P) || -3))) : sx;
          scalesVec3[idx3 + 0] = sx;
          scalesVec3[idx3 + 1] = sy;
          scalesVec3[idx3 + 2] = sz;
          scales[validCount] = (sx + sy + sz) / 3.0;
        } else {
          scalesVec3[idx3 + 0] = 0.06;
          scalesVec3[idx3 + 1] = 0.06;
          scalesVec3[idx3 + 2] = 0.06;
          scales[validCount] = 0.06;
        }

        if (hasRot && q0P) {
          const qw = readProp(base, q0P);
          const qx = readProp(base, q1P);
          const qy = readProp(base, q2P);
          const qz = readProp(base, q3P);
          const qLen = Math.hypot(qx, qy, qz, qw);
          if (qLen > 1e-5) {
            quats[idx4 + 0] = qx / qLen;
            quats[idx4 + 1] = qy / qLen;
            quats[idx4 + 2] = qz / qLen;
            quats[idx4 + 3] = qw / qLen;
          } else {
            quats[idx4 + 0] = 0; quats[idx4 + 1] = 0; quats[idx4 + 2] = 0; quats[idx4 + 3] = 1;
          }
        } else {
          quats[idx4 + 0] = 0; quats[idx4 + 1] = 0; quats[idx4 + 2] = 0; quats[idx4 + 3] = 1;
        }
        validCount++;
      }

      if (validCount <= 0) return null;
      const posSlice = validCount === vertexCount ? positions : positions.subarray(0, validCount * 3);
      const colSlice = validCount === vertexCount ? colors : colors.subarray(0, validCount * 3);
      const opSlice = validCount === vertexCount ? opacities : opacities.subarray(0, validCount);
      const scSlice = validCount === vertexCount ? scales : scales.subarray(0, validCount);
      const sc3Slice = validCount === vertexCount ? scalesVec3 : scalesVec3.subarray(0, validCount * 3);
      const qSlice = validCount === vertexCount ? quats : quats.subarray(0, validCount * 4);
      const meta = this._computeSplatCenterAndRadius(posSlice, validCount);

      return {
        count: validCount,
        positions: posSlice,
        colors: colSlice,
        opacities: opSlice,
        scales: scSlice,
        scalesVec3: sc3Slice,
        quats: qSlice,
        centerOffset: meta.centerOffset,
        sceneRadius: meta.sceneRadius,
        defaultFlipY: hasSH || hasRot,
        worldAligned,
        shDegree: shDC ? shDegree : 0,
        shCoeffs: shDC ? shCoeffs : 0,
        shDC: shDC ? (validCount === vertexCount ? shDC : shDC.subarray(0, validCount * 3)) : null,
        shRest: shRest ? (validCount === vertexCount ? shRest : shRest.subarray(0, validCount * shCoeffs * 3)) : null
      };
    } else {
      const bodyText = new TextDecoder("utf-8").decode(u8.subarray(headerByteLen));
      const lines = bodyText.split(/\r?\n/);
      const pIdx = {};
      vertexProps.forEach((p, idx) => { pIdx[p.name] = idx; });

      let validCount = 0;
      for (let i = 0; i < lines.length && validCount < vertexCount; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        const vals = line.split(/\s+/).map(Number);
        if (vals.length < 3) continue;

        const px = vals[pIdx["x"] ?? 0] || 0;
        const py = vals[pIdx["y"] ?? 1] || 0;
        const pz = vals[pIdx["z"] ?? 2] || 0;
        if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) continue;

        const idx3 = validCount * 3;
        const idx4 = validCount * 4;
        positions[idx3 + 0] = px;
        positions[idx3 + 1] = py;
        positions[idx3 + 2] = pz;

        if (hasSH) {
          colors[idx3 + 0] = Math.max(0, Math.min(1, 0.5 + SH_C0 * (vals[pIdx["f_dc_0"]] || 0)));
          colors[idx3 + 1] = Math.max(0, Math.min(1, 0.5 + SH_C0 * (vals[pIdx["f_dc_1"]] || 0)));
          colors[idx3 + 2] = Math.max(0, Math.min(1, 0.5 + SH_C0 * (vals[pIdx["f_dc_2"]] || 0)));
        } else if (hasRGB) {
          let r = vals[pIdx["red"] ?? pIdx["r"]] || 0;
          let g = vals[pIdx["green"] ?? pIdx["g"]] || 0;
          let b = vals[pIdx["blue"] ?? pIdx["b"]] || 0;
          if (r > 1.0 || g > 1.0 || b > 1.0) { r /= 255.0; g /= 255.0; b /= 255.0; }
          colors[idx3 + 0] = r; colors[idx3 + 1] = g; colors[idx3 + 2] = b;
        } else {
          colors[idx3 + 0] = 0.22; colors[idx3 + 1] = 0.74; colors[idx3 + 2] = 0.97;
        }

        if (hasOpacity && pIdx["opacity"] !== undefined) {
          opacities[validCount] = 1.0 / (1.0 + Math.exp(-(vals[pIdx["opacity"]] || 0)));
        } else {
          opacities[validCount] = 0.85;
        }

        if (hasScale && pIdx["scale_0"] !== undefined) {
          const sx = Math.exp(Math.max(-12, Math.min(4, vals[pIdx["scale_0"]] || -3)));
          const sy = pIdx["scale_1"] !== undefined ? Math.exp(Math.max(-12, Math.min(4, vals[pIdx["scale_1"]] || -3))) : sx;
          const sz = pIdx["scale_2"] !== undefined ? Math.exp(Math.max(-12, Math.min(4, vals[pIdx["scale_2"]] || -3))) : sx;
          scalesVec3[idx3 + 0] = sx;
          scalesVec3[idx3 + 1] = sy;
          scalesVec3[idx3 + 2] = sz;
          scales[validCount] = (sx + sy + sz) / 3.0;
        } else {
          scalesVec3[idx3 + 0] = 0.06; scalesVec3[idx3 + 1] = 0.06; scalesVec3[idx3 + 2] = 0.06;
          scales[validCount] = 0.06;
        }

        if (hasRot && pIdx["rot_0"] !== undefined) {
          const qw = vals[pIdx["rot_0"]] ?? 1;
          const qx = vals[pIdx["rot_1"]] ?? 0;
          const qy = vals[pIdx["rot_2"]] ?? 0;
          const qz = vals[pIdx["rot_3"]] ?? 0;
          const qLen = Math.hypot(qx, qy, qz, qw);
          if (qLen > 1e-5) {
            quats[idx4 + 0] = qx / qLen; quats[idx4 + 1] = qy / qLen; quats[idx4 + 2] = qz / qLen; quats[idx4 + 3] = qw / qLen;
          } else {
            quats[idx4 + 0] = 0; quats[idx4 + 1] = 0; quats[idx4 + 2] = 0; quats[idx4 + 3] = 1;
          }
        } else {
          quats[idx4 + 0] = 0; quats[idx4 + 1] = 0; quats[idx4 + 2] = 0; quats[idx4 + 3] = 1;
        }
        validCount++;
      }

      if (validCount <= 0) return null;
      const posSlice = positions.subarray(0, validCount * 3);
      const colSlice = colors.subarray(0, validCount * 3);
      const opSlice = opacities.subarray(0, validCount);
      const scSlice = scales.subarray(0, validCount);
      const sc3Slice = scalesVec3.subarray(0, validCount * 3);
      const qSlice = quats.subarray(0, validCount * 4);
      const meta = this._computeSplatCenterAndRadius(posSlice, validCount);

      return {
        count: validCount,
        positions: posSlice,
        colors: colSlice,
        opacities: opSlice,
        scales: scSlice,
        scalesVec3: sc3Slice,
        quats: qSlice,
        centerOffset: meta.centerOffset,
        sceneRadius: meta.sceneRadius,
        defaultFlipY: hasSH || hasRot,
        worldAligned
      };
    }
  }

  /**
   * A model load finished (loaded or failed): release its pending/loading keys so waiters (headless Shots out
   * render, playback) stop waiting. Before this, failed loads of any type and successful splat loads left their
   * `_pendingModelLoads` entry behind, so every headless render of such a scene sat out the full 90 s asset timeout.
   * Failed keys are remembered in `_failedModelLoads` (reset by loadSceneData) so a repeated external-model sync
   * does not retry them in a loop — the same no-retry behaviour the stuck pending entry used to give.
   */
  _settleModelLoad(cleanKey, failed = false, label = "") {
    if (!cleanKey) return;
    this._loadingUrls?.delete(cleanKey);
    this._pendingModelLoads?.delete(cleanKey);
    if (failed) {
      if (!this._failedModelLoads) this._failedModelLoads = new Map();
      this._failedModelLoads.set(cleanKey, String(label || cleanKey));
    } else {
      this._failedModelLoads?.delete(cleanKey);
    }
  }

  handleExternalModelConnection(url, filename) {
    if (!url) return;
    const targetClean = this.cleanBaseName(filename || url);
    if (!targetClean) return;
    if (this._failedModelLoads?.has(targetClean)) return;

    // 1. Check if model already exists in scene (by cleaned basename)
    for (const [id, rec] of this.sceneManager.sceneObjects.entries()) {
      if (!rec || !rec.data) continue;
      const recClean = this.cleanBaseName(rec.data.fileName || rec.data.modelFile || rec.data.modelUrl || rec.data.name || '');
      if (recClean && recClean === targetClean) {
        rec.isExternalConnected = true;
        if (rec.data) rec.data.isExternalConnected = true;
        return;
      }
    }

    // 2. Check if model is already in pending loads from loadSceneData or currently loading
    if (this._pendingModelLoads && this._pendingModelLoads.has(targetClean)) {
      return;
    }
    if (!this._loadingUrls) this._loadingUrls = new Set();
    if (this._loadingUrls.has(targetClean)) return;

    this.load3DModel(url, filename, null, true);
  }

  /** 0.8.3: import a Three.js scene JSON (three.js editor export / Object3D.toJSON / editor app.json) into the open
   *  stage. The server converts it (rt_vp/threejs_import.py) and sends the ops back to this editor. */
  async importThreeJsSceneFile(file, mode = 'add') {
    const banner = (msg, ms) => this.showShotStatusBanner?.(msg, ms);
    try {
      banner(`<span style="color:#38bdf8">正在导入 Three.js 场景 ${String(file.name || '').replace(/[<>&]/g, '')}…</span>`, 60000);
      const text = await file.text();
      const r = await fetch('/rt_3d_vp/import/threejs', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text, filename: file.name, mode, apply: true })
      });
      const d = await r.json();
      if (d.status !== 'ok') throw new Error(d.message || `HTTP ${r.status}`);
      const s = d.summary || {};
      const warn = (d.warnings || []).length ? `；${d.warnings.length} 条提示见控制台` : '';
      banner(`<span style="color:#22c55e">已导入 ${s.models || 0} 个物体、${s.lights || 0} 盏灯、${s.cameras || 0} 台相机${warn}</span>`, 5000);
      if ((d.warnings || []).length) console.warn('[RT 3D VP] Three.js 导入提示：\n' + d.warnings.join('\n'));
      return d;
    } catch (err) {
      console.error('[RT 3D VP] Three.js scene import failed:', err);
      banner(`<span style="color:#ef4444">Three.js 场景导入失败：${String(err.message || err).replace(/[<>&]/g, '')}</span>`, 6000);
      return null;
    }
  }

  async load3DModel(fileOrUrl, filename, savedState = null, isExternalConnected = false) {
    if (!fileOrUrl) return;
    // 0.8.3: a dropped / picked .json is a Three.js scene to import (cameras, lights, one model per top-level object),
    // not a single model; the models it writes come back here as .json URLs (ObjectLoader branch below)
    if (typeof fileOrUrl !== 'string' && /\.json$/i.test(fileOrUrl.name || filename || '')) {
      return this.importThreeJsSceneFile(fileOrUrl);
    }
    const THREE = this.THREE;
    const isRestoreLoad = !!(this.isRestoringScene || savedState);
    const cleanTargetKey = this.cleanBaseName(filename || savedState?.fileName || savedState?.modelFile || (typeof fileOrUrl === 'string' ? fileOrUrl : fileOrUrl.name) || '');
    if (!this._pendingModelSavedStates) this._pendingModelSavedStates = new Map();
    if (!this._pendingModelSavedStatesByClean) this._pendingModelSavedStatesByClean = new Map();
    if (savedState) {
      if (savedState.id) this._pendingModelSavedStates.set(savedState.id, JSON.parse(JSON.stringify(savedState)));
      if (cleanTargetKey) this._pendingModelSavedStatesByClean.set(cleanTargetKey, JSON.parse(JSON.stringify(savedState)));
    } else if ((this.isRestoringScene || isExternalConnected) && cleanTargetKey && this._pendingModelSavedStatesByClean.has(cleanTargetKey)) {
      savedState = this._pendingModelSavedStatesByClean.get(cleanTargetKey);
    }
    if (!this._loadingUrls) this._loadingUrls = new Set();
    if (cleanTargetKey) this._loadingUrls.add(cleanTargetKey);

    const rawNameCandidate = filename || savedState?.fileName || (typeof fileOrUrl === 'string' ? (fileOrUrl.includes('file=') ? decodeURIComponent(new URLSearchParams(fileOrUrl.split('?')[1] || '').get('file') || '') : fileOrUrl.split('/').pop().split('?')[0]) : fileOrUrl.name) || 'Model_3D';
    const name = rawNameCandidate.replace(/\\/g, '/').split('/').pop() || 'Model_3D';
    const ext = name.split('.').pop().toLowerCase();
    const baseName = name.replace(/\.[^/.]+$/, "");
    const safeBasePre = (baseName || 'scene').replace(/[^a-zA-Z0-9_\-]/g, '_');
    const expectedRootId = savedState?.id || `group_${safeBasePre}`;
    const inFlightKey = (isRestoreLoad || isExternalConnected) ? (savedState?.id || cleanTargetKey || expectedRootId) : null;
    if (!this._inFlightModelLoads) this._inFlightModelLoads = new Map();
    if (inFlightKey && this._inFlightModelLoads.has(inFlightKey)) {
      if (savedState) {
        this._inFlightModelLoads.set(inFlightKey, JSON.parse(JSON.stringify(savedState)));
      }
      return;
    }
    if (inFlightKey) {
      this._inFlightModelLoads.set(inFlightKey, savedState ? JSON.parse(JSON.stringify(savedState)) : null);
    }

    let url;
    if (name.toLowerCase() === 'ual1_box_character.fbx') {
      url = './assets/UAL1_Box_Character.fbx';
    } else if (typeof fileOrUrl === 'string') {
      if (fileOrUrl.startsWith('http://') || fileOrUrl.startsWith('https://')) {
        url = fileOrUrl;
      } else if (fileOrUrl.startsWith('blob:')) {
        // Expired blob URL from prior session: resolve via server serve_3d
        const cleanName = filename || (savedState?.fileName) || (savedState?.name) || 'model.fbx';
        url = `/rt_3d_vp/serve_3d?file=${encodeURIComponent(cleanName)}`;
      } else if (fileOrUrl.startsWith('/') || fileOrUrl.startsWith('./') || fileOrUrl.startsWith('../')) {
        url = fileOrUrl;
      } else {
        url = `/rt_3d_vp/serve_3d?file=${encodeURIComponent(fileOrUrl)}`;
      }
    } else {
      url = URL.createObjectURL(fileOrUrl);
    }

    const onModelLoaded = (object) => {
      const latestSaved = (inFlightKey && this._inFlightModelLoads?.has(inFlightKey))
        ? (this._inFlightModelLoads.get(inFlightKey) || savedState)
        : savedState;
      if (inFlightKey) this._inFlightModelLoads?.delete(inFlightKey);
      savedState = latestSaved;
      if (!object) {
        this._settleModelLoad(cleanTargetKey, true, name);
        return;
      }
      if (savedState?.isFromSceneIn && this._sceneInExplicitlyCleared) {
        if (cleanTargetKey) {
          this._loadingUrls?.delete(cleanTargetKey);
          this._pendingModelLoads?.delete(cleanTargetKey);
          this._pendingModelSavedStatesByClean?.delete(cleanTargetKey);
        }
        if (savedState.id) this._pendingModelSavedStates?.delete(savedState.id);
        if (expectedRootId) this._pendingModelSavedStates?.delete(expectedRootId);
        return;
      }

      if (this.sceneManager.sceneObjects.has('hero_cube')) {
        this.sceneManager.deleteObject('hero_cube');
      }
      const strayCube = this.sceneManager.scene.getObjectByName('Hero Cube');
      if (strayCube) this.sceneManager.scene.remove(strayCube);

      let firstFbxCamId = null;

      // 1. Detect SkinnedMesh and bones (pre-sampling embedded T-Pose clip if present so restQuaternion & restPosition are 100% accurate)
      const tPoseClip = (object.animations || []).find(c => c && /t[_\-]?pose/i.test(c.name || ''));
      let initMixer = null;
      let initAct = null;
      if (tPoseClip) {
        try {
          initMixer = new THREE.AnimationMixer(object);
          initAct = initMixer.clipAction(tPoseClip);
          initAct.play();
          initMixer.setTime(0);
          object.updateMatrixWorld(true);
        } catch (e) {}
      }

      const bones = [];
      const skinnedMeshes = [];
      const boneRestPoses = new Map();
      // Every model keeps its materials as authored. Shadow flags: Three.js JSON (scene importer) carries its own,
      // the other formats do not, so their meshes cast and receive.
      const shadowsAuthored = ext === 'json';
      object.traverse((child) => {
        if (child.isSkinnedMesh) {
          skinnedMeshes.push(child);
          if (!shadowsAuthored) { child.castShadow = true; child.receiveShadow = true; }
        }
        if (child.isBone) {
          if (!child.userData) child.userData = {};
          child.userData.restRotation = child.rotation.clone();
          child.userData.restQuaternion = child.quaternion.clone();
          child.userData.restPosition = child.position.clone();
          if (child.name) {
            boneRestPoses.set(child.name, {
              position: child.position.clone(),
              quaternion: child.quaternion.clone(),
              rotation: child.rotation.clone()
            });
          }
          if (!bones.includes(child)) bones.push(child);
        }
        if (child.isMesh && !shadowsAuthored) {
          child.castShadow = true;
          child.receiveShadow = true;
        }
      });

      if (initMixer && initAct) {
        try {
          initAct.stop();
          initMixer.uncacheRoot(object);
          for (const b of bones) {
            if (b.userData?.restPosition) b.position.copy(b.userData.restPosition);
            if (b.userData?.restQuaternion) {
              b.quaternion.copy(b.userData.restQuaternion);
              b.rotation.setFromQuaternion(b.quaternion, b.userData?.restRotation?.order || b.rotation.order || 'XYZ');
            }
          }
          object.updateMatrixWorld(true);
        } catch (e) {}
      }

      object.updateMatrixWorld(true);

      // Fallback: extract bones directly from SkinnedMesh skeleton if not yet populated
      if (skinnedMeshes.length > 0) {
        for (const sm of skinnedMeshes) {
          if (sm.skeleton && sm.skeleton.bones) {
            for (const b of sm.skeleton.bones) {
              if (b && !bones.includes(b)) bones.push(b);
            }
          }
        }
      }
      const isCharacter = (skinnedMeshes.length > 0 || bones.length > 0);

      // Lighting needs normals: fill them in where the file has none (materials stay as authored)
      object.traverse((child) => {
        if (child.isMesh && child.geometry && !child.geometry.attributes.normal) {
          try { child.geometry.computeVertexNormals(); } catch (e) {}
        }
      });

      // 2. Build hierarchical tree graph preserving imported 3D asset hierarchy
      const rootRawName = object.name || '';
      const isGenericRoot = !rootRawName || rootRawName === 'Scene' || rootRawName === 'RootNode' || rootRawName === 'OSG_Scene';
      const rootDisplayName = savedState?.name || this.sceneManager.getUniqueName(isGenericRoot ? (baseName || 'obj') : rootRawName);
      object.name = rootDisplayName;

      const safeBase = (baseName || 'scene').replace(/[^a-zA-Z0-9_\-]/g, '_');
      let rootId = savedState?.id || `group_${safeBase}`;
      if (!savedState?.id && this.sceneManager.sceneObjects.has(rootId)) {
        let suffix = 2;
        while (this.sceneManager.sceneObjects.has(`${rootId}_${suffix}`)) suffix++;
        rootId = `${rootId}_${suffix}`;
      }
      const uniqueModelTag = (rootId === `group_${safeBase}`) ? safeBase : rootId.replace(/^group_/, '');
      object.userData = Object.assign(object.userData || {}, { id: rootId, type: 'group', isFbxImported: true });

      const rawRootPos = [object.position.x, object.position.y, object.position.z];
      const rawRootRot = [object.rotation.x * 180 / Math.PI, object.rotation.y * 180 / Math.PI, object.rotation.z * 180 / Math.PI];
      const rawRootScale = [object.scale.x, object.scale.y, object.scale.z];
      const hasEmbeddedClips = Array.isArray(object.animations) && object.animations.length > 0;
      const hasUserGroupTransform = !!(
        savedState?.userEditedWithGizmo ||
        (!hasEmbeddedClips && (
          savedState?.userTransformedGroup ||
          savedState?.userModifiedTransform ||
          (savedState?.pos && (Math.abs((savedState.pos[0] || 0) - rawRootPos[0]) > 1e-3 || Math.abs((savedState.pos[1] || 0) - rawRootPos[1]) > 1e-3 || Math.abs((savedState.pos[2] || 0) - rawRootPos[2]) > 1e-3)) ||
          (savedState?.rot && (Math.abs((savedState.rot[0] || 0) - rawRootRot[0]) > 1e-2 || Math.abs((savedState.rot[1] || 0) - rawRootRot[1]) > 1e-2 || Math.abs((savedState.rot[2] || 0) - rawRootRot[2]) > 1e-2)) ||
          (savedState?.scale && (Math.abs((savedState.scale[0] ?? 1) - rawRootScale[0]) > 1e-3 || Math.abs((savedState.scale[1] ?? 1) - rawRootScale[1]) > 1e-3 || Math.abs((savedState.scale[2] ?? 1) - rawRootScale[2]) > 1e-3))
        )) ||
        (hasEmbeddedClips && (savedState?.userTransformedGroup || savedState?.userModifiedTransform) && (
          (savedState?.pos && (Math.abs((savedState.pos[0] || 0) - rawRootPos[0]) > 1e-3 || Math.abs((savedState.pos[1] || 0) - rawRootPos[1]) > 1e-3 || Math.abs((savedState.pos[2] || 0) - rawRootPos[2]) > 1e-3)) ||
          (savedState?.rot && (Math.abs((savedState.rot[0] || 0) - rawRootRot[0]) > 1e-2 || Math.abs((savedState.rot[1] || 0) - rawRootRot[1]) > 1e-2 || Math.abs((savedState.rot[2] || 0) - rawRootRot[2]) > 1e-2)) ||
          (savedState?.scale && (Math.abs((savedState.scale[0] ?? 1) - rawRootScale[0]) > 1e-3 || Math.abs((savedState.scale[1] ?? 1) - rawRootScale[1]) > 1e-3 || Math.abs((savedState.scale[2] ?? 1) - rawRootScale[2]) > 1e-3))
        ))
      );
      const initialCleanPos = (savedState?.pos && hasUserGroupTransform)
        ? [...savedState.pos]
        : [...rawRootPos];
      const initialCleanRot = (savedState?.rot && hasUserGroupTransform)
        ? [...savedState.rot]
        : [...rawRootRot];
      const initialCleanScale = (savedState?.scale && hasUserGroupTransform)
        ? [...savedState.scale]
        : [...rawRootScale];

      const isExtConn = !!(savedState?.isExternalConnected || isExternalConnected || (cleanTargetKey && this._pendingModelLoads?.get(cleanTargetKey)));
      const cleanModelFile = savedState?.modelFile && !String(savedState.modelFile).includes('/serve_3d?')
        ? savedState.modelFile
        : (filename || name);

      const rootRecord = {
        rawFileState: {
          pos: [...rawRootPos],
          rot: [...rawRootRot],
          scale: [...rawRootScale],
          color: null,
          hasCustomColor: false,
          overrideHierarchyColor: false
        },
        data: {
          id: rootId,
          name: rootDisplayName,
          type: 'group',
          isFbxImported: true,
          isCharacter: isCharacter,
          modelFile: cleanModelFile,
          modelUrl: url,
          fileName: name,
          pos: initialCleanPos,
          rot: initialCleanRot,
          scale: initialCleanScale,
          ignoreEmbeddedCameras: !!savedState?.ignoreEmbeddedCameras,
          isFromSceneIn: !!savedState?.isFromSceneIn,
          sourcePortName: savedState?.sourcePortName || null,
          isExternalConnected: isExtConn,
          userTransformedGroup: hasUserGroupTransform,
          userModifiedTransform: hasUserGroupTransform,
          userEditedWithGizmo: !!savedState?.userEditedWithGizmo,
          activeClipIndex: savedState?.activeClipIndex || 0,
          freezeFirstFrame: savedState?.freezeFirstFrame || false,
          isBakedStaticPose: !!savedState?.isBakedStaticPose,
          bakedBoneRotations: savedState?.bakedBoneRotations || null,
          bakedBonePositions: savedState?.bakedBonePositions || null,
          animSpeed: savedState?.animSpeed !== undefined ? parseFloat(savedState.animSpeed) : 1.0,
          boneCount: bones.length,
          isExpanded: true,
          overrideHierarchyColor: !!savedState?.overrideHierarchyColor,
          hasCustomColor: !!(savedState?.hasCustomColor || (savedState?.overrideHierarchyColor && savedState?.color)),
          color: savedState?.color || null,
          keyframes: savedState?.keyframes || {},
          // 0.8.6 world-building markers (worldgen.js): ground = scatter / place_from_image surface, terrain = relief
          // + river (avoid_water, viewport shadow plane), generator = how it was made. The scene saves rec.data as
          // is, so a record built without them loses them on every reload.
          ...(savedState?.ground ? { ground: true } : {}),
          ...(savedState?.terrain ? { terrain: JSON.parse(JSON.stringify(savedState.terrain)) } : {}),
          ...(savedState?.generator ? { generator: JSON.parse(JSON.stringify(savedState.generator)) } : {})
        },
        mesh: object,
        parentId: null,
        childrenIds: [],
        isExpanded: true,
        isFbxImported: true,
        isCharacter: isCharacter,
        isBakedStaticPose: !!savedState?.isBakedStaticPose,
        bakedBoneRotations: savedState?.bakedBoneRotations ? JSON.parse(JSON.stringify(savedState.bakedBoneRotations)) : null,
        bakedBonePositions: savedState?.bakedBonePositions ? JSON.parse(JSON.stringify(savedState.bakedBonePositions)) : null,
        bones: bones,
        boneRestPoses: boneRestPoses,
        skinnedMeshes: skinnedMeshes,
        clips: object.animations || [],
        activeClipIndex: savedState?.activeClipIndex || 0,
        freezeFirstFrame: savedState?.freezeFirstFrame || false,
        animSpeed: savedState?.animSpeed !== undefined ? parseFloat(savedState.animSpeed) : 1.0,
        isFromSceneIn: !!savedState?.isFromSceneIn,
        isExternalConnected: !!(savedState?.isExternalConnected || isExternalConnected),
        actions: []
      };
      if (this.sceneManager.sceneObjects.has(rootId)) {
        this.sceneManager.deleteObject(rootId);
      }
      this.sceneManager.sceneObjects.set(rootId, rootRecord);

      let fbxCamCount = 0;
      let fbxLightCount = 0;
      let fbxNodeCount = 0;
      const importedCamIds = [];
      const ignoredCameraNamesAndUuids = new Set();

      // Recursive tree builder for children (iterating over a shallow copy since camera replacement mutates node.children)
      const buildHierarchy = (node, parentId) => {
        if (!node || !node.children) return;
        const parentRec = this.sceneManager.sceneObjects.get(parentId);
        const childrenSnapshot = [...node.children];

        for (const child of childrenSnapshot) {
          if (child.isCameraHelper || child.isLightHelper || child.isGridHelper) continue;

          if (child.isCamera) {
            if (savedState?.ignoreEmbeddedCameras) {
              if (child.name) ignoredCameraNamesAndUuids.add(child.name);
              if (child.uuid) ignoredCameraNamesAndUuids.add(child.uuid);
              if (child.parent) child.parent.remove(child);
              continue;
            }
            fbxCamCount++;
            const cleanCName = (child.name || `fbx_cam_${fbxCamCount}`).replace(/[^a-zA-Z0-9_\-]/g, '_');
            let camId = `cam_${uniqueModelTag}_${cleanCName}`;
            if (this.sceneManager.sceneObjects.has(camId) && this.sceneManager.sceneObjects.get(camId)?.rootObjectId !== rootId) {
              camId = `cam_${uniqueModelTag}_${fbxCamCount}_${cleanCName}`;
            }
            importedCamIds.push(camId);
            const camName = child.name || `FBX Camera (${baseName})`;
            if (!firstFbxCamId) firstFbxCamId = camId;

            const camColor = this.sceneManager.getNextCameraColor();
            const houdiniFov = 50;
            const houdiniAspect = this.sceneManager.targetAspect || (16 / 9);
            const houdiniNear = 0.05;
            const houdiniFar = 100;

            const newCam = new THREE.PerspectiveCamera(houdiniFov, houdiniAspect, houdiniNear, houdiniFar);
            newCam.name = child.name || camName;
            newCam.uuid = child.uuid; // Preserve UUID so AnimationMixer tracks bind directly to newCam!
            newCam.position.copy(child.position);
            newCam.rotation.order = child.rotation.order || 'XYZ';
            newCam.rotation.copy(child.rotation);
            newCam.quaternion.copy(child.quaternion);
            newCam.scale.set(1, 1, 1);
            newCam.userData = { id: camId, type: 'camera', isFbxImported: true };

            if (child.parent) {
              child.parent.add(newCam);
              child.parent.remove(child);
            } else {
              object.add(newCam);
            }

            const helper = new THREE.CameraHelper(newCam);
            helper.material.vertexColors = false;
            helper.material.color = new THREE.Color(camColor);
            helper.material.needsUpdate = true;
            helper.visible = this.sceneManager.helpersVisible;
            helper.raycast = () => {};
            helper.update();
            this.sceneManager.scene.add(helper);

            const focusPlaneGroup = this.sceneManager.createFocusPlaneHelper(camColor);
            focusPlaneGroup.visible = this.sceneManager.helpersVisible;
            newCam.add(focusPlaneGroup);

            const camRecord = {
              rawFileState: {
                pos: [newCam.position.x, newCam.position.y, newCam.position.z],
                rot: [newCam.rotation.x * 180 / Math.PI, newCam.rotation.y * 180 / Math.PI, newCam.rotation.z * 180 / Math.PI],
                fov: houdiniFov,
                far: houdiniFar,
                isHoudiniAligned: false
              },
              data: {
                id: camId,
                name: camName,
                type: 'camera',
                color: camColor,
                is_active: false,
                fov: houdiniFov,
                focalLengthMm: this.sceneManager.fovToFocalLength(houdiniFov),
                near: houdiniNear,
                far: houdiniFar,
                userFov: houdiniFov,
                userFar: houdiniFar,
                focusDistance: 3.8,
                autoFocusTarget: false,
                aimMode: 'free',
                targetAnchor: 'chest',
                aimDamping: 0.35,
                framingOffsetX: 0,
                framingOffsetY: 0,
                dutchAngle: 0,
                hudGuideMode: 'all',
                rotationOrder: child.rotation.order || 'XYZ',
                pos: [newCam.position.x, newCam.position.y, newCam.position.z],
                rot: [newCam.rotation.x * 180 / Math.PI, newCam.rotation.y * 180 / Math.PI, newCam.rotation.z * 180 / Math.PI],
                parentId: parentId,
                rootObjectId: rootId,
                rootObjectName: rootDisplayName,
                qualifiedName: `${rootDisplayName}:${camName}`,
                isFbxImported: true,
                isHoudiniAligned: false,
                isFromSceneIn: !!savedState?.isFromSceneIn,
                sourcePortName: savedState?.sourcePortName || null,
                childrenIds: [],
                isExpanded: true,
                keyframes: {}
              },
              mesh: newCam,
              helper: helper,
              focusPlaneGroup: focusPlaneGroup,
              baseStagingPose: {
                pos: [newCam.position.x, newCam.position.y, newCam.position.z],
                rot: [newCam.rotation.x * 180 / Math.PI, newCam.rotation.y * 180 / Math.PI, newCam.rotation.z * 180 / Math.PI],
                fov: houdiniFov,
                far: houdiniFar
              },
              initialPose: {
                pos: [newCam.position.x, newCam.position.y, newCam.position.z],
                rot: [newCam.rotation.x * 180 / Math.PI, newCam.rotation.y * 180 / Math.PI, newCam.rotation.z * 180 / Math.PI],
                fov: houdiniFov,
                far: houdiniFar
              },
              parentId: parentId,
              rootObjectId: rootId,
              rootObjectName: rootDisplayName,
              childrenIds: [],
              isExpanded: true,
              isFbxImported: true,
              isFromSceneIn: !!savedState?.isFromSceneIn,
              isHoudiniAligned: false,
              rawFbxPosition: child.position.clone(),
              rawFbxQuaternion: child.quaternion.clone(),
              rawFbxRotation: child.rotation.clone(),
              rawFbxRotationOrder: child.rotation.order || 'XYZ',
              rawAnimTracks: []
            };
            this.sceneManager.updateCameraFocusPlane(camRecord);
            this.sceneManager.sceneObjects.set(camId, camRecord);
            if (parentRec && !parentRec.childrenIds.includes(camId)) {
              parentRec.childrenIds.push(camId);
              if (parentRec.data) parentRec.data.childrenIds = parentRec.childrenIds;
            }
          } else if (child.isLight) {
            fbxLightCount++;
            const cleanLName = (child.name || `fbx_light_${fbxLightCount}`).replace(/[^a-zA-Z0-9_\-]/g, '_');
            // 0.8.8: per object (uniqueModelTag), not per file: library models are all model.glb, and two objects from
            // files with one base name shared part ids, so deleting / replacing one removed the other's meshes
            const lightId = `light_${uniqueModelTag}_${cleanLName}`;
            let lType = 'point';
            if (child.isSpotLight) lType = 'spot';
            else if (child.isDirectionalLight) lType = 'directional';
            else if (child.isAmbientLight || child.isHemisphereLight) lType = 'ambient';
            else if (child.isPointLight) lType = 'point';

            // Normalize excessive raw FBX intensity values (e.g. 100 or 1000 exported from DCC software)
            if (child.intensity !== undefined && child.intensity > 20) {
              child.intensity = Math.min(15, parseFloat((child.intensity / 100).toFixed(2)) || 2.0);
            } else if (child.intensity === undefined) {
              child.intensity = 2.0;
            }
            const lColorHex = '#' + (child.color ? child.color.getHexString() : 'fff0d0');

            this.sceneManager.configureLightShadow(child, lType);

            let lHelper = null;
            try {
              if (lType === 'spot' && THREE.SpotLightHelper) {
                lHelper = new THREE.SpotLightHelper(child);
              } else if (lType === 'point' && THREE.PointLightHelper) {
                lHelper = new THREE.PointLightHelper(child, 0.5);
              } else if (lType === 'directional' && THREE.DirectionalLightHelper) {
                lHelper = new THREE.DirectionalLightHelper(child, 1.0);
              }
              if (lHelper) {
                lHelper.visible = this.sceneManager.helpersVisible;
                this.sceneManager.disableHelperShadowAndRaycast(lHelper);
                this.sceneManager.scene.add(lHelper);
              }
            } catch (e) {}

            const lightRec = {
              rawFileState: {
                enabled: child.visible !== false,
                color: lColorHex,
                intensity: parseFloat(child.intensity.toFixed(2)),
                pos: [child.position.x, child.position.y, child.position.z],
                rot: [child.rotation.x * 180 / Math.PI, child.rotation.y * 180 / Math.PI, child.rotation.z * 180 / Math.PI],
                scale: [child.scale.x, child.scale.y, child.scale.z]
              },
              data: {
                id: lightId,
                name: child.name || `FBX Light (${lType})`,
                type: 'light',
                lightType: lType,
                isFromSceneIn: !!savedState?.isFromSceneIn,
                sourcePortName: savedState?.sourcePortName || null,
                enabled: child.visible !== false,
                color: lColorHex,
                intensity: parseFloat(child.intensity.toFixed(2)),
                distance: child.distance !== undefined ? child.distance : 0,
                decay: child.decay !== undefined ? child.decay : 2,
                angle: child.angle !== undefined ? child.angle : Math.PI / 6,
                penumbra: child.penumbra !== undefined ? child.penumbra : 0.3,
                castShadow: !!child.castShadow,
                pos: [child.position.x, child.position.y, child.position.z],
                rot: [child.rotation.x * 180 / Math.PI, child.rotation.y * 180 / Math.PI, child.rotation.z * 180 / Math.PI],
                scale: [child.scale.x, child.scale.y, child.scale.z],
                parentId: parentId,
                childrenIds: [],
                keyframes: {}
              },
              mesh: child,
              helper: lHelper,
              parentId: parentId,
              childrenIds: [],
              isFbxImported: true,
              isFromSceneIn: !!savedState?.isFromSceneIn
            };
            if (savedState?.stripEmbeddedLights) {
              child.visible = false;
              child.intensity = 0;
              child.castShadow = false;
              if (lHelper) lHelper.visible = false;
            }
            child.userData = { id: lightId, type: 'light', isFbxImported: true };
            this.sceneManager.sceneObjects.set(lightId, lightRec);
            if (parentRec && !parentRec.childrenIds.includes(lightId)) {
              parentRec.childrenIds.push(lightId);
              if (parentRec.data) parentRec.data.childrenIds = parentRec.childrenIds;
            }

            if (child.children && child.children.length > 0) {
              buildHierarchy(child, lightId);
            }
          } else {
            if (child.isMesh && child.parent?.isBone && /^Box_/i.test(child.name || '')) {
              child.userData = {
                id: parentId,
                type: 'bone_box',
                isFbxImported: true,
                isBoneBoxMesh: true,
                bone: child.parent,
                boneId: parentId,
                rootId: rootId
              };
              child.parent._boxMesh = child;
              if (parentRec && child.material) {
                const m = Array.isArray(child.material) ? child.material[0] : child.material;
                if (m && m.color) {
                  const hex = '#' + m.color.getHexString();
                  parentRec.data.color = hex;
                  if (parentRec.rawFileState) parentRec.rawFileState.color = hex;
                }
              }
              if (child.children && child.children.length > 0) {
                buildHierarchy(child, parentId);
              }
              continue;
            }
            fbxNodeCount++;
            const cleanNName = (child.name || `node_${fbxNodeCount}`).replace(/[^a-zA-Z0-9_\-]/g, '_');
            const childId = `node_${uniqueModelTag}_${fbxNodeCount}_${cleanNName}`;  // per object, see lightId
            const childType = child.isMesh ? 'mesh' : (child.isBone ? 'bone' : 'group');
            const startExpanded = !(child.isBone || (isCharacter && child.name === 'Armature'));
            let initMeshColorHex = '#f8fafc';
            if (child.isMesh && child.material) {
              const m = Array.isArray(child.material) ? child.material[0] : child.material;
              if (m && m.color) {
                initMeshColorHex = '#' + m.color.getHexString();
              }
            }
            const childRecord = {
              rawFileState: {
                pos: [child.position.x, child.position.y, child.position.z],
                rot: [child.rotation.x * 180 / Math.PI, child.rotation.y * 180 / Math.PI, child.rotation.z * 180 / Math.PI],
                scale: [child.scale.x, child.scale.y, child.scale.z],
                color: initMeshColorHex,
                hasCustomColor: false
              },
              data: {
                id: childId,
                name: child.name || (child.isBone ? 'Bone' : (child.isMesh ? 'Mesh' : 'Node')),
                type: childType,
                isExpanded: startExpanded,
                isFromSceneIn: !!savedState?.isFromSceneIn,
                sourcePortName: savedState?.sourcePortName || null,
                color: initMeshColorHex,
                pos: [child.position.x, child.position.y, child.position.z],
                rot: [child.rotation.x * 180 / Math.PI, child.rotation.y * 180 / Math.PI, child.rotation.z * 180 / Math.PI],
                scale: [child.scale.x, child.scale.y, child.scale.z],
                parentId: parentId,
                childrenIds: [],
                keyframes: {}
              },
              mesh: child,
              parentId: parentId,
              childrenIds: [],
              isExpanded: startExpanded,
              isFbxImported: true,
              isFromSceneIn: !!savedState?.isFromSceneIn
            };
            child.userData = Object.assign(child.userData || {}, { id: childId, type: childType, isFbxImported: true });
            this.sceneManager.sceneObjects.set(childId, childRecord);
            if (parentRec && !parentRec.childrenIds.includes(childId)) {
              parentRec.childrenIds.push(childId);
              if (parentRec.data) parentRec.data.childrenIds = parentRec.childrenIds;
            }

            buildHierarchy(child, childId);
          }
        }
      };

      buildHierarchy(object, rootId);

      // Assign vibrant symmetrical random colors for box-rig skeletal characters when created fresh (without pre-existing saved childColors)
      const hasSavedChildColors = !!(savedState?.childColors && typeof savedState.childColors === "object" && Object.keys(savedState.childColors).length > 0);
      const hasBoneBoxes = bones.some(b => b && b._boxMesh);
      if (isCharacter && hasBoneBoxes && !hasSavedChildColors && !savedState?.overrideHierarchyColor) {
        const isHeadOrChestChildBox = (nameStr, meshObj) => {
          const n = String(nameStr || "").trim().toLowerCase();
          if (n === "box_ball_l1" || n === "box_ball_l2") return true;
          if (meshObj && meshObj.isMesh && meshObj.parent && meshObj.parent.isMesh && /^box_(head|spine_03)$/i.test(meshObj.parent.name || "")) return true;
          return false;
        };
        const getSymmetryKey = (rawName, meshObj = null) => {
          if (isHeadOrChestChildBox(rawName, meshObj)) return "__head_chest_indicator_box__";
          let s = String(rawName || "").trim().toLowerCase().replace(/^box_/, "");
          s = s.replace(/([_.\-])(left|right|l|r)(?=$|[_.\-\d])/g, "$1sym");
          s = s.replace(/^(left|right|l|r)([_.\-])/g, "sym$2");
          s = s.replace(/^(left|right)(?=[a-z])/g, "sym_");
          return s || rawName;
        };
        const symColorMap = new Map();
        // deterministic per character (was Math.random(): unsaved characters changed colours on every load/render)
        const hueSeed = String(rootRecord?.data?.id || rootRecord?.data?.name || "character");
        const baseHue = typeof this.sceneManager?._hashString32 === "function"
          ? this.sceneManager._hashString32(hueSeed) % 360
          : 0;
        const sharedBrightChildHex = "#" + new THREE.Color().setHSL(((baseHue + 55) % 360) / 360, 0.95, 0.74).getHexString();
        symColorMap.set("__head_chest_indicator_box__", sharedBrightChildHex);
        let groupIdx = 0;
        if (!rootRecord.data.childColors) rootRecord.data.childColors = {};
        const assignSymColor = (recItem) => {
          if (!recItem || !recItem.data) return;
          const bMesh = recItem.mesh;
          const isTargetPart = (bMesh && bMesh.isBone && bMesh._boxMesh) || (bMesh && bMesh.isMesh);
          if (isTargetPart) {
            const symKey = getSymmetryKey(recItem.data.name || recItem.data.id, bMesh);
            let hex = symColorMap.get(symKey);
            if (!hex) {
              const hue = (baseHue + groupIdx * 137.508) % 360;
              const sat = 0.68 + ((groupIdx % 3) * 0.08);
              const light = 0.54 + ((groupIdx % 2) * 0.08);
              const c = new THREE.Color().setHSL(hue / 360, Math.min(0.88, sat), Math.min(0.68, light));
              hex = "#" + c.getHexString();
              symColorMap.set(symKey, hex);
              groupIdx++;
            }
            recItem.data.color = hex;
            recItem.data.hasCustomColor = true;
            if (recItem.rawFileState) recItem.rawFileState.color = hex;
            rootRecord.data.childColors[recItem.data.name] = hex;
            rootRecord.data.childColors[recItem.data.id] = hex;
            this.sceneManager.setObjectColor(recItem.data.id, hex, true);
          }
          if (Array.isArray(recItem.childrenIds)) {
            for (const cid of recItem.childrenIds) {
              assignSymColor(this.sceneManager.sceneObjects.get(cid));
            }
          }
        };
        assignSymColor(rootRecord);
      }

      // Filter out animation tracks targeting ignored/deleted embedded cameras while preserving all object & bone animation tracks!
      const animatedNodeNamesAndUuids = new Set();
      if (object.animations && object.animations.length > 0) {
        const validNodeNames = new Set();
        if (rootRawName) validNodeNames.add(rootRawName);
        if (object.name) validNodeNames.add(object.name);
        if (object.uuid) validNodeNames.add(object.uuid);
        object.traverse((n) => {
          if (n.name) validNodeNames.add(n.name);
          if (n.uuid) validNodeNames.add(n.uuid);
        });

        for (const clip of object.animations) {
          if (Array.isArray(clip.tracks)) {
            clip.tracks = clip.tracks.filter(track => {
              if (!track || !track.name) return false;
              const propIdx = track.name.lastIndexOf('.');
              let nodePath = propIdx > 0 ? track.name.slice(0, propIdx) : track.name.split('.')[0];
              // 0.8.4: tracks on an object's own sub-objects ("<node>.material.opacity", "<node>.material[0].color")
              // name the node first; take it from three.js' own parser
              try {
                const pb = THREE.PropertyBinding?.parseTrackName?.(track.name);
                if (pb && pb.objectName && pb.nodeName) nodePath = pb.nodeName;
              } catch (e) {}
              const segments = nodePath.split(/[\/|:]/).filter(Boolean);
              for (const seg of segments) {
                if (ignoredCameraNamesAndUuids.has(seg)) return false;
              }
              // Rewrite track root target name if track targeted rootRawName and object.name was renamed to rootDisplayName
              if (rootRawName && object.name !== rootRawName && segments.length === 1 && segments[0] === rootRawName) {
                track.name = object.name + track.name.slice(propIdx);
                animatedNodeNamesAndUuids.add(object.name);
                return true;
              }
              const leafTarget = segments[segments.length - 1] || nodePath;
              if (ignoredCameraNamesAndUuids.has(leafTarget)) return false;
              if (leafTarget && !validNodeNames.has(leafTarget) && !validNodeNames.has(nodePath)) {
                return false;
              }
              for (const seg of segments) animatedNodeNamesAndUuids.add(seg);
              animatedNodeNamesAndUuids.add(leafTarget);
              animatedNodeNamesAndUuids.add(nodePath);
              return true;
            });
          }
        }
        object.animations = object.animations.filter(clip => clip && Array.isArray(clip.tracks) && clip.tracks.length > 0);
        rootRecord.clips = object.animations;
      }

      // Mark all sceneObjects records (root and children) that are animated by AnimationMixer clips
      if (animatedNodeNamesAndUuids.size > 0) {
        if (animatedNodeNamesAndUuids.has(rootRawName) || animatedNodeNamesAndUuids.has(object.name) || animatedNodeNamesAndUuids.has(object.uuid)) {
          rootRecord.isDrivenByClip = true;
        }
        for (const [, recItem] of this.sceneManager.sceneObjects.entries()) {
          if (!recItem || !recItem.isFbxImported || !recItem.mesh) continue;
          const mName = recItem.mesh.name || recItem.data?.name || '';
          const mUuid = recItem.mesh.uuid || '';
          if ((mName && animatedNodeNamesAndUuids.has(mName)) || (mUuid && animatedNodeNamesAndUuids.has(mUuid)) || recItem.mesh.isBone || recItem.data?.type === 'bone') {
            recItem.isDrivenByClip = true;
          }
        }
      }

      // Setup AnimationMixer and Action clips (including FBX camera quaternion tracks!)
      if (object.animations && object.animations.length > 0) {
        let maxDuration = 0;
        for (const clip of object.animations) {
          if (clip.duration > maxDuration) maxDuration = clip.duration;
          if (clip.tracks) {
            for (const track of clip.tracks) {
              if (track.name && track.name.endsWith('.quaternion')) {
                const nodeName = track.name.split('.')[0];
                for (const [cId, cRec] of this.sceneManager.sceneObjects) {
                  if (cRec.data?.type === 'camera' && (cRec.mesh?.name === nodeName || cRec.data?.name === nodeName || cId.includes(nodeName))) {
                    cRec.rawAnimTracks = cRec.rawAnimTracks || [];
                    cRec.rawAnimTracks.push({
                      track: track,
                      rawValues: new Float32Array(track.values)
                    });
                  }
                }
              }
            }
          }
        }

        const mixer = new THREE.AnimationMixer(object);
        mixer._ownerRecord = rootRecord;
        rootRecord.mixer = mixer;
        this.animationMixers.push(mixer);

        if (savedState?.editedActionClips && typeof savedState.editedActionClips === 'object') {
          rootRecord.data.editedActionClips = JSON.parse(JSON.stringify(savedState.editedActionClips));
          for (const [cIdxStr, trackMap] of Object.entries(savedState.editedActionClips)) {
            const cIdx = parseInt(cIdxStr, 10);
            const targetClip = object.animations[cIdx];
            if (targetClip && trackMap && typeof trackMap === 'object' && Array.isArray(targetClip.tracks)) {
              for (const [tName, tData] of Object.entries(trackMap)) {
                const trObj = targetClip.tracks.find(t => t && t.name === tName);
                if (trObj && Array.isArray(tData?.times) && Array.isArray(tData?.values)) {
                  trObj.times = new Float32Array(tData.times);
                  trObj.values = new Float32Array(tData.values);
                }
              }
              if (typeof targetClip.resetDuration === 'function') {
                targetClip.resetDuration();
              }
            }
          }
        }
        const currentSpeed = (rootRecord.animSpeed !== undefined) ? rootRecord.animSpeed : 1.0;
        for (const clip of object.animations) {
          const action = mixer.clipAction(clip);
          action.timeScale = currentSpeed;
          rootRecord.actions.push(action);
        }

        if (!isCharacter) {
          // For imported 3D scenes (objects + camera animations), play all clips simultaneously!
          for (const act of rootRecord.actions) {
            act.play();
          }
          if (maxDuration > 0 && !savedState) {
            const neededFrames = Math.ceil(maxDuration * (this.engine.fps || 30));
            if (neededFrames > this.engine.totalFrames) {
              this.setTotalFrames(neededFrames);
            }
          }
        } else {
          const startIdx = rootRecord.activeClipIndex || 0;
          if (rootRecord.actions[startIdx]) {
            rootRecord.actions[startIdx].play();
          }
        }

        // Keep playback paused at current frame on import
        this.engine.isPlaying = false;
        const playBtn = document.getElementById('btn-play');
        if (playBtn) {
          playBtn.classList.remove('active-play');
          playBtn.textContent = '▶';
        }
        this.notifyParentPlaybackState?.(false, this.engine.currentFrame, false, false);

        if (rootRecord.freezeFirstFrame) {
          mixer.setTime(0);
        } else {
          mixer.setTime((this.engine.currentFrame || 0) / (this.engine.fps || 24));
        }
      }

      this.sceneManager.scene.add(object);

      // Auto fit model scale if too large or small (skip if imported 3D scene contains its own camera so 1:1 camera-scene coordinates are preserved)
      if (!savedState) {
        if (!firstFbxCamId) {
          const box = new THREE.Box3().setFromObject(object);
          const size = new THREE.Vector3();
          box.getSize(size);
          const maxDim = Math.max(size.x, size.y, size.z);
          if (maxDim > 50) {
            const s = 10 / maxDim;
            object.scale.set(s, s, s);
          } else if (maxDim < 0.1 && maxDim > 0) {
            const s = 2 / maxDim;
            object.scale.set(s, s, s);
          }
        }
      } else {
        this.applyFbxHierarchyOverrides(rootRecord, savedState);
      }
      object.updateMatrixWorld(true);

      // Bake originalKeyframes for any imported camera (and its parent hierarchy) if animations exist
      if (rootRecord.mixer && importedCamIds.length > 0) {
        const fps = this.engine.fps || 24;
        const totalF = this.engine.totalFrames || 120;
        for (const cId of importedCamIds) {
          const cRec = this.sceneManager.sceneObjects.get(cId);
          if (!cRec || !cRec.mesh) continue;
          const posKeys = [];
          const rotKeys = [];
          const fovKeys = [];
          let hasPosVariation = false;
          let hasRotVariation = false;
          let p0 = null;
          let r0 = null;
          const rOrder = cRec.data.rotationOrder || cRec.mesh.rotation.order || 'XYZ';

          for (let f = 0; f < totalF; f++) {
            rootRecord.mixer.setTime(f / fps);
            object.updateMatrixWorld(true);
            cRec.mesh.rotation.setFromQuaternion(cRec.mesh.quaternion, rOrder);
            const curP = [
              parseFloat(cRec.mesh.position.x.toFixed(4)),
              parseFloat(cRec.mesh.position.y.toFixed(4)),
              parseFloat(cRec.mesh.position.z.toFixed(4))
            ];
            const curR = [
              parseFloat((cRec.mesh.rotation.x * 180 / Math.PI).toFixed(4)),
              parseFloat((cRec.mesh.rotation.y * 180 / Math.PI).toFixed(4)),
              parseFloat((cRec.mesh.rotation.z * 180 / Math.PI).toFixed(4))
            ];
            if (!p0) {
              p0 = curP;
              r0 = curR;
            } else {
              if (Math.hypot(curP[0] - p0[0], curP[1] - p0[1], curP[2] - p0[2]) > 0.0005) hasPosVariation = true;
              if (Math.hypot(curR[0] - r0[0], curR[1] - r0[1], curR[2] - r0[2]) > 0.01) hasRotVariation = true;
            }
            posKeys.push({ frame: f, value: curP, interpolation: 'smooth' });
            rotKeys.push({ frame: f, value: curR, interpolation: 'smooth' });
            fovKeys.push({ frame: f, value: cRec.data.fov || 50, interpolation: 'smooth' });
          }

          const hasFovVariation = this.hasTrackVariation(fovKeys, 0.01);
          if (hasPosVariation || hasRotVariation || hasFovVariation || (cRec.rawAnimTracks && cRec.rawAnimTracks.length > 0)) {
            cRec.isFbxAnimatedCamera = true;
            cRec.data.originalKeyframes = {
              position: posKeys,
              rotation: rotKeys,
              fov: hasFovVariation ? fovKeys : []
            };
            cRec.data.fbxBakedKeyframes = JSON.parse(JSON.stringify(cRec.data.originalKeyframes));
          }
        }
        // Restore mixer to current frame
        if (rootRecord.freezeFirstFrame) {
          rootRecord.mixer.setTime(0);
        } else {
          rootRecord.mixer.setTime((this.engine.currentFrame || 0) / fps);
        }
        if (savedState) {
          this.applyFbxHierarchyOverrides(rootRecord, savedState);
        }
        object.updateMatrixWorld(true);
      }

      // Restore any saved camera settings (from loadSceneData / scene_in) for imported cameras (strictly qualified by rootDisplayName)
      for (const cId of importedCamIds) {
        const cRec = this.sceneManager.sceneObjects.get(cId);
        if (!cRec) continue;
        let savedCam = this._savedCamerasById?.get(`${rootDisplayName}::${cId}`)
                    || this._savedCamerasById?.get(`${rootDisplayName}:${cRec.data.name}`)
                    || this._savedCamerasById?.get(cId);
        if (savedCam && savedCam.rootObjectName && savedCam.rootObjectName !== rootDisplayName) {
          savedCam = null;
        }
        if (!savedCam && this._savedCamerasById) {
          for (const [, sc] of this._savedCamerasById.entries()) {
            if (!sc) continue;
            if (sc.rootObjectName && sc.rootObjectName !== rootDisplayName) continue;
            if (sc.name === cRec.data.name) {
              savedCam = sc;
              if (this._desiredActiveCameraId === sc.id) {
                this._desiredActiveCameraId = cId;
              }
              break;
            }
          }
        }
        if (savedCam) {
          if (savedCam.isHoudiniAligned && !cRec.isHoudiniAligned) {
            this.toggleHoudiniCameraAlignment(cId, true);
          }
          if (savedCam.pos && cRec.mesh) {
            cRec.data.pos = [...savedCam.pos];
            cRec.mesh.position.set(savedCam.pos[0], savedCam.pos[1], savedCam.pos[2]);
            cRec.initialPose.pos = [...savedCam.pos];
          }
          if (savedCam.rot && cRec.mesh) {
            const rOrd = savedCam.rotationOrder || cRec.data.rotationOrder || 'XYZ';
            cRec.data.rot = [...savedCam.rot];
            cRec.data.rotationOrder = rOrd;
            cRec.mesh.rotation.order = rOrd;
            cRec.mesh.rotation.set(savedCam.rot[0] * Math.PI / 180, savedCam.rot[1] * Math.PI / 180, savedCam.rot[2] * Math.PI / 180, rOrd);
            cRec.initialPose.rot = [...savedCam.rot];
          }
          if (savedCam.originalKeyframes) {
            cRec.data.originalKeyframes = JSON.parse(JSON.stringify(savedCam.originalKeyframes));
          }
          if (savedCam.keyframes && (savedCam.keyframes.position?.length || savedCam.keyframes.rotation?.length)) {
            cRec.data.keyframes = JSON.parse(JSON.stringify(savedCam.keyframes));
          }
          if (savedCam.basePose !== undefined) {
            cRec.basePose = savedCam.basePose ? JSON.parse(JSON.stringify(savedCam.basePose)) : null;
            cRec.data.basePose = cRec.basePose;
          }
          cRec.baseStagingPose = {
            pos: [...cRec.data.pos],
            rot: [...cRec.data.rot],
            fov: savedCam.fov || cRec.data.fov || 50,
            far: savedCam.far !== undefined ? savedCam.far : (cRec.data.far || 100)
          };
          if (savedCam.motionKeyframes) {
            cRec.data.motionKeyframes = JSON.parse(JSON.stringify(savedCam.motionKeyframes));
          }
          if (savedCam.bezierTrajectory) {
            cRec.data.bezierTrajectory = JSON.parse(JSON.stringify(savedCam.bezierTrajectory));
            if (cRec.data.motionKeyframes) {
              this.sceneManager.createOrUpdateBezierTrajectoryCurve(cId, cRec.data.bezierTrajectory);
            }
          }
          if (savedCam.motionPresetName) {
            cRec.data.motionPresetName = savedCam.motionPresetName;
          }
          if (savedCam.controlData) {
            cRec.data.controlData = JSON.parse(JSON.stringify(savedCam.controlData));
          }
          const fbxCamExtra = {};
          for (const k of ['fov', 'userFov', 'far', 'userFar', 'focalLengthMm', 'focusDistance', 'autoFocusTarget', 'aimMode', 'targetAnchor', 'aimDamping', 'framingOffsetX', 'framingOffsetY', 'dutchAngle', 'hudGuideMode', 'shotBlockPreset', 'shotBlockOffset', 'color']) {
            if (savedCam[k] !== undefined) {
              cRec.data[k] = savedCam[k];
              fbxCamExtra[k] = savedCam[k];
            }
          }
          if (Object.keys(fbxCamExtra).length > 0) {
            this.sceneManager.updateCameraParams(cId, fbxCamExtra);
          }
          if (cRec.data.originalKeyframes && !this.hasTrackVariation(cRec.data.originalKeyframes.fov, 0.01)) {
            cRec.data.originalKeyframes.fov = [];
          }
        }
        this.recomputeCameraComposite(cId);
        if (!this.isRestoringScene && !isRestoreLoad) {
          this.ensureCameraShotTrackForCamera?.(cId);
        }
      }

      // Activate desired camera (from scene_in / saved workflow) or newly imported FBX camera
      if (this._desiredActiveCameraId && importedCamIds.includes(this._desiredActiveCameraId)) {
        this.setActiveCamera(this._desiredActiveCameraId, false);
      } else if (firstFbxCamId && !savedState && !this._hasRestoredPaneViews && this.workspaceRoleMode !== 'stage') {
        this.setActiveCamera(firstFbxCamId, false);
        this.setCameraViewMode('director');
      }

      // Create custom anatomical SkeletonHelper and interactive Bone Joint markers for Pose Mode
      if (bones.length > 0) {
        const validPairs = [];
        bones.forEach(b => {
          if (b.parent && b.parent.isBone) {
            if (!this.isNonAnatomicalBone(rootRecord, b) && !this.isNonAnatomicalBone(rootRecord, b.parent)) {
              validPairs.push({ parent: b.parent, bone: b });
            }
          }
        });

        const lineGeo = new THREE.BufferGeometry();
        const positions = new Float32Array(validPairs.length * 6);
        lineGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));

        const lineMat = new THREE.LineBasicMaterial({
          color: 0x00d2ff,
          linewidth: 2,
          depthTest: false,
          depthWrite: false,
          transparent: true,
          opacity: 0.85
        });

        const skelHelper = new THREE.LineSegments(lineGeo, lineMat);
        skelHelper.name = 'SkeletonHelper_' + rootId;
        skelHelper.renderOrder = 9998;
        skelHelper.visible = false;
        skelHelper.matrixAutoUpdate = false;
        skelHelper.validPairs = validPairs;

        const _vP = new THREE.Vector3();
        const _vC = new THREE.Vector3();
        skelHelper.update = function() {
          const posAttr = this.geometry.getAttribute('position');
          if (!posAttr) return;
          const arr = posAttr.array;
          let idx = 0;
          for (let i = 0; i < this.validPairs.length; i++) {
            const pair = this.validPairs[i];
            pair.parent.getWorldPosition(_vP);
            pair.bone.getWorldPosition(_vC);
            arr[idx++] = _vP.x;
            arr[idx++] = _vP.y;
            arr[idx++] = _vP.z;
            arr[idx++] = _vC.x;
            arr[idx++] = _vC.y;
            arr[idx++] = _vC.z;
          }
          posAttr.needsUpdate = true;
        };
        skelHelper.updateMatrixWorld = function(force) {
          if (this.visible) this.update();
          THREE.LineSegments.prototype.updateMatrixWorld.call(this, force);
        };
        skelHelper.update();
        this.sceneManager.scene.add(skelHelper);
        rootRecord.skeletonHelper = skelHelper;

        // Measure normalized world scale after object scaling
        const finalBox = new THREE.Box3().setFromObject(object);
        const finalSize = new THREE.Vector3();
        finalBox.getSize(finalSize);
        const worldHeight = Math.max(0.1, finalSize.y);
        // Exquisite joint radius ~1.2% of model world height (~2cm for 1.8m character)
        const jointRadius = Math.max(0.008, Math.min(0.035, worldHeight * 0.012));

        const jointGroup = new THREE.Group();
        jointGroup.name = 'JointGroup_' + rootId;
        jointGroup.renderOrder = 9999;
        jointGroup.visible = false;
        this.sceneManager.scene.add(jointGroup);
        rootRecord.jointGroup = jointGroup;
        rootRecord.boneMarkers = [];

        const jointGeo = new THREE.SphereGeometry(jointRadius, 12, 12);
        const tempPos = new THREE.Vector3();

        bones.forEach((b, idx) => {
          b.getWorldPosition(tempPos);
          const jointMat = new THREE.MeshBasicMaterial({
            color: 0x00d2ff,
            depthTest: false,
            depthWrite: false,
            transparent: true,
            opacity: 0.95
          });
          const marker = new THREE.Mesh(jointGeo, jointMat);
          marker.renderOrder = 9999;
          marker.position.copy(tempPos);
          const baseRelScale = this.getHumanoidBoneRelativeScale(rootRecord, b);
          const isNonAnat = this.isNonAnatomicalBone(rootRecord, b);
          marker.userData = {
            isBoneMarker: true,
            bone: b,
            boneIndex: idx,
            rootId: rootId,
            baseScale: baseRelScale,
            isNonAnatomical: isNonAnat
          };
          marker.scale.set(baseRelScale, baseRelScale, baseRelScale);
          if (isNonAnat) {
            marker.visible = false;
          }
          jointGroup.add(marker);
          rootRecord.boneMarkers.push(marker);
        });

        this.sceneManager.updateJointMarkers(rootRecord);
      }

      if (cleanTargetKey) {
        this._loadingUrls?.delete(cleanTargetKey);
        this._pendingModelLoads?.delete(cleanTargetKey);
        this._pendingModelSavedStatesByClean?.delete(cleanTargetKey);
      }
      if (rootId) {
        this._pendingModelSavedStates?.delete(rootId);
      }
      if (savedState?.id) {
        this._pendingModelSavedStates?.delete(savedState.id);
      }
      this.applyLocalOverridesToScene();
      // 0.8.6: material preset / library texture (materials.js). scene_io applies saved materials right after
      // the objects are created, before an async model is here, so they would reach no mesh: apply it now
      const matSpec = this.sceneManager.sceneObjects.get(rootId)?.data?.material || savedState?.material;
      if (matSpec) this.setObjectMaterial?.(rootId, matSpec, { silent: true });
      for (const [cid, crec] of this.sceneManager.sceneObjects.entries()) {
        if (crec && crec.data?.type === "camera_trajectory_curve" && (crec.data.targetObjectId === rootId || crec.data.targetCameraId === rootId)) {
          this.onTrajectoryCurveOrPointTransformed?.(cid, false);
        }
      }
      this.sceneManager.applyStudioLightingToScene?.();
      if (this._lastConnectedStagePorts) {
        this.syncStagePortLayers(this._lastConnectedStagePorts);
      } else {
        this.applyAllSceneLayersVisibility?.();
        this.renderSceneLayersTracks?.();
      }
      if (!isRestoreLoad && !isExternalConnected && !firstFbxCamId) {
        this.sceneManager.selectedObjectId = rootId;
        this.gizmoManager?.attachToObject(rootId);
      }
      this.sceneManager.applyViewportWireframeState?.();
      this.updateOutliner();
      this.updateInspector();
      if (this.curveEditor) {
        this.curveEditor.ensureCameraTab();
        this.curveEditor.renderTabs();
        this.curveEditor.renderChannels();
        this.curveEditor.fitView(false);
        this.curveEditor.draw();
      }
      this.sceneManager.render();
      if (!this.isRestoringScene) {
        if (savedState?.isFromSceneIn) {
          this.notifyChange({ isCascadeSync: true, suppressUndo: true });
        } else {
          this.notifyChange({ isCascadeSync: true, suppressUndo: isRestoreLoad });
        }
      }
    };

    const onModelError = (err) => {
      if (inFlightKey) this._inFlightModelLoads?.delete(inFlightKey);
      this._settleModelLoad(cleanTargetKey, true, name);
      console.error('[SparkKeyframe] 3D model load error:', err);
    };

    try {
      if (ext === 'fbx') {
        if (!THREE.FBXLoader && window.VendorLoader?.loadAllDependencies) {
          try { await window.VendorLoader.loadAllDependencies(); } catch (e) {}
        }
        if (THREE.FBXLoader) {
          const loader = new THREE.FBXLoader();
          loader.load(url, onModelLoaded, undefined, (err) => {
            if (name.toLowerCase() === 'ual1_box_character.fbx') {
              const fallbackUrl1 = '/rt_3d_vp/serve_3d?file=UAL1_Box_Character.fbx';
              const fallbackUrl2 = '/extensions/RT_3D_VP_Studio/assets/UAL1_Box_Character.fbx';
              if (url !== fallbackUrl1) {
                loader.load(fallbackUrl1, onModelLoaded, undefined, () => {
                  loader.load(fallbackUrl2, onModelLoaded, undefined, onModelError);
                });
                return;
              }
            }
            onModelError(err);
          });
        } else {
          onModelError(new Error('THREE.FBXLoader is not available'));
        }
      } else if (ext === 'gltf' || ext === 'glb') {
        if (THREE.GLTFLoader) {
          const loader = new THREE.GLTFLoader();
          loader.load(url, (gltf) => {
            const group = gltf.scene;
            group.animations = gltf.animations;
            onModelLoaded(group);
          }, undefined, onModelError);
        } else {
          onModelError(new Error('THREE.GLTFLoader is not available'));
        }
      } else if (ext === 'obj') {
        if (THREE.OBJLoader) {
          const loader = new THREE.OBJLoader();
          loader.load(url, onModelLoaded, undefined, onModelError);
        } else {
          onModelError(new Error('THREE.OBJLoader is not available'));
        }
      } else if (ext === 'json') {
        // 0.8.3: Three.js object JSON (Object3D.toJSON format), written by the Three.js scene importer
        // (rt_vp/threejs_import.py: one self-contained file per top-level object, images inlined)
        try {
          const resp = await fetch(url);
          if (!resp.ok) throw new Error(`HTTP ${resp.status} loading ${name}`);
          const json = await resp.json();
          // 0.8.6: a scatter file (worldgen.js) = one library model instanced many times
          const obj = (json && json.rtvp === 'scatter' && this.buildScatterFromSpec)
            ? await this.buildScatterFromSpec(json)
            : await new THREE.ObjectLoader().parseAsync(jsonSafeMaterials(json));
          obj.rotation.order = 'XYZ';  // the importer writes `rot` in XYZ for these models (three.js' default order)
          // 0.8.4: toJSON writes colours as sRGB hex; the stage linearizes material colours per render but leaves custom
          // shaders alone, so a ShaderMaterial's colour uniforms are made linear here (what the source page rendered with)
          obj.traverse((o) => {
            const ms = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
            for (const m of ms) {
              if (!m || !(m.isShaderMaterial || m.isRawShaderMaterial) || !m.uniforms) continue;
              for (const u of Object.values(m.uniforms)) if (u && u.value && u.value.isColor) u.value.convertSRGBToLinear();
            }
          });
          // 0.8.4: per-frame values an AnimationClip cannot carry (instance matrices / colours, texture offsets, shader
          // uniforms, the object's own visibility) come as a binary frame cache next to the model; app.applyFrameCaches
          const fc = obj.userData.rtFrameCache;
          if (fc && fc.file && Array.isArray(fc.channels)) {
            try {
              const u = new URL(url, window.location.href);
              const key = ['file', 'filename'].find((k) => u.searchParams.get(k));
              if (key) u.searchParams.set(key, u.searchParams.get(key).replace(/[^/\\]*$/, fc.file));
              else u.pathname = u.pathname.replace(/[^/]*$/, encodeURIComponent(fc.file));
              const r2 = await fetch(u.toString());
              if (!r2.ok) throw new Error(`HTTP ${r2.status}`);
              Object.defineProperty(obj, '__rtFrameCache', { value: { meta: fc, data: new Float32Array(await r2.arrayBuffer()) },
                                                            enumerable: false, configurable: true, writable: true });
            } catch (e) {
              console.warn(`[RT 3D VP] frame cache ${fc.file} for ${name} not loaded:`, e);
            }
          }
          onModelLoaded(obj);
        } catch (err) {
          onModelError(err);
        }
      } else if (ext === 'splat' || ext === 'ply') {
        // v0.7.3: keep the in-flight / loading keys until the splat object exists. They used to be cleared before the
        // download started, so a repeated SYNC_EXTERNAL_MODEL_URLS during the fetch could start a second load.
        let splatCreated = false;
        const releaseSplatLoadKeys = () => {
          if (inFlightKey) this._inFlightModelLoads?.delete(inFlightKey);
          this._settleModelLoad(cleanTargetKey, !splatCreated, name);
        };
        try {
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`HTTP ${resp.status} loading ${name}`);
        const buf = await resp.arrayBuffer();
        const parsed = (ext === 'splat') ? this.parseSplatBuffer(buf) : this.parsePlyBuffer(buf);
        if (parsed && parsed.count > 0) {
          let rec = null;
          let serverUrl = typeof fileOrUrl === 'string' ? url : '';
          let serverFile = typeof fileOrUrl === 'string' ? fileOrUrl : name;
          if (typeof fileOrUrl !== 'string' && fileOrUrl instanceof File) {
            try {
              const fd = new FormData();
              fd.append('file', fileOrUrl);
              fetch('/rt_3d_vp/upload_3d', { method: 'POST', body: fd })
                .then(r => r.json())
                .then(d => {
                  if (d && d.status === 'ok' && rec?.data) {
                    rec.data.modelUrl = d.url;
                    rec.data.modelFile = d.rel_path || d.filename;
                    this.recordLocalOverride?.(rec.data.id, { modelUrl: rec.data.modelUrl, modelFile: rec.data.modelFile, fileName: name });
                    this.notifyChange();
                  }
                })
                .catch(() => {});
            } catch (e) {}
          }

          if (savedState?.id && this.sceneManager.sceneObjects.has(savedState.id)) {
            this.sceneManager.replaceGaussianSplatGeometry(savedState.id, parsed, {
              modelUrl: serverUrl,
              modelFile: serverFile,
              fileName: name,
              name: savedState.name || `3DGS_${baseName}`,
              defaultFlipY: parsed.defaultFlipY
            });
            rec = this.sceneManager.sceneObjects.get(savedState.id);
          } else {
            const initFlipY = savedState?.flipY !== undefined ? !!savedState.flipY : (!!parsed.defaultFlipY && !parsed.worldAligned);
            rec = this.sceneManager.createGaussianSplatObject(parsed, {
              id: savedState?.id,
              name: savedState?.name || this.sceneManager.getUniqueName(`3DGS_${baseName}`),
              modelUrl: serverUrl,
              modelFile: serverFile,
              fileName: name,
              splatMode: savedState?.splatMode || 'scene',
              splatScale: savedState?.splatScale !== undefined ? savedState.splatScale : 1.0,
              anisotropy: savedState?.anisotropy !== undefined ? savedState.anisotropy : 1.0,
              kernelSharpness: savedState?.kernelSharpness !== undefined ? savedState.kernelSharpness : 1.0,
              opacity: savedState?.opacity !== undefined ? savedState.opacity : 1.0,
              alphaCutoff: savedState?.alphaCutoff !== undefined ? savedState.alphaCutoff : 0.015,
              // v0.7.3: undefined -> createGaussianSplatObject derives it from the cloud size (0 used to cull everything)
              cropRadius: (parseFloat(savedState?.cropRadius) > 0) ? savedState.cropRadius : undefined,
              brightness: savedState?.brightness !== undefined ? savedState.brightness : 1.0,
              saturation: savedState?.saturation !== undefined ? savedState.saturation : 1.0,
              autoCenter: savedState?.autoCenter !== undefined ? !!savedState.autoCenter : !parsed.worldAligned,
              depthSort: savedState?.depthSort !== undefined ? !!savedState.depthSort : true,
              depthWrite: savedState?.depthWrite !== undefined ? !!savedState.depthWrite : false,
              flipY: initFlipY,
              lockToCamera: savedState?.lockToCamera || false,
              pos: savedState?.pos || [0, 0, 0],
              rot: savedState?.rot || [0, 0, 0],
              scale: savedState?.scale || [1, 1, 1],
              keyframes: savedState?.keyframes || {}
            });
          }
          if (rec) {
            splatCreated = true;
            rec.isExternalConnected = !!(savedState?.isExternalConnected || isExternalConnected);
            if (rec.data) rec.data.isExternalConnected = rec.isExternalConnected;
            this.gizmoManager.attachToObject(rec.data.id);
            this.updateOutliner();
            this.updateInspector();
            this.renderEntitySpecificParams?.(rec);
            this.sceneManager.render();
            if (!this.isRestoringScene) {
              this.notifyChange({ immediateUndo: !(fileOrUrl && typeof fileOrUrl === 'string') });
            }
          }
        }
        } finally {
          releaseSplatLoadKeys();
        }
      }
    } catch (e) {
      console.error('[SparkKeyframe] Error loading 3D asset:', e);
    }
  }

  setActiveModelClip(recordId, clipIndex) {
    const rec = this.sceneManager.sceneObjects.get(recordId);
    if (!rec || !rec.actions || !rec.actions[clipIndex]) return;
    const currentIdx = rec.activeClipIndex || 0;
    if (currentIdx !== clipIndex) {
      const prevAction = rec.actions[currentIdx];
      const nextAction = rec.actions[clipIndex];
      if (prevAction) prevAction.fadeOut(0.2);
      if (nextAction) {
        nextAction.reset().fadeIn(0.2).play();
      }
      rec.activeClipIndex = clipIndex;
      if (rec.data) rec.data.activeClipIndex = clipIndex;
      this.recordLocalOverride?.(recordId, { activeClipIndex: clipIndex });
    }
    if (rec.isBakedStaticPose) {
      rec.isBakedStaticPose = false;
      rec.bakedBoneRotations = null;
      rec.bakedBonePositions = null;
      if (rec.data) {
        rec.data.isBakedStaticPose = false;
        delete rec.data.bakedBoneRotations;
        delete rec.data.bakedBonePositions;
      }
      this.recordLocalOverride?.(recordId, { isBakedStaticPose: false, bakedBoneRotations: null, bakedBonePositions: null });
      this.updateModelAnimations?.(this.engine?.currentFrame || 0);
    }
    this.renderEntitySpecificParams(rec);
    this.sceneManager.render();
    this.notifyChange();
  }

  toggleFreezeFirstFrame(recordId) {
    const rec = this.sceneManager.sceneObjects.get(recordId);
    if (!rec) return;
    rec.freezeFirstFrame = !rec.freezeFirstFrame;
    if (rec.data) rec.data.freezeFirstFrame = rec.freezeFirstFrame;
    this.recordLocalOverride?.(recordId, { freezeFirstFrame: rec.freezeFirstFrame });
    if (rec.mixer) {
      if (rec.freezeFirstFrame) {
        rec.mixer.setTime(0);
      } else {
        rec.mixer.setTime((this.engine.currentFrame || 0) / (this.engine.fps || 24));
      }
    }
    this.renderEntitySpecificParams(rec);
    this.sceneManager.render();
    this.notifyChange();
  }

  toggleHoudiniCameraAlignment(camId, silent = false) {
    if (!camId) return;
    const rec = this.sceneManager.sceneObjects.get(camId);
    if (!rec || !rec.mesh) return;

    rec.isHoudiniAligned = !rec.isHoudiniAligned;
    if (rec.data) rec.data.isHoudiniAligned = rec.isHoudiniAligned;
    const align = rec.isHoudiniAligned;
    const THREE = this.THREE;

    if (align) {
      const qOffset = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -Math.PI / 2);
      const baseQuat = rec.rawFbxQuaternion || rec.mesh.quaternion;
      rec.mesh.quaternion.copy(baseQuat).multiply(qOffset);
      rec.mesh.rotation.order = 'ZYX';
      rec.mesh.rotation.setFromQuaternion(rec.mesh.quaternion, 'ZYX');

      rec.data.rot = [
        rec.mesh.rotation.x * 180 / Math.PI,
        rec.mesh.rotation.y * 180 / Math.PI,
        rec.mesh.rotation.z * 180 / Math.PI
      ];
      rec.data.rotationOrder = 'ZYX';

      if (rec.rawAnimTracks && rec.rawAnimTracks.length > 0) {
        const qTemp = new THREE.Quaternion();
        for (const item of rec.rawAnimTracks) {
          for (let i = 0; i < item.track.values.length; i += 4) {
            qTemp.set(item.rawValues[i], item.rawValues[i + 1], item.rawValues[i + 2], item.rawValues[i + 3]);
            qTemp.multiply(qOffset);
            item.track.values[i] = qTemp.x;
            item.track.values[i + 1] = qTemp.y;
            item.track.values[i + 2] = qTemp.z;
            item.track.values[i + 3] = qTemp.w;
          }
        }
      }
    } else {
      if (rec.rawFbxQuaternion) {
        rec.mesh.quaternion.copy(rec.rawFbxQuaternion);
      }
      rec.mesh.rotation.order = rec.rawFbxRotationOrder || 'XYZ';
      if (rec.rawFbxRotation) {
        rec.mesh.rotation.copy(rec.rawFbxRotation);
      } else {
        rec.mesh.rotation.setFromQuaternion(rec.mesh.quaternion, rec.mesh.rotation.order);
      }

      rec.data.rot = [
        rec.mesh.rotation.x * 180 / Math.PI,
        rec.mesh.rotation.y * 180 / Math.PI,
        rec.mesh.rotation.z * 180 / Math.PI
      ];
      rec.data.rotationOrder = rec.rawFbxRotationOrder || 'XYZ';

      if (rec.rawAnimTracks && rec.rawAnimTracks.length > 0) {
        for (const item of rec.rawAnimTracks) {
          item.track.values.set(item.rawValues);
        }
      }
    }

    // Re-bake originalKeyframes if this is an animated FBX camera so its curves & camera_out reflect the Houdini alignment
    if (rec.isFbxImported && rec.parentId) {
      let rootRec = rec;
      while (rootRec && rootRec.parentId && this.sceneManager.sceneObjects.has(rootRec.parentId)) {
        rootRec = this.sceneManager.sceneObjects.get(rootRec.parentId);
      }
      if (rootRec?.mixer && this.hasOriginalAnimation(rec)) {
        const fps = this.engine.fps || 24;
        const totalF = this.engine.totalFrames || 120;
        const posKeys = [];
        const rotKeys = [];
        const fovKeys = [];
        const rOrder = rec.data.rotationOrder || rec.mesh.rotation.order || 'XYZ';
        for (let f = 0; f < totalF; f++) {
          if (rec.rawFbxPosition) rec.mesh.position.copy(rec.rawFbxPosition);
          rootRec.mixer.setTime(f / fps);
          rootRec.mesh.updateMatrixWorld(true);
          rec.mesh.rotation.setFromQuaternion(rec.mesh.quaternion, rOrder);
          posKeys.push({ frame: f, value: [parseFloat(rec.mesh.position.x.toFixed(4)), parseFloat(rec.mesh.position.y.toFixed(4)), parseFloat(rec.mesh.position.z.toFixed(4))], interpolation: 'smooth' });
          rotKeys.push({ frame: f, value: [parseFloat((rec.mesh.rotation.x * 180 / Math.PI).toFixed(4)), parseFloat((rec.mesh.rotation.y * 180 / Math.PI).toFixed(4)), parseFloat((rec.mesh.rotation.z * 180 / Math.PI).toFixed(4))], interpolation: 'smooth' });
          fovKeys.push({ frame: f, value: rec.data.fov || 50, interpolation: 'smooth' });
        }
        rec.data.originalKeyframes = { position: posKeys, rotation: rotKeys, fov: fovKeys };
        rootRec.mixer.setTime((this.engine.currentFrame || 0) / fps);
        this.recomputeCameraComposite(camId);
      }
    }

    if (rec.baseStagingPose && rec.data?.rot) {
      rec.baseStagingPose.rot = [...rec.data.rot];
    }
    this.recomputeCameraComposite(camId);
    if (rec.helper) {
      rec.helper.update();
    }

    if (!silent) {
      this.recordLocalOverride?.(camId, {
        isHoudiniAligned: rec.isHoudiniAligned,
        rot: rec.data?.rot ? [...rec.data.rot] : undefined,
        rotationOrder: rec.data?.rotationOrder,
        originalKeyframes: rec.data?.originalKeyframes ? JSON.parse(JSON.stringify(rec.data.originalKeyframes)) : undefined
      });
      this.updateInspectorTransformsOnly();
      this.renderEntitySpecificParams(rec);
      this.curveEditor?.draw?.();
      this.sceneManager.render();
      this.notifyChange();
    }
  }

  // =========================================================================
  // POSE MODE & SKELETON MANIPULATION (BLENDER / MAYA DCC STANDARD)
  // =========================================================================

  pickBoneAt(clientX, clientY) {
    if (!this.isPoseMode || !this.activePoseCharacterId) return null;
    const rec = this.sceneManager.sceneObjects.get(this.activePoseCharacterId);
    if (!rec || !rec.bones || rec.bones.length === 0) return null;

    const rect = this.canvas.getBoundingClientRect();
    const mouseX = clientX - rect.left;
    const mouseY = clientY - rect.top;
    const camera = this.sceneManager.getActiveCamera();

    let bestBone = null;
    let bestDist = Infinity;
    const tempVec = new this.THREE.Vector3();

    for (let i = 0; i < rec.bones.length; i++) {
      const b = rec.bones[i];
      const m = rec.boneMarkers?.[i];
      if (m?.userData?.isNonAnatomical) continue;
      b.getWorldPosition(tempVec);
      tempVec.project(camera);

      // In front of camera
      if (tempVec.z > 1 || tempVec.z < -1) continue;

      const sx = (tempVec.x * 0.5 + 0.5) * rect.width;
      const sy = (-(tempVec.y * 0.5) + 0.5) * rect.height;
      const dist = Math.hypot(sx - mouseX, sy - mouseY);

      if (dist < bestDist) {
        bestDist = dist;
        bestBone = b;
      }
    }

    // Generous 32px screen proximity threshold
    if (bestBone && bestDist <= 40) {
      return { bone: bestBone, rootId: this.activePoseCharacterId };
    }
    return null;
  }

  updateBoneHover(clientX, clientY) {
    if (!this.isPoseMode || !this.activePoseCharacterId) return;
    const rec = this.sceneManager.sceneObjects.get(this.activePoseCharacterId);
    if (!rec || !rec.bones || !rec.boneMarkers) return;

    const hit = this.pickBoneAt(clientX, clientY);
    const hoveredBone = hit ? hit.bone : null;

    if (hoveredBone) {
      this.canvas.style.cursor = 'pointer';
    } else {
      this.canvas.style.cursor = 'default';
    }

    for (let i = 0; i < rec.bones.length; i++) {
      const b = rec.bones[i];
      const m = rec.boneMarkers[i];
      if (!m) continue;
      if (m.userData?.isNonAnatomical) {
        m.visible = false;
        continue;
      }

      const bs = Number(m.userData?.baseScale) || 1.0;
      if (b === hoveredBone) {
        m.material.color.setHex(0xfacc15); // Hover: glowing amber/gold
        m.scale.set(bs * 1.45, bs * 1.45, bs * 1.45);
      } else if (b === this.selectedBone) {
        m.material.color.setHex(0x10b981); // Selected: bright emerald green
        m.scale.set(bs * 1.35, bs * 1.35, bs * 1.35);
      } else {
        m.material.color.setHex(0x00d2ff); // Normal: cyan
        m.scale.set(bs, bs, bs);
      }
    }
    this.sceneManager.render();
  }

  setPoseMode(enabled, characterId = null, skipReattach = false) {
    this.isPoseMode = !!enabled;
    const targetCharId = characterId || this.activePoseCharacterId || this.sceneManager.selectedObjectId;
    let rec = targetCharId ? this.sceneManager.sceneObjects.get(targetCharId) : null;
    // Resolve up to root character if a child mesh or bone node was selected
    while (rec && rec.parentId) {
      const p = this.sceneManager.sceneObjects.get(rec.parentId);
      if (p) rec = p;
      else break;
    }
    if (!rec || !rec.bones || rec.bones.length === 0) {
      for (const [id, r] of this.sceneManager.sceneObjects.entries()) {
        if (r.bones && r.bones.length > 0) {
          rec = r;
          break;
        }
      }
    }

    this.activePoseCharacterId = rec ? rec.data.id : null;

    const toolPose = document.getElementById('tool-pose');
    if (toolPose) {
      toolPose.classList.toggle('active', this.isPoseMode);
    }

    // Always restore any previously semi-transparent character materials first
    if (this._originalMaterialStates) {
      for (const [m, state] of this._originalMaterialStates.entries()) {
        m.transparent = state.transparent;
        m.opacity = state.opacity;
        m.depthWrite = state.depthWrite;
        m.needsUpdate = true;
      }
      this._originalMaterialStates.clear();
    }

    // ONLY the currently selected character is set to 50% opacity!
    if (this.isPoseMode && rec && rec.mesh) {
      if (!this._originalMaterialStates) {
        this._originalMaterialStates = new Map();
      }
      rec.mesh.traverse((child) => {
        if (child.isMesh && child.material) {
          const mats = Array.isArray(child.material) ? child.material : [child.material];
          mats.forEach(m => {
            if (!this._originalMaterialStates.has(m)) {
              this._originalMaterialStates.set(m, {
                transparent: m.transparent,
                opacity: m.opacity,
                depthWrite: m.depthWrite
              });
            }
            m.transparent = true;
            m.opacity = 0.5;
            m.depthWrite = false;
            m.needsUpdate = true;
          });
        }
      });
    }

    // Toggle skeleton helper and markers visibility ONLY for the active character
    for (const [id, r] of this.sceneManager.sceneObjects.entries()) {
      const isTarget = (id === this.activePoseCharacterId);
      const shouldShow = this.isPoseMode && isTarget && this.sceneManager.helpersVisible;
      if (r.skeletonHelper) {
        r.skeletonHelper.visible = shouldShow;
        if (shouldShow) r.skeletonHelper.update();
      }
      if (r.jointGroup) {
        r.jointGroup.visible = shouldShow;
        if (shouldShow) this.sceneManager.updateJointMarkers(r);
      }
      if (r.boneMarkers) {
        r.boneMarkers.forEach(m => {
          m.visible = shouldShow && !m.userData?.isNonAnatomical;
        });
      }
    }

    if (this.isPoseMode && rec && rec.bones && rec.bones.length > 0) {
      const initialBone = this.selectedBone || rec.bones[0];
      this.selectBoneInPoseMode(initialBone, rec.data.id);
    } else {
      this.selectedBone = null;
      if (!skipReattach && rec) {
        this.gizmoManager.attachToObject(rec.data.id);
        this.gizmoManager.setMode('translate');
      } else if (skipReattach) {
        this.gizmoManager.setMode('translate');
      }
      this.updateInspector();
    }
    this.sceneManager.render();
  }

  togglePoseMode(characterId = null) {
    this.setPoseMode(!this.isPoseMode, characterId);
  }

  selectBoneInPoseMode(bone, rootId) {
    if (!bone) return;
    this.selectedBone = bone;
    this.activePoseCharacterId = rootId;

    const rec = this.sceneManager.sceneObjects.get(rootId);
    if (rec && rec.boneMarkers && rec.bones) {
      for (let i = 0; i < rec.bones.length; i++) {
        const b = rec.bones[i];
        const m = rec.boneMarkers[i];
        if (!m) continue;
        if (m.userData?.isNonAnatomical) {
          m.visible = false;
          continue;
        }
        const bs = Number(m.userData?.baseScale) || 1.0;
        if (b === bone) {
          m.material.color.setHex(0x10b981);
          m.scale.set(bs * 1.35, bs * 1.35, bs * 1.35);
        } else {
          m.material.color.setHex(0x00d2ff);
          m.scale.set(bs, bs, bs);
        }
      }
    }

    // Attach Rotate Gizmo directly to the bone
    this.gizmoManager.attachToTarget(bone, rootId);
    this.gizmoManager.setMode('rotate');

    this.renderEntitySpecificParams(rec);
    this.sceneManager.render();
  }

  getBoneRestPose(rec, bone) {
    if (!bone) return null;
    const fromMap = (rec && rec.boneRestPoses && bone.name) ? rec.boneRestPoses.get(bone.name) : null;
    return {
      position: bone.userData?.restPosition || fromMap?.position || null,
      quaternion: bone.userData?.restQuaternion || fromMap?.quaternion || null,
      rotation: bone.userData?.restRotation || fromMap?.rotation || null
    };
  }

  resetBoneRotation(bone) {
    if (!bone) return;
    const rec = this.activePoseCharacterId ? this.sceneManager.sceneObjects.get(this.activePoseCharacterId) : null;
    const rest = this.getBoneRestPose(rec, bone);
    if (rest?.position) {
      bone.position.copy(rest.position);
    }
    if (rest?.quaternion) {
      bone.quaternion.copy(rest.quaternion);
      bone.rotation.setFromQuaternion(bone.quaternion, rest.rotation?.order || bone.rotation.order || 'XYZ');
    } else if (rest?.rotation) {
      bone.rotation.copy(rest.rotation);
    } else {
      bone.rotation.set(0, 0, 0);
    }
    bone.updateMatrixWorld(true);
    if (rec) {
      this.recordCharacterBonePose(rec);
      this.renderEntitySpecificParams(rec);
    }
    this.sceneManager.render();
    this.notifyChange();
  }

  resetAllBones(rootId) {
    const rec = rootId ? this.sceneManager.sceneObjects.get(rootId) : null;
    if (!rec || !rec.bones) return;
    rec.bones.forEach(b => {
      const rest = this.getBoneRestPose(rec, b);
      if (rest?.position) {
        b.position.copy(rest.position);
      }
      if (rest?.quaternion) {
        b.quaternion.copy(rest.quaternion);
        b.rotation.setFromQuaternion(b.quaternion, rest.rotation?.order || b.rotation.order || 'XYZ');
      } else if (rest?.rotation) {
        b.rotation.copy(rest.rotation);
      } else {
        b.rotation.set(0, 0, 0);
      }
      b.updateMatrixWorld(true);
    });
    if (rec.mesh) rec.mesh.updateMatrixWorld(true);
    this.recordCharacterBonePose(rec);
    this.renderEntitySpecificParams(rec);
    this.sceneManager.render();
    this.notifyChange();
  }

  // =========================================================================
  // CAMERA MOTION PRESETS & SCRIPT GENERATION
  // =========================================================================

  getHumanoidBoneSlot(rec, bone) {
    if (!bone) return null;
    if (bone.userData?.humanoidSlot) return bone.userData.humanoidSlot;
    const rig = this.mapHumanoidRigBones(rec);
    for (const [slot, b] of Object.entries(rig)) {
      if (b === bone || b?.name === bone?.name) {
        if (bone.userData) bone.userData.humanoidSlot = slot;
        return slot;
      }
    }
    const name = String(bone.name || "").toLowerCase();
    if (/hips|pelvis|root_?bone|bip01_?pelvis/.test(name)) return "hips";
    if (/thigh|upper_?leg|up_?leg/.test(name)) return /left|l[_.-]/.test(name) ? "leftUpperLeg" : "rightUpperLeg";
    if (/calf|shin|lower_?leg/.test(name)) return /left|l[_.-]/.test(name) ? "leftLowerLeg" : "rightLowerLeg";
    if (/foot/.test(name)) return /left|l[_.-]/.test(name) ? "leftFoot" : "rightFoot";
    if (/toe/.test(name)) return /left|l[_.-]/.test(name) ? "leftToes" : "rightToes";
    if (/spine/.test(name)) return "spine";
    if (/chest|thorax/.test(name)) return "chest";
    if (/neck/.test(name)) return "neck";
    if (/head/.test(name)) return "head";
    if (/shoulder|clavicle/.test(name)) return /left|l[_.-]/.test(name) ? "leftShoulder" : "rightShoulder";
    if (/upper_?arm|up_?arm/.test(name) || (name.includes("arm") && !name.includes("fore") && !name.includes("lower"))) return /left|l[_.-]/.test(name) ? "leftUpperArm" : "rightUpperArm";
    if (/lower_?arm|fore_?arm/.test(name)) return /left|l[_.-]/.test(name) ? "leftLowerArm" : "rightLowerArm";
    if (/hand/.test(name) && !/thumb|index|middle|ring|pinky/.test(name)) return /left|l[_.-]/.test(name) ? "leftHand" : "rightHand";
    if (/finger|thumb|index|middle|ring|pinky/.test(name)) return "finger";
    return null;
  }

  isNonAnatomicalBone(rec, bone) {
    if (!bone) return true;
    const name = String(bone.name || "").toLowerCase();
    if (/root|armature|origin|ground|ik_|pole|target|twist|roll|dummy|nub|aux|ctrl|helper/i.test(name)) {
      if (/hips|pelvis/.test(name)) return false;
      return true;
    }
    const rig = this.mapHumanoidRigBones(rec);
    const hips = rig?.hips;
    if (hips && bone !== hips) {
      let cur = hips.parent;
      while (cur) {
        if (cur === bone) return true; // Parent/ancestor of hips (e.g. Ground Root)
        cur = cur.parent;
      }
    }
    return false;
  }

  getHumanoidBoneRelativeScale(rec, bone) {
    const slot = this.getHumanoidBoneSlot(rec, bone);
    const SCALE_TABLE = {
      hips: 1.0,
      leftUpperLeg: 0.75,
      rightUpperLeg: 0.75,
      leftLowerLeg: 0.5,
      rightLowerLeg: 0.5,
      leftFoot: 0.35,
      rightFoot: 0.35,
      leftToes: 0.2,
      rightToes: 0.2,
      spine: 0.75,
      chest: 0.7,
      upperChest: 0.65,
      neck: 0.55,
      head: 0.65,
      leftShoulder: 0.6,
      rightShoulder: 0.6,
      leftUpperArm: 0.5,
      rightUpperArm: 0.5,
      leftLowerArm: 0.35,
      rightLowerArm: 0.35,
      leftHand: 0.18,
      rightHand: 0.18,
      finger: 0.1
    };
    if (slot && SCALE_TABLE[slot] !== undefined) {
      return SCALE_TABLE[slot];
    }
    const name = String(bone?.name || "").toLowerCase();
    if (/hips|pelvis|root_?bone/.test(name)) return 1.0;
    if (/thigh|upper_?leg/.test(name)) return 0.75;
    if (/calf|shin|lower_?leg|knee/.test(name)) return 0.5;
    if (/foot|ankle/.test(name)) return 0.35;
    if (/toe/.test(name)) return 0.2;
    if (/spine/.test(name)) return 0.75;
    if (/chest|thorax/.test(name)) return 0.7;
    if (/neck/.test(name)) return 0.55;
    if (/head/.test(name)) return 0.65;
    if (/shoulder|clavicle/.test(name)) return 0.6;
    if (/upper_?arm/.test(name)) return 0.5;
    if (/lower_?arm|fore_?arm|elbow/.test(name)) return 0.35;
    if (/hand|wrist/.test(name)) return 0.18;
    if (/finger|thumb|index|middle|ring|pinky/.test(name)) return 0.1;
    return 0.45;
  }

  mapHumanoidRigBones(rec) {
    if (!rec || !rec.bones || rec.bones.length === 0) return {};
    if (rec._humanoidMapCache && Object.keys(rec._humanoidMapCache).length > 0) {
      return rec._humanoidMapCache;
    }
    const primaryBones = rec.bones.filter(b => b && b.name && !/twist|ik_|pole|roll/i.test(b.name));
    const searchPool = primaryBones.length > 0 ? primaryBones : rec.bones;
    const isLeftName = (n) => /(?:^|[_.\-])(left|l)(?:[_.\-]|$)|^(left|l_)/i.test(n);
    const isRightName = (n) => /(?:^|[_.\-])(right|r)(?:[_.\-]|$)|^(right|r_)/i.test(n);

    const rules = [
      { slot: 'hips', test: (n) => /^(hips|pelvis|root_?bone|bip01_?pelvis)$/i.test(n) || /hips|pelvis/i.test(n) },
      { slot: 'spine', test: (n) => /^(spine|spine_?0?1|spine1|bip01_?spine)$/i.test(n) },
      { slot: 'chest', test: (n) => /^(spine_?0?2|spine2|chest|thorax)$/i.test(n) },
      { slot: 'upperChest', test: (n) => /^(spine_?0?3|spine3|upper_?chest)$/i.test(n) },
      { slot: 'neck', test: (n) => /neck/i.test(n) },
      { slot: 'head', test: (n) => /^head$/i.test(n) || /head$/i.test(n) },
      { slot: 'leftShoulder', test: (n) => isLeftName(n) && /shoulder|clavicle/i.test(n) },
      { slot: 'leftUpperArm', test: (n) => isLeftName(n) && /(upper_?arm|up_?arm|^arm|[_.\-]arm)/i.test(n) && !/lower|fore/i.test(n) },
      { slot: 'leftLowerArm', test: (n) => isLeftName(n) && /(lower_?arm|fore_?arm)/i.test(n) },
      { slot: 'leftHand', test: (n) => isLeftName(n) && /(^hand|[_.\-]hand|hand[_.\-]|hand$)/i.test(n) && !/thumb|index|middle|ring|pinky|metacarpal/i.test(n) },
      { slot: 'rightShoulder', test: (n) => isRightName(n) && /shoulder|clavicle/i.test(n) },
      { slot: 'rightUpperArm', test: (n) => isRightName(n) && /(upper_?arm|up_?arm|^arm|[_.\-]arm)/i.test(n) && !/lower|fore/i.test(n) },
      { slot: 'rightLowerArm', test: (n) => isRightName(n) && /(lower_?arm|fore_?arm)/i.test(n) },
      { slot: 'rightHand', test: (n) => isRightName(n) && /(^hand|[_.\-]hand|hand[_.\-]|hand$)/i.test(n) && !/thumb|index|middle|ring|pinky|metacarpal/i.test(n) },
      { slot: 'leftUpperLeg', test: (n) => isLeftName(n) && /(thigh|upper_?leg|up_?leg)/i.test(n) },
      { slot: 'leftLowerLeg', test: (n) => isLeftName(n) && /(calf|shin|lower_?leg|^leg|[_.\-]leg)/i.test(n) && !/upper|up_?leg/i.test(n) },
      { slot: 'leftFoot', test: (n) => isLeftName(n) && /(^foot|[_.\-]foot|foot[_.\-]|foot$)/i.test(n) },
      { slot: 'leftToes', test: (n) => isLeftName(n) && /(ball|toe|toes)/i.test(n) },
      { slot: 'rightUpperLeg', test: (n) => isRightName(n) && /(thigh|upper_?leg|up_?leg)/i.test(n) },
      { slot: 'rightLowerLeg', test: (n) => isRightName(n) && /(calf|shin|lower_?leg|^leg|[_.\-]leg)/i.test(n) && !/upper|up_?leg/i.test(n) },
      { slot: 'rightFoot', test: (n) => isRightName(n) && /(^foot|[_.\-]foot|foot[_.\-]|foot$)/i.test(n) },
      { slot: 'rightToes', test: (n) => isRightName(n) && /(ball|toe|toes)/i.test(n) }
    ];
    const mapped = {};
    for (const rule of rules) {
      const found = searchPool.find(b => rule.test(b.name || '')) || rec.bones.find(b => rule.test(b.name || ''));
      if (found) mapped[rule.slot] = found;
    }
    rec._humanoidMapCache = mapped;
    return mapped;
  }

  recordCharacterBonePose(rec) {
    if (!rec || !rec.bones) return;
    if (!rec.bakedBoneRotations) rec.bakedBoneRotations = {};
    if (!rec.bakedBonePositions) rec.bakedBonePositions = {};
    for (const b of rec.bones) {
      if (!b || !b.name) continue;
      rec.bakedBoneRotations[b.name] = [
        parseFloat(b.rotation.x.toFixed(5)),
        parseFloat(b.rotation.y.toFixed(5)),
        parseFloat(b.rotation.z.toFixed(5)),
        parseFloat(b.quaternion.x.toFixed(6)),
        parseFloat(b.quaternion.y.toFixed(6)),
        parseFloat(b.quaternion.z.toFixed(6)),
        parseFloat(b.quaternion.w.toFixed(6))
      ];
      rec.bakedBonePositions[b.name] = [
        parseFloat(b.position.x.toFixed(5)),
        parseFloat(b.position.y.toFixed(5)),
        parseFloat(b.position.z.toFixed(5))
      ];
      if (b.userData?.id && this.sceneManager?.sceneObjects?.has(b.userData.id)) {
        const bRec = this.sceneManager.sceneObjects.get(b.userData.id);
        if (bRec && bRec.data) {
          bRec.data.pos = [...rec.bakedBonePositions[b.name]];
          bRec.data.rot = [
            parseFloat((b.rotation.x * 180 / Math.PI).toFixed(3)),
            parseFloat((b.rotation.y * 180 / Math.PI).toFixed(3)),
            parseFloat((b.rotation.z * 180 / Math.PI).toFixed(3))
          ];
        }
      }
    }
    rec.isBakedStaticPose = true;
    if (rec.data) {
      rec.data.isBakedStaticPose = true;
      rec.data.bakedBoneRotations = JSON.parse(JSON.stringify(rec.bakedBoneRotations));
      rec.data.bakedBonePositions = JSON.parse(JSON.stringify(rec.bakedBonePositions));
      if (rec.data.id) {
        this.recordLocalOverride?.(rec.data.id, {
          isBakedStaticPose: true,
          bakedBoneRotations: rec.data.bakedBoneRotations,
          bakedBonePositions: rec.data.bakedBonePositions
        });
      }
    }
  }

  applySavedBoneRotations(rec) {
    if (!rec || !rec.bones || !rec.bakedBoneRotations) return;
    for (const b of rec.bones) {
      if (!b || !b.name) continue;
      const rest = this.getBoneRestPose(rec, b);
      if (rec.bakedBonePositions && Array.isArray(rec.bakedBonePositions[b.name])) {
        const p = rec.bakedBonePositions[b.name];
        b.position.set(p[0], p[1], p[2]);
      } else if (rest?.position) {
        b.position.copy(rest.position);
      }
      const r = rec.bakedBoneRotations[b.name];
      if (Array.isArray(r) && r.length >= 3) {
        const order = rest?.rotation?.order || b.rotation.order || 'XYZ';
        if (r.length >= 7) {
          b.quaternion.set(r[3], r[4], r[5], r[6]);
          b.rotation.setFromQuaternion(b.quaternion, order);
        } else {
          b.rotation.set(r[0], r[1], r[2], order);
        }
        b.updateMatrix();
        b.updateMatrixWorld(true);
      }
    }
    if (rec.mesh) rec.mesh.updateMatrixWorld(true);
  }

  toggleBakeCurrentFrameToPose(charRootId) {
    const rec = this.sceneManager.sceneObjects.get(charRootId);
    if (!rec || !rec.bones) return;
    if (rec.isBakedStaticPose) {
      rec.isBakedStaticPose = false;
      rec.bakedBoneRotations = null;
      rec.bakedBonePositions = null;
      if (rec.data) {
        rec.data.isBakedStaticPose = false;
        delete rec.data.bakedBoneRotations;
        delete rec.data.bakedBonePositions;
      }
      this.recordLocalOverride?.(charRootId, { isBakedStaticPose: false, bakedBoneRotations: null, bakedBonePositions: null });
      this.updateModelAnimations(this.engine.currentFrame || 0);
    } else {
      // Sample current frame on mixer first, then snapshot all bone local rotations as static pose
      this.updateModelAnimations(this.engine.currentFrame || 0);
      this.recordCharacterBonePose(rec);
    }
    this.renderEntitySpecificParams(rec);
    this.sceneManager.render();
    this.notifyChange();
  }

  applyHumanoidPosePreset(charRootId, presetName = 't_pose') {
    const rec = this.sceneManager.sceneObjects.get(charRootId);
    if (!rec || !rec.bones) return;
    const THREE = this.THREE || this.sceneManager?.THREE || window.THREE;
    if (!THREE) return;

    rec.activePosePreset = presetName;
    if (rec.data) rec.data.activePosePreset = presetName;

    // 1. Reset all bones to their exact T-Pose bind rest position & quaternion first
    rec.bones.forEach(b => {
      const rest = this.getBoneRestPose(rec, b);
      if (rest?.position) {
        b.position.copy(rest.position);
      }
      if (rest?.quaternion) {
        b.quaternion.copy(rest.quaternion);
        b.rotation.setFromQuaternion(b.quaternion, rest.rotation?.order || b.rotation.order || 'XYZ');
      } else if (rest?.rotation) {
        b.rotation.copy(rest.rotation);
      } else {
        b.rotation.set(0, 0, 0);
      }
      b.updateMatrix();
    });
    if (rec.mesh) rec.mesh.updateMatrixWorld(true);

    const rig = this.mapHumanoidRigBones(rec);
    const axisX = new THREE.Vector3(1, 0, 0);
    const axisY = new THREE.Vector3(0, 1, 0);
    const axisZ = new THREE.Vector3(0, 0, 1);
    const deg = (d) => d * Math.PI / 180;
    const qX = (d) => new THREE.Quaternion().setFromAxisAngle(axisX, deg(d));
    const qY = (d) => new THREE.Quaternion().setFromAxisAngle(axisY, deg(d));
    const qZ = (d) => new THREE.Quaternion().setFromAxisAngle(axisZ, deg(d));

    // Measure lowest foot/toe world Y (preferring actual 3D foot/toe box meshes when present, fallback to foot/toe bones)
    const footContactBones = [rig.leftToes, rig.rightToes, rig.leftFoot, rig.rightFoot].filter(Boolean);
    const footBoxMeshes = footContactBones.map(b => b._boxMesh).filter(Boolean);
    const tmpVec = new THREE.Vector3();
    const tmpBox = new THREE.Box3();
    const measureFootMinY = () => {
      if (rec.mesh) rec.mesh.updateMatrixWorld(true);
      let minY = Infinity;
      if (footBoxMeshes.length > 0) {
        for (const fm of footBoxMeshes) {
          fm.updateWorldMatrix(true, false);
          tmpBox.setFromObject(fm);
          if (!tmpBox.isEmpty() && tmpBox.min.y < minY) minY = tmpBox.min.y;
        }
      }
      if (!isFinite(minY) && footContactBones.length > 0) {
        for (const fb of footContactBones) {
          fb.getWorldPosition(tmpVec);
          if (tmpVec.y < minY) minY = tmpVec.y;
        }
      }
      return minY;
    };
    const restFootMinY = measureFootMinY();

    const applyJoint = (slot, ...quats) => {
      const b = (typeof slot === 'string') ? rig[slot] : slot;
      if (!b) return;
      const rest = this.getBoneRestPose(rec, b);
      const qFinal = rest?.quaternion ? rest.quaternion.clone() : b.quaternion.clone();
      for (const q of quats) {
        if (q) qFinal.multiply(q);
      }
      b.quaternion.copy(qFinal);
      b.rotation.setFromQuaternion(b.quaternion, rest?.rotation?.order || b.rotation.order || 'XYZ');
      b.updateMatrix();
      b.updateMatrixWorld(true);
    };

    const curlFingers = (proxDeg, midDeg = null, distDeg = null, thumbDeg = null) => {
      const mDeg = midDeg !== null ? midDeg : proxDeg * 1.1;
      const dDeg = distDeg !== null ? distDeg : proxDeg * 0.85;
      const tDeg = thumbDeg !== null ? thumbDeg : proxDeg * 0.45;
      for (const b of rec.bones) {
        if (!b || !b.name || /metacarpal|leaf/i.test(b.name)) continue;
        const mFinger = b.name.match(/^(index|middle|ring|pinky)_0([123])_([lr])$/i);
        if (mFinger) {
          const seg = mFinger[2];
          const cAngle = seg === '1' ? proxDeg : (seg === '2' ? mDeg : dDeg);
          applyJoint(b, qX(cAngle));
          continue;
        }
        const mThumb = b.name.match(/^thumb_0([123])_([lr])$/i);
        if (mThumb) {
          const seg = mThumb[1];
          const cAngle = seg === '1' ? tDeg * 0.4 : (seg === '2' ? tDeg * 0.8 : tDeg);
          applyJoint(b, qX(cAngle));
        }
      }
    };

    const hipsBone = rig.hips;
    const hipsRestPos = hipsBone ? (this.getBoneRestPose(rec, hipsBone)?.position || hipsBone.position.clone()) : null;
    const rigScale = (hipsRestPos && hipsRestPos.length() > 1e-4) ? (hipsRestPos.length() / 0.918067) : 1.0;

    if (presetName === 'a_pose') {
      // Standard 45° A-Pose: relaxed collarbones, arms lowered 42°, slight natural 10° elbow softness
      applyJoint('leftShoulder', qX(-4));
      applyJoint('rightShoulder', qX(-4));
      applyJoint('leftUpperArm', qZ(-42), qX(4), qY(10));
      applyJoint('rightUpperArm', qZ(42), qX(4), qY(-10));
      applyJoint('leftLowerArm', qX(10));
      applyJoint('rightLowerArm', qX(10));
      applyJoint('leftUpperLeg', qZ(-2));
      applyJoint('rightUpperLeg', qZ(2));
      applyJoint('leftFoot', qZ(2));
      applyJoint('rightFoot', qZ(-2));
      curlFingers(8, 10, 8, 5);
    } else if (presetName === 'natural_stand') {
      // Natural relaxed standing posture: S-curve spine, arms hanging naturally by sides, shoulder-width leg stance
      applyJoint('hips', qX(-2));
      applyJoint('spine', qX(2));
      applyJoint('chest', qX(2));
      applyJoint('upperChest', qX(1));
      applyJoint('neck', qX(-2));
      applyJoint('head', qX(-1));
      applyJoint('leftShoulder', qX(-4));
      applyJoint('rightShoulder', qX(-4));
      applyJoint('leftUpperArm', qZ(-76), qX(4), qY(22));
      applyJoint('rightUpperArm', qZ(76), qX(4), qY(-22));
      applyJoint('leftLowerArm', qX(14));
      applyJoint('rightLowerArm', qX(14));
      applyJoint('leftHand', qZ(-6));
      applyJoint('rightHand', qZ(6));
      applyJoint('leftUpperLeg', qX(-3), qZ(-2), qY(-4));
      applyJoint('rightUpperLeg', qX(-3), qZ(2), qY(4));
      applyJoint('leftLowerLeg', qX(6));
      applyJoint('rightLowerLeg', qX(6));
      applyJoint('leftFoot', qX(-3), qZ(2));
      applyJoint('rightFoot', qX(-3), qZ(-2));
      curlFingers(16, 20, 16, 10);
    } else if (presetName === 'action_ready') {
      // Standard Orthodox Boxer Guard Stance (手脚一前一后标准拳击格斗预备姿态):
      // - Left lead foot stepped forward (+Z), right rear foot braced back (-Z)
      // - Pelvis & torso angled in boxer stance, elbows tucked protecting ribs
      // - Left lead fist extended forward at cheek/eye height (jab ready), right rear fist guarding right jaw (cross ready)
      if (hipsBone && hipsRestPos) {
        hipsBone.position.set(
          hipsRestPos.x + 0.0180 * rigScale,
          hipsRestPos.y - 0.0281 * rigScale,
          hipsRestPos.z - 0.0916 * rigScale
        );
        hipsBone.updateMatrix();
      }
      applyJoint('hips', qX(-25.7), qY(-12.71), qZ(-0.96));
      applyJoint('spine', qX(0));
      applyJoint('chest', qX(32.37), qY(0.64), qZ(2.1));
      applyJoint('upperChest', qX(13.39), qY(0.74), qZ(2.13));
      applyJoint('neck', qX(-5.41), qY(-0.88), qZ(-2.06));
      applyJoint('head', qX(12.26), qY(9.96), qZ(-0.23));
      applyJoint('leftShoulder', qX(4.13), qY(-5.5), qZ(-15.69));
      applyJoint('rightShoulder', qX(-1.05), qY(0.61), qZ(-5.66));
      applyJoint('leftUpperArm', qX(53.86), qY(-15.51), qZ(-30.02));
      applyJoint('rightUpperArm', qX(45.88), qY(17.76), qZ(40.52));
      applyJoint('leftLowerArm', qX(103.79), qY(22.58), qZ(51.85));
      applyJoint('rightLowerArm', qX(118.72), qY(-16.27), qZ(-25.26));
      applyJoint('leftHand', qX(12.73), qY(0.86), qZ(-7.13));
      applyJoint('rightHand', qX(14.36), qY(0.93), qZ(5.06));
      applyJoint('leftUpperLeg', qX(-1.9), qY(0.21), qZ(-12.48));
      applyJoint('rightUpperLeg', qX(29.69), qY(5.97), qZ(22.25));
      applyJoint('leftLowerLeg', qX(39.36), qY(-8.55), qZ(8.05));
      applyJoint('rightLowerLeg', qX(30.48), qY(33.1), qZ(-20.69));
      applyJoint('leftFoot', qX(-9.31), qY(-1.52), qZ(11.38));
      applyJoint('rightFoot', qX(-14.73), qY(9.85), qZ(-21.87));
      curlFingers(78, 77, 77, 56);
    } else if (presetName === 'heroic') {
      // Heroic akimbo stance: proud arched chest, hands on hips, wide planted legs, chin level
      applyJoint('hips', qX(3));
      applyJoint('spine', qX(-4));
      applyJoint('chest', qX(-7));
      applyJoint('upperChest', qX(-5));
      applyJoint('neck', qX(5));
      applyJoint('head', qX(4));
      applyJoint('leftShoulder', qZ(-6), qX(3));
      applyJoint('rightShoulder', qZ(6), qX(3));
      applyJoint('leftUpperArm', qZ(-50), qX(-24), qY(68));
      applyJoint('rightUpperArm', qZ(50), qX(-24), qY(-68));
      applyJoint('leftLowerArm', qX(82));
      applyJoint('rightLowerArm', qX(82));
      applyJoint('leftHand', qZ(-18), qX(18));
      applyJoint('rightHand', qZ(18), qX(18));
      applyJoint('leftUpperLeg', qX(-3), qZ(-8), qY(-6));
      applyJoint('rightUpperLeg', qX(-3), qZ(8), qY(6));
      applyJoint('leftLowerLeg', qX(6));
      applyJoint('rightLowerLeg', qX(6));
      applyJoint('leftFoot', qX(-3), qZ(7));
      applyJoint('rightFoot', qX(-3), qZ(-7));
      curlFingers(68, 75, 65, 42);
    } else if (presetName === 'sit') {
      // Standard Seated Posture: pelvis lowered to seated height, thighs horizontal, calves vertical,
      // both feet planted flat on the floor, hands resting naturally on thighs/knees.
      if (hipsBone && hipsRestPos) {
        hipsBone.position.set(
          hipsRestPos.x,
          hipsRestPos.y + 0.2814 * rigScale,
          hipsRestPos.z - 0.3752 * rigScale
        );
        hipsBone.updateMatrix();
      }
      applyJoint('hips', qX(0));
      applyJoint('spine', qX(0));
      applyJoint('chest', qX(10.69), qY(0.0), qZ(0.0));
      applyJoint('upperChest', qX(10.69), qY(0.0), qZ(0.0));
      applyJoint('neck', qX(-10.69), qY(0.0), qZ(0.0));
      applyJoint('head', qX(1.0), qY(0.0), qZ(0.0));
      applyJoint('leftShoulder', qX(-2.49), qY(-0.52), qZ(-6.29));
      applyJoint('rightShoulder', qX(-2.49), qY(0.52), qZ(6.29));
      applyJoint('leftUpperArm', qX(11.0), qY(-4.0), qZ(-74.0));
      applyJoint('rightUpperArm', qX(11.0), qY(4.0), qZ(74.0));
      applyJoint('leftLowerArm', qX(78.0), qY(4.0), qZ(-10.0));
      applyJoint('rightLowerArm', qX(78.0), qY(-4.0), qZ(10.0));
      applyJoint('leftHand', qX(8.0), qY(68.0), qZ(18.0));
      applyJoint('rightHand', qX(8.0), qY(-68.0), qZ(-18.0));
      applyJoint('leftUpperLeg', qX(-85.3), qY(6.5), qZ(-7.5));
      applyJoint('rightUpperLeg', qX(-85.3), qY(-6.5), qZ(7.5));
      applyJoint('leftLowerLeg', qX(80.0), qY(-0.8), qZ(8.0));
      applyJoint('rightLowerLeg', qX(80.0), qY(0.8), qZ(-8.0));
      applyJoint('leftFoot', qX(6.4), qY(7.0), qZ(7.0));
      applyJoint('rightFoot', qX(6.4), qY(-7.0), qZ(-7.0));
      curlFingers(10, 12, 10, -12);
    }

    if (rec.mesh) rec.mesh.updateMatrixWorld(true);

    // 2. Exact world-space vertical floor contact fine-tuning (strictly along World Y without root pitch distortion)
    if (hipsBone && hipsBone.parent && isFinite(restFootMinY) && presetName !== 't_pose') {
      const curFootMinY = measureFootMinY();
      if (isFinite(curFootMinY)) {
        const dyWorld = restFootMinY - curFootMinY;
        if (Math.abs(dyWorld) > 1e-4) {
          hipsBone.parent.updateWorldMatrix(true, false);
          const worldPos = new THREE.Vector3();
          hipsBone.getWorldPosition(worldPos);
          worldPos.y += dyWorld;
          hipsBone.parent.worldToLocal(worldPos);
          hipsBone.position.copy(worldPos);
          hipsBone.updateMatrix();
          hipsBone.updateMatrixWorld(true);
        }
      }
    }

    if (rec.mesh) rec.mesh.updateMatrixWorld(true);
    if (rec.skeletonHelper && rec.skeletonHelper.visible) rec.skeletonHelper.update();
    if (rec.jointGroup && rec.jointGroup.visible) this.sceneManager.updateJointMarkers(rec);
    this.recordCharacterBonePose(rec);
    this.renderEntitySpecificParams(rec);
    this.sceneManager.render();
    this.notifyChange();
  }

  // --- FEATURE #4, #5 & SCHEME A: ROLE SWITCHER, TARGET COMPILER, PREFLIGHT & 2D TRACKS ---

  initAssetLibrary() {
    if (this._assetLibraryInitialized) return;
    this._assetLibraryInitialized = true;

    // 1. Top Header Scene / Asset Drawer Toggle Buttons (default collapsed so 3D viewport fills full width)
    const btnScene = document.getElementById('btn-header-scene');
    const btnAsset = document.getElementById('btn-header-asset');
    const panelInspector = document.getElementById('sidebar-panel-inspector');
    const panelAsset = document.getElementById('sidebar-panel-asset');
    this.activeRightSidebarMode = null;

    if (btnScene) {
      btnScene.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.toggleRightSidebarDrawer('scene');
      };
    }
    if (btnAsset) {
      btnAsset.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.toggleRightSidebarDrawer('asset');
      };
    }

    // 2. Folder Locator Button (Exclusively Folder Selection)
    const btnFolder = document.getElementById('btn-asset-folder-select');
    const inputFolder = document.getElementById('input-asset-folder');

    if (btnFolder && inputFolder) {
      btnFolder.onclick = () => inputFolder.click();
      inputFolder.onchange = (e) => this.handleAssetFiles(e.target.files, true);
    }

    // 3. Asset Search Filter & Clear All Asset Browser Content + Cache Button
    const searchInput = document.getElementById('asset-search-input');
    const clearBtn = document.getElementById('btn-clear-asset-search');
    if (searchInput) {
      searchInput.oninput = (e) => {
        this.assetSearchTerm = (e.target.value || '').trim().toLowerCase();
        this.renderAssetLibrary();
      };
    }
    if (clearBtn) {
      clearBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (searchInput) searchInput.value = '';
        this.assetSearchTerm = '';
        if (inputFolder) inputFolder.value = '';
        this.libraryAssets = [];
        this.currentAssetFolder = '';
        this.selectedAssetCardId = null;
        this._thumbnailRenderQueue = [];
        this._isRenderingThumbnails = false;
        if (this._assetThumbnailCache) {
          this._assetThumbnailCache.clear();
        }
        try {
          localStorage.removeItem('rt_3d_vp_asset_library_v1');
          localStorage.removeItem('spark_keyframe_asset_library_v1');
          localStorage.removeItem('rt_3d_vp_thumb_cache_v4');
          sessionStorage.removeItem('rt_3d_vp_thumb_cache_v4');
        } catch (err) {}
        this.renderAssetLibrary();
      };
    }

    // 4. View Mode Toggles: Grid vs List
    const btnList = document.getElementById('btn-view-list');
    const btnGrid = document.getElementById('btn-view-grid');
    if (btnList && btnGrid) {
      btnList.onclick = () => {
        this.assetViewMode = 'list';
        btnList.classList.add('active');
        btnGrid.classList.remove('active');
        this.renderAssetLibrary();
      };
      btnGrid.onclick = () => {
        this.assetViewMode = 'grid';
        btnGrid.classList.add('active');
        btnList.classList.remove('active');
        this.renderAssetLibrary();
      };
    }

    // 5. Sort Order Button
    const btnSort = document.getElementById('btn-asset-sort');
    if (btnSort) {
      btnSort.onclick = () => {
        if (this.assetSortOrder === 'name_asc') this.assetSortOrder = 'name_desc';
        else if (this.assetSortOrder === 'name_desc') this.assetSortOrder = 'size_desc';
        else if (this.assetSortOrder === 'size_desc') this.assetSortOrder = 'size_asc';
        else this.assetSortOrder = 'name_asc';
        this.sortAssets();
        this.renderAssetLibrary();
      };
    }

    // 6. Drag and Drop on Asset Sidebar Panel
    if (panelAsset) {
      panelAsset.addEventListener('dragover', (e) => {
        e.preventDefault();
        panelAsset.classList.add('drag-over');
      });
      panelAsset.addEventListener('dragleave', (e) => {
        if (!panelAsset.contains(e.relatedTarget)) {
          panelAsset.classList.remove('drag-over');
        }
      });
      panelAsset.addEventListener('drop', (e) => {
        e.preventDefault();
        panelAsset.classList.remove('drag-over');
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          this.handleAssetFiles(e.dataTransfer.files, false);
        }
      });
    }

    // 7. Connect 3D Viewport canvas drop to receive dragged asset items
    if (this.canvas) {
      this.canvas.addEventListener('drop', (e) => {
        const assetId = e.dataTransfer?.getData('application/spark-asset-id');
        if (assetId) {
          e.preventDefault();
          if (String(assetId).startsWith('blockout_') || assetId === 'builtin_ual1_box_char') {
            this.createEntityByType(assetId);
            return;
          }
          const targetAsset = this.libraryAssets.find(a => a.id === assetId);
          if (targetAsset) {
            this.importLibraryAsset(targetAsset);
          }
        }
      });
    }

    // 8. Load independent Asset Library state from localStorage
    this.loadAssetLibraryFromStorage();
  }

  saveAssetLibraryToStorage() {
    try {
      const payload = {
        assets: (this.libraryAssets || []).map(a => ({
          id: a.id,
          name: a.name,
          ext: a.ext,
          sizeInBytes: a.sizeInBytes || a.size || 0,
          sizeStr: a.sizeStr || '0 KB',
          folder: a.folder || '',
          path: a.path || a.name,
          url: a.url || `/rt_3d_vp/serve_3d?file=${encodeURIComponent('3d_assets/' + a.name)}`
        })),
        currentFolder: this.currentAssetFolder || '',
        viewMode: this.assetViewMode || 'grid',
        sortOrder: this.assetSortOrder || 'name_asc'
      };
      localStorage.setItem('rt_3d_vp_asset_library_v1', JSON.stringify(payload));
    } catch (e) {}
  }

  _getSharedThumbnailCache() {
    if (!this._assetThumbnailCache) {
      try {
        if (window.top && window.top !== window) {
          if (!window.top.__rtSharedAssetThumbnailCache) {
            window.top.__rtSharedAssetThumbnailCache = new Map();
          }
          this._assetThumbnailCache = window.top.__rtSharedAssetThumbnailCache;
        }
      } catch (e) {}
      if (!this._assetThumbnailCache) {
        this._assetThumbnailCache = new Map();
      }
      try {
        const rawThumbs = localStorage.getItem('rt_3d_vp_thumb_cache_v4') || sessionStorage.getItem('rt_3d_vp_thumb_cache_v4');
        if (rawThumbs) {
          const obj = JSON.parse(rawThumbs);
          for (const [k, v] of Object.entries(obj)) {
            if (k && v && !this._assetThumbnailCache.has(k)) {
              this._assetThumbnailCache.set(k, v);
            }
          }
        }
      } catch (e) {}
    }
    return this._assetThumbnailCache;
  }

  _persistThumbnailCache() {
    if (!this._assetThumbnailCache) return;
    try {
      const obj = {};
      for (const [k, v] of this._assetThumbnailCache.entries()) {
        obj[k] = v;
      }
      const str = JSON.stringify(obj);
      sessionStorage.setItem('rt_3d_vp_thumb_cache_v4', str);
      localStorage.setItem('rt_3d_vp_thumb_cache_v4', str);
    } catch (e) {}
  }

  loadAssetLibraryFromStorage() {
    try {
      this._getSharedThumbnailCache();
      const raw = localStorage.getItem('rt_3d_vp_asset_library_v1') || localStorage.getItem('spark_keyframe_asset_library_v1');
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.assets) && parsed.assets.length > 0) {
        this.libraryAssets = parsed.assets.map(a => ({
          ...a,
          sizeInBytes: a.sizeInBytes || a.size || 0,
          sizeStr: a.sizeStr || (a.sizeInBytes ? `${(a.sizeInBytes / 1024).toFixed(1)} KB` : '3D Asset'),
          url: (a.url ? a.url.replace('/spark_keyframe/', '/rt_3d_vp/') : `/rt_3d_vp/serve_3d?file=${encodeURIComponent('3d_assets/' + (a.name || a.path || 'model.fbx'))}`)
        }));
        this.currentAssetFolder = parsed.currentFolder || `Assets (${this.libraryAssets.length})`;
        this.assetViewMode = parsed.viewMode || 'grid';
        this.assetSortOrder = parsed.sortOrder || 'name_asc';
        if (this.activeRightSidebarMode === 'asset') {
          this.renderAssetLibrary();
        }
      }
    } catch (e) {}
  }

  toggleRightSidebarDrawer(mode) {
    const splitter = document.getElementById('splitter-inspector');
    const drawer = document.getElementById('right-sidebar-drawer') || document.querySelector('.right-sidebar');
    const panelInspector = document.getElementById('sidebar-panel-inspector');
    const panelAsset = document.getElementById('sidebar-panel-asset');
    const btnScene = document.getElementById('btn-header-scene');
    const btnAsset = document.getElementById('btn-header-asset');

    const normMode = (mode === 'inspector') ? 'scene' : mode;
    if (normMode) this._lastRightSidebarMode = normMode;
    const isViewportClosed = (this.sceneManager?.viewportLayout === 'close');
    if ((this.activeRightSidebarMode === normMode && !isViewportClosed) || !normMode) {
      this.activeRightSidebarMode = null;
      if (splitter) splitter.style.display = 'none';
      if (drawer) drawer.style.display = 'none';
      if (panelInspector) panelInspector.style.display = 'none';
      if (panelAsset) panelAsset.style.display = 'none';
      btnScene?.classList.remove('active');
      btnAsset?.classList.remove('active');
    } else {
      this.activeRightSidebarMode = normMode;
      if (splitter) splitter.style.display = isViewportClosed ? 'none' : 'block';
      if (drawer) drawer.style.display = 'flex';
      if (normMode === 'asset') {
        if (panelInspector) panelInspector.style.display = 'none';
        if (panelAsset) panelAsset.style.display = 'flex';
        btnScene?.classList.remove('active');
        btnAsset?.classList.add('active');
        this.renderAssetLibrary();
      } else {
        if (panelAsset) panelAsset.style.display = 'none';
        if (panelInspector) panelInspector.style.display = 'flex';
        btnAsset?.classList.remove('active');
        btnScene?.classList.add('active');
      }
    }

    this.updateAspectFrame?.();
    this.sceneManager?.onWindowResize?.();
    this.curveEditor?.resize?.();
    requestAnimationFrame(() => {
      this.updateAspectFrame?.();
      this.sceneManager?.onWindowResize?.();
      this.curveEditor?.resize?.();
    });
  }

  switchSidebarTab(tabName) {
    const target = (tabName === 'asset') ? 'asset' : 'scene';
    if (this.activeRightSidebarMode !== target) {
      this.toggleRightSidebarDrawer(target);
    }
  }

  handleAssetFiles(fileList, isFolder = false) {
    if (!fileList || fileList.length === 0) return;

    const validExtensions = ['fbx', 'obj', 'gltf', 'glb', 'usd', 'usda', 'ply', 'splat'];
    const newAssets = [];
    let detectedFolderName = '';

    for (let i = 0; i < fileList.length; i++) {
      const file = fileList[i];
      const relPath = file.webkitRelativePath || file.name || '';
      const ext = file.name.split('.').pop().toLowerCase();

      if (validExtensions.includes(ext)) {
        if (isFolder && relPath.includes('/')) {
          const parts = relPath.split('/');
          if (!detectedFolderName) detectedFolderName = parts[0];
        }

        const sizeInMb = file.size / (1024 * 1024);
        const sizeStr = sizeInMb >= 1.0 ? `${sizeInMb.toFixed(2)} MB` : `${(file.size / 1024).toFixed(1)} KB`;

        const defaultServeUrl = `/rt_3d_vp/serve_3d?file=${encodeURIComponent('3d_assets/' + file.name)}`;
        const newAssetObj = {
          id: `asset_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`,
          file: file,
          name: file.name,
          ext: ext,
          sizeInBytes: file.size,
          sizeStr: sizeStr,
          path: relPath || file.name,
          url: defaultServeUrl
        };
        newAssets.push(newAssetObj);

        try {
          const fd = new FormData();
          fd.append('file', file);
          fetch('/rt_3d_vp/upload_3d', { method: 'POST', body: fd })
            .then(r => r.json())
            .then(data => {
              if (data && data.status === 'ok') {
                newAssetObj.url = data.url;
                newAssetObj.path = data.filename;
                this.saveAssetLibraryToStorage();
              }
            })
            .catch(() => {});
        } catch (e) {}
      }
    }

    if (newAssets.length > 0) {
      if (isFolder && detectedFolderName) {
        this.currentAssetFolder = detectedFolderName;
      } else if (!this.currentAssetFolder) {
        this.currentAssetFolder = `Assets (${newAssets.length})`;
      }

      const existing = new Set(this.libraryAssets.map(a => a.path || a.name));
      for (const a of newAssets) {
        if (!existing.has(a.path || a.name)) {
          this.libraryAssets.push(a);
        }
      }

      this.sortAssets();
      this.saveAssetLibraryToStorage();
      this.switchSidebarTab('asset');
    } else {
      alert('所选目录中未检索到支持的 3D 模型格式。\n支持格式: .fbx, .obj, .gltf, .glb, .usd, .usda, .ply, .splat');
    }
  }

  sortAssets() {
    if (this.assetSortOrder === 'name_asc') {
      this.libraryAssets.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    } else if (this.assetSortOrder === 'name_desc') {
      this.libraryAssets.sort((a, b) => b.name.localeCompare(a.name, undefined, { sensitivity: 'base' }));
    } else if (this.assetSortOrder === 'size_desc') {
      this.libraryAssets.sort((a, b) => (b.sizeInBytes || 0) - (a.sizeInBytes || 0));
    } else if (this.assetSortOrder === 'size_asc') {
      this.libraryAssets.sort((a, b) => (a.sizeInBytes || 0) - (b.sizeInBytes || 0));
    }
  }

  renderAssetLibrary() {
    const container = document.getElementById('asset-list-container');
    if (!container) return;

    this._getSharedThumbnailCache();
    const builtInCatalog = this.sceneManager?.getBuiltInBlockoutCatalog ? this.sceneManager.getBuiltInBlockoutCatalog() : [];
    let filteredBuiltIn = builtInCatalog;
    let displayList = this.libraryAssets || [];
    if (this.assetSearchTerm) {
      const q = this.assetSearchTerm.toLowerCase();
      filteredBuiltIn = builtInCatalog.filter(b => b.name.toLowerCase().includes(q) || (b.category || '').toLowerCase().includes(q));
      displayList = displayList.filter(a => a.name.toLowerCase().includes(q) || (a.path || '').toLowerCase().includes(q));
    }

    container.innerHTML = '';
    const isGrid = (this.assetViewMode === 'grid');
    container.className = 'asset-view-container ' + (isGrid ? 'mode-grid' : 'mode-list');

    if (filteredBuiltIn.length === 0 && displayList.length === 0) {
      container.className = 'asset-view-container mode-grid';
      container.innerHTML = `
        <div class="asset-empty-box">
          <span style="font-size:12px;color:var(--text-muted);">未找到包含 "${this.assetSearchTerm}" 的资产</span>
        </div>
      `;
      return;
    }

    const createAssetCardDOM = (item, isBuiltIn) => {
      const card = document.createElement('div');
      const isSelected = (this.selectedAssetCardId === item.id);
      card.draggable = true;
      card.setAttribute('data-id', item.id);

      const cacheKey = isBuiltIn ? `builtin_${item.id}` : (item.path || item.name || item.id);
      const cachedThumb = this._assetThumbnailCache?.get(cacheKey) || item.thumbDataUrl || null;
      const tipText = `${item.name}（双击或拖拽添加到 3D 视图）`;

      if (isGrid) {
        card.className = 'asset-grid-card' + (isSelected ? ' selected' : '');
        card.title = tipText;
        card.innerHTML = `
          <div class="asset-grid-thumb">
            <img class="asset-thumb-img" src="${cachedThumb || ''}" alt="${item.name}" style="${cachedThumb ? '' : 'display:none;'}" />
            <div class="asset-thumb-placeholder" style="${cachedThumb ? 'display:none;' : 'display:flex;align-items:center;justify-content:center;'}">
              <span style="font-size:10px;color:#64748b;">3D...</span>
            </div>
          </div>
          <div class="asset-grid-info">
            <span class="asset-grid-name" title="${tipText}">${item.name}</span>
          </div>
        `;
      } else {
        card.className = 'asset-list-card' + (isSelected ? ' selected' : '');
        card.title = tipText;
        card.innerHTML = `
          <div class="asset-list-main" style="display:flex;align-items:center;gap:8px;">
            <div class="asset-list-thumb">
              <img class="asset-thumb-img" src="${cachedThumb || ''}" alt="${item.name}" style="${cachedThumb ? '' : 'display:none;'}" />
              <span class="asset-thumb-placeholder" style="${cachedThumb ? 'display:none;' : 'font-size:9px;color:#64748b;'}">3D</span>
            </div>
            <div class="asset-list-meta" style="flex:1;min-width:0;">
              <span class="asset-list-name" title="${tipText}">${item.name}</span>
            </div>
          </div>
        `;
      }

      if (!cachedThumb) {
        const imgEl = card.querySelector('.asset-thumb-img');
        const phEl = card.querySelector('.asset-thumb-placeholder');
        this.enqueueAssetThumbnailRender(item, imgEl, phEl, cacheKey);
      }

      card.onclick = (e) => {
        e.stopPropagation();
        this.selectedAssetCardId = item.id;
        container.querySelectorAll('.' + (isGrid ? 'asset-grid-card' : 'asset-list-card')).forEach(c => c.classList.remove('selected'));
        card.classList.add('selected');
      };

      card.ondblclick = (e) => {
        e.stopPropagation();
        e.preventDefault();
        if (isBuiltIn) {
          this.createEntityByType(item.key || item.id);
        } else {
          this.importLibraryAsset(item);
        }
      };

      card.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('application/spark-asset-id', item.id);
        e.dataTransfer.effectAllowed = 'copy';
      });

      container.appendChild(card);
    };

    for (const preset of filteredBuiltIn) {
      createAssetCardDOM(preset, true);
    }
    for (const asset of displayList) {
      createAssetCardDOM(asset, false);
    }
  }

  enqueueAssetThumbnailRender(asset, imgEl, phEl, explicitCacheKey = null) {
    if (!asset) return;
    this._getSharedThumbnailCache();
    if (!this._thumbnailRenderQueue) this._thumbnailRenderQueue = [];

    const isBuiltIn = Boolean(String(asset.id || asset.key || '').startsWith('blockout_') || asset.id === 'builtin_ual1_box_char');
    const cacheKey = explicitCacheKey || (isBuiltIn ? `builtin_${asset.id}` : (asset.path || asset.name || asset.id));
    if (this._assetThumbnailCache.has(cacheKey)) {
      const dataUrl = this._assetThumbnailCache.get(cacheKey);
      if (imgEl) { imgEl.src = dataUrl; imgEl.style.display = 'block'; }
      if (phEl) phEl.style.display = 'none';
      return;
    }

    this._thumbnailRenderQueue.push({ asset, cacheKey, imgEl, phEl });
    if (!this._isRenderingThumbnails) {
      this._processNextAssetThumbnail();
    }
  }

  async _processNextAssetThumbnail() {
    if (!this._thumbnailRenderQueue || this._thumbnailRenderQueue.length === 0) {
      this._isRenderingThumbnails = false;
      return;
    }
    this._isRenderingThumbnails = true;
    const job = this._thumbnailRenderQueue.shift();
    try {
      if (this._assetThumbnailCache && this._assetThumbnailCache.has(job.cacheKey)) {
        const cached = this._assetThumbnailCache.get(job.cacheKey);
        if (job.imgEl) { job.imgEl.src = cached; job.imgEl.style.display = 'block'; }
        if (job.phEl) job.phEl.style.display = 'none';
      } else {
        const dataUrl = await this._renderSingleAssetToDataURL(job.asset);
        if (dataUrl) {
          this._getSharedThumbnailCache().set(job.cacheKey, dataUrl);
          job.asset.thumbDataUrl = dataUrl;
          this._persistThumbnailCache();
          if (job.imgEl) {
            job.imgEl.src = dataUrl;
            job.imgEl.style.display = 'block';
          }
          if (job.phEl) {
            job.phEl.style.display = 'none';
          }
        }
      }
    } catch (e) {}
    setTimeout(() => this._processNextAssetThumbnail(), 12);
  }

  async _renderSingleAssetToDataURL(asset) {
    const THREE = this.THREE || this.sceneManager?.THREE || window.THREE;
    if (!THREE) return null;

    const THUMB_SIZE = 160;
    if (!this._thumbRenderer) {
      const canvas = document.createElement('canvas');
      canvas.width = THUMB_SIZE;
      canvas.height = THUMB_SIZE;
      this._thumbRenderer = new THREE.WebGLRenderer({
        canvas,
        alpha: false,
        antialias: true,
        preserveDrawingBuffer: true
      });
      this._thumbRenderer.setSize(THUMB_SIZE, THUMB_SIZE, false);
      this._thumbRenderer.setClearColor(0x0e1117, 1.0);
      // r128 had no outputColorSpace (linear output). In the r128-look compatibility profile keep that look,
      // otherwise asset thumbnails come out brighter than they used to (docs/THREEJS_UPGRADE.md, U2).
      if (THREE.SRGBColorSpace && this._thumbRenderer.outputColorSpace !== undefined && THREE.__rtCompat?.profile !== 'r128-compat') {
        this._thumbRenderer.outputColorSpace = THREE.SRGBColorSpace;
      }
    }

    const assetKey = String(asset.key || asset.id || '').trim();
    let obj = null;
    let revokeAfter = false;
    let url = null;

    if (assetKey.startsWith('blockout_') && this.sceneManager?.createBlockoutPreset) {
      obj = this.sceneManager.createBlockoutPreset(assetKey, { previewOnly: true });
    } else {
      const ext = (asset.ext || asset.fileName?.split('.').pop() || asset.name?.split('.').pop() || '').toLowerCase();
      if (assetKey === 'builtin_ual1_box_char' || asset.modelUrl === './assets/UAL1_Box_Character.fbx') {
        url = './assets/UAL1_Box_Character.fbx';
      } else if (asset.file instanceof File) {
        url = URL.createObjectURL(asset.file);
        revokeAfter = true;
      } else if (asset.modelUrl) {
        url = asset.modelUrl;
      } else if (asset.url) {
        url = asset.url;
      } else if (asset.path) {
        url = `/rt_3d_vp/serve_3d?file=${encodeURIComponent(asset.path)}`;
      }
      if (!url) return null;

      const loadObject = (targetUrl) => new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 6000);
        const done = (loaded) => {
          clearTimeout(timer);
          resolve(loaded);
        };
        try {
          if (ext === 'fbx' && THREE.FBXLoader) {
            new THREE.FBXLoader().load(targetUrl, done, undefined, () => done(null));
          } else if ((ext === 'glb' || ext === 'gltf') && THREE.GLTFLoader) {
            new THREE.GLTFLoader().load(targetUrl, (gltf) => done(gltf?.scene || null), undefined, () => done(null));
          } else if (ext === 'obj' && THREE.OBJLoader) {
            new THREE.OBJLoader().load(targetUrl, done, undefined, () => done(null));
          } else if (ext === 'ply' || ext === 'splat') {
            fetch(targetUrl)
              .then(r => r.ok ? r.arrayBuffer() : null)
              .then(buf => {
                if (!buf) return done(null);
                const parsed = (ext === 'splat') ? this.parseSplatBuffer(buf) : this.parsePlyBuffer(buf);
                if (!parsed || !parsed.positions) return done(null);
                const geo = new THREE.BufferGeometry();
                geo.setAttribute('position', new THREE.BufferAttribute(parsed.positions, 3));
                if (parsed.colors) geo.setAttribute('color', new THREE.BufferAttribute(parsed.colors, 3));
                const mat = new THREE.PointsMaterial({ size: 0.04, vertexColors: !!parsed.colors, color: 0xffffff });
                done(new THREE.Points(geo, mat));
              })
              .catch(() => done(null));
          } else {
            done(null);
          }
        } catch (err) {
          done(null);
        }
      });

      obj = await loadObject(url);
      if (!obj && assetKey === 'builtin_ual1_box_char') {
        obj = await loadObject('/rt_3d_vp/serve_3d?file=UAL1_Box_Character.fbx');
      }
      if (revokeAfter && url) {
        try { URL.revokeObjectURL(url); } catch (e) {}
      }
    }

    if (!obj) return null;

    // Pre-sample embedded T-Pose clip if present so rigged FBX characters stand in their clean upright pose
    const tPoseClip = (obj.animations || []).find(c => c && /t[_\-]?pose/i.test(c.name || ''));
    if (tPoseClip) {
      try {
        const mixer = new THREE.AnimationMixer(obj);
        const act = mixer.clipAction(tPoseClip);
        act.play();
        mixer.setTime(0);
        obj.updateMatrixWorld(true);
      } catch (e) {}
    }

    obj.updateMatrixWorld(true);
    obj.traverse((child) => {
      if (child.isCamera || child.isLight || child.isCameraHelper || child.isLightHelper) {
        child.visible = false;
      }
    });

    const thumbScene = new THREE.Scene();
    thumbScene.background = new THREE.Color(0x0e1117);

    // Subtle floor grid matching the 3D Stage viewport
    const grid = new THREE.GridHelper(6, 12, 0x334155, 0x1e293b);
    if (grid.material) {
      if (Array.isArray(grid.material)) {
        grid.material.forEach(m => { if (m) { m.transparent = true; m.opacity = 0.65; } });
      } else {
        grid.material.transparent = true;
        grid.material.opacity = 0.65;
      }
    }
    thumbScene.add(grid);

    // Studio 3-point lighting matching the 3D Stage viewport
    const amb = new THREE.AmbientLight(0xffffff, 0.9);
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.4);
    keyLight.position.set(5, 8, 6);
    const fillLight = new THREE.DirectionalLight(0x93c5fd, 0.6);
    fillLight.position.set(-5, 4, -4);
    thumbScene.add(amb, keyLight, fillLight);

    // Sanitize vertex colors & materials identically to the 3D Stage viewport (including symmetrical colors for Box_ bone meshes)
    const symColorMap = new Map();
    let symGroupIdx = 0;
    const getSymKey = (rawName) => {
      let s = String(rawName || "").trim().toLowerCase().replace(/^box_/, "");
      s = s.replace(/([_.\-])(left|right|l|r)(?=$|[_.\-\d])/g, "$1sym");
      s = s.replace(/^(left|right|l|r)([_.\-])/g, "sym$2");
      s = s.replace(/^(left|right)(?=[a-z])/g, "sym_");
      return s || rawName;
    };
    obj.traverse((child) => {
      if (child.isMesh) {
        let hasValidVertexColors = false;
        if (child.geometry?.attributes?.color) {
          const colAttr = child.geometry.attributes.color;
          for (let i = 0; i < Math.min(colAttr.count, 60); i++) {
            if (colAttr.getX(i) > 0.05 || colAttr.getY(i) > 0.05 || colAttr.getZ(i) > 0.05) {
              hasValidVertexColors = true;
              break;
            }
          }
          if (!hasValidVertexColors) {
            child.geometry.deleteAttribute('color');
          }
        }
        if (child.geometry && !child.geometry.attributes.normal) {
          try { child.geometry.computeVertexNormals(); } catch (e) {}
        }
        const isHeadChestSubBox = Boolean(
          /^box_ball_l[12]$/i.test(child.name || "") ||
          (child.parent?.isMesh && /^Box_(Head|spine_03)$/i.test(child.parent.name || ""))
        );
        const isBoneBox = Boolean((child.parent?.isBone && /^Box_/i.test(child.name || "")) || isHeadChestSubBox);
        const upgradeMat = (m) => {
          const hasMap = !!(m && m.map && (!m.map.image || m.map.image.width > 0));
          let col = new THREE.Color(hasMap ? 0xffffff : 0xe2e8f0);
          if (isHeadChestSubBox) {
            col.setHSL(0.14, 0.95, 0.74);
          } else if (isBoneBox) {
            const sk = getSymKey(child.name || child.parent?.name || "");
            let symCol = symColorMap.get(sk);
            if (!symCol) {
              const hue = (200 + symGroupIdx * 137.508) % 360;
              const sat = 0.72 + ((symGroupIdx % 3) * 0.06);
              const light = 0.56 + ((symGroupIdx % 2) * 0.06);
              symCol = new THREE.Color().setHSL(hue / 360, Math.min(0.88, sat), Math.min(0.68, light));
              symColorMap.set(sk, symCol);
              symGroupIdx++;
            }
            col.copy(symCol);
          } else if (m && m.color) {
            const lum = m.color.r * 0.299 + m.color.g * 0.587 + m.color.b * 0.114;
            if (lum > 0.12) col.copy(m.color);
          }
          if (child.isSkinnedMesh) {
            if (m) {
              m.color = col;
              m.side = THREE.DoubleSide;
              if (!hasValidVertexColors) m.vertexColors = false;
              if (m.emissive && !m.emissiveMap) m.emissive.setHex(0x000000);
              m.needsUpdate = true;
              return m;
            }
          }
          if (!m || !hasMap) {
            return new THREE.MeshStandardMaterial({
              color: col,
              roughness: 0.42,
              metalness: 0.1,
              side: THREE.DoubleSide,
              vertexColors: hasValidVertexColors
            });
          }
          return m;
        };
        if (Array.isArray(child.material)) {
          child.material = child.material.map(upgradeMat);
        } else {
          child.material = upgradeMat(child.material);
        }
      }
    });

    thumbScene.add(obj);
    obj.updateMatrixWorld(true);

    const computeVisualMeshBox = (root) => {
      const b = new THREE.Box3();
      const childBox = new THREE.Box3();
      root.updateMatrixWorld(true);
      root.traverse((ch) => {
        if ((ch.isMesh || ch.isPoints) && ch.visible && ch.geometry) {
          try {
            if (!ch.geometry.boundingBox) ch.geometry.computeBoundingBox();
            if (ch.geometry.boundingBox && !ch.geometry.boundingBox.isEmpty()) {
              childBox.copy(ch.geometry.boundingBox).applyMatrix4(ch.matrixWorld);
              b.union(childBox);
            }
          } catch (e) {}
        }
      });
      if (b.isEmpty()) {
        try { b.setFromObject(root); } catch (e) {}
      }
      return b;
    };

    const box = computeVisualMeshBox(obj);
    const cam = new THREE.PerspectiveCamera(36, 1.0, 0.05, 100);
    if (!box.isEmpty()) {
      const size = new THREE.Vector3();
      const center = new THREE.Vector3();
      box.getSize(size);
      box.getCenter(center);
      const maxDim = Math.max(size.x, size.y, size.z, 0.001);
      const scale = 2.4 / maxDim;
      obj.scale.multiplyScalar(scale);
      obj.updateMatrixWorld(true);

      const scaledBox = computeVisualMeshBox(obj);
      const scaledSize = new THREE.Vector3();
      scaledBox.getSize(scaledSize);
      scaledBox.getCenter(center);
      obj.position.x -= center.x;
      obj.position.z -= center.z;
      obj.position.y -= scaledBox.min.y;
      obj.updateMatrixWorld(true);

      const targetY = Math.max(0.18, scaledSize.y * 0.48);
      const isTallAsset = (scaledSize.y >= Math.max(scaledSize.x, scaledSize.z) * 1.15);
      const fitSpan = Math.max(scaledSize.y * 1.12, Math.hypot(scaledSize.x, scaledSize.z) * 0.78, 0.8);
      const dist = (fitSpan * 0.5) / Math.tan((cam.fov * 0.5) * Math.PI / 180);
      if (isTallAsset) {
        cam.position.set(dist * 0.52, targetY + dist * 0.16, dist * 0.88);
      } else {
        cam.position.set(dist * 0.68, targetY + dist * 0.54, dist * 0.78);
      }
      cam.lookAt(0, targetY, 0);
    } else {
      cam.position.set(2.2, 1.6, 2.5);
      cam.lookAt(0, 0.8, 0);
    }

    this._thumbRenderer.render(thumbScene, cam);
    return this._thumbRenderer.domElement.toDataURL('image/webp', 0.88);
  }

  importLibraryAsset(asset) {
    if (!asset) return;
    const fileSource = asset.file || asset.url || asset.path;
    if (!fileSource) return;

    const card = document.querySelector(`[data-id="${asset.id}"]`);
    if (card) {
      card.style.borderColor = '#10b981';
      card.style.boxShadow = '0 0 10px rgba(16, 185, 129, 0.6)';
      setTimeout(() => {
        card.style.borderColor = '';
        card.style.boxShadow = '';
      }, 1500);
    }

    this.load3DModel(fileSource, asset.name || asset.path);
  }
}

export function applyModelLoaderMixin(TargetClass) {
  for (const key of Object.getOwnPropertyNames(ModelLoaderModule.prototype)) {
    if (key !== 'constructor') {
      TargetClass.prototype[key] = ModelLoaderModule.prototype[key];
    }
  }
}
