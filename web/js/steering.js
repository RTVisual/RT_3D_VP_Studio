/* RT 3D VP Studio — crowd / group motion with steering behaviours, baked to keyframes (0.8.5).
 * No side effects at import time (ComfyUI imports every web/js/*.js into its own page). Pure math, no three.js.
 *
 * Modes (all on the ground plane XZ; y stays the object's own height, or follows the path with keep_y:false):
 *   follow_path  walk along a path (points), each agent in its own lane across `spread`, arriving at the end
 *   goto         walk to a target point and stop there (arrive)
 *   wander       stroll around, staying near where it started
 *   flock        birds / fish / crowds moving as a group: separation + alignment + cohesion + wander
 * Every mode adds separation from the other agents and avoidance of obstacles (circles), so agents give way.
 * Fixed sub-steps and a seeded random generator: the same parameters always give the same motion.
 */

export const CROWD_MODES = Object.freeze(['follow_path', 'goto', 'wander', 'flock']);

function mulberry32(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const len2 = (x, z) => Math.sqrt(x * x + z * z);
const clampLen = (v, m) => { const l = len2(v[0], v[1]); if (l > m && l > 0) { v[0] *= m / l; v[1] *= m / l; } return v; };

/** Polyline helper: cumulative lengths, point + tangent at distance s. */
function makePath(points) {
  const pts = points.map(p => [Number(p[0]) || 0, Number(p[1]) || 0, Number(p[2]) || 0]);
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + len2(pts[i][0] - pts[i - 1][0], pts[i][2] - pts[i - 1][2]));
  const total = cum[cum.length - 1] || 1e-6;
  const at = (s) => {
    s = Math.max(0, Math.min(total, s));
    let i = 1;
    while (i < cum.length - 1 && cum[i] < s) i++;
    const a = pts[i - 1], b = pts[i], segLen = Math.max(1e-6, cum[i] - cum[i - 1]), t = (s - cum[i - 1]) / segLen;
    const tx = (b[0] - a[0]) / segLen, tz = (b[2] - a[2]) / segLen;
    return { x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t, z: a[2] + (b[2] - a[2]) * t, tx, tz };
  };
  // closest arc length to (x, z), searched near `hint`
  const project = (x, z, hint = 0) => {
    let best = hint, bestD = Infinity;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const dx = b[0] - a[0], dz = b[2] - a[2], L2 = dx * dx + dz * dz || 1e-9;
      const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[2]) * dz) / L2));
      const px = a[0] + dx * t, pz = a[2] + dz * t, d = len2(x - px, z - pz);
      const s = cum[i - 1] + t * Math.sqrt(L2);
      const dd = d + Math.abs(s - hint) * 0.05;  // prefer the stretch the agent is already on
      if (dd < bestD) { bestD = dd; best = s; }
    }
    return best;
  };
  return { pts, total, at, project };
}

/**
 * agents: [{id, pos:[x,y,z], radius}]; opts: {mode, path, target, start, end, fps, speed, speed_jitter, separation,
 * spread, stagger, loop, seed, keep_y, obstacles:[{x, z, r}]}.
 * -> {tracks: {id: [{frame, pos:[x,y,z], yaw (deg)}]}, stats: {min_separation, overlaps, arrived}}
 */
export function simulateCrowd(agents, opts) {
  const mode = CROWD_MODES.includes(opts.mode) ? opts.mode : 'follow_path';
  const fps = Math.max(1, opts.fps || 24);
  const start = Math.round(opts.start ?? 0), end = Math.max(start + 1, Math.round(opts.end ?? start + 96));
  const sub = 4, dt = 1 / (fps * sub);
  const rnd = mulberry32(opts.seed ?? 1);
  const baseSpeed = Math.max(0.05, opts.speed ?? (mode === 'flock' ? 2.0 : 1.4));
  const jitter = Math.max(0, Math.min(0.9, opts.speed_jitter ?? 0.15));
  const sepDist = Math.max(0, opts.separation ?? 0.4);
  const spread = Math.max(0, opts.spread ?? 1.5);
  const stagger = Math.max(0, opts.stagger ?? 0);
  const keepY = opts.keep_y !== false;
  const obstacles = Array.isArray(opts.obstacles) ? opts.obstacles : [];
  const path = (mode === 'follow_path' && Array.isArray(opts.path) && opts.path.length >= 2) ? makePath(opts.path) : null;
  if (mode === 'follow_path' && !path) throw new Error('follow_path needs a path (curve or at least 2 points)');
  const target = Array.isArray(opts.target) ? opts.target : null;
  if (mode === 'goto' && !target) throw new Error('goto needs a target point');

  const n = agents.length;
  const st = agents.map((a, i) => {
    const sp = baseSpeed * (1 + (rnd() * 2 - 1) * jitter);
    const lane = n > 1 ? (i / (n - 1) - 0.5) * spread : 0;
    const home = [a.pos[0], a.pos[2]];
    let s = 0;
    if (path) s = path.project(a.pos[0], a.pos[2], 0);
    const yaw0 = (rnd() * 2 - 1) * Math.PI;
    return { id: a.id, r: Math.max(0.1, a.radius || 0.3), x: a.pos[0], y: a.pos[1], z: a.pos[2], vx: 0, vz: 0, maxSpeed: sp,
             lane, home, s, wander: yaw0, yaw: null, delay: i * stagger, arrived: false };
  });
  const maxForce = (s) => s.maxSpeed * 3.0;
  const tracks = {};
  for (const s of st) tracks[s.id] = [];
  let minSep = Infinity, overlaps = 0;

  const steer = (s, desiredX, desiredZ) => [desiredX - s.vx, desiredZ - s.vz];
  for (let f = start; f <= end; f++) {
    if (f > start) {
      for (let k = 0; k < sub; k++) {
        const tNow = (f - 1 - start) + k / sub;
        for (const s of st) {
          if (tNow < s.delay) continue;
          let ax = 0, az = 0;
          let gdx = 0, gdz = 0;  // unit direction the goal pulls to (for look-ahead avoidance when standing)
          // --- goal behaviour
          if (mode === 'follow_path') {
            s.s = path.project(s.x, s.z, s.s);
            const look = Math.min(path.total, s.s + Math.max(1.0, s.maxSpeed * 1.2));
            const p = path.at(look);
            const nx = -p.tz, nz = p.tx;  // left normal: lanes
            const gx = p.x + nx * s.lane, gz = p.z + nz * s.lane;
            const remain = path.total - s.s;
            const want = remain < 2.0 ? s.maxSpeed * Math.max(0, remain - 0.05) / 2.0 : s.maxSpeed;
            const dx = gx - s.x, dz = gz - s.z, d = len2(dx, dz) || 1e-6;
            gdx = dx / d; gdz = dz / d;
            const [fx, fz] = steer(s, dx / d * want, dz / d * want);
            ax += fx * 2; az += fz * 2;
            if (!keepY) s.y = path.at(s.s).y;
            if (remain < 0.6 + Math.abs(s.lane) * 0.5) s.arrived = true;
          } else if (mode === 'goto') {
            const dx = target[0] - s.x, dz = target[2] - s.z, d = len2(dx, dz) || 1e-6;
            gdx = dx / d; gdz = dz / d;
            const want = d < 2.0 ? s.maxSpeed * d / 2.0 : s.maxSpeed;
            const [fx, fz] = steer(s, dx / d * want, dz / d * want);
            ax += fx * 2; az += fz * 2;
            if (d < 0.6 + Math.sqrt(n) * (s.r + sepDist)) s.arrived = true;  // a group gathers around the target
          } else {
            // wander (and the wander part of flock): a slowly turning heading, pulled back home beyond 6 m
            s.wander += (rnd() * 2 - 1) * 2.5 * dt * 4;
            const wx = Math.sin(s.wander) * s.maxSpeed, wz = Math.cos(s.wander) * s.maxSpeed;
            const [fx, fz] = steer(s, wx, wz);
            ax += fx * (mode === 'flock' ? 0.6 : 1.2); az += fz * (mode === 'flock' ? 0.6 : 1.2);
            const hx = s.home[0] - s.x, hz = s.home[1] - s.z, hd = len2(hx, hz);
            const leash = mode === 'flock' ? 10 : 6;
            if (hd > leash * 0.6) {
              const k2 = Math.min(3, (hd - leash * 0.6) / (leash * 0.4));
              ax += hx / hd * maxForce(s) * k2; az += hz / hd * maxForce(s) * k2;
              s.wander += Math.sign(Math.sin(Math.atan2(hx, hz) - s.wander)) * dt * 2;  // turn the heading home too
            }
          }
          // --- flock: alignment + cohesion with neighbours within 4 m
          if (mode === 'flock') {
            let cx = 0, cz = 0, vx = 0, vz = 0, m = 0;
            for (const o of st) {
              if (o === s) continue;
              const d = len2(o.x - s.x, o.z - s.z);
              if (d < 4) { cx += o.x; cz += o.z; vx += o.vx; vz += o.vz; m++; }
            }
            if (m) {
              ax += (vx / m - s.vx) * 1.0; az += (vz / m - s.vz) * 1.0;
              ax += (cx / m - s.x) * 0.8; az += (cz / m - s.z) * 0.8;
            }
          }
          // --- separation from other agents
          for (const o of st) {
            if (o === s) continue;
            const dx = s.x - o.x, dz = s.z - o.z, d = len2(dx, dz) || 1e-6;
            const want = s.r + o.r + sepDist;
            if (d < want) { const k2 = (want - d) / want; ax += dx / d * maxForce(s) * 3 * k2; az += dz / d * maxForce(s) * 3 * k2; }
          }
          // --- obstacle avoidance: look ahead along the heading; an obstacle in the corridor pushes sideways (to the
          //     side it is not on), a close one also pushes straight away
          {
            const sp = len2(s.vx, s.vz);
            let hx = sp > 0.1 ? s.vx / sp : gdx, hz = sp > 0.1 ? s.vz / sp : gdz;
            if (!hx && !hz) { hx = Math.sin(s.wander); hz = Math.cos(s.wander); }
            const ahead = 1.5 + sp * 1.2;
            for (const ob of obstacles) {
              const cx = ob.x - s.x, cz = ob.z - s.z;
              const t = cx * hx + cz * hz;                 // distance along the heading
              const lat = cx * hz - cz * hx;               // signed lateral offset (+ = obstacle on the left)
              const clear = ob.r + s.r + 0.35;
              if (t > -0.2 && t < ahead + ob.r && Math.abs(lat) < clear) {
                const side = Math.abs(lat) < 0.05 ? (s.lane >= 0 ? 1 : -1) : (lat > 0 ? -1 : 1);  // away from it
                const k2 = (1 - Math.max(0, t) / (ahead + ob.r)) * (1 - Math.abs(lat) / clear * 0.5);
                // perpendicular to the heading: (-hz, hx) is left
                ax += hz * side * maxForce(s) * 3 * k2; az += -hx * side * maxForce(s) * 3 * k2;
              }
              const d = len2(cx, cz) || 1e-6;
              if (d < clear) { const k3 = (clear - d) / clear; ax -= cx / d * maxForce(s) * 3 * k3; az -= cz / d * maxForce(s) * 3 * k3; }
            }
          }
          const acc = clampLen([ax, az], maxForce(s));
          s.vx += acc[0] * dt; s.vz += acc[1] * dt;
          const v = clampLen([s.vx, s.vz], s.maxSpeed);
          s.vx = v[0]; s.vz = v[1];
          s.x += s.vx * dt; s.z += s.vz * dt;
          // hard push-out of obstacles (never inside one)
          for (const ob of obstacles) {
            const dx = s.x - ob.x, dz = s.z - ob.z, d = len2(dx, dz) || 1e-6, want = ob.r + s.r;
            if (d < want) { s.x = ob.x + dx / d * want; s.z = ob.z + dz / d * want; }
          }
        }
      }
    }
    // record + stats
    for (const s of st) {
      const sp = len2(s.vx, s.vz);
      if (sp > 0.05) {
        const target = Math.atan2(s.vx, s.vz) * 180 / Math.PI;
        if (s.yaw === null) s.yaw = target;
        else {  // turn smoothly, the shortest way, unwrapped so keys never spin through 360
          let d = target - s.yaw;
          d = ((d + 540) % 360) - 180;
          s.yaw += d * Math.min(1, 0.35 * sp / Math.max(0.2, s.maxSpeed) + 0.1);
        }
      }
      tracks[s.id].push({ frame: f, pos: [s.x, s.y, s.z], yaw: s.yaw === null ? null : s.yaw, speed: sp });
    }
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      const d = len2(st[i].x - st[j].x, st[i].z - st[j].z);
      minSep = Math.min(minSep, d);
      if (d < (st[i].r + st[j].r) * 0.8) overlaps++;
    }
  }
  return { tracks, stats: { min_separation: Number.isFinite(minSep) ? Math.round(minSep * 1000) / 1000 : null, overlaps,
                            arrived: st.filter(s => s.arrived).length } };
}

/** Drop keys a straight line between neighbours reproduces within tolerance (pos m, yaw deg). Keeps first/last. */
export function reduceKeys(track, posTol = 0.02, yawTol = 1.5) {
  if (track.length <= 2) return track.slice();
  const out = [track[0]];
  let a = 0;
  for (let i = 2; i < track.length; i++) {
    const A = track[a], B = track[i];
    let ok = true;
    for (let j = a + 1; j < i && ok; j++) {
      const t = (track[j].frame - A.frame) / (B.frame - A.frame);
      for (let c = 0; c < 3; c++) if (Math.abs(A.pos[c] + (B.pos[c] - A.pos[c]) * t - track[j].pos[c]) > posTol) ok = false;
      if (A.yaw !== null && B.yaw !== null && track[j].yaw !== null
          && Math.abs(A.yaw + (B.yaw - A.yaw) * t - track[j].yaw) > yawTol) ok = false;
    }
    if (!ok) { out.push(track[i - 1]); a = i - 1; }
  }
  out.push(track[track.length - 1]);
  return out;
}
