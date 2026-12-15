/* RT 3D VP Studio — stage audio tracks played with the timeline (0.8.7).
 * No side effects at import time (ComfyUI imports every web/js/*.js into its own page).
 *
 * The scene's audio_tracks ({name, file under input/, start frame}; op set_audio / bake_module_audio) play while the
 * timeline plays in real time, from the frame shown: app.js notifyParentPlaybackState (play, pause, seek, loop) calls
 * sync(). Both hosts run this editor, so the studio and ComfyUI's 3D Stage viewport sound the same.
 */

export class TrackAudioPlayer {
  constructor() {
    this.ctx = null;
    this.buffers = new Map();   // file -> Promise<AudioBuffer | null>
    this.sources = [];
    this.token = 0;             // a newer sync() cancels a start still waiting for its files
    this.started = [];          // the last start: [{file, offset (s into the file)}], for tests and debugging
  }

  stop() {
    this.token++;
    for (const s of this.sources) { try { s.stop(); } catch (e) { /* already ended */ } }
    this.sources = [];
    this.started = [];
  }

  load(file) {
    if (!this.buffers.has(file)) {
      this.buffers.set(file, fetch(`/rt_3d_vp/serve_audio?file=${encodeURIComponent(file)}`)
        .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); })
        .then((b) => this.ctx.decodeAudioData(b))
        .catch((e) => { console.warn('[RT 3D VP] audio track', file, e); this.buffers.delete(file); return null; }));
    }
    return this.buffers.get(file);
  }

  /** Silence, then (playing) start every track at the frame now() returns once its file is decoded. */
  sync(tracks, playing, now, fps) {
    this.stop();
    if (!playing || !tracks?.length) return;
    this.ctx ||= new AudioContext();
    if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});  // a play click is the gesture browsers want
    const token = this.token;
    Promise.all(tracks.map((t) => this.load(t.file))).then((bufs) => {
      if (token !== this.token) return;
      const lead = 0.05, at = this.ctx.currentTime + lead, frame = now() + lead * fps;
      bufs.forEach((buf, i) => {
        if (!buf) return;
        const off = (frame - (Number(tracks[i].start) || 0)) / fps;  // seconds into the track at `at` (< 0: not yet)
        if (off >= buf.duration) return;
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        src.connect(this.ctx.destination);
        src.start(at + Math.max(0, -off), Math.max(0, off));
        this.sources.push(src);
        this.started.push({ file: tracks[i].file, offset: +Math.max(0, off).toFixed(3) });
      });
    });
  }
}
