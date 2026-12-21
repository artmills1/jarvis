'use strict';
/* Animated centrepiece and backgrounds. Three themes: mono, hud, galaxy. */
const Viz = (() => {
  const cv = document.getElementById('viz'), g = cv.getContext('2d'), TAU = Math.PI * 2;
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const v = { state: 'sleep', theme: 'mono', env: null, player: null, mic: null, level: 0, pulse: 0 };
  let W = 0, H = 0, cx = 0, cy = 0, R = 0, t = 0, last = 0, spin = 0, wake = 0, frame = 0;

  function resize() {
    const d = Math.min(devicePixelRatio || 1, 2);
    W = innerWidth; H = innerHeight; cv.width = W * d; cv.height = H * d; g.setTransform(d, 0, 0, d, 0, 0); place();
  }
  function place() { const b = document.getElementById('orb').getBoundingClientRect(); cx = b.left + b.width / 2; cy = b.top + b.height / 2; R = b.width / 2; }

  function target() {
    if (v.state === 'speaking') {
      if (v.env && v.player && !v.player.paused) return v.env[Math.floor(v.player.currentTime * 50)] || 0;
      // Apple voice gives no audio data, so use its word timings plus a speech-like wobble.
      return Math.min(1, v.pulse * .7 + .22 + .2 * Math.abs(Math.sin(t * 9.1) * Math.sin(t * 3.7 + 1)));
    }
    if (v.state === 'listening') return v.mic ? Math.min(1, v.mic() * 9) : v.pulse * .6;
    return 0;
  }

  /* ----- mono: one white form that swells and ripples ----- */
  function blob(r, amp, phase, wob) {
    g.beginPath();
    for (let i = 0; i <= 120; i++) {
      const a = i / 120 * TAU;
      const n = Math.sin(a * 3 + phase) * .5 + Math.sin(a * 5 - phase * 1.4) * .3 + Math.sin(a * 2 + phase * .6) * .4 + Math.sin(a * 9 + phase * 2.3) * .16 * wob;
      const q = r * (1 + n * amp); g[i ? 'lineTo' : 'moveTo'](cx + Math.cos(a) * q, cy + Math.sin(a) * q);
    }
    g.closePath();
  }
  function mono() {
    const L = v.level, base = R * (.44 + .06 * wake + L * .2);
    g.lineWidth = 1.2;
    for (let i = 3; i >= 1; i--) { g.strokeStyle = `rgba(255,255,255,${(.1 + L * .3) * wake / i})`; blob(base * (1 + i * (.1 + L * .13)), .02 + L * .13, spin * (1 + i * .25) + i, L); g.stroke(); }
    if (v.state === 'thinking') { g.strokeStyle = '#fff'; g.lineWidth = 2; g.beginPath(); g.arc(cx, cy, base, spin * 3, spin * 3 + 1.9); g.stroke(); g.fillStyle = '#fff'; blob(base * .28, .06, spin * 2, 0); g.fill(); return; }
    if (wake < .5) { g.strokeStyle = `rgba(255,255,255,${.55 - wake * .5})`; g.lineWidth = 1.5; blob(base, .012, spin, 0); g.stroke(); }
    g.fillStyle = `rgba(255,255,255,${Math.max(0, wake * 1.4 - .4)})`; blob(base * (v.state === 'listening' ? .8 : 1), .02 + L * .14, spin, L); g.fill();
  }

  /* ----- hud: original instrument display; the figures are decorative ----- */
  const C = a => `rgba(111,214,255,${a})`, rnd = n => Math.floor(Math.random() * n);
  const hex = n => Array.from({ length: n }, () => '0123456789ABCDEF'[rnd(16)]).join('');
  let rows = [], bars = [], trace = Array(60).fill(0);
  const names = ['THRML', 'GYRO', 'UPLNK', 'ATMOS', 'CORE', 'NAV', 'COMMS', 'AUX'];
  function feed() {
    rows = names.map((n, i) => rows[i] && Math.random() > .3 ? rows[i] : [n, (Math.random() * 99).toFixed(2), hex(4)]);
    bars = Array.from({ length: 14 }, (_, i) => bars[i] === undefined ? Math.random() : bars[i] * .6 + Math.random() * .4);
  }
  function ring(r, w, seg, gap, rot, a) { g.lineWidth = w; g.strokeStyle = C(a); for (let i = 0; i < seg; i++) { const s = rot + i / seg * TAU; g.beginPath(); g.arc(cx, cy, r, s, s + TAU / seg - gap); g.stroke(); } }
  function label(s, x, y, a = .7, al = 'left', size = 9) { g.font = `${size}px ui-monospace,Menlo,monospace`; g.textAlign = al; g.fillStyle = C(a); g.fillText(s, x, y); }
  function hud() {
    const L = v.level, on = .35 + wake * .65;
    if (frame % (calm ? 90 : 9) === 0) feed();
    trace.push(L || Math.random() * .12); trace.shift();
    // faint grid
    g.strokeStyle = C(.045); g.lineWidth = 1; g.beginPath();
    for (let x = (W / 2) % 30; x < W; x += 30) { g.moveTo(x, 0); g.lineTo(x, H); } for (let y = 0; y < H; y += 30) { g.moveTo(0, y); g.lineTo(W, y); } g.stroke();
    // edge rulers
    g.strokeStyle = C(.4); g.beginPath();
    for (let i = 0, y = H * .1; y < H * .84; y += 9, i++) { const l = i % 5 ? 4 : 10; g.moveTo(0, y); g.lineTo(l, y); g.moveTo(W, y); g.lineTo(W - l, y); } g.stroke();
    const slide = H * (.2 + .5 * (.5 + .5 * Math.sin(spin * .5)));
    g.fillStyle = '#ffb454'; g.beginPath(); g.moveTo(12, slide); g.lineTo(19, slide - 4); g.lineTo(19, slide + 4); g.fill();
    // top panels
    const top = Math.max(66, cy - R - 104), pw = Math.min(150, W / 2 - 34);
    label('SYSTEMS', 20, top, .95); label(`PWR ${(97 + Math.sin(t)).toFixed(1)}`, 20 + pw, top, .6, 'right');
    g.fillStyle = C(.3); g.fillRect(20, top + 5, pw, 1);
    rows.slice(0, 6).forEach((r, i) => { const y = top + 18 + i * 12; label(r[0], 20, y, .5); label(r[1], 20 + pw * .66, y, .85, 'right'); label(r[2], 20 + pw, y, .35, 'right'); });
    const rx = W - 20 - pw; label('SIGNAL', rx, top, .95); label(hex(6), W - 20, top, .4, 'right'); g.fillStyle = C(.3); g.fillRect(rx, top + 5, pw, 1);
    bars.forEach((b, i) => { g.fillStyle = i === 9 ? '#ffb454' : C(.25 + b * .5); const h = 4 + b * 34; g.fillRect(rx + i * pw / 14, top + 50 - h, pw / 14 - 3, h); });
    g.strokeStyle = C(.8); g.lineWidth = 1; g.beginPath(); trace.forEach((q, i) => g[i ? 'lineTo' : 'moveTo'](rx + i / 59 * pw, top + 70 - q * 16)); g.stroke();
    // rings
    const r = R * .92;
    ring(r, 1, 1, 0, 0, .25 * on); ring(r * .95, 5, 48, .09, spin * .2, .3 * on); ring(r * .86, 2, 3, .5, -spin * .6, .85 * on); ring(r * .8, 7, 5, .85, spin * .45, .4 * on);
    ring(r * .7, 1, 2, .25, -spin * 1.1, .9 * on);
    g.lineWidth = 2;                                                  // voice bars around a clear centre
    for (let i = 0; i < 72; i++) {
      const a = i / 72 * TAU - Math.PI / 2, n = Math.abs(Math.sin(i * .9 + spin * 5) * Math.cos(i * .37 - spin * 3)), h = r * (.03 + L * .24 * n);
      g.strokeStyle = C((.35 + L * .6) * on); g.beginPath(); g.moveTo(cx + Math.cos(a) * r * .4, cy + Math.sin(a) * r * .4); g.lineTo(cx + Math.cos(a) * (r * .4 + h), cy + Math.sin(a) * (r * .4 + h)); g.stroke();
    }
    ring(r * .37, 1.5, 1, 0, 0, .7 * on);
    const d = new Date(), two = n => String(n).padStart(2, '0');
    label(`${two(d.getHours())}:${two(d.getMinutes())}`, cx, cy + 4, on, 'center', Math.round(r * .19)); label(v.state.toUpperCase(), cx, cy + r * .16, .7 * on, 'center', 9);
    // callouts
    g.lineWidth = 1; g.strokeStyle = C(.5);
    for (const s of [-1, 1]) { const a = s * .75, x = cx + Math.sin(a) * r, y = cy + Math.cos(a) * r, e = s < 0 ? 18 : W - 18; g.beginPath(); g.moveTo(x, y); g.lineTo(x + s * 14, y + 14); g.lineTo(e, y + 14); g.stroke(); label(s < 0 ? `AZ ${(spin * 20 % 360).toFixed(1)}` : `EL ${(Math.sin(spin) * 45).toFixed(1)}`, e, y + 26, .6, s < 0 ? 'left' : 'right'); }
    const sy = (t * 60) % (H + 200) - 100; if (!calm) { g.fillStyle = C(.04); g.fillRect(0, sy, W, 46); }
  }

  /* ----- galaxy: a tilted spiral of stars that scatters with the voice ----- */
  const TINT = ['255,255,255', '170,196,255', '255,214,170', '214,170,255'];
  const gauss = () => (Math.random() + Math.random() + Math.random() - 1.5) / 1.5;
  const stars = Array.from({ length: 3000 }, (_, i) => {
    const core = i < 900, r = core ? Math.abs(gauss()) * .3 : .12 + Math.pow(Math.random(), .75) * .95;
    return { r, a: core ? Math.random() * TAU : (i % 3) / 3 * TAU + r * 4.6 + gauss() * (.75 - r * .3), z: gauss() * (core ? .2 : .05), s: Math.random() < .06 ? 2 : Math.random() < .3 ? 1.3 : .8, c: core ? (i % 3 ? 2 : 0) : [0, 1, 1, 3][i % 4], p: Math.random() * TAU, k: Math.random() };
  }).sort((a, b) => a.c - b.c);
  const far = Array.from({ length: 170 }, () => [Math.random(), Math.random(), Math.random()]);
  function galaxy() {
    const L = v.level, S = Math.max(R * 1.25, Math.min(W * .62, H * .4)) * (.82 + wake * .18 + (v.state === 'listening' ? -.06 : 0) + L * .12);
    for (const [x, y, b] of far) { g.fillStyle = `rgba(255,255,255,${.12 + b * .4 * (.7 + .3 * Math.sin(t * (1 + b) + x * 50))})`; g.fillRect(x * W, y * H, b > .9 ? 1.8 : 1, b > .9 ? 1.8 : 1); }
    g.globalCompositeOperation = 'lighter';
    const glow = g.createRadialGradient(cx, cy, 0, cx, cy, S * (.42 + L * .3)); glow.addColorStop(0, `rgba(255,226,190,${.22 + wake * .16 + L * .3})`); glow.addColorStop(.35, `rgba(150,130,255,${.08 + L * .12})`); glow.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = glow; g.fillRect(cx - S, cy - S, S * 2, S * 2);
    const tilt = .98 + .16 * Math.sin(spin * .35), ct = Math.cos(tilt), st = Math.sin(tilt), roll = -.35 + .12 * Math.sin(spin * .22), cr = Math.cos(roll), sr = Math.sin(roll);
    const swirl = v.state === 'thinking' ? .5 : 0; let col = -1;
    for (const s of stars) {
      const wave = Math.sin(s.r * 13 - t * 9 + s.p * .3) * L, r = s.r * (1 + wave * .2 + L * s.k * .28 - swirl * .22 * Math.sin(t * 2 + s.p));
      const a = s.a + spin * (.22 / (s.r + .18)), x = Math.cos(a) * r, y = Math.sin(a) * r, z = s.z * (1 + L * 3.2) + wave * .1;
      const y2 = y * ct - z * st, d = 1 / (1.9 - (y * st + z * ct) * .45) * 1.9, px = (x * cr - y2 * sr) * S * d, py = (x * sr + y2 * cr) * S * d;
      if (s.c !== col) { col = s.c; g.fillStyle = `rgb(${TINT[col]})`; }
      g.globalAlpha = Math.min(1, (.3 + wake * .35 + L * .4) * (.65 + .35 * Math.sin(t * 2 + s.p)) * (1.15 - s.r * .55));
      const q = s.s * (d + L * .5); g.fillRect(cx + px, cy + py, q, q);
    }
    g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
  }

  function loop(ms) {
    requestAnimationFrame(loop); if (document.hidden) return;
    const dt = Math.min(.05, (ms - last) / 1000 || 0); last = ms; t += dt * (calm ? .3 : 1); frame++;
    if (frame % 20 === 1) place();
    const goal = target(); v.level += (goal - v.level) * Math.min(1, dt * (goal > v.level ? 24 : 10)); v.pulse *= Math.exp(-dt * 6);
    wake += ((v.state === 'sleep' ? 0 : 1) - wake) * Math.min(1, dt * 4);
    spin += dt * (calm ? .15 : .35 + wake * .35 + v.level * 2.4 + (v.state === 'thinking' ? 1.6 : 0));
    g.clearRect(0, 0, W, H); ({ mono, hud, galaxy })[v.theme]();
  }
  v.setTheme = n => { v.theme = ['mono', 'hud', 'galaxy'].includes(n) ? n : 'mono'; document.documentElement.dataset.theme = v.theme; resize(); };
  v.kick = (n = 1) => { v.pulse = Math.max(v.pulse, n); };
  addEventListener('resize', resize); resize(); requestAnimationFrame(loop);
  return v;
})();
