'use strict';
/* Jarvis: a personal voice assistant. Keys and memory stay in this browser's storage. */
const $ = id => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem('jarvis.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('jarvis.' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } }
};
const SEARCH_MODEL = 'gemini-2.5-flash-lite';   // free Google Search
const BACKUP_MODEL = 'gemini-3.5-flash-lite';   // free, no search
let cfg = store.get('cfg', {});
let reminders = store.get('reminders', []);     // {id,text,due:'YYYY-MM-DD'|null,time,nudged}
let facts = store.get('facts', []);             // {id,text}
let history = [];                               // this conversation only
let state = 'sleep', run = 0, turns = 0, pending = null, unlocked = false;

const newId = () => Math.random().toString(36).slice(2, 6);
const setState = (s, msg) => {
  state = s; document.body.dataset.state = s;
  $('status').textContent = msg || { sleep: 'Tap to wake', idle: 'Tap to talk', listening: 'Listening', thinking: 'One moment', speaking: 'Tap to interrupt' }[s];
};
const show = t => { $('caption').textContent = t; };
const saveMemory = () => { store.set('reminders', reminders); store.set('facts', facts); renderLists(); };

/* ---------- time and dates ---------- */
const pad = n => String(n).padStart(2, '0');
const localDate = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const spokenTime = (d = new Date()) => `${d.getHours() % 12 || 12}:${pad(d.getMinutes())}`;
const greeting = (d = new Date()) => d.getHours() < 5 ? 'Good evening' : d.getHours() < 12 ? 'Good morning' : d.getHours() < 18 ? 'Good afternoon' : 'Good evening';
function daysLeft(due) {
  const [y, m, d] = due.split('-').map(Number), n = new Date();
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(n.getFullYear(), n.getMonth(), n.getDate())) / 864e5);
}
function dueText(r) {
  if (!r.due) return 'no deadline';
  const n = daysLeft(r.due), at = r.time ? ` at ${r.time}` : '';
  return (n < -1 ? `overdue by ${-n} days` : n === -1 ? 'overdue by 1 day' : n === 0 ? 'due today' : n === 1 ? 'due tomorrow' : `due in ${n} days`) + at;
}
const sorted = () => [...reminders].sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999'));

/* ---------- live data ---------- */
async function getJSON(url, opt = {}, ms = 12000) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms);
  try { const r = await fetch(url, { ...opt, signal: c.signal }); if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { status: r.status }); return await r.json(); }
  finally { clearTimeout(t); }
}
function locate() {
  const last = store.get('place', null);
  if (last && Date.now() - last.at < 15 * 60e3) return Promise.resolve(last);
  return new Promise(res => {
    if (!navigator.geolocation) return res(null);
    navigator.geolocation.getCurrentPosition(p => {
      // Rounded to about 1 km: enough for weather.
      const place = { lat: +p.coords.latitude.toFixed(2), lon: +p.coords.longitude.toFixed(2), at: Date.now() };
      store.set('place', place); res(place);
    }, () => res(null), { timeout: 9000, maximumAge: 6e5 });
  });
}
function cityOf(p) {
  if (!p) return null;
  const km = (a, b) => Math.hypot((p.lat - a) * 111, (p.lon - b) * 111 * Math.cos(a * Math.PI / 180));
  return km(51.51, -0.13) < 35 ? 'London' : km(53.48, -2.24) < 30 ? 'Manchester' : null;
}
const SKY = c => c === 0 ? 'clear' : c <= 2 ? 'partly cloudy' : c === 3 ? 'overcast' : c <= 48 ? 'fog' : c <= 57 ? 'drizzle' : c <= 67 ? 'rain' : c <= 77 ? 'snow' : c <= 82 ? 'rain showers' : c <= 86 ? 'snow showers' : 'thunderstorms';
let wxCache = null;
async function weather() {
  if (wxCache && Date.now() - wxCache.at < 6e5) return wxCache.text;
  const p = await locate();
  if (!p) return 'unavailable (location permission is off or location failed)';
  try {
    const j = await getJSON(`https://api.open-meteo.com/v1/forecast?latitude=${p.lat}&longitude=${p.lon}&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=4&timezone=auto&wind_speed_unit=mph`);
    const c = j.current, d = j.daily;
    const text = `${cityOf(p) || 'Current location'} now: ${Math.round(c.temperature_2m)}°C, feels like ${Math.round(c.apparent_temperature)}, ${SKY(c.weather_code)}, wind ${Math.round(c.wind_speed_10m)} mph. ` +
      d.time.map((t, i) => `${i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : new Date(t + 'T12:00').toLocaleDateString('en-GB', { weekday: 'long' })}: ${SKY(d.weather_code[i])}, ${Math.round(d.temperature_2m_min[i])} to ${Math.round(d.temperature_2m_max[i])}°C, ${d.precipitation_probability_max[i]}% chance of rain`).join('. ');
    wxCache = { at: Date.now(), text }; return text;
  } catch { return 'unavailable (weather service did not respond)'; }
}
async function tube() {
  try {
    const bad = (await getJSON('https://api.tfl.gov.uk/Line/Mode/tube,elizabeth-line,dlr/Status')).map(l => [l.name, l.lineStatuses[0].statusSeverityDescription]).filter(x => x[1] !== 'Good Service');
    return bad.length ? bad.map(x => x.join(': ')).join('; ') : 'good service on all lines';
  } catch { return 'unavailable'; }
}

/* ---------- Gemini ---------- */
async function gemini(system, contents, { search = false, temperature = 1 } = {}) {
  if (!cfg.gemini) throw new Error('nokey');
  const call = (model, tools) => getJSON(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.gemini },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig: { temperature }, ...(tools ? { tools: [{ google_search: {} }] } : {}) })
  }, 35000);
  let j;
  try { j = await call(search ? SEARCH_MODEL : BACKUP_MODEL, search); }
  catch (e) {
    if (![404, 429, 500, 503].includes(e.status)) throw e;
    if (search) system += '\nWeb search is unavailable right now. For anything recent, say you cannot check it.';
    j = await call(search ? BACKUP_MODEL : SEARCH_MODEL, false);
  }
  const c = j.candidates?.[0], g = c?.groundingMetadata;
  return {
    text: (c?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('').trim(),
    grounded: !!g?.groundingChunks?.length,
    sources: (g?.groundingChunks || []).map(x => x.web).filter(w => w && /^https:/.test(w.uri)).slice(0, 4)
  };
}

const PERSONA = `You are Jarvis, a private assistant with the manner of a seasoned British butler: composed, quick, dry, quietly fond of the person you serve. Address him as "sir", though not in every sentence.
You are speaking aloud. Talk as a person talks: contractions, varied sentence lengths, the odd understated aside. Never use lists, headings, markdown, emoji, or links. Never use stock assistant lines such as "How can I assist you today", "Certainly!" or "I'm here to help". Vary your openings and do not repeat phrasing you used earlier.
Anticipate what matters, and say so plainly if something is a poor idea. Do not invent facts; if you do not know, say so. Do not raise the subject of being an AI, but if sincerely asked, answer honestly.`;

function reminderLines() {
  return sorted().map(r => `[${r.id}] ${r.text} (${dueText(r)})`).join('\n') || 'none';
}
function pickNudge() {
  if (turns < 2 || turns % 3 !== 0) return null;      // occasional, not constant
  const now = Date.now();
  const r = sorted().find(r => now - (r.nudged || 0) > ((r.due && daysLeft(r.due) <= 2) ? 2 : 8) * 36e5);
  if (r) { r.nudged = now; store.set('reminders', reminders); }
  return r;
}
async function systemPrompt(said) {
  const now = new Date();
  const [wx, tb] = await Promise.all([
    /weather|rain|cold|warm|hot|snow|wind|umbrella|coat|jacket|forecast|sun|outside/i.test(said) ? weather() : wxCache?.text || 'not loaded',
    /\btube\b|underground|elizabeth line|\bdlr\b|(central|northern|jubilee|victoria|piccadilly|district|circle|bakerloo|metropolitan) line/i.test(said) ? tube() : null
  ]);
  const nudge = pickNudge();
  return `${PERSONA}
Keep replies under 45 words, or up to 110 when he asks for an explanation. Use web search for news or anything that may have changed, and mention the source in passing.

Now: ${now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}, ${pad(now.getHours())}:${pad(now.getMinutes())}. ISO date ${localDate(now)}.
Weather: ${wx}${tb ? `\nTube: ${tb}` : ''}
Things he must do (ids are for your use only, never say them):
${reminderLines()}
Facts he asked you to remember:
${facts.map(f => `[${f.id}] ${f.text}`).join('\n') || 'none'}
${nudge ? `If it fits, finish by casually reminding him: ${nudge.text} (${dueText(nudge)}).` : 'Do not bring up his reminders unless he asks.'}

Reply with ONLY one JSON object: {"say":"what you speak","actions":[]}
Actions, only when his latest message calls for them:
{"type":"add_reminder","text":"submit the assignment","due":"YYYY-MM-DD or null","time":"HH:MM or null"} for anything he needs to do or buy
{"type":"done_reminder","id":"..."} when he says he has done it or no longer needs it. If unclear which one, ask instead.
{"type":"remember","text":"..."} or {"type":"forget","id":"..."} for lasting facts
{"type":"timer","seconds":300,"label":"pasta"}
{"type":"spotify","cmd":"playlist","name":"..."} or cmd "pause","resume","next","previous","current"
{"type":"dismiss"} when he is ending the conversation
Never claim to have done something without the matching action. You cannot do anything beyond these actions and answering.`;
}
function parseReply(text) {
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a >= 0 && b > a) try {
    const o = JSON.parse(text.slice(a, b + 1));
    if (typeof o.say === 'string') return { say: clean(o.say), actions: Array.isArray(o.actions) ? o.actions.filter(x => x && typeof x === 'object') : [] };
  } catch { /* fall through */ }
  const m = text.match(/"say"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (m) try { return { say: clean(JSON.parse(`"${m[1]}"`)), actions: [], broken: true }; } catch { /* fall through */ }
  return { say: clean(text.replace(/```\w*/g, '')), actions: [] };
}
const clean = s => s.replace(/\[\d+(,\s*\d+)*\]/g, '').replace(/[*#_`]/g, '').replace(/[ \t]+/g, ' ').trim();

/* ---------- actions ---------- */
// Returns {override} to replace the spoken line, {after} to run once speech ends, {stop} to end listening.
async function perform(actions) {
  const out = {};
  for (const a of actions.slice(0, 6)) {
    if (a.type === 'add_reminder' && a.text) {
      const due = /^\d{4}-\d\d-\d\d$/.test(a.due || '') ? a.due : null;
      const text = String(a.text).slice(0, 200);
      if (!reminders.some(r => r.text.toLowerCase() === text.toLowerCase() && r.due === due))
        reminders.push({ id: newId(), text, due, time: due && /^\d\d:\d\d$/.test(a.time || '') ? a.time : null, nudged: Date.now() });
    } else if (a.type === 'done_reminder') {
      const before = reminders.length; reminders = reminders.filter(r => r.id !== a.id);
      if (reminders.length === before) out.override = "I couldn't tell which one you meant, sir. Which shall I cross off?";
    } else if (a.type === 'remember' && a.text) facts.push({ id: newId(), text: String(a.text).slice(0, 300) });
    else if (a.type === 'forget') facts = facts.filter(f => f.id !== a.id);
    else if (a.type === 'timer' && a.seconds > 0) startTimer(Math.min(86400, Math.round(a.seconds)), String(a.label || 'Timer'), out);
    else if (a.type === 'spotify') Object.assign(out, await spotify(a));
    else if (a.type === 'dismiss') out.stop = 'sleep';
  }
  saveMemory(); return out;
}
function startTimer(sec, label, out) {
  if (cfg.clockTimers) {
    const mins = Math.max(1, Math.ceil(sec / 60));
    const url = `shortcuts://run-shortcut?name=${encodeURIComponent('Jarvis Timer')}&input=text&text=${mins}`;
    addLink(`Start ${mins}-minute timer`, url, true);
    out.after = () => { location.href = url; }; out.stop = 'idle';
  } else {
    setTimeout(async () => {
      beep(); const t = `Your ${label === 'Timer' ? '' : label + ' '}timer is up, sir.`; show(t);
      if (state !== 'speaking' && state !== 'listening') { const r = ++run; await speak(t, r); if (r === run) setState('idle'); }
    }, sec * 1000);
  }
}
let audioCtx;
function beep() {
  if (!audioCtx) return; audioCtx.resume?.();
  for (let i = 0; i < 4; i++) {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain(), t = audioCtx.currentTime + i * .5;
    o.frequency.value = 880; g.gain.setValueAtTime(.25, t); g.gain.exponentialRampToValueAtTime(.001, t + .35);
    o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t + .4);
  }
}

/* ---------- Spotify ---------- */
const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, '');
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function connectSpotify() {
  if (!cfg.spotifyId) return msg('Add your Spotify Client ID and save first.');
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48))), st = b64url(crypto.getRandomValues(new Uint8Array(12)));
  store.set('pkce', { verifier, st });
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  location.href = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
    client_id: cfg.spotifyId, response_type: 'code', redirect_uri: redirectUri(), state: st, code_challenge_method: 'S256', code_challenge: challenge,
    scope: 'user-read-playback-state user-modify-playback-state playlist-read-private playlist-read-collaborative'
  });
}
async function spotifyToken(params) {
  const j = await getJSON('https://accounts.spotify.com/api/token', { method: 'POST', body: new URLSearchParams({ client_id: cfg.spotifyId, ...params }) });
  store.set('sp', { access: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000, refresh: j.refresh_token || store.get('sp', {}).refresh });
}
async function finishSpotify() {
  const q = new URLSearchParams(location.search); if (!q.has('code') && !q.has('error')) return;
  const p = store.get('pkce', {}); store.set('pkce', {});
  window.history.replaceState({}, '', redirectUri());
  $('setDlg').showModal();
  if (!q.has('code') || q.get('state') !== p.st) return msg('Spotify was not connected. Please try again.');
  try { await spotifyToken({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: redirectUri(), code_verifier: p.verifier }); msg('Spotify connected.'); }
  catch { msg('Spotify refused the connection. Check the Client ID and redirect address.'); }
}
async function sp(path, method = 'GET', body) {
  let t = store.get('sp', {});
  if (!t.refresh) throw new Error('notconnected');
  if (!(t.exp > Date.now())) { await spotifyToken({ grant_type: 'refresh_token', refresh_token: t.refresh }); t = store.get('sp', {}); }
  const r = await fetch('https://api.spotify.com/v1' + path, { method, headers: { Authorization: 'Bearer ' + t.access, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
  if (!r.ok) throw Object.assign(new Error('spotify'), { status: r.status });
  const s = await r.text(); try { return s ? JSON.parse(s) : null; } catch { return null; }
}
const words = s => s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter(w => w && !['my', 'the', 'playlist', 'a'].includes(w));
function matchPlaylist(name, lists) {
  const want = words(name); let best = null, top = 0;
  for (const l of lists) {
    const have = words(l.name), hit = want.filter(w => have.includes(w)).length;
    const score = !hit ? 0 : have.join(' ') === want.join(' ') ? 9 : hit / want.length + hit / have.length / 10;
    if (score > top) { top = score; best = l; }
  }
  return top >= .5 ? best : null;
}
async function spotify(a) {
  try {
    if (a.cmd === 'current') {
      const p = await sp('/me/player');
      return { override: p?.item ? `That's ${p.item.name}${p.item.artists ? ', by ' + p.item.artists.map(x => x.name).join(' and ') : ''}.` : 'Nothing is playing at the moment, sir.' };
    }
    const devices = (await sp('/me/player/devices'))?.devices || [];
    const dev = devices.find(d => d.type === 'Smartphone' && !d.is_restricted);
    const q = dev ? `?device_id=${encodeURIComponent(dev.id)}` : '';
    if (a.cmd === 'playlist') {
      const lists = [];
      for (let o = 0; o < 200; o += 50) { const j = await sp(`/me/playlists?limit=50&offset=${o}`); lists.push(...j.items.filter(Boolean)); if (!j.next) break; }
      const l = matchPlaylist(String(a.name || ''), lists);
      if (!l) return { override: `I can't find a playlist called ${a.name}, sir.` };
      if (!dev) { addLink(`Open ${l.name} in Spotify`, `https://open.spotify.com/playlist/${l.id}`, true); return { override: `Spotify is asleep on your phone, sir. I've put a button up for ${l.name}.`, stop: 'idle' }; }
      return { stop: 'idle', after: async () => {
        await sp(`/me/player/shuffle?state=true&device_id=${encodeURIComponent(dev.id)}`, 'PUT').catch(() => {});
        await sp('/me/player/play' + q, 'PUT', { context_uri: l.uri });
        await sp(`/me/player/shuffle?state=true&device_id=${encodeURIComponent(dev.id)}`, 'PUT').catch(() => {});
        $('status').textContent = `Playing ${l.name}`;
      } };
    }
    const cmd = { pause: ['pause', 'PUT'], resume: ['play', 'PUT'], next: ['next', 'POST'], previous: ['previous', 'POST'] }[a.cmd];
    if (!cmd) return {};
    if (!dev) return { override: 'Spotify is asleep on your phone, sir. Open it once and ask me again.' };
    return { stop: 'idle', after: () => sp(`/me/player/${cmd[0]}${q}`, cmd[1]) };
  } catch (e) {
    return { override: e.message === 'notconnected' ? "Spotify isn't connected yet, sir. You'll find it in Settings." : "Spotify isn't cooperating, sir. You may need to reconnect it in Settings." };
  }
}

/* ---------- voice out ---------- */
const player = new Audio(); player.setAttribute('playsinline', '');
const SILENCE = 'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==';
function unlock() {              // iOS only allows sound after a tap
  if (unlocked) return; unlocked = true;
  player.src = SILENCE; player.play().catch(() => {});
  try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch { /* no audio context */ }
  if (window.speechSynthesis) { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u); }
}
const month = () => localDate(new Date()).slice(0, 7);
async function speak(text, r) {
  setState('speaking');
  if (cfg.eleven && cfg.voice && store.get('elevenSpent', '') !== month()) {
    try {
      const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(cfg.voice)}`, {
        method: 'POST', headers: { 'xi-api-key': cfg.eleven, 'Content-Type': 'application/json' }, body: JSON.stringify({ text, model_id: 'eleven_flash_v2_5' })
      });
      if (r !== run) return;
      if (res.ok) {
        const url = URL.createObjectURL(await res.blob()); if (r !== run) return;
        await new Promise((ok, bad) => { player.onended = ok; player.onpause = ok; player.onerror = bad; player.src = url; player.play().catch(bad); });
        URL.revokeObjectURL(url); return;
      }
      if (/quota/i.test(await res.text())) store.set('elevenSpent', month());   // Apple voice until next month
    } catch { /* fall back to the Apple voice */ }
    if (r !== run) return;
  }
  await appleSpeak(text);
}
function britishVoices() { return (window.speechSynthesis?.getVoices() || []).filter(v => /^en[-_]GB/i.test(v.lang)); }
function appleSpeak(text) {
  return new Promise(done => {
    if (!window.speechSynthesis) return done();
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text), v = britishVoices();
    u.voice = v.find(x => x.voiceURI === cfg.appleVoice) || v.find(x => /daniel|arthur|oliver/i.test(x.name)) || v[0] || null;
    u.lang = 'en-GB'; u.rate = 1.02; u.pitch = .95;
    const t = setTimeout(done, 4000 + text.length * 110);       // iOS sometimes never reports the end
    u.onend = u.onerror = () => { clearTimeout(t); done(); };
    window._utterance = u; speechSynthesis.speak(u);
  });
}

/* ---------- voice in ---------- */
let rec = null, stopRecording = null, useRecorder = store.get('useRecorder', false);
function listen() {
  const r = ++run; setState('listening');
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR || useRecorder) return record(r);
  let heard = '', failed = null;
  try {
    rec = new SR(); rec.lang = 'en-GB'; rec.interimResults = true; rec.continuous = false;
    rec.onresult = e => { heard = [...e.results].map(x => x[0].transcript).join(' ').trim(); if (r === run) show(heard); };
    rec.onerror = e => { failed = e.error; };
    rec.onend = () => {
      rec = null; if (r !== run) return;
      if (heard) return handle(heard);
      if (['service-not-allowed', 'network', 'language-not-supported', 'audio-capture'].includes(failed)) { useRecorder = true; store.set('useRecorder', true); return record(r); }
      if (failed === 'not-allowed') return setState('idle', 'Microphone is blocked. Allow it, or type below.');
      setState('idle');
    };
    rec.start();
  } catch { record(r); }
}
async function record(r) {       // backup: record, then let Gemini transcribe
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch { if (r === run) setState('idle', 'Microphone is blocked. Allow it, or type below.'); return; }
  if (r !== run) return stream.getTracks().forEach(t => t.stop());
  try {
    const mr = new MediaRecorder(stream), chunks = [], src = audioCtx.createMediaStreamSource(stream), an = audioCtx.createAnalyser(), buf = new Float32Array(1024);
    an.fftSize = 1024; src.connect(an);
    let spoke = false, quiet = Date.now(); const began = Date.now();
    const poll = setInterval(() => {
      an.getFloatTimeDomainData(buf); const rms = Math.sqrt(buf.reduce((s, x) => s + x * x, 0) / buf.length);
      if (rms > .018) { spoke = true; quiet = Date.now(); }
      if ((spoke && Date.now() - quiet > 1500) || (!spoke && Date.now() - began > 7000) || Date.now() - began > 30000) stopRecording?.();
    }, 100);
    mr.ondataavailable = e => chunks.push(e.data);
    stopRecording = () => { clearInterval(poll); stopRecording = null; if (mr.state !== 'inactive') mr.stop(); };
    mr.onstop = async () => {
      stream.getTracks().forEach(t => t.stop()); src.disconnect();
      if (r !== run) return; if (!spoke) return setState('idle');
      setState('thinking');
      try {
        const wav = await toWav(new Blob(chunks, { type: mr.mimeType }));
        const g = await gemini('Transcribe the speech exactly. Output only the words spoken.', [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/wav', data: wav } }, { text: 'Transcribe this.' }] }], { temperature: 0 });
        if (r === run) g.text ? handle(g.text) : setState('idle');
      } catch { if (r === run) setState('idle', "I couldn't make that out. Try again, or type below."); }
    };
    mr.start();
  } catch { stream.getTracks().forEach(t => t.stop()); setState('idle', 'Recording failed. Type below instead.'); }
}
async function toWav(blob) {
  const a = await audioCtx.decodeAudioData(await blob.arrayBuffer()), rate = 16000;
  const off = new OfflineAudioContext(1, Math.ceil(a.duration * rate), rate), s = off.createBufferSource();
  s.buffer = a; s.connect(off.destination); s.start();
  const pcm = (await off.startRendering()).getChannelData(0), v = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const w = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, pcm.length * 2, true);
  pcm.forEach((x, i) => v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x)) * 32767, true));
  let bin = ''; const u = new Uint8Array(v.buffer); for (let i = 0; i < u.length; i += 8192) bin += String.fromCharCode(...u.subarray(i, i + 8192));
  return btoa(bin);
}

/* ---------- conversation ---------- */
const DISMISS = /^(ok(ay)?|right|thanks|thank you|alright|no)?[\s,.]*((good ?bye|bye( now)?|good ?night|dismissed|go to sleep|stand down|close (the )?app|that('ll| will| is|'s) (be )?all|you('re| are| can be) dismissed)([\s,.]*(for now|then|thanks|thank you))?|you can go( now)?)[\s,.]*(jarvis)?[\s.!]*$/i;
const pick = a => a[Math.floor(Math.random() * a.length)];
function hush() {
  run++; try { rec?.abort(); } catch { /* already stopped */ } rec = null;
  stopRecording?.(); player.pause(); window.speechSynthesis?.cancel();
}
async function dismiss() {
  hush(); history = []; turns = 0; const r = run, t = pick(['Very good, sir.', "I'll be here, sir.", 'Until later, sir.', 'Right you are, sir.', 'As you wish, sir.']);
  show(t); clearLinks(); if (unlocked) await speak(t, r); if (r === run) { show(''); setState('sleep'); }
}
async function handle(said) {
  if (DISMISS.test(said.trim())) return dismiss();
  const r = ++run; pending = null; clearLinks(); show(said); setState('thinking');
  if (/\bbriefing\b/i.test(said)) { pending = prepareBriefing(); return deliver(r); }
  turns++;
  try {
    const sys = await systemPrompt(said); if (r !== run) return;
    const g = await gemini(sys, [...history, { role: 'user', parts: [{ text: said }] }], { search: true }); if (r !== run) return;
    const rep = parseReply(g.text); if (!rep.say) throw new Error('empty');
    const res = await perform(rep.actions); if (r !== run) return;
    const line = res.override || (rep.broken ? "I lost my thread, sir. Would you say that again?" : rep.say);
    history.push({ role: 'user', parts: [{ text: said }] }, { role: 'model', parts: [{ text: JSON.stringify({ say: line, actions: [] }) }] });
    history = history.slice(-16);
    g.sources.forEach(s => addLink(s.title || 'Source', s.uri));
    show(line); await speak(line, r); if (r !== run) return;
    if (res.after) { setState('idle'); try { await res.after(); } catch { show("Spotify wouldn't take that, sir. Open it once and try again."); } return; }
    if (res.stop) { if (res.stop === 'sleep') { history = []; turns = 0; } return setState(res.stop); }
    listen();
  } catch (e) { if (r === run) fail(e); }
}
function fail(e) {
  show(e.message === 'nokey' ? 'I need a Gemini key first, sir. Open Settings.' : e.status === 429 ? "I've reached today's free limit, sir. It resets tomorrow." :
    [400, 401, 403].includes(e.status) ? 'Google rejected the request, sir. Check the Gemini key in Settings.' : "I can't reach the outside world, sir. Check your connection.");
  setState('idle');
}

/* ---------- briefing on opening ---------- */
async function worldNews() {
  try {
    const g = await gemini('You are a careful news editor.', [{ role: 'user', parts: [{ text: `Search the web for today's major world news (${new Date().toDateString()}). Choose at most three stories of global significance from the last 24 hours: conflicts, disasters, major diplomacy, elections, large economic events. Exclude sport, celebrity, local and minor stories. One factual sentence each, naming the source. If nothing qualifies, say "No major world news".` }] }], { search: true, temperature: .2 });
    return g.grounded ? { text: g.text, sources: g.sources } : { text: 'unavailable', sources: [] };   // never read out unsourced "news"
  } catch (e) { if (e.message === 'nokey') throw e; return { text: 'unavailable', sources: [] }; }
}
async function prepareBriefing() {
  const at = Date.now();
  const [wx, news] = await Promise.all([weather(), worldNews()]);
  const tb = cityOf(store.get('place', null)) === 'London' ? await tube() : null;
  const g = await gemini(`${PERSONA}
Write his briefing as one flowing piece of speech, 60 to 120 words. Order: greeting and exact time, weather, what he has to do, then major world news.
Begin with the greeting token {GREETING} and give the time using the token {TIME}, both exactly as written; they are filled in later.
Describe the weather by feel, as someone who has just looked out of the window, for the whole day. Do not recite percentages or strings of numbers.
Group similar tasks and count them naturally, with the timing given. Lead with whatever is most urgent. If there are none, a passing remark at most.
For news, use only the facts provided, plainly and soberly. If the news is unavailable, say briefly that you couldn't get it. If there is no major news, say so in a few words.
Example of the tone, not to be copied: "{GREETING}, sir. It's {TIME}, with a slight breeze and cool rain throughout the day. You have two assignments due in two days."`,
    [{ role: 'user', parts: [{ text: `Date: ${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}\nWeather: ${wx}\nTo do:\n${sorted().map(x => `${x.text} (${dueText(x)})`).join('\n') || 'nothing'}\n${tb && tb !== 'unavailable' && !/^good/.test(tb) ? 'Tube disruption, mention briefly: ' + tb + '\n' : ''}World news:\n${news.text}\n\nSpeech only, no JSON.` }] }], { temperature: 1.1 });
  let text = clean(g.text.replace(/\{GREETING\}/g, '\u0001').replace(/\{TIME\}/g, '\u0002'));
  if (!text) throw new Error('empty');
  if (!text.includes('\u0002')) text = `\u0001, sir. It's \u0002. ` + text.replace(/^\u0001[^.!?]*[.!?]\s*/, '');
  return { at, text, sources: news.sources, full: true };
}
const fill = t => t.replace(/\u0001/g, greeting()).replace(/\u0002/g, spokenTime());
function shortGreeting() {
  const u = sorted().filter(r => r.due && daysLeft(r.due) <= 2);
  const due = u.length === 1 ? ` Don't forget: ${u[0].text}, ${dueText(u[0])}.` : u.length ? ` ${u.length} things need attention, starting with ${u[0].text}, ${dueText(u[0])}.` : '';
  return { at: Date.now(), text: pick(["\u0001, sir. It's \u0002.", "Welcome back, sir. \u0002, by my watch.", "\u0002, sir."]) + due, sources: [] };
}
function onOpen() {
  if (!cfg.gemini) { show('Open Settings to add your keys.'); return setState('sleep'); }
  if (store.get('briefed', '') === localDate(new Date())) { pending = Promise.resolve(shortGreeting()); return setState('sleep', 'Tap to wake'); }
  setState('thinking', 'Preparing your briefing. Tap to hear it.');
  const p = pending = prepareBriefing();
  p.then(b => { if (pending === p && state === 'thinking') { show(fill(b.text)); setState('sleep', 'Your briefing is ready. Tap to hear it.'); } })
   .catch(e => { if (pending === p) { pending = null; fail(e); } });
}
async function deliver(r) {
  let p = pending; pending = null; setState('thinking');
  try {
    let b = await p; if (r !== run) return;
    if (b.full && Date.now() - b.at > 20 * 60e3) { b = await prepareBriefing(); if (r !== run) return; }
    const t = fill(b.text); if (b.full) store.set('briefed', localDate(new Date()));
    clearLinks(); b.sources.forEach(s => addLink(s.title || 'Source', s.uri));
    history.push({ role: 'user', parts: [{ text: '(He has just opened the app.)' }] }, { role: 'model', parts: [{ text: JSON.stringify({ say: t, actions: [] }) }] });
    show(t); await speak(t, r); if (r === run) listen();
  } catch (e) { if (r === run) fail(e); }
}

/* ---------- interface ---------- */
function addLink(text, href, big) { const a = document.createElement('a'); a.textContent = text; a.href = href; if (big) a.className = 'big'; else { a.target = '_blank'; a.rel = 'noopener noreferrer'; } $('links').append(a); }
const clearLinks = () => $('links').replaceChildren();
const msg = t => { $('setMsg').textContent = t; };
function renderLists() {
  $('count').textContent = reminders.length || '';
  const fillList = (el, items, label, sub, remove) => {
    el.replaceChildren(...items.map(x => {
      const li = document.createElement('li'), d = document.createElement('div'), b = document.createElement('button');
      d.textContent = x.text; if (sub) { const s = document.createElement('small'); s.textContent = sub(x); d.append(s); }
      b.type = 'button'; b.textContent = label; b.onclick = () => remove(x.id); li.append(d, b); return li;
    }));
    if (!items.length) { const li = document.createElement('li'); li.textContent = 'Nothing yet'; el.append(li); }
  };
  fillList($('reminders'), sorted(), 'Done', dueText, id => { reminders = reminders.filter(r => r.id !== id); saveMemory(); });
  fillList($('facts'), facts, 'Forget', null, id => { facts = facts.filter(f => f.id !== id); saveMemory(); });
}
function loadSettings() {
  for (const k of ['gemini', 'eleven', 'voice', 'spotifyId']) $(k).value = cfg[k] || '';
  $('clockTimers').checked = !!cfg.clockTimers; $('redirect').textContent = redirectUri();
  $('appleVoice').replaceChildren(new Option('Automatic (British male)', ''), ...britishVoices().map(v => new Option(v.name, v.voiceURI))); $('appleVoice').value = cfg.appleVoice || '';
}
function saveSettings() {
  const oldEleven = cfg.eleven;
  for (const k of ['gemini', 'eleven', 'voice', 'spotifyId']) cfg[k] = $(k).value.trim();
  cfg.clockTimers = $('clockTimers').checked; cfg.appleVoice = $('appleVoice').value;
  if (cfg.eleven !== oldEleven) store.set('elevenSpent', '');
  store.set('cfg', cfg); msg('Saved.');
}
const setupCode = () => 'JARVIS1:' + btoa(JSON.stringify({ g: cfg.gemini, e: cfg.eleven, v: cfg.voice, s: cfg.spotifyId, r: store.get('sp', {}).refresh }));
function useCode(t) {
  try {
    if (!t?.startsWith('JARVIS1:')) throw 0;
    const o = JSON.parse(atob(t.slice(8).trim()));
    Object.assign(cfg, { gemini: o.g || '', eleven: o.e || '', voice: o.v || '', spotifyId: o.s || '' });
    store.set('cfg', cfg); if (o.r) store.set('sp', { refresh: o.r, exp: 0 });
    loadSettings(); msg('Setup complete. Close this and tap the orb.'); $('paste').value = '';
  } catch { msg("That isn't a valid setup code."); }
}
$('makeQr').onclick = () => {
  saveSettings(); const q = qrcode(0, 'L'); q.addData(setupCode()); q.make();
  const i = new Image(); i.alt = 'Setup code'; i.src = q.createDataURL(6, 16);
  const c = document.createElement('button'); c.type = 'button'; c.textContent = 'Copy as text'; c.onclick = () => navigator.clipboard.writeText(setupCode()).then(() => msg('Copied.'), () => msg('Copy failed.'));
  $('qr').replaceChildren(i, c);
};
$('scan').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return; msg('Reading code.');
  const img = new Image(), url = URL.createObjectURL(f); img.src = url;
  try {
    await img.decode();
    for (const max of [1000, 1600, 700]) {
      const k = Math.min(1, max / Math.max(img.width, img.height)), c = document.createElement('canvas'); c.width = img.width * k; c.height = img.height * k;
      const x = c.getContext('2d'); x.drawImage(img, 0, 0, c.width, c.height);
      const hit = jsQR(x.getImageData(0, 0, c.width, c.height).data, c.width, c.height); if (hit) return useCode(hit.data);
    }
    msg('No code found. Fill the photo with the code and try again.');
  } catch { msg('That photo could not be read.'); } finally { URL.revokeObjectURL(url); }
};
$('usePaste').onclick = () => useCode($('paste').value.trim());
$('save').onclick = saveSettings;
$('connect').onclick = () => { saveSettings(); connectSpotify(); };
$('openSettings').onclick = () => { hush(); setState('sleep'); loadSettings(); $('setDlg').showModal(); };
$('setDlg').onclose = () => { $('qr').replaceChildren(); msg(''); if (cfg.gemini && !pending) onOpen(); };
$('openList').onclick = () => { renderLists(); $('listDlg').showModal(); };
$('dismiss').onclick = dismiss;
$('typed').onsubmit = e => { e.preventDefault(); const t = $('text').value.trim(); if (!t) return; $('text').value = ''; $('text').blur(); unlock(); hush(); handle(t); };
$('orb').onclick = () => {
  unlock();
  if (state === 'listening') { if (stopRecording) stopRecording(); else rec?.stop(); return; }
  if (pending) return deliver(++run);
  if (state === 'thinking') return;
  if (state === 'speaking') hush();
  clearLinks(); listen();
};
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); if (state === 'listening' || state === 'speaking') { hush(); setState('sleep'); } }
  else if (Date.now() - hiddenAt > 30 * 60e3 && !document.querySelector('dialog[open]')) { hush(); history = []; turns = 0; show(''); clearLinks(); onOpen(); }
});
window.speechSynthesis?.addEventListener?.('voiceschanged', () => { if ($('setDlg').open) loadSettings(); });
renderLists(); loadSettings();
if (/[?&](code|error)=/.test(location.search)) finishSpotify(); else onOpen();
