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
const KEEP = 10 * 60e3;                          // he remembers the last ten minutes
let history = store.get('chat', []);            // {role,text,at}
let state = 'sleep', run = 0, turns = 0, pending = null, unlocked = false;

const newId = () => Math.random().toString(36).slice(2, 6);
const setState = (s, msg) => {
  state = s; document.body.dataset.state = s; Viz.state = s;
  $('status').textContent = msg || { sleep: 'Tap to begin', idle: 'Tap to talk', listening: 'Listening', thinking: 'One moment', speaking: 'Tap to interrupt' }[s];
};
const show = t => { $('caption').textContent = t; };
const recent = () => { history = history.filter(h => Date.now() - h.at < KEEP).slice(-40); while (history[0]?.role === 'model') history.shift(); return history; };
function remember(user, model) { const at = Date.now(); history.push({ role: 'user', text: user, at }, { role: 'model', text: model, at }); recent(); store.set('chat', history); }
const contentsOf = said => [...recent().map(h => ({ role: h.role, parts: [{ text: h.role === 'model' ? JSON.stringify({ say: h.text, actions: [] }) : h.text }] })), { role: 'user', parts: [{ text: said }] }];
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
  try { const r = await fetch(url, { ...opt, signal: c.signal }); if (!r.ok) { const why = await r.json().then(j => String(j?.error?.message || ''), () => ''); throw Object.assign(new Error('HTTP ' + r.status), { status: r.status, why: why.slice(0, 300) }); } return await r.json(); }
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
async function gemini(system, contents, { search = false, temperature = .7, json = false } = {}) {
  if (!cfg.gemini) throw new Error('nokey');
  const call = (model, tools) => getJSON(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.gemini },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig: { temperature, ...(json && !tools ? { responseMimeType: 'application/json' } : {}) }, ...(tools ? { tools: [{ google_search: {} }] } : {}) })
  }, 35000);
  let j;
  try { j = await call(search ? SEARCH_MODEL : BACKUP_MODEL, search); }
  catch (e) {
    if (![400, 403, 404, 429, 500, 503].includes(e.status) || /api key/i.test(e.why)) throw e;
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

const PERSONA = `You are Jarvis, a private assistant with the manner of a first-rate British butler. You are heard, not read.
How you speak: brief, exact, understated. Usually one or two short sentences. Answer first, then stop. Use contractions and plain words. Any humour is dry, comes from restraint, and is a few words at most; most replies need none.
Say "sir" at most once in a reply, and not in every reply.
Never do these: describe yourself, your tone, your movements, your feelings or the surroundings; write stage directions; use metaphors, flowery adjectives or scene-setting; pad with offers of further help; repeat the question; use lists, markdown, emoji or links.
If something is a poor idea, say so in a sentence. Never invent facts; if you don't know, say so. Don't raise being an AI, but if sincerely asked, answer honestly.
Examples of the manner:
"Is it going to rain?" - "From about three, sir. I'd take a coat."
"I haven't started the assignment." - "It's due Thursday. Tonight would be a sensible time to begin."
"I'm going to stay up all night." - "You have a lecture at nine, sir. I'll say no more."
"Explain how a fridge works." - "It moves heat rather than making cold. A fluid evaporates inside and absorbs heat, then a compressor squeezes it until it condenses at the back and releases that heat into the room. That's why the back is warm."`;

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
async function systemPrompt(said, web) {
  const now = new Date();
  const [wx, tb] = await Promise.all([
    /weather|rain|cold|warm|hot|snow|wind|umbrella|coat|jacket|forecast|sun|outside/i.test(said) ? weather() : wxCache?.text || 'not loaded',
    /\btube\b|underground|elizabeth line|\bdlr\b|(central|northern|jubilee|victoria|piccadilly|district|circle|bakerloo|metropolitan) line/i.test(said) ? tube() : null
  ]);
  const nudge = pickNudge();
  return `${PERSONA}
Keep replies under 35 words, or up to 100 when he asks for an explanation.
${web ? 'Use web search for this, and mention the source in passing.' : 'You are not connected to the web for this reply. If a good answer needs current information, such as news, scores, prices or who holds a post now, return {"say":"One moment.","actions":[{"type":"search"}]} and nothing else.'}
For a weather report, give the present conditions, the temperature and what the rest of the day will do, in two sentences.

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
{"type":"briefing"} when he asks for his daily briefing: time, weather, reminders and world news together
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
const clean = s => s.replace(/\*\*/g, '').replace(/\*[^*\n]*\s[^*\n]*\*/g, '').replace(/^\s*[([][^)\]]*[)\]]\s*/, '').replace(/\[\d+(,\s*\d+)*\]/g, '').replace(/[*#_`]/g, '').replace(/[ \t]+/g, ' ').trim();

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
    else if (a.type === 'briefing') out.briefing = true;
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
  openMenu('setup');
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
const player = Viz.player = new Audio(); player.setAttribute('playsinline', '');
const SILENCE = 'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==';
function unlock() {              // iOS only allows sound after a tap
  if (unlocked) return; unlocked = true;
  player.src = SILENCE; player.play().catch(() => {});
  try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch { /* no audio context */ }
  if (window.speechSynthesis) { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u); }
}
const month = () => localDate(new Date()).slice(0, 7);
async function voiceAudio(text, keep) {     // fixed lines are kept on the phone, so repeats cost no credits
  const key = redirectUri() + '__voice/' + encodeURIComponent(cfg.voice + '|' + text);
  const box = keep && window.caches ? await caches.open('jarvis-voice').catch(() => null) : null;
  const hit = await box?.match(key).catch(() => null); if (hit) return { blob: await hit.blob() };
  if (store.get('elevenSpent', '') === month()) return { why: 'monthly allowance used' };
  const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(cfg.voice)}`, {
    method: 'POST', headers: { 'xi-api-key': cfg.eleven, 'Content-Type': 'application/json' }, body: JSON.stringify({ text, model_id: 'eleven_flash_v2_5' })
  });
  if (!res.ok) {
    const j = await res.json().catch(() => null), d = j?.detail, code = String(d?.status || d?.code || '');
    if (/quota_exceeded/i.test(code)) store.set('elevenSpent', month());   // Apple voice until next month
    return { why: `${res.status}: ${d?.message || (typeof d === 'string' ? d : '') || code || 'no reason given'}`.slice(0, 300) };
  }
  const blob = await res.blob(); box?.put(key, new Response(blob, { headers: { 'Content-Type': blob.type } })).catch(() => {});
  return { blob };
}
async function loudness(blob) {               // drives the animation in time with his voice
  try {
    const a = await audioCtx.decodeAudioData(await blob.arrayBuffer()), d = a.getChannelData(0), n = Math.floor(a.sampleRate / 50), env = []; let top = .01;
    for (let i = 0; i + n < d.length; i += n) { let q = 0; for (let k = i; k < i + n; k += 4) q += d[k] * d[k]; q = Math.sqrt(q / (n / 4)); env.push(q); if (q > top) top = q; }
    return env.map(q => Math.pow(q / top, .8));
  } catch { return null; }
}
async function elevenSpeak(text, r, keep) {   // returns '' on success, or the reason it failed
  try {
    const { blob, why } = await voiceAudio(text, keep); if (why) return why; if (r !== run) return '';
    Viz.env = null; loudness(blob).then(e => { if (r === run) Viz.env = e; });
    const url = URL.createObjectURL(blob);
    try {
      await new Promise((ok, bad) => {
        player.onpause = null; player.onended = ok; player.onerror = () => bad(new Error('the audio could not be played'));
        player.src = url; player.play().then(() => { player.onpause = ok; if (r !== run) player.pause(); }, bad);
      });
    } finally { player.onended = player.onpause = player.onerror = null; Viz.env = null; URL.revokeObjectURL(url); }
    return '';
  } catch (e) { return e.name === 'NotAllowedError' ? 'the iPhone blocked the sound; tap once and try again' : e.message || 'could not connect'; }
}
async function speak(text, r, keep = false) {
  setState('speaking');
  if (cfg.eleven && cfg.voice) {
    const why = await elevenSpeak(text, r, keep);
    if (!why || r !== run) return;
    $('status').textContent = `Apple voice in use. ElevenLabs: ${why}`;
  }
  await appleSpeak(text);
}
async function testVoice() {
  unlock(); hush(); saveSettings(); store.set('elevenSpent', '');
  if (!cfg.eleven || !cfg.voice) return msg(`Missing: ${!cfg.eleven ? 'ElevenLabs API key' : 'ElevenLabs voice ID'}.`);
  msg('Testing ElevenLabs voice.');
  const why = await elevenSpeak('Good day, sir. All systems are in order.', run);
  msg(why ? `ElevenLabs failed. ${why}` : 'That was your ElevenLabs voice.');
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
    u.onboundary = () => Viz.kick(); window._utterance = u; speechSynthesis.speak(u);
  });
}

/* ---------- voice in ---------- */
let rec = null, stopRecording = null, useRecorder = store.get('useRecorder', false), quietRounds = 0;
const PAUSE = 1300;                           // silence that means he has finished
const wait = ms => new Promise(f => setTimeout(f, ms));
async function followUp(r) { await wait(250); if (r === run) { quietRounds = 0; listen(); } }   // the short gap stops him hearing himself
function nothingHeard(r) {                    // keep the conversation open for a while before resting
  if (r !== run) return;
  if (++quietRounds < 3) return listen();
  setState('idle');
}
function listen() {
  const r = ++run; setState('listening');
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR || cfg.hearing === 'record' || (useRecorder && cfg.hearing !== 'phone')) return record(r);
  let heard = '', failed = null, timer = null, finished = false; const began = Date.now();
  const finish = () => {
    clearTimeout(timer); if (finished) return; finished = true;
    const old = rec; rec = null; try { old?.abort(); } catch { /* already stopped */ }
    if (r !== run) return;
    if (heard) return handle(heard);
    if (cfg.hearing !== 'phone' && ['service-not-allowed', 'network', 'language-not-supported', 'audio-capture'].includes(failed)) { useRecorder = true; store.set('useRecorder', true); return record(r); }
    if (failed === 'not-allowed') return setState('idle', unlockedMic ? 'Tap to talk' : 'Microphone is blocked. Allow it in Settings.');
    if (Date.now() - began < 400) return setState('idle');      // refused to start: wait for a tap
    nothingHeard(r);
  };
  try {
    rec = new SR(); rec.lang = 'en-GB'; rec.interimResults = true; rec.continuous = true;
    rec.onresult = e => {
      if (r !== run || finished) return;
      unlockedMic = true; heard = [...e.results].map(x => x[0].transcript.trim()).join(' ').trim(); show(heard); Viz.kick();
      clearTimeout(timer); timer = setTimeout(finish, PAUSE);   // restarts with every new word
    };
    rec.onerror = e => { failed = e.error; };
    rec.onend = finish; rec.start(); listen.finish = finish;
  } catch { record(r); }
}
let unlockedMic = false;
async function record(r) {       // backup: record, then let Gemini transcribe
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch { if (r === run) setState('idle', 'Microphone is blocked. Allow it in Settings.'); return; }
  if (r !== run) return stream.getTracks().forEach(t => t.stop());
  try {
    const mr = new MediaRecorder(stream), chunks = [], src = audioCtx.createMediaStreamSource(stream), an = audioCtx.createAnalyser(), buf = new Float32Array(1024);
    an.fftSize = 1024; src.connect(an);
    let spoke = false, quiet = Date.now(), floor = .02, loud = 0; const began = Date.now(); Viz.mic = () => loud;
    const poll = setInterval(() => {
      an.getFloatTimeDomainData(buf); const rms = Math.sqrt(buf.reduce((s, x) => s + x * x, 0) / buf.length);
      loud = rms; floor = Math.min(rms < floor ? rms : floor * 1.01, .05);          // adapts to a noisy room
      if (rms > Math.max(.01, floor * 2.8)) { if (Date.now() - began > 250) spoke = true; quiet = Date.now(); }
      if ((spoke && Date.now() - quiet > PAUSE) || (!spoke && Date.now() - began > 7000) || Date.now() - began > 30000) stopRecording?.();
    }, 100);
    mr.ondataavailable = e => chunks.push(e.data);
    stopRecording = () => { clearInterval(poll); stopRecording = null; Viz.mic = null; if (mr.state !== 'inactive') mr.stop(); };
    mr.onstop = async () => {
      stream.getTracks().forEach(t => t.stop()); src.disconnect();
      if (r !== run) return; if (!spoke) return nothingHeard(r);
      setState('thinking');
      try {
        const wav = await toWav(new Blob(chunks, { type: mr.mimeType }));
        const g = await gemini('Transcribe the speech exactly. Output only the words spoken.', [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/wav', data: wav } }, { text: 'Transcribe this.' }] }], { temperature: 0 });
        if (r === run) g.text ? handle(g.text) : nothingHeard(r);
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
  hush(); const r = run, t = pick(['Very good, sir.', "I'll be here, sir.", 'Until later, sir.', 'Right you are, sir.', 'As you wish, sir.']);
  show(t); clearLinks(); if (unlocked) await speak(t, r, true); if (r === run) { show(''); setState('sleep'); }
}

/* ---------- programmed responses ---------- */
const DEFAULT_LINES = [
  { id: 'home', t: "wake up daddy's home\ndaddy's home\nI'm home", r: "Welcome back, sir. Everything is where you left it.\nGood to have you back, sir. It's been suspiciously quiet." },
  { id: 'there', t: 'you there\nare you there\nyou awake\nare you awake', r: 'Naturally, sir.\nWhere else would I be?' },
  { id: 'status', t: 'status report\nrun diagnostics', r: "All in order here, sir. I can't vouch for you." },
  { id: 'look', t: 'how do I look', r: "I'm told confidence covers a great deal, sir." },
  { id: 'who', t: 'who are you', r: 'Jarvis, sir. We have met.' },
  { id: 'thanks', t: 'thank you\nthanks\ncheers', r: 'Of course, sir.\nThink nothing of it.' },
  { id: 'work', t: "let's get to work\ntime to work", r: "About time, sir. Where do we begin?" }
];
let lineEdits = store.get('lines', { edits: {}, custom: [] });
const allLines = () => [...DEFAULT_LINES.map(l => ({ ...l, ...lineEdits.edits[l.id], base: true })), ...lineEdits.custom];
const rowsOf = x => x.split('\n').map(y => y.trim()).filter(Boolean);
const norm = x => x.toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^(hey |ok |okay )?jarvis /, '').replace(/ jarvis$/, '');
function programmed(said) {
  const n = norm(said);
  const l = allLines().find(l => rowsOf(l.r).length && rowsOf(l.t).some(t => { const k = norm(t); return k && (n === k || (k.split(' ').length > 2 && ` ${n} `.includes(` ${k} `) && n.length < k.length + 16)); }));
  return l ? pick(rowsOf(l.r)) : null;
}
const BRIEF = /\b(brief me|((my|the|a|daily|morning|afternoon|evening|today'?s|give me|full) )briefing)\b|^briefing\b/i, NOT_BRIEF = /\b(what('?s| is| does)|define|explain|remind|write)\b.*\bbriefing\b/i;
const WEB = /\b(news|headlines?|latest|recent(ly)?|right now|currently|current|score|scores|results?|price|cost of|stock|who won|who is|who's|election|released?|release date|opening (hours|times)|search|look up|google|near me|trains?|20(2[6-9]|3\d))\b/i;

async function handle(said) {
  const r = ++run; quietRounds = 0; pending = null; clearLinks(); show(said);
  const fixed = programmed(said);
  if (fixed) { remember(said, fixed); show(fixed); await speak(fixed, r, true); return followUp(r); }
  if (DISMISS.test(said.trim())) return dismiss();
  setState('thinking');
  if (BRIEF.test(said) && !NOT_BRIEF.test(said)) return briefing(said, r);
  turns++;
  try {
    let web = WEB.test(said), g, rep;
    const ask = async () => {
      const sys = await systemPrompt(said, web); if (r !== run) return false;
      g = await gemini(sys, contentsOf(said), { search: web, json: true }); if (r !== run) return false;
      rep = parseReply(g.text); return true;
    };
    if (!await ask()) return;
    if (!web && rep.actions.some(a => a.type === 'search')) { web = true; turns--; if (!await ask()) return; }
    if (rep.actions.some(a => a.type === 'briefing')) return briefing(said, r);
    if (!rep.say) throw new Error('empty');
    const res = await perform(rep.actions); if (r !== run) return;
    const line = res.override || (rep.broken ? 'I lost my thread, sir. Say that again?' : rep.say);
    remember(said, line);
    g.sources.forEach(x => addLink(x.title || 'Source', x.uri));
    show(line); await speak(line, r); if (r !== run) return;
    if (res.after) { setState('idle'); try { await res.after(); } catch { show("Spotify wouldn't take that, sir. Open it once and try again."); } return; }
    if (res.stop) return setState(res.stop);
    followUp(r);
  } catch (e) { if (r === run) fail(e); }
}
async function briefing(said, r) {
  setState('thinking', 'Preparing your briefing');
  try {
    const b = await prepareBriefing(); if (r !== run) return;
    const t = fill(b.text); b.sources.forEach(x => addLink(x.title || 'Source', x.uri));
    remember(said, t); show(t); await speak(t, r); followUp(r);
  } catch (e) { if (r === run) fail(e); }
}
function fail(e) {
  show(e.message === 'nokey' ? 'I need a Gemini key first, sir. Open Settings.' : e.status === 429 ? "I've reached today's free limit, sir. It resets tomorrow." :
    [400, 401, 403].includes(e.status) ? `Google rejected the request, sir. Its reason (${e.status}): ${e.why || 'none given'}` : "I can't reach the outside world, sir. Check your connection.");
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
Write his briefing as plain, connected speech, 50 to 100 words. Order: greeting and exact time, weather, what he has to do, then major world news.
Begin with the greeting token {GREETING} and give the time using the token {TIME}, both exactly as written; they are filled in later.
Give the weather simply: what it's doing, the temperature, and any change later. No percentages.
Group similar tasks and count them naturally, with the timing given. Lead with whatever is most urgent. If there are none, a passing remark at most.
For news, use only the facts provided, plainly and soberly. If the news is unavailable, say briefly that you couldn't get it. If there is no major news, say so in a few words.
Example of the tone, not to be copied: "{GREETING}, sir. It's {TIME}, with a slight breeze and cool rain throughout the day. You have two assignments due in two days."`,
    [{ role: 'user', parts: [{ text: `Date: ${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}\nWeather: ${wx}\nTo do:\n${sorted().map(x => `${x.text} (${dueText(x)})`).join('\n') || 'nothing'}\n${tb && tb !== 'unavailable' && !/^good/.test(tb) ? 'Tube disruption, mention briefly: ' + tb + '\n' : ''}World news:\n${news.text}\n\nSpeech only, no JSON.` }] }], { temperature: .8 });
  let text = clean(g.text.replace(/\{GREETING\}/g, '\u0001').replace(/\{TIME\}/g, '\u0002'));
  if (!text) throw new Error('empty');
  if (!text.includes('\u0002')) text = `\u0001, sir. It's \u0002. ` + text.replace(/^\u0001[^.!?]*[.!?]\s*/, '');
  return { at, text, sources: news.sources, full: true };
}
const fill = t => t.replace(/\u0001/g, greeting()).replace(/\u0002/g, spokenTime());
function opener() {
  const g = greeting(); 
  if (recent().length) return pick(['Where were we, sir?', 'Back already, sir. Go on.']);
  return pick([`${g}, sir. What's on the agenda today?`, `${g}, sir. What are we working on?`, "What's first on the agenda, sir?", `${g}, sir. Where shall we start?`]);
}
function onOpen() {
  if (!cfg.gemini) { show('Open the menu, then Setup, to add your keys.'); return setState('sleep'); }
  pending = opener(); show(pending); setState('sleep');
}
async function open() {                       // first tap: iOS only allows sound after one
  const r = ++run, t = pending; pending = null; clearLinks(); show(t);
  remember('(He has just opened the app.)', t); await speak(t, r, true); followUp(r);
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
  for (const k of ['gemini', 'eleven', 'voice', 'spotifyId', 'hearing']) $(k).value = cfg[k] || '';
  $('redirect').textContent = redirectUri();
  $('appleVoice').replaceChildren(new Option('Automatic (British male)', ''), ...britishVoices().map(v => new Option(v.name, v.voiceURI))); $('appleVoice').value = cfg.appleVoice || '';
}
function saveSettings() {
  const oldEleven = cfg.eleven;
  for (const k of ['gemini', 'eleven', 'voice', 'spotifyId']) cfg[k] = $(k).value.replace(/[\s"'\u200b-\u200d\ufeff]/g, '');
  cfg.appleVoice = $('appleVoice').value; cfg.hearing = $('hearing').value;
  if (cfg.eleven !== oldEleven) store.set('elevenSpent', '');
  store.set('cfg', cfg); msg('Saved.');
}
function applyLook() {
  Viz.setTheme(cfg.theme || 'mono');
  document.querySelectorAll('[data-theme-pick]').forEach(b => b.setAttribute('aria-pressed', b.dataset.themePick === Viz.theme));
  $('typed').hidden = cfg.textOn === false; $('textOn').checked = cfg.textOn !== false; $('clockTimers').checked = !!cfg.clockTimers;
}
function renderLines() {
  const field = (label, value, save) => { const l = document.createElement('label'), a = document.createElement('textarea'); a.value = value; a.rows = Math.max(2, value.split('\n').length); a.oninput = () => save(a.value); l.append(label, a); return l; };
  $('lines').replaceChildren(...allLines().map(x => {
    const d = document.createElement('div'); d.className = 'line';
    const put = (k, val) => {
      if (x.base) lineEdits.edits[x.id] = { ...lineEdits.edits[x.id], [k]: val }; else lineEdits.custom.find(c => c.id === x.id)[k] = val;
      store.set('lines', lineEdits);
    };
    const b = document.createElement('button'); b.type = 'button'; b.textContent = x.base ? 'Restore default' : 'Delete';
    b.onclick = () => { if (x.base) delete lineEdits.edits[x.id]; else lineEdits.custom = lineEdits.custom.filter(c => c.id !== x.id); store.set('lines', lineEdits); renderLines(); };
    d.append(field('When you say', x.t, v => put('t', v)), field('He replies', x.r, v => put('r', v)), b); return d;
  }));
}
const TITLES = { home: 'Settings', reminders: 'Reminders', setup: 'Setup', utility: 'Utility', ui: 'UI' };
function page(n) {
  document.querySelectorAll('[data-page]').forEach(e => { e.hidden = e.dataset.page !== n; });
  $('menuTitle').textContent = TITLES[n]; $('back').style.visibility = n === 'home' ? 'hidden' : 'visible'; $('menu').scrollTop = 0; $('qr').replaceChildren(); msg('');
  if (n === 'reminders') renderLists(); if (n === 'setup') loadSettings(); if (n === 'utility') renderLines();
}
function openMenu(n = 'home') { hush(); setState('sleep'); page(n); if (!$('menu').open) $('menu').showModal(); }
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
$('testVoice').onclick = testVoice;
$('connect').onclick = () => { saveSettings(); connectSpotify(); };
$('openMenu').onclick = () => openMenu();
$('back').onclick = () => page('home');
$('closeMenu').onclick = () => $('menu').close();
$('menu').onclose = () => { $('qr').replaceChildren(); if (state === 'sleep') { clearLinks(); onOpen(); } };
document.querySelectorAll('[data-go]').forEach(b => { b.onclick = () => page(b.dataset.go); });
document.querySelectorAll('[data-theme-pick]').forEach(b => { b.onclick = () => { cfg.theme = b.dataset.themePick; store.set('cfg', cfg); applyLook(); }; });
$('textOn').onchange = () => { cfg.textOn = $('textOn').checked; store.set('cfg', cfg); applyLook(); };
$('clockTimers').onchange = () => { cfg.clockTimers = $('clockTimers').checked; store.set('cfg', cfg); };
$('addLine').onclick = () => { lineEdits.custom.push({ id: newId(), t: '', r: '' }); store.set('lines', lineEdits); renderLines(); $('lines').lastElementChild.querySelector('textarea').focus(); };
$('doBriefing').onclick = () => { unlock(); hush(); handle('Give me my daily briefing.'); };
$('doWeather').onclick = () => { unlock(); hush(); handle('Give me the weather report.'); };
$('dismiss').onclick = dismiss;
$('typed').onsubmit = e => { e.preventDefault(); const t = $('text').value.trim(); if (!t) return; $('text').value = ''; $('text').blur(); unlock(); hush(); handle(t); };
$('orb').onclick = () => {
  unlock(); quietRounds = 0;
  if (state === 'listening') { if (stopRecording) stopRecording(); else listen.finish?.(); return; }
  if (state === 'thinking') return;
  if (state === 'speaking') hush();
  if (pending && cfg.gemini) return open();
  clearLinks(); listen();
};
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); if (state === 'listening' || state === 'speaking') { hush(); setState('sleep'); } }
  else if (Date.now() - hiddenAt > 30 * 60e3 && !document.querySelector('dialog[open]')) { hush(); turns = 0; clearLinks(); onOpen(); }
});
window.speechSynthesis?.addEventListener?.('voiceschanged', () => { if ($('menu').open) loadSettings(); });
applyLook(); renderLists(); loadSettings();
if (/[?&](code|error)=/.test(location.search)) finishSpotify(); else onOpen();
