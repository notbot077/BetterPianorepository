#!/usr/bin/env node
/*
 * Better Piano - render server (Node.js, no dependencies)
 *
 * The page draws every frame and POSTs the raw pixels here; this process feeds them to ffmpeg.
 * Used by the Tauri app as a sidecar (it starts this file with the bundled node), and in development you can simply run
 *     node render-server.js
 * and open the page in the browser: it finds the server on http://127.0.0.1:17888.
 *
 * Options (command line or environment):
 *   --port N            (BP_PORT)      port, default 17888, 0 = any free port (the real one is printed)
 *   --ffmpeg PATH       (BP_FFMPEG)    ffmpeg executable. Default: ./bin/ffmpeg[.exe], the ffmpeg-static package, then "ffmpeg" from PATH
 *   --exit-on-stdin-close              exit when the parent (Tauri) closes our stdin, so no orphan process is left behind
 *   --out-dir DIR       (BP_OUT_DIR)   where files go when the page does not choose a path (default ~/Videos or ~)
 *
 * HTTP API (127.0.0.1 only, CORS only for the app / localhost origins):
 *   GET  /probe                 -> { ok, ffmpeg, version, encoders:[...], best, label }
 *   POST /pick-path  {name}     -> { path }                       a free file name in the output folder
 *   POST /audio?reset=1         body = raw interleaved float32 PCM (any number of chunks, before /start)
 *   POST /start      {outputPath,width,height,fps,bitrateKbps,audioRate,audioChannels,encoder?}
 *   POST /frame                 body = width*height*4 bytes RGBA (strictly in order)
 *   POST /finish                -> { ok, path, bytes }
 *   POST /abort                 -> { ok }
 */
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

// ------------------------------------------------------------------ options
function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && i + 1 < process.argv.length && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return def;
}
const PORT = parseInt(arg('port', process.env.BP_PORT || '17888'), 10);
const EXIT_ON_STDIN_CLOSE = process.argv.includes('--exit-on-stdin-close');
const OUT_DIR = arg('out-dir', process.env.BP_OUT_DIR || (fs.existsSync(path.join(os.homedir(), 'Videos')) ? path.join(os.homedir(), 'Videos') : os.homedir()));

function findFfmpeg() {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const cands = [arg('ffmpeg', process.env.BP_FFMPEG), process.env.FFMPEG_PATH, path.join(__dirname, 'bin', exe), path.join(__dirname, exe)].filter(Boolean);
  try { const p = require('ffmpeg-static'); if (p) cands.push(p); } catch (e) { /* optional */ }
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch (e) { /* next */ } }
  return 'ffmpeg';                                                      // from PATH
}
const FFMPEG = findFfmpeg();

// ------------------------------------------------------------------ ffmpeg capabilities
let probeCache = null;
function runFfmpeg(args, timeoutMs) {
  return spawnSync(FFMPEG, args, { encoding: 'utf8', timeout: timeoutMs || 15000, windowsHide: true });
}
// An encoder that is merely listed may still be unusable (h264_nvenc without an NVIDIA GPU), so each candidate is really tried on a tiny clip.
function tryEncoder(name, extra) {
  const r = runFfmpeg(['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x144:r=30:d=0.2', '-an', '-c:v', name].concat(extra || [], ['-pix_fmt', 'yuv420p', '-f', 'null', '-']), 20000);
  return r.status === 0;
}
const ENCODERS = [
  { name: 'h264_nvenc', label: 'NVENC (NVIDIA)', test: ['-preset', 'p4'] },
  { name: 'h264_qsv', label: 'Quick Sync (Intel)', test: [] },
  { name: 'h264_amf', label: 'AMF (AMD)', test: [] },
  { name: 'h264_videotoolbox', label: 'VideoToolbox (Apple)', test: [] },
  { name: 'libx264', label: 'x264 (CPU)', test: ['-preset', 'ultrafast'] },
];
function probe(force) {
  if (probeCache && !force) return probeCache;
  const v = runFfmpeg(['-hide_banner', '-version'], 8000);
  if (v.error || v.status !== 0) { probeCache = { ok: false, ffmpeg: FFMPEG, error: String((v.error && v.error.message) || v.stderr || 'ffmpeg did not start') }; return probeCache; }
  const listed = (runFfmpeg(['-hide_banner', '-encoders'], 8000).stdout || '');
  const encoders = [];
  for (const e of ENCODERS) if (new RegExp('\\b' + e.name + '\\b').test(listed) && tryEncoder(e.name, e.test)) encoders.push(e.name);
  const best = encoders[0] || null;
  probeCache = {
    ok: !!best, ffmpeg: FFMPEG, version: (v.stdout || '').split('\n')[0], encoders, best,
    label: best ? (ENCODERS.find(e => e.name === best) || {}).label : '', platform: process.platform,
    error: best ? undefined : 'ffmpeg has no usable H.264 encoder',
  };
  return probeCache;
}

// ------------------------------------------------------------------ job state (one render at a time)
let job = null;
function newId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function audioFile() { return path.join(os.tmpdir(), 'bp-audio-' + process.pid + '.f32'); }
function cleanupAudio() { try { fs.unlinkSync(audioFile()); } catch (e) { /* none */ } }

function encoderArgs(enc, kbps) {
  const b = Math.max(500, kbps | 0), rate = ['-b:v', b + 'k', '-maxrate', Math.round(b * 1.5) + 'k', '-bufsize', b * 2 + 'k'];
  switch (enc) {
    case 'h264_nvenc': return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr'].concat(rate, ['-profile:v', 'high']);
    case 'h264_qsv': return ['-c:v', 'h264_qsv', '-preset', 'medium'].concat(rate);
    case 'h264_amf': return ['-c:v', 'h264_amf', '-quality', 'quality'].concat(rate);
    case 'h264_videotoolbox': return ['-c:v', 'h264_videotoolbox'].concat(rate);
    default: return ['-c:v', 'libx264', '-preset', 'veryfast'].concat(rate, ['-profile:v', 'high']);
  }
}

function startJob(o) {
  if (job) throw new Error('a render is already running');
  const p = probe();
  if (!p.ok) throw new Error(p.error || 'ffmpeg is not available');
  const width = o.width | 0, height = o.height | 0, fps = +o.fps || 60;
  if (width < 16 || height < 16 || width % 2 || height % 2) throw new Error('width and height must be even numbers >= 16 (got ' + width + 'x' + height + ')');
  const out = path.resolve(String(o.outputPath || ''));
  if (!o.outputPath) throw new Error('no output path');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const enc = p.encoders.includes(o.encoder) ? o.encoder : p.best;
  const hasAudio = o.audioRate > 0 && o.audioChannels > 0 && fs.existsSync(audioFile()) && fs.statSync(audioFile()).size > 0;
  const args = ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', width + 'x' + height, '-framerate', String(fps), '-i', 'pipe:0'];
  if (hasAudio) args.push('-f', 'f32le', '-ar', String(o.audioRate | 0), '-ac', String(o.audioChannels | 0), '-i', audioFile());
  args.push('-map', '0:v:0');
  if (hasAudio) args.push('-map', '1:a:0');
  args.push('-vf', 'format=yuv420p');
  args.push.apply(args, encoderArgs(enc, o.bitrateKbps));
  args.push('-r', String(fps));
  if (hasAudio) args.push('-c:a', 'aac', '-b:a', '192k', '-shortest');
  args.push('-movflags', '+faststart', out);

  const proc = spawn(FFMPEG, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  const j = { id: newId(), proc, out, frameBytes: width * height * 4, frames: 0, err: '', dead: null, exited: null, encoder: enc };
  proc.stderr.on('data', d => { j.err = (j.err + d.toString()).slice(-4000); });
  proc.stdin.on('error', e => { j.dead = j.dead || ('ffmpeg input closed: ' + e.message); });
  j.exited = new Promise(res => proc.on('close', code => { j.code = code; if (code !== 0 && !j.aborted) j.dead = j.dead || ('ffmpeg exited with code ' + code); res(code); }));
  proc.on('error', e => { j.dead = 'could not start ffmpeg: ' + e.message; });
  job = j;
  return { ok: true, encoder: enc, audio: hasAudio };
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (limit && n > limit) { reject(new Error('body too large')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ------------------------------------------------------------------ http
function originAllowed(origin) {
  if (!origin) return true;                                              // not a browser (curl, tests)
  return /^(https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|tauri\.localhost)(:\d+)?|tauri:\/\/localhost|app:\/\/.*|file:\/\/.*|null)$/i.test(origin);
}
function send(res, code, obj, origin) {
  const body = obj === undefined ? '' : JSON.stringify(obj);
  const h = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  if (origin) { h['Access-Control-Allow-Origin'] = origin; h['Vary'] = 'Origin'; }
  res.writeHead(code, h); res.end(body);
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  const url = new URL(req.url, 'http://127.0.0.1');
  if (!originAllowed(origin)) { res.writeHead(403); res.end('forbidden origin'); return; }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Private-Network': 'true', 'Access-Control-Max-Age': '600', 'Vary': 'Origin' });
    res.end(); return;
  }
  try {
    if (req.method === 'GET' && url.pathname === '/probe') { send(res, 200, probe(url.searchParams.get('force') === '1'), origin); return; }

    if (req.method === 'POST' && url.pathname === '/pick-path') {
      const b = JSON.parse((await readBody(req, 65536)).toString() || '{}');
      const base = String(b.name || 'better_piano_render.mp4').replace(/[\\/:*?"<>|]+/g, '_');
      const ext = path.extname(base) || '.mp4', stem = path.basename(base, ext);
      let p = path.join(OUT_DIR, stem + ext);
      for (let i = 2; fs.existsSync(p); i++) p = path.join(OUT_DIR, stem + ' (' + i + ')' + ext);
      send(res, 200, { path: p }, origin); return;
    }

    if (req.method === 'POST' && url.pathname === '/audio') {
      if (job) throw new Error('a render is running');
      if (url.searchParams.get('reset') === '1') cleanupAudio();
      const buf = await readBody(req, 256 * 1024 * 1024);
      fs.appendFileSync(audioFile(), buf);
      send(res, 200, { ok: true, bytes: buf.length }, origin); return;
    }

    if (req.method === 'POST' && url.pathname === '/start') {
      const o = JSON.parse((await readBody(req, 1 << 20)).toString() || '{}');
      send(res, 200, startJob(o), origin); return;
    }

    if (req.method === 'POST' && url.pathname === '/frame') {
      if (!job) throw new Error('no render is running');
      if (job.dead) throw new Error(job.dead + (job.err ? ' | ' + job.err.trim() : ''));
      const buf = await readBody(req, job.frameBytes + 1024);
      if (buf.length !== job.frameBytes) throw new Error('frame has ' + buf.length + ' bytes, expected ' + job.frameBytes);
      const ok = job.proc.stdin.write(buf);
      job.frames++;
      if (!ok) await new Promise(r => { const done = () => r(); job.proc.stdin.once('drain', done); job.proc.once('close', done); });   // backpressure: ffmpeg is the slow part
      if (job.dead) throw new Error(job.dead + (job.err ? ' | ' + job.err.trim() : ''));
      res.writeHead(204, origin ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' } : {}); res.end(); return;
    }

    if (req.method === 'POST' && url.pathname === '/finish') {
      if (!job) throw new Error('no render is running');
      const j = job;
      j.proc.stdin.end();
      await j.exited;
      job = null; cleanupAudio();
      if (j.code !== 0) throw new Error('ffmpeg failed (code ' + j.code + '): ' + (j.err.trim() || 'no message'));
      let bytes = 0; try { bytes = fs.statSync(j.out).size; } catch (e) { /* ignore */ }
      send(res, 200, { ok: true, path: j.out, frames: j.frames, bytes }, origin); return;
    }

    if (req.method === 'POST' && url.pathname === '/abort') {
      const j = job; job = null;
      if (j) { j.aborted = true; try { j.proc.stdin.destroy(); } catch (e) { /* closed */ } try { j.proc.kill('SIGKILL'); } catch (e) { /* gone */ } await j.exited; try { fs.unlinkSync(j.out); } catch (e) { /* none */ } }
      cleanupAudio();
      send(res, 200, { ok: true }, origin); return;
    }

    send(res, 404, { error: 'not found' }, origin);
  } catch (e) {
    send(res, 500, { error: e && e.message ? e.message : String(e) }, origin);
  }
});

server.on('error', e => {
  if (e.code === 'EADDRINUSE' && PORT !== 0) { console.error('PORT_IN_USE ' + PORT); process.exit(3); }
  console.error('server error: ' + e.message); process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => {
  console.log('RENDER_SERVER_READY ' + server.address().port);                // the Tauri side waits for this line
  console.log('ffmpeg: ' + FFMPEG + ' | output folder: ' + OUT_DIR);
});

function shutdown() { try { if (job) { job.aborted = true; job.proc.kill('SIGKILL'); } } catch (e) { /* ignore */ } cleanupAudio(); process.exit(0); }
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
if (EXIT_ON_STDIN_CLOSE) { process.stdin.resume(); process.stdin.on('end', shutdown); process.stdin.on('close', shutdown); }
