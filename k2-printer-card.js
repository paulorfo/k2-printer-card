/* K2 Printer Card for Home Assistant: custom:k2-printer-card
   A Creality K2 (Pro / Plus / Max) dashboard card with three optional modules: printer, CFS and Spoolman.
   It talks straight to the printer's Moonraker (the same channel Fluidd / Mainsail use), only while it is on screen,
   and reads temperature history from Home Assistant. https://github.com/paulorfo/k2-printer-card  MIT licence. */
const K2_VERSION = '1.3.0';
const TAG = 'k2-printer-card';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = (n, st = '') => `<ha-icon icon="mdi:${n}"${st ? ` style="${st}"` : ''}></ha-icon>`;
const dur = (s) => {
  if (s == null || !isFinite(s) || s < 0) return '--';
  const m = Math.round(s / 60), h = Math.floor(m / 60);
  return h ? `${h}h${String(m % 60).padStart(2, '0')}m` : `${m}m`;
};
const day = (t) => new Date(t * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
// 850 g, 1 kg, 1.25 kg
const kg = (g) => { g = Math.round(g || 0); return g >= 1000 ? `${+(g / 1000).toFixed(2)} kg` : `${g} g`; };
const clock = (ms) => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const nice = (f) => String(f || '').split('/').pop().replace(/\.gcode$/i, '')
  .replace(/[_ ]?(?:ASA|ABS|PLA|PETG|TPU|PC|PA)?_?(?:\d+h)?(?:\d+m)?(?:\d+s)?$/i, '').replace(/_/g, ' ').replace(/ - /g, ' - ').trim() || f;
const listOf = (v) => {
  if (Array.isArray(v)) return v;
  if (!v) return [];
  try { const j = JSON.parse(v); if (Array.isArray(j)) return j; } catch (e) { /* plain text */ }
  return String(v).split(/[;,]/).map((x) => x.replace(/["[\]]/g, '').trim());
};

/* ---------- one shared Moonraker connection per printer ---------- */
const OBJECTS = {
  webhooks: null,
  print_stats: null,
  virtual_sdcard: ['progress', 'file_position', 'is_active', 'layer', 'layer_count'],
  motion_report: ['live_position', 'live_velocity', 'live_extruder_velocity'],
  toolhead: ['homed_axes', 'axis_minimum', 'axis_maximum', 'max_velocity', 'max_accel', 'max_accel_to_decel', 'square_corner_velocity'],
  gcode_move: ['speed_factor', 'extrude_factor', 'homing_origin'],
  extruder: ['can_extrude', 'pressure_advance', 'temperature', 'target'],
  bed_mesh: null,
  heater_bed: ['temperature', 'target'],
  exclude_object: null,
  idle_timeout: ['state'],
  box: ['map', 'enable', 'state', 'same_material', 'T1', 'T2', 'T3', 'T4'],
};
// "192.168.1.50", "192.168.1.50:7125", "http://k2.local:7125", "wss://proxy.example/printer" all work; no port = 7125
const parseHost = (h) => { const s = String(h || '').trim().replace(/\/+$/, ''); if (!s) return null; const m = /^(?:(https?|wss?):\/\/)?(.+)$/i.exec(s), sc = (m[1] || '').toLowerCase(), rest = m[2];
  const sec = sc === 'https' || sc === 'wss', path = rest.includes('/') ? rest.slice(rest.indexOf('/')) : '', hp = path ? rest.slice(0, rest.indexOf('/')) : rest;
  const port = /:\d+$/.test(hp) || /^\[.*\]:\d+$/.test(hp) || sc ? '' : ':7125'; const base = hp + port + path;
  return { key: (sec ? 's:' : '') + base, ws: `${sec ? 'wss' : 'ws'}://${base}/websocket`, http: `${sec ? 'https' : 'http'}://${base}`, sec }; };
class Moonraker {
  static get(host) {
    const p = parseHost(host); if (!p) return null;
    Moonraker.all = Moonraker.all || {};
    return (Moonraker.all[p.key] = Moonraker.all[p.key] || new Moonraker(p));
  }
  constructor(p) {
    this.p = p; this.host = p.key; this.users = new Set(); this.s = {}; this.pending = new Map(); this.id = 0; this.state = 'connecting'; this.fails = 0; this.unlockUntil = 0;
    document.addEventListener('visibilitychange', () => this.check());
  }
  // live adjustments during a print are unlocked for a while, for every card on this printer (no Home Assistant helper needed)
  unlock(sec) { this.unlockUntil = sec ? Date.now() + sec * 1000 : 0; this.emit('state'); }
  get left() { return Math.max(0, Math.round((this.unlockUntil - Date.now()) / 1000)); }
  url(root, path) { return `${this.p.http}/server/files/${root}/${String(path).split('/').map(encodeURIComponent).join('/')}`; }
  // Klipper commands and macros the printer knows (upper case), read once per connection
  // Spoolman spools through Moonraker's proxy, shared by every panel, at most every 30 s
  spoolList(force) { const now = Date.now(); if (force || !this.spP || now - this.spAt > 30000) { this.spAt = now; const p = this.spP = getSpools(this).then((r) => { this.spools = r; this.emit('spools'); return r; }).catch((e) => { if (this.spP === p) this.spP = null; throw e; }); } return this.spP; }
  help() { if (!this.hp) { const c = this.hp = this.rpc('printer.gcode.help', {}).then((h) => Object.keys(h || {})).catch(() => { if (this.hp === c) this.hp = null; return []; }); } return this.hp; }
  add(u) { this.users.add(u); this.check(); }
  remove(u) { this.users.delete(u); this.check(); }
  check() {
    const want = this.users.size > 0 && !document.hidden;
    clearTimeout(this.closeT);
    if (want) { if (!this.ws) this.open(); } else this.closeT = setTimeout(() => this.close(), 4000);
  }
  close() { clearTimeout(this.retry); this.retry = 0; const w = this.ws; this.ws = null; if (w) { w.onclose = null; w.close(); } this.drop(); }
  drop() { this.pending.forEach((p) => p.no(new Error('Connection lost'))); this.pending.clear(); }
  set(state) { if (this.state !== state) { this.state = state; this.emit('state'); } }
  emit(what, data) { this.users.forEach((u) => u.moon(what, data)); }
  open() {
    clearTimeout(this.retry); this.retry = 0;
    let w;
    // an https page may not open ws:// (mixed content): say so instead of retrying forever
    if (location.protocol === 'https:' && !this.p.sec) { this.set('blocked'); return; }
    try { w = new WebSocket(this.p.ws); } catch (e) { this.set('blocked'); return; }
    this.ws = w;
    w.onopen = () => { this.fails = 0; this.boot(); };
    w.onmessage = (e) => this.msg(JSON.parse(e.data));
    w.onclose = () => {
      this.ws = null; this.drop(); this.fails++; this.set('offline');
      if (this.users.size && !document.hidden) this.retry = setTimeout(() => this.open(), Math.min(15000, 2000 * this.fails));
    };
  }
  async boot() {
    try {
      const i = await this.rpc('server.info');
      if (i.klippy_state !== 'ready') { this.set(i.klippy_state === 'startup' ? 'starting' : 'halted'); this.emit('lists'); setTimeout(() => this.ws && this.state !== 'ready' && this.boot(), 4000); return; }
      const known = (await this.rpc('printer.objects.list')).objects;
      const want = Object.fromEntries(Object.entries(OBJECTS).filter(([k]) => known.includes(k) || k === 'webhooks'));
      const r = await this.rpc('printer.objects.subscribe', { objects: want });
      this.s = r.status; this.set('ready'); this.emit('status'); this.emit('lists');
    } catch (e) {
      // socket closed: onclose retries. Socket open but Klipper did not answer (seen 2026-12-11 right after a print ended,
      // with the "print finished" window on the printer screen): try again, or the cards stay empty until a reload
      clearTimeout(this.bootT); if (this.ws && this.ws.readyState === 1) this.bootT = setTimeout(() => this.ws && this.boot(), 3000);
    }
  }
  // printer.cfg as Klipper read it (limits, macros); one request shared by all cards, asked again after a restart
  settings() { if (!this.conf) { const c = this.conf = this.rpc('printer.objects.query', { objects: { configfile: ['settings'] } }).then((q) => q.status.configfile.settings).catch(() => { if (this.conf === c) this.conf = null; return null; }); } return this.conf; }
  msg(m) {
    if (m.id != null) {
      const p = this.pending.get(m.id); if (!p) return;
      this.pending.delete(m.id); clearTimeout(p.t);
      if (m.error) p.no(new Error(String(m.error.message || 'Printer error'))); else p.ok(m.result);
      return;
    }
    const a = (m.params || [])[0];
    if (m.method === 'notify_status_update') { for (const k in a) this.s[k] = { ...(this.s[k] || {}), ...a[k] }; this.emit('status'); }
    else if (/filelist|history|job_queue|active_spool/.test(m.method)) this.emit('lists');
    else if (m.method === 'notify_gcode_response') { this.emit('gcode', a); if (/^!!/.test(a)) this.emit('error', a.replace(/^!!\s*/, '')); }
    else if (m.method === 'notify_klippy_ready') { this.conf = null; this.hp = null; this.boot(); }
    else if (m.method === 'notify_klippy_shutdown') this.set('halted');
    else if (m.method === 'notify_klippy_disconnected') { this.set('starting'); setTimeout(() => this.ws && this.boot(), 3000); }
  }
  // timeout 0 = wait as long as it takes (G28 answers only when it is done)
  rpc(method, params, timeout = 15000) {
    return new Promise((ok, no) => {
      if (!this.ws || this.ws.readyState !== 1) return no(new Error('Printer not connected'));
      const id = ++this.id;
      const t = timeout ? setTimeout(() => { this.pending.delete(id); no(new Error('The printer did not answer')); }, timeout) : 0;
      this.pending.set(id, { ok, no, t });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', method, params: params || {}, id }));
    });
  }
  gcode(script) { this.emit('cmd', script); return this.rpc('printer.gcode.script', { script }, 0); }
  get job() { return (this.s.print_stats || {}).state || 'standby'; }
  get busy() { return this.job === 'printing' || this.job === 'paused'; }
}

const CSS = `
:host{display:block}.hc{display:block;padding:0}*{box-sizing:border-box}
ha-card,.hc{color:var(--primary-text-color);font-size:14px;--a:var(--primary-color,#5B9BD8);--in:var(--soft-inset,rgba(255,255,255,.055));--mut:var(--secondary-text-color,#A0A5AB);--ln:var(--divider-color)}
ha-icon{--mdc-icon-size:18px;display:inline-flex;flex:none}button{font:500 13px/1 inherit;font-family:inherit;color:inherit;cursor:pointer;border:0;background:none;padding:0;-webkit-tap-highlight-color:transparent}
.sub{color:var(--mut);font-size:12px}.row{display:flex;align-items:center;gap:8px}.n{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pill{background:var(--in);border-radius:12px;height:42px;flex:1;display:flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap;min-width:0;padding:0 8px}
.pill:hover{filter:brightness(1.25)}.pill.arm{outline:2px solid var(--warning-color);color:var(--warning-color)}.pill.hot{background:var(--soft-hot,#B94F48);color:#fff}.pill.go{background:var(--soft-cool,#356FA6);color:#fff}
.msg{border-radius:10px;padding:9px 11px;margin-top:10px;font-size:13px;display:flex;gap:8px;align-items:center;background:var(--in)}.msg.bad{color:var(--error-color)}.msg.warn{color:var(--warning-color)}
button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--a);outline-offset:1px}
.off{opacity:.4;pointer-events:none}
.ctl{display:flex;align-items:center;gap:8px;margin-top:12px;padding-top:12px;border-top:1px solid var(--ln)}.ctl .sub{width:68px;flex:none}.ctl .sub b{display:block;color:var(--primary-text-color);font-size:13px;font-weight:500;margin-top:3px;white-space:nowrap}
.sq{flex:0 0 42px;height:40px;padding:0}.grp{flex:1;display:flex;background:var(--in);border-radius:12px;overflow:hidden;height:40px}.grp button{flex:1;color:var(--mut);font-size:12px}.grp .on{background:rgba(91,155,216,.25);color:#8CC4EE}
.num{display:flex;align-items:center;justify-content:center;width:92px;height:40px;border-radius:12px;background:rgba(0,0,0,.22);border:1px solid var(--ln);color:var(--mut)}.num input{width:42px;border:0;background:none;color:var(--primary-text-color);font:500 16px inherit;font-family:inherit;text-align:right;outline:0;margin-right:3px;padding:0}.num:focus-within{border-color:var(--a)}
dialog.ask{--a:var(--primary-color,#5B9BD8);--in:var(--soft-inset,rgba(255,255,255,.07));--mut:var(--secondary-text-color,#A0A5AB);--ln:var(--divider-color);font-size:14px;border:2px solid var(--warning-color);border-radius:16px;padding:14px;width:min(330px,calc(100vw - 32px));box-sizing:border-box;background:#1F2226;color:#E2E4E7;animation:k2ask 1.6s ease-in-out infinite}@keyframes k2ask{0%,100%{box-shadow:0 0 0 0 rgba(240,179,80,.15)}50%{box-shadow:0 0 22px 4px rgba(240,179,80,.55)}}dialog.ask::backdrop{background:rgba(0,0,0,.65)}dialog.ask h3{margin:0 0 6px;font-size:17px;font-weight:600;color:var(--warning-color);line-height:1.3}dialog.ask p{margin:0 0 12px;font-size:13px;line-height:1.4;color:#C4C9CF}dialog.ask .row{gap:6px}dialog.ask .pill{height:38px;font-size:13px}dialog.ask.bad{border-color:var(--error-color,#E0453A);animation-name:k2askr}@keyframes k2askr{0%,100%{box-shadow:0 0 0 0 rgba(224,69,58,.15)}50%{box-shadow:0 0 22px 4px rgba(224,69,58,.6)}}dialog.ask.bad h3{color:var(--error-color,#E0453A)}dialog.ask.bad .pill.go{background:#B3372F}dialog.ask code{font-size:12px;background:rgba(255,255,255,.08);border-radius:5px;padding:1px 5px;word-break:break-all}`;

const getSpools = async (m) => { const r = await m.rpc('server.spoolman.proxy', { request_method: 'GET', path: '/v1/spool', use_v2_response: true }); if (r.error) throw new Error(r.error.message || 'Spoolman did not answer'); return r.response.filter((s) => !s.archived); };
// Spoolman location: "Slot 1".."Slot 4" = first CFS, "Slot 5".."Slot 8" = second CFS, and so on; "Ext" = the external spool holder
const EXT = 50, OUT = 99;
const slotNo = (s) => { const m = /^slot\s*(\d{1,2})\b/i.exec(s.location || ''); return m && +m[1] >= 1 && +m[1] <= 16 ? +m[1] : /^ext/i.test(s.location || '') ? EXT : OUT; };
const NOZZLE = { PLA: 220, PETG: 245, ABS: 260, ASA: 260, TPU: 230, PA: 270, PC: 270 }; // only used when the spool has no temperature in Spoolman
const spoolName = (s) => { const f = (s && s.filament) || {}; return `${f.material || ''} ${String(f.name || '').replace(/^Poly(Lite|Terra|Max)\S*\s*/i, '')}`.trim(); };
const spoolIn = (spools, n) => (spools || []).filter((x) => slotNo(x) === n).sort((x, y) => y.id - x.id)[0];

// Klipper object "box": one entry per CFS unit, T1..T4, four slots A-D each
const UNITS = ['T1', 'T2', 'T3', 'T4'];
const units = (b) => (!b ? [] : UNITS.filter((k, i) => b[k] && Array.isArray(b[k].material_type) && (!i || (String(b[k].sn ?? '-1') !== '-1' && String(b[k].state) !== 'None'))));
// the CFS counts as off when it is turned off on the screen or unplugged (state disconnect): the external spool feeds the nozzle
const cfsGone = (b) => !b || b.state === 'disconnect' || !units(b).length;
const cfsOff = (b) => cfsGone(b) || (b.enable != null && !+b.enable);
// CFS slot (1-16) whose filament is at the toolhead now, 0 = none
const activeSlot = (b) => { if (cfsGone(b)) return 0; for (const k of units(b)) { const f = String((b[k] || {}).filament); if (/^[A-D]$/.test(f)) return UNITS.indexOf(k) * 4 + 'ABCD'.indexOf(f) + 1; } return 0; };
// one slot: colour, material, label (Spoolman spool name when there is one)
const slotInfo = (b, n, spools) => { const k = UNITS[Math.floor((n - 1) / 4)], i = (n - 1) % 4, T = (b && b[k]) || {}, empty = String((T.material_type || [])[i] ?? '-1') === '-1';
  const cv = String((T.color_value || [])[i] ?? '-1'), color = !empty && /[0-9a-f]{6}$/i.test(cv) ? '#' + cv.slice(-6) : null;
  const grp = ((b && b.same_material) || []).find((x) => (x[2] || []).includes(k + 'ABCD'[i])), sp = spoolIn(spools, n), mat = empty ? '' : (grp && grp[3]) || ((sp && sp.filament) || {}).material || '';
  const rl = +((T.remain_len || [])[i]); return { n, k, i, empty, color, mat, type: String(mat).split(/[\s-]/)[0].toUpperCase(), label: empty ? 'Empty' : (sp ? spoolName(sp) : '') || mat || 'Unknown', spool: sp, remain: rl > 0 ? rl : null }; };
const allSlots = (b, spools) => (cfsGone(b) ? null : units(b).flatMap((k) => [1, 2, 3, 4].map((j) => slotInfo(b, UNITS.indexOf(k) * 4 + j, spools))));
// spool at the toolhead now: the active CFS slot, or the Ext spool when the CFS is off or there is none
const nozzleSpool = (m, spools) => { const b = m.s.box, n = !b || cfsOff(b) ? EXT : activeSlot(b); if (!n) return null;
  const s = spoolIn(spools, n); if (!s) return null; const f = s.filament || {}, ty = String(f.material || '').toUpperCase();
  return { name: spoolName(s), where: n === EXT ? 'Ext' : `Slot ${n}`, temp: +f.settings_extruder_temp || NOZZLE[ty.split(/[^A-Z]/)[0]] || 0 }; };

/* ---------- spool reel: the wound filament shrinks as it is used up ---------- */
// colour null = empty bay; frac = filament left 0-1 (unknown is drawn at 0.6)
const reelSvg = (colour, frac, size, sparkle) => {
  const u = 96 / size, c = (r, fill, x = 48, y = 48) => `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r.toFixed(1)}" fill="${fill}"/>`, svg = (x) => `<svg width="${size}" height="${size}" viewBox="0 0 96 96" aria-hidden="true" style="display:block;flex:none">${x}</svg>`;
  if (!colour) return svg(`<circle cx="48" cy="48" r="${(48 - u).toFixed(1)}" fill="none" stroke="#6B7280" stroke-width="${(2 * u).toFixed(1)}" stroke-dasharray="${(5 * u).toFixed(1)} ${(4 * u).toFixed(1)}"/>`);
  const ring = 48 * (0.45 + 0.5 * (frac == null || !isFinite(frac) ? 0.6 : Math.max(0, Math.min(1, frac))));
  let dots = '';
  if (sparkle) for (let i = 0; i < 14; i++) { const a = i * 2.4, r = (0.36 + 0.6 * ((i * 7) % 14) / 14) * (ring - 3 * u); dots += c(Math.max(1.6, u * 0.8), '#FFF', 48 + r * Math.cos(a), 48 + r * Math.sin(a)); }
  return svg(`${c(48, '#6B7280')}${c(48 - 2 * u, '#1F2226')}${c(ring, '#6B7280')}${c(ring - u, esc(colour))}${dots}${c(15.8, '#D4D4D8')}${c(5.3, '#1F2226')}<path d="M48 28.8V14.4M67.2 48H81.6M48 67.2V81.6M28.8 48H14.4" stroke="#6B7280" stroke-width="${(Math.max(2, Math.floor(size / 22)) * u).toFixed(1)}"/>`);
};
const reelOf = (s, size, colour) => { const f = (s && s.filament) || {}, full = (s && s.initial_weight) || f.weight || 1000, hex = colour || (s && '#' + String(f.multi_color_hexes || f.color_hex || '888888').split(',')[0].replace(/[^0-9a-f]/gi, '').slice(0, 6));
  return reelSvg(hex, s && s.remaining_weight != null ? Math.max(0, s.remaining_weight) / full : null, size, /galaxy/i.test(f.name || '')); };
const gramsLeft = (s) => (s && s.remaining_weight != null ? `${Math.max(0, Math.round(s.remaining_weight))} g` : '');

// temperature lines the printer repeats all the time
const NOISE = /^(?:\/\/\s*)?(?:ok\s+)?(?:cur_temp\s*=|[BTC]\d*:\s*-?\d)/;

class K2Base extends HTMLElement {
  constructor() { super(); this.attachShadow({ mode: 'open' }); this.html = {}; this.note = null; }
  // config comes from the main card: host, lock, unlock_minutes, spoolman, and the panel's own options
  setConfig(c) { this.cfg = { ...c }; if (this.m) this.m.remove(this); this.m = Moonraker.get(c.host); if (this.m && c.spoolman) this.m.spoolman = true; if (this.isConnected) this.start(); }
  set hass(h) { const first = !this._h; this._h = h; if (first) this.later(0); }
  get hass() { return this._h; }
  connectedCallback() { this.start(); }
  disconnectedCallback() { if (this.m) this.m.remove(this); clearTimeout(this.rt); this.rt = 0; clearTimeout(this.armT); this.armed = null; if (this.askDone) this.askDone(null); }
  start() {
    if (!this.m && !this.noMoon) return;
    if (!this.built) {
      this.built = true;
      this.shadowRoot.innerHTML = `<style>${CSS}${this.css()}</style><div class="hc">${this.frame()}</div>`;
      this.shadowRoot.addEventListener('click', (e) => { const b = e.target.closest('[data-a]'); if (!b) return; if (b.dataset.a === 'ask') { if (this.askDone && Date.now() - this.askAt > 450) this.askDone(b.dataset.v); } else this.act(b.dataset.a, b.dataset.v, b, e); });
      this.ready && this.ready();
    }
    if (!this.noMoon && this.m) this.m.add(this);
    this.draw();
  }
  $(id) { return this.shadowRoot.getElementById(id); }
  put(id, h) { if (this.html[id] !== h) { this.html[id] = h; this.$(id).innerHTML = h; } }
  later(ms) { if (!this.rt) this.rt = setTimeout(() => { this.rt = 0; if (this.built) this.draw(); }, ms); }
  moon(what, data) { if (what === 'gcode' || what === 'cmd') { if (this.line) this.line(data, what); } else if (what === 'error') this.say(data); else if (what === 'lists') { this.lists && this.lists(); } else this.later(what === 'state' ? 0 : this.pace); }
  say(t, kind = 'bad') { clearTimeout(this.noteT); this.note = t ? [t, kind] : null; if (t) this.noteT = setTimeout(() => { this.note = null; this.later(0); }, 9000); this.later(0); }
  async run(p) { try { return await p; } catch (e) { this.say(e.message); return undefined; } }
  // pop-up; resolves with the key of the button pressed (null = closed). bad = red look for actions that cannot be undone
  ask(title, text, btns, bad) { let d = this.$('ask'); if (!d) { d = document.createElement('dialog'); d.id = 'ask'; d.className = 'ask'; this.shadowRoot.append(d); } if (this.askDone) this.askDone(null);
    d.classList.toggle('bad', !!bad); d.innerHTML = `<h3>${esc(title)}</h3><p>${text}</p><div class="row">${btns.map(([k, l, c]) => `<button class="pill ${c || ''}" data-a="ask" data-v="${k}">${esc(l)}</button>`).join('')}</div>`;
    return new Promise((r) => { this.askDone = (v) => { this.askDone = null; if (d.open) d.close(); r(v); }; d.onclose = () => { if (!d.open && this.askDone) this.askDone(null); }; /* a late close event of the last pop-up must not close this one */ this.askAt = Date.now(); /* taps in the first 450 ms are ignored: a double tap on Pause must not also press the pop-up button under the finger */ d.showModal(); }); }
  async sure(title, text, ok, bad, no = 'Cancel') { return (await this.ask(title, text, [['no', no], ['ok', ok, 'go']], bad)) === 'ok'; }
  // first tap arms, second tap (within 4 s) runs
  arm(key) { if (this.armed === key) { clearTimeout(this.armT); this.armed = null; this.later(0); return true; } this.armed = key; clearTimeout(this.armT); this.armT = setTimeout(() => { this.armed = null; this.later(0); }, 4000); this.later(0); return false; }
  // live adjustments stay locked during a print until the padlock is opened (lock: false = never locked)
  get tm() { return this.cfg.lock !== false; }
  get left() { return this.m.left; }
  get locked() { return this.m.busy && this.tm && !this.left; }
  unlock(on) { this.m.unlock(on ? (+this.cfg.unlock_minutes || 5) * 60 : 0); }
  noteHtml() { return this.note ? `<div class="msg ${this.note[1]}">${icon(this.note[1] === 'ok' ? 'check' : 'alert-circle-outline')}<span>${esc(this.note[0])}</span></div>` : ''; }
  connText() { return { connecting: 'Connecting to the printer', offline: 'The printer is off or out of reach', starting: 'Klipper is starting', halted: 'Klipper stopped. Check the printer, then restart the firmware.', blocked: 'This page is https and the printer only answers on http. Open Home Assistant by its local http address, or set an https/wss address for Moonraker.' }[this.m.state] || ''; }
}

/* ---------- print panel: Status, Files, History, Queue, start sheet ---------- */
class K2PrintCard extends K2Base {
  constructor() { super(); this.pace = 1000; this.files = []; this.hist = []; this.queue = []; this.tot = null; this.qs = { 1: '', 2: '' }; this.f = 1; this.max = 8; this.hmax = 10; this.met = 0;
    try { this.stats = localStorage.getItem('k2pc-print-stats') !== 'off'; } catch (e) { this.stats = true; } }
  css() { return `
.ph{width:112px;height:112px;border-radius:12px;background:radial-gradient(circle at 50% 40%,#3b424a,#22262b);display:flex;align-items:center;justify-content:center;flex:none;overflow:hidden}.ph img{width:104px;height:104px;object-fit:contain}
.bar{height:8px;border-radius:5px;background:var(--in);margin-top:9px;overflow:hidden}.bar div{height:8px;border-radius:5px;background:linear-gradient(90deg,#4E92D0,#6DB0E0)}
.tabs{display:flex;margin:14px 0 10px;background:rgba(127,127,127,.08);border-radius:12px;padding:4px}.tabs button{flex:1;height:38px;border-radius:9px;color:var(--mut);display:flex;align-items:center;justify-content:center;gap:5px}.tabs .on{background:rgba(91,155,216,.2);color:#6DB0E0}
.tabs ha-icon{--mdc-icon-size:21px}.tabs em{font-style:normal;font-weight:600;font-size:11px;line-height:1;background:var(--a);color:#131518;border-radius:8px;padding:3px 6px}
.st{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));text-align:center;gap:13px 4px;padding:4px 0}.st span{display:block;color:var(--mut);font-size:11px;margin-bottom:3px}.st b{font-weight:500;white-space:nowrap;font-size:13px}
.it{display:flex;align-items:center;gap:10px;padding:8px 2px;border-top:1px solid var(--ln);width:100%;text-align:left;font-weight:400;line-height:1.35}.it:first-child{border-top:0}.it .th{width:44px;height:44px;border-radius:9px;background:var(--in);flex:none;display:flex;align-items:center;justify-content:center;overflow:hidden}.it img{width:42px;height:42px;object-fit:contain}
.it .t{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:13.5px}.dot{width:12px;height:12px;border-radius:50%;border:1px solid rgba(255,255,255,.35);flex:none}
.in{width:100%;height:40px;border-radius:12px;border:1px solid var(--ln);background:rgba(0,0,0,.18);color:inherit;font:400 14px inherit;font-family:inherit;padding:0 12px}.seg{display:flex;gap:6px;margin:8px 0}.seg button{flex:1;height:34px;border-radius:10px;background:var(--in);color:var(--mut);font-size:12px}.seg .on{background:rgba(91,155,216,.22);color:#8CC4EE}
.bays{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;margin-top:8px}.bay{display:flex;flex-direction:column;align-items:center;gap:2px;padding:7px 2px;border-radius:12px;background:var(--in);border:2px solid transparent;line-height:1.25}.bay b{font-weight:500;font-size:12px;margin-top:3px}.bay span{font-size:11px;color:var(--mut)}.bay.on{border-color:var(--a);background:rgba(91,155,216,.16)}.bay:disabled{opacity:.5}
.sh{width:100%;height:36px;font-size:14px}.lg{padding:5px 0;font-size:13px}.lg b{font-weight:500}.ch{display:block;width:100%;margin-bottom:12px}svg text{font-size:10px;fill:var(--mut)}
.sheet{margin-top:4px}.ln{border-top:1px solid var(--ln);padding:9px 0}.chk{display:flex;align-items:center;gap:10px;cursor:pointer}.chk input{width:22px;height:22px;accent-color:var(--a)}
.ib{width:38px;height:38px;border-radius:11px;display:flex;align-items:center;justify-content:center;background:var(--in);flex:none}
.seg button ha-icon{--mdc-icon-size:19px}.msb{gap:8px;margin:0 0 6px}.msb .pill{height:36px;font-size:13px}.pill.del{color:var(--error-color);background:rgba(224,103,90,.14)}.pill.off{opacity:.45}.mck{display:flex;padding:6px 0 6px 4px;cursor:pointer;--mdc-icon-size:24px}`; }
  frame() { return '<div id="head"></div><div id="nt"></div><div id="tabs"></div><div id="top"></div><div id="srch"></div><div id="body"></div>'; }
  ready() { this.shadowRoot.addEventListener('input', (e) => { if (e.target.id === 'q') { this.qs[this.cur] = e.target.value; this.max = 8; this.hmax = 10; this.draw(); } });
    this.shadowRoot.addEventListener('error', (e) => { if (e.target.tagName === 'IMG') e.target.style.display = 'none'; }, true); }
  lists() { clearTimeout(this.lt); this.lt = setTimeout(async () => {
    const go = (m, p) => this.m.rpc(m, p).catch(() => null);
    this.canMap = (await this.m.help()).includes('MAP_SLOT'); if (this.m.spoolman) this.m.spoolList().catch(() => null);
    const [d, h, t, j] = await Promise.all([go('server.files.list', { root: 'gcodes' }), go('server.history.list', { limit: 500, order: 'desc' }), go('server.history.totals'), this.loadQ()]);
    if (d) { const old = Object.fromEntries(this.files.map((x) => [x.path, x]));
      this.files = d.sort((a, b) => b.modified - a.modified).map((x) => (old[x.path] && old[x.path].modified === x.modified ? old[x.path] : x)); this.meta(); }
    if (h) this.hist = h.jobs; if (t) this.tot = t.job_totals; if (j) this.queue = j; this.later(0);
    // a list that did not come is asked again, so the Files tab never stays empty
    clearTimeout(this.lr); if ((!d || !h || !j) && this.isConnected) this.lr = setTimeout(() => this.m.state === 'ready' && this.lists(), 5000); }, 300); }
  // The queue is kept in Moonraker's database (namespace k2_card, key queue), not in Moonraker's job queue,
  // which lives only in memory and was empty after every printer restart. Files queued by Fluidd/Mainsail are moved in.
  async loadQ() { const m = this.m; let q = null;
    try { q = (await m.rpc('server.database.get_item', { namespace: 'k2_card', key: 'queue' })).value; } catch (e) { if (!/not found|does not exist|404/i.test(e.message)) return null; q = []; }
    q = Array.isArray(q) ? q.filter((x) => typeof x === 'string') : [];
    const j = await m.rpc('server.job_queue.status').catch(() => null), extra = ((j && j.queued_jobs) || []).filter((x) => !q.includes(x.filename));
    if (j && j.queued_jobs.length) { q = [...q, ...extra.map((x) => x.filename)]; await this.saveQ(q); await m.rpc('server.job_queue.delete_job', { all: true }).catch(() => null); }
    return q; }
  saveQ(q) { this.queue = q; return this.m.rpc('server.database.post_item', { namespace: 'k2_card', key: 'queue', value: q }); }
  // a card shown after the connection was already up (block opened, page redrawn) asks for its lists itself
  start() { super.start(); if (this.m && this.m.state === 'ready') this.lists(); }
  // details (time, weight, colours) come file by file, only once for each file
  async meta() { if (this.mw) return; this.mw = true; for (const f of [...this.files]) { if (f.md || !this.isConnected) continue; f.md = (await this.m.rpc('server.files.metadata', { filename: f.path }).catch(() => null)) || {}; this.later(250); } this.mw = false; }
  thumb(md, path, big) { const t = (md && md.thumbnails) || []; if (!t.length) return ''; const s = [...t].sort((a, b) => a.width - b.width); const k = big ? s[s.length - 1] : s.find((x) => x.width >= 90) || s[s.length - 1];
    const dir = String(path || '').includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : ''; return `${this.m.url('gcodes', dir + k.relative_path)}?t=${Math.round(md.modified || 0)}`; }
  fil(md) { const w = md.filament_weights || [], ty = listOf(md.filament_type), c = md.filament_colors || []; const r = []; w.forEach((g, i) => { if (g > 0) r.push({ n: i + 1, g, type: ty[i] || ty[0] || '', color: c[i] || '#888' }); }); return r; }
  slots() { return allSlots(this.m.s.box, this.m.spools); }
  // file filament n -> CFS slot, from the printer's own map (box.map: T1A..T4D -> T1A..T4D)
  mapOf(n) { const b = this.m.s.box, v = String((b && b.map && b.map['T' + Math.ceil(n / 4) + 'ABCD'[(n - 1) % 4]]) || ''), u = UNITS.indexOf(v.slice(0, 2)), i = 'ABCD'.indexOf(v[2]); return v.length === 3 && u >= 0 && i >= 0 ? u * 4 + i + 1 : n; }
  get file() { return (this.m.s.print_stats || {}).filename || ''; }
  // Paused but running G-code = a resume (or another command) is under way: a second Resume would queue behind it,
  // and on the K2 that second run sets the nozzle to 0 (seen 2026-12-27). So the button locks until it is done.
  resumeHeld() { return this.m.job === 'paused' && ((this.m.s.idle_timeout || {}).state === 'Printing' || Date.now() - (this.resumeAt || 0) < 6000); }
  resumeBtn() { if (!this.resumeHeld()) return `<button class="pill go" data-a="resume">${icon('play')}Resume</button>`;
    const ours = Date.now() - (this.resumeAt || 0) < 240000 || ((this.m.s.extruder || {}).target || 0) >= 170;
    return `<button class="pill go off" disabled aria-busy="true">${icon('timer-sand')}${ours ? 'Resuming…' : 'Busy…'}</button>`; }
  md(path) { const f = this.files.find((x) => x.path === path); return (f && f.md) || {}; }
  draw() {
    const m = this.m, up = m.state === 'ready', s = m.s, busy = up && m.busy, ps = s.print_stats || {};
    if (!up) { this.put('head', `<div class="row">${icon(m.state === 'offline' ? 'printer-3d-off' : 'printer-3d')}<span>${esc(this.connText())}</span></div>${m.state === 'halted' ? `<div class="sub" style="margin-top:8px">${esc((s.webhooks || {}).state_message || '')}</div><div class="row" style="margin-top:10px"><button class="pill" data-a="fw">Restart firmware</button></div>` : ''}`); }
    else this.put('head', busy ? this.headBusy() : this.headIdle());
    this.put('nt', this.noteHtml());
    const live = m.ws && m.state !== 'offline' && m.state !== 'connecting';
    const tab = live ? this.tab ?? (busy ? 0 : 1) : -1;
    this.put('tabs', live ? `<div class="tabs">${[['speedometer', 'Status', 0], ['file-document-multiple-outline', 'Files', 1], ['tray-full', 'Queue', 3], ['history', 'History', 2]].map(([i, t, k]) => `<button data-a="tab" data-v="${k}" class="${k === tab ? 'on' : ''}" aria-label="${t}" title="${t}">${icon(i)}${k === 3 && this.queue.length ? `<em>${this.queue.length}</em>` : ''}</button>`).join('')}</div>` : '');
    const list = !this.sheet && !(this.xo && busy) && (tab === 1 || tab === 2), sk = list ? (tab === 1 ? 'Search files' : 'Search history') : '';
    this.cur = tab; this.put('top', list && tab === 2 ? this.statsHtml() : '');
    if (this.sk !== sk) { this.sk = sk; this.put('srch', sk ? `<input id="q" class="in" type="search" placeholder="${sk}" aria-label="${sk}" value="${esc(this.qs[tab])}">` : ''); }
    this.put('body', tab < 0 ? '' : this.sheet ? this.sheetHtml() : this.xo && busy ? this.xoHtml() : [() => this.status(), () => this.fileList(), () => this.history(), () => this.queueHtml()][tab]());
  }
  times() { const s = this.m.s, ps = s.print_stats || {}, md = this.md(ps.filename), v = s.virtual_sdcard || {}; let p = v.progress || 0;
    if (md.gcode_start_byte && md.gcode_end_byte) p = Math.max(0, Math.min(1, (v.file_position - md.gcode_start_byte) / (md.gcode_end_byte - md.gcode_start_byte)));
    const d = ps.print_duration || 0, est = p > 0.001 && d > 60 ? d / p - d : null, sl = md.estimated_time ? Math.max(0, md.estimated_time - d) : null;
    // the slicer time is the most accurate (tested 2026-12-11: off by 5 min over 7 h; the file position was off by up to 13 min).
    // It does not count the warm-up before the print, so nothing is shown until the print starts; past the slicer time the file position takes over
    const left = d < 1 ? null : sl > 0 ? sl : est;
    return { p, est, sl, left, total: ps.total_duration }; }
  headBusy() { const ps = this.m.s.print_stats, t = this.times(), md = this.md(ps.filename), pr = this.m.job === 'printing', b = this.m.s.box, sl = this.slots(); const u = this.thumb(md, ps.filename, true);
    const ext = !!b && cfsOff(b), as = !ext && sl ? activeSlot(b) : 0, at = as ? sl.find((x) => x.n === as) : null; const a = (k, l, i, c) => `<button class="pill ${c || ''}" data-a="${k}">${i + l}</button>`;
    return `<div class="row" style="align-items:stretch;gap:14px"><div class="ph">${u ? `<img src="${esc(u)}" alt="">` : icon('cube-outline')}</div><div style="flex:1;min-width:0;display:flex;flex-direction:column;justify-content:space-between"><div><div class="it" style="display:block;border:0;padding:0"><span class="t" style="font-weight:500;font-size:14px">${esc(nice(ps.filename))}</span></div><div class="sub" style="margin-top:4px">${pr ? '' : 'Paused. '}${ext ? 'External spool' : at ? `Slot ${at.n}, ${esc(at.label)}` : ''}</div></div><div><div class="row" style="align-items:baseline"><span style="font-size:29px;font-weight:500;line-height:1">${Math.floor(t.p * 100)}%</span><span class="sub">${t.left == null ? 'Preparing' : dur(t.left) + ' left'}</span></div><div class="bar"><div style="width:${(t.p * 100).toFixed(1)}%"></div></div></div></div></div>
<div class="row" style="margin-top:12px">${pr ? a('pause', 'Pause', icon('pause', 'color:var(--warning-color)')) : this.resumeBtn()}${((this.m.s.exclude_object || {}).objects || []).length > 1 ? `<button class="pill" data-a="xo">${icon('selection-remove', 'color:#6DB0E0')}Exclude</button>` : ''}${a('cancel', 'Cancel', icon('close', 'color:#EA954A'))}${a('estop', 'Stop', icon('alert-octagon-outline'), 'hot')}</div>`; }
  headIdle() { const ps = this.m.s.print_stats || {}, w = { complete: 'Last print finished', cancelled: 'Last print was cancelled', error: 'Last print stopped with an error' }[ps.state]; const last = this.hist[0];
    return `<div class="row">${icon('printer-3d')}<div style="flex:1;min-width:0"><div style="font-weight:500">Ready to print</div><div class="sub n">${w && (ps.filename || last) ? `${w}: ${esc(nice(ps.filename || last.filename))}` : 'Choose a file below'}</div></div></div>`; }
  status() { const s = this.m.s, ps = s.print_stats || {}, mr = s.motion_report || {}, v = s.virtual_sdcard || {}, t = this.times(), b = this.m.busy; if (!b) return '<div class="sub" style="padding:6px 0">Nothing is printing. Pick a file in the Files tab.</div>';
    const c = (l, x) => `<div><span>${l}</span><b>${x}</b></div>`;
    return `<div class="st" style="grid-template-columns:repeat(5,minmax(0,1fr))">${c('Layer', `${v.layer ?? '--'} / ${v.layer_count ?? '--'}`)}${c('Estimate', dur(t.est))}${c('Slicer', dur(t.sl))}${c('Total', dur(t.total))}${c('ETA', t.left == null ? '--' : clock(Math.round((Date.now() + t.left * 1000) / 6e4) * 6e4))}</div>`; }
  // which spool the last print used, kept in Moonraker's database
  async lastSrc() { try { return ((await this.m.rpc('server.database.get_item', { namespace: 'k2_card', key: 'last_source' })).value || {}).src || ''; } catch (e) { return ''; } }
  rowHtml(path, md, sub, end, a = 'open') { const u = this.thumb(md, path); return `<div class="it"><button class="it" style="border:0;padding:0;flex:1;min-width:0" data-a="${a}" data-v="${esc(path)}"><span class="th">${u ? `<img loading="lazy" src="${esc(u)}" alt="">` : icon('cube-outline')}</span><span style="flex:1;min-width:0"><span class="t">${esc(nice(path))}</span><span class="sub">${sub}</span></span></button>${end || ''}</div>`; }
  // printed = finished at least once (History says completed); a cancelled or failed print does not count
  shown() { const q = this.qs[1].toLowerCase(), done = new Set(this.hist.filter((j) => j.status === 'completed').map((j) => j.filename)); return { done, r: this.files.filter((f) => (!q || f.path.toLowerCase().includes(q) || nice(f.path).toLowerCase().includes(q)) && (!this.f || done.has(f.path) === (this.f === 2))) }; }
  // select mode: the Select button, or Ctrl/Cmd + click on a file; tapping a row then ticks it, and the bar deletes all ticked files at once
  fileList() { const { done, r } = this.shown(), ms = this.ms; if (ms) for (const p of [...ms]) if (!this.files.some((f) => f.path === p)) ms.delete(p);
    const all = ms && r.length > 0 && r.every((f) => ms.has(f.path));
    return `<div class="seg">${[[0, `All ${this.files.length}`], [1, 'Not printed'], [2, 'Printed']].map(([i, x]) => `<button data-a="flt" data-v="${i}" class="${i === this.f ? 'on' : ''}">${x}</button>`).join('')}<button data-a="msel" class="${ms ? 'on' : ''}" style="flex:none;width:40px" aria-label="${ms ? 'Leave select mode' : 'Select several files'}" title="${ms ? 'Leave select mode' : 'Select several files'}">${icon(ms ? 'close' : 'checkbox-multiple-marked-outline')}</button></div>`
      + (ms ? `<div class="row msb"><button class="pill" data-a="mall" style="flex:none;padding:0 12px">${icon(all ? 'checkbox-blank-off-outline' : 'checkbox-multiple-marked-outline')}${all ? 'None' : `All ${r.length}`}</button><span class="sub" style="flex:1;text-align:center">${ms.size} selected</span><button class="pill ${ms.size ? 'del' : 'off'}" data-a="mdel" style="flex:none;padding:0 12px" ${ms.size ? '' : 'disabled'}>${icon('trash-can-outline')}Delete${ms.size ? ' ' + ms.size : ''}</button></div>` : '')
      + (r.slice(0, this.max).map((f) => { const md = f.md || {}, on = ms && ms.has(f.path); return this.rowHtml(f.path, md, [day(f.modified), md.estimated_time ? dur(md.estimated_time) : '', md.filament_weight_total ? Math.round(md.filament_weight_total) + ' g' : ''].filter(Boolean).join(' · '), this.fil(md).map((x) => `<span class="dot" style="background:${esc(x.color)}"></span>`).join('') + (done.has(f.path) ? icon('check', 'color:var(--success-color)') : '') + (ms ? `<span class="mck" data-a="mtog" data-v="${esc(f.path)}" role="checkbox" aria-checked="${!!on}">${icon(on ? 'checkbox-marked' : 'checkbox-blank-outline', on ? 'color:var(--a)' : 'color:var(--mut)')}</span>` : ''), ms ? 'mtog' : 'open'); }).join('') || '<div class="sub" style="padding:10px 0">No files here</div>') + (r.length > this.max ? `<button class="pill" style="width:100%;margin-top:8px" data-a="more">Show all ${r.length}</button>` : ''); }
  // one metric drives both charts: 0 = prints, 1 = filament, 2 = time
  val(j) { return this.met === 0 ? 1 : this.met === 1 ? Math.max(0, j.filament_used || 0) / 1000 : Math.max(0, j.print_duration || 0); }
  fmt(v) { return this.met === 0 ? String(Math.round(v)) : this.met === 1 ? `${v < 10 ? v.toFixed(1) : Math.round(v)} m` : dur(v); }
  statsHtml() { const t = this.tot, done = this.hist.filter((j) => j.status !== 'in_progress'); if (!t || !done.length) return '';
    const hd = `<button class="row sh" data-a="stats" aria-expanded="${this.stats}">${icon('chart-bar')}<span style="flex:1;text-align:left">Statistics</span>${icon('chevron-down', this.stats ? '' : 'transform:rotate(-90deg)')}</button>`; if (!this.stats) return hd;
    const c = (l, x) => `<div><span>${l}</span><b>${x}</b></div>`, F = (v) => this.fmt(v);
    const g = [['Completed', '#4E92D0', 0], ['Cancelled', '#C9932E', 0], ['Other', '#D6504A', 0]]; done.forEach((j) => { g[j.status === 'completed' ? 0 : j.status === 'cancelled' ? 1 : 2][2] += this.val(j); });
    const sum = g.reduce((a, x) => a + x[2], 0), C = 2 * Math.PI * 40; let off = 0;
    const arcs = g.map(([n, col, v]) => { const len = sum ? (v / sum) * C : 0, s = len > 0.5 ? `<circle cx="55" cy="55" r="40" fill="none" stroke="${col}" stroke-width="13" stroke-dasharray="${Math.max(1, len - 2).toFixed(2)} ${C.toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}" transform="rotate(-90 55 55)"><title>${n}: ${F(v)}</title></circle>` : ''; off += len; return s; }).join('');
    const days = [], d0 = new Date(); d0.setHours(0, 0, 0, 0); for (let i = 13; i >= 0; i--) { const d = new Date(d0); d.setDate(d.getDate() - i); days.push({ k: d.toDateString(), d, v: 0 }); }
    done.forEach((j) => { const x = days.find((y) => y.k === new Date(j.start_time * 1000).toDateString()); if (x) x.v += this.val(j); });
    const raw = Math.max(...days.map((x) => x.v)), unit = this.met === 2 ? 3600 : 1, m0 = raw / unit, p10 = 10 ** Math.floor(Math.log10(m0 || 1)), top = ([1, 2, 4, 5, 8, 10].find((k) => k * p10 >= m0) || 10) * p10 * unit || unit, W = 360, H = 96, x0 = 30, bw = (W - x0) / 14;
    const ax = (v) => { const n = v / unit; return (n % 1 ? n.toFixed(1) : n) + (this.met === 2 ? 'h' : ''); };
    const sel = days.find((x) => x.k === this.day), lbl = (d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const bars = days.map((x, i) => { const h = (x.v / top) * H, X = x0 + i * bw + 2.5, w = bw - 5, y = 6 + H - h, q = Math.min(4, h); return `${h > 0.3 ? `<path d="M${X} ${6 + H}V${y + q}q0 ${-q} ${q} ${-q}h${w - 2 * q}q${q} 0 ${q} ${q}V${6 + H}Z" fill="#4E92D0" opacity="${sel && sel !== x ? 0.4 : 1}"/>` : ''}<rect data-a="day" data-v="${x.k}" x="${x0 + i * bw}" y="0" width="${bw}" height="${H + 24}" fill="transparent" style="cursor:pointer"><title>${lbl(x.d)}: ${F(x.v)}</title></rect>${i % 3 === 1 ? `<text x="${i === 13 ? W : x0 + (i + 0.5) * bw}" y="${H + 20}" text-anchor="${i === 13 ? 'end' : 'middle'}">${lbl(x.d)}</text>` : ''}`; }).join('');
    return `${hd}<div class="st" style="grid-template-columns:repeat(3,minmax(0,1fr))">${c('Print time', dur(t.total_print_time))}${c('Longest', dur(t.longest_print))}${c('Average', dur(t.total_print_time / (t.total_jobs || 1)))}${c('Filament', Math.round(t.total_filament_used / 1000) + ' m')}${c('Prints', Math.round(t.total_jobs))}${c('Completed', Math.round((done.filter((j) => j.status === 'completed').length / done.length) * 100) + ' %')}</div>
<div class="seg" style="margin-top:12px">${['Prints', 'Filament', 'Time'].map((x, i) => `<button data-a="met" data-v="${i}" class="${i === this.met ? 'on' : ''}">${x}</button>`).join('')}</div>
<div class="row" style="gap:16px;margin:10px 0"><svg viewBox="0 0 110 110" style="width:112px;flex:none" role="img" aria-label="Results">${arcs}<text x="55" y="60" text-anchor="middle" style="font-size:16px;fill:var(--primary-text-color);font-weight:500">${F(sum)}</text></svg><div style="flex:1">${g.map(([n, col, v]) => `<div class="row lg"><span class="dot" style="background:${col};border:0"></span><span style="flex:1">${n}</span><b>${F(v)}</b><span class="sub" style="width:36px;text-align:right">${sum ? Math.round((v / sum) * 100) : 0} %</span></div>`).join('')}</div></div>
<div class="row" style="justify-content:space-between;margin-bottom:4px"><span class="sub">${sel ? lbl(sel.d) : 'Last 14 days'}</span><b style="font-weight:500;font-size:13px">${F(sel ? sel.v : days.reduce((a, x) => a + x.v, 0))}</b></div>
<svg class="ch" viewBox="0 0 ${W} ${H + 26}" role="img" aria-label="${['Prints', 'Filament', 'Print time'][this.met]} per day">${[0, 0.5, 1].map((k) => `<path d="M${x0} ${6 + H - k * H}H${W}" stroke="rgba(225,228,232,${k ? 0.07 : 0.2})"/>${this.met === 0 && (k * top) % 1 ? '' : `<text x="${x0 - 5}" y="${10 + H - k * H}" text-anchor="end">${ax(k * top)}</text>`}`).join('')}${bars}</svg>`; }
  history() { const w = { completed: 'Completed', cancelled: 'Cancelled', in_progress: 'Printing', error: 'Error', klippy_shutdown: 'Printer stopped', klippy_disconnect: 'Printer disconnected', server_exit: 'Interrupted', interrupted: 'Interrupted' }, q = this.qs[2].toLowerCase();
    const r = this.hist.filter((j) => !q || `${j.filename} ${nice(j.filename)} ${w[j.status] || j.status}`.toLowerCase().includes(q));
    return (r.slice(0, this.hmax).map((j) => { const run = j.status === 'in_progress', est = (j.metadata || {}).estimated_time, f = (j.filament_used || 0) / 1000;
      return this.rowHtml(j.filename, j.exists ? j.metadata : null, [`${day(j.start_time)}, ${clock(j.start_time * 1000)}`, run ? 'printing now' : j.print_duration >= 60 ? dur(j.print_duration) + (est && j.status === 'completed' ? ` (est. ${dur(est)})` : '') : w[j.status] || esc(j.status), f >= 0.05 ? `${f.toFixed(1)} m` : ''].filter(Boolean).join(' · '), `<span title="${w[j.status] || esc(j.status)}" aria-label="${w[j.status] || esc(j.status)}">${j.status === 'completed' ? icon('check-circle-outline', 'color:var(--success-color)') : run ? icon('progress-clock', 'color:#6DB0E0') : j.status === 'cancelled' ? icon('close-circle-outline', 'color:var(--warning-color)') : icon('alert-circle-outline', 'color:var(--error-color)')}</span>`, j.exists ? 'open' : 'gone'); }).join('') || '<div class="sub" style="padding:10px 0">No prints found</div>') + (r.length > this.hmax ? `<button class="pill" style="width:100%;margin-top:8px" data-a="hmore">Show more, ${this.hmax} of ${r.length}</button>` : ''); }
  queueHtml() { const n = this.queue.length, tot = this.queue.reduce((a, f) => a + (this.md(f).estimated_time || 0), 0);
    return (this.queue.map((f, i) => { const md = this.md(f), here = this.files.some((x) => x.path === f); return this.rowHtml(f, md, here ? `${i + 1} · ${[md.estimated_time ? dur(md.estimated_time) : '', md.filament_weight_total ? Math.round(md.filament_weight_total) + ' g' : ''].filter(Boolean).join(' · ') || 'Waiting'}` : 'No longer on the printer', `${i ? `<button class="ib" data-a="qup" data-v="${i}" aria-label="Move up">${icon('arrow-up')}</button>` : ''}<button class="ib" data-a="unq" data-v="${i}" aria-label="Remove from queue">${icon('close')}</button>`, here ? 'open' : 'gone'); }).join('') || '<div class="sub" style="padding:10px 0">The queue is empty. Add files from the Files tab.</div>')
      + `<div class="sub" style="padding-top:8px">${n ? `${n} file${n > 1 ? 's' : ''}${tot ? `, ${dur(tot)} in all` : ''}. ` : ''}Kept on the printer, also after it restarts. Nothing starts by itself: tap a file to check it and print. It leaves the queue when it starts.</div>`; }
  sheetHtml() { const h = this.sheet, md = this.md(h.path), busy = this.m.busy, ready = this.m.state === 'ready', sl = this.slots(), fs = this.fil(md), u = this.thumb(md, h.path, true); let warn = 0, stop = 0;
    const box = this.m.s.box, gone = cfsGone(box), ext = !!box && (gone || h.src === 'ext');
    const rows = fs.map((f) => { if (!sl || ext) return `<div class="ln row"><span class="dot" style="background:${esc(f.color)}"></span><span class="n">Filament ${f.n}</span><span class="sub">${esc(f.type)} · ${f.g.toFixed(1)} g</span></div>`; const n = h.sel[f.n] ?? this.mapOf(f.n), s = sl.find((x) => x.n === n); let w = ''; if (!s) { w = 'This filament has no CFS slot'; stop++; } else if (s.empty) { w = `Slot ${n} is empty`; stop++; } else if (s.type && f.type && s.type !== f.type) { w = `File is ${f.type}, Slot ${n} has ${s.type}`; warn++; }
      return `<div class="ln"><div class="row"><span class="dot" style="background:${esc(f.color)}"></span><div style="flex:1;min-width:0">Filament ${f.n}<div class="sub">${esc(f.type)} · ${f.g.toFixed(1)} g</div></div>${this.canMap ? `<span class="sub" style="max-width:55%;text-align:right">${s ? `Slot ${n} · ${esc(s.label)}` : ''}</span>` : `<span class="sub" style="text-align:right;max-width:55%">${s ? `${s.color ? `<span class="dot" style="display:inline-block;vertical-align:-2px;margin-right:5px;background:${esc(s.color)}"></span>` : ''}Slot ${n} - ${esc(s.label)}` : ''}</span>`}</div>${this.canMap ? `<div class="bays" role="radiogroup" aria-label="Slot for filament ${f.n}">${sl.map((x) => { const sp = spoolIn(this.m.spools, x.n); return `<button class="bay ${x.n === n ? 'on' : ''}" data-a="map" data-v="${f.n}:${x.n}" role="radio" aria-checked="${x.n === n}" title="${esc(`Slot ${x.n}: ${x.label}`)}" ${busy ? 'disabled' : ''}>${reelOf(x.empty ? null : sp, 36, x.empty ? null : x.color || (sp ? null : '#888888'))}<b>${x.n} · ${esc(x.empty ? 'Empty' : x.type || '?')}</b><span>${(!x.empty && gramsLeft(sp)) || '&nbsp;'}</span></button>`; }).join('')}</div>` : ''}${w ? `<div class="row" style="color:var(--${s && s.empty ? 'error' : 'warning'}-color);font-size:12.5px;margin-top:6px">${icon('alert-outline')}${esc(w)}</div>` : ''}</div>`; }).join('');
    h.stop = stop; const c = (l, x) => `<div><span>${l}</span><b>${x}</b></div>`, st = this.starting;
    return `<div class="sheet"><div class="row" style="gap:12px"><button class="ib" data-a="back" aria-label="Back">${icon('arrow-left')}</button><span style="flex:1;font-weight:500;line-height:1.35;overflow-wrap:anywhere">${esc(nice(h.path))}</span><button class="ib" data-a="del" aria-label="Delete file">${icon('trash-can-outline')}</button></div>
<div class="row" style="gap:14px;margin:12px 0"><div class="ph">${u ? `<img src="${esc(u)}" alt="">` : icon('cube-outline')}</div><div class="st" style="flex:1;grid-template-columns:1fr 1fr">${c('Time', dur(md.estimated_time))}${c('Filament', md.filament_weight_total ? Math.round(md.filament_weight_total) + ' g' : '--')}${c('Layer', md.layer_height ? md.layer_height + ' mm' : '--')}${c('Nozzle / Bed', md.first_layer_extr_temp ? `${md.first_layer_extr_temp} / ${md.first_layer_bed_temp} °C` : '--')}</div></div>
${box ? `<div class="seg" style="margin:0 0 6px">${[['cfs', 'CFS slots'], ['ext', 'External spool']].map(([k, x]) => `<button data-a="src" data-v="${k}" class="${(k === 'ext') === ext ? 'on' : ''}" ${k === 'cfs' && gone ? 'disabled style="opacity:.45"' : ''}>${x}</button>`).join('')}</div>${ext ? `<div class="ln sub">${gone ? 'The CFS is unplugged. ' : ''}Everything prints from the external spool; the CFS is turned off for this print${fs.length > 1 ? ', so colour changes in the file are skipped' : ''}.</div>${!gone && box.T1 && /^[A-D]$/.test(box.T1.filament) ? `<div class="row" style="color:var(--warning-color);font-size:12.5px;padding-bottom:8px">${icon('alert-outline')}Slot ${'ABCD'.indexOf(box.T1.filament) + 1} filament is still in the nozzle. Unload it first, then feed the external spool.</div>` : ''}` : ''}` : ''}${rows || '<div class="ln sub">This file has no filament details. It prints with the current slots.</div>'}
${busy || !ready ? `<div class="ln sub">${busy ? 'The printer is busy. You can add this file to the queue.' : esc(this.connText())}</div><div class="row"><button class="pill" data-a="addq">${icon('tray-plus')}Add to queue</button></div>` : `<div class="row ln"><button class="pill" data-a="addq">${icon('tray-plus')}Add to queue</button><button class="pill go ${st ? 'off' : ''}" data-a="print">${icon('printer-3d-nozzle')}${st ? 'Starting' : warn ? 'Print anyway' : 'Print'}</button></div>`}</div>`; }
  xoHtml() { const x = this.m.s.exclude_object || {}, t = this.m.s.toolhead || {}, mx = Math.max(...(t.axis_maximum || [300, 300]).slice(0, 2)), out = x.excluded_objects || [], names = (x.objects || []).map((o) => o.name); const nm = (o) => nice(o.replace(/\.STL.*$/i, '').replace(/_ID_\d+_COPY_\d+$/i, ''));
    return `<div class="row" style="margin-bottom:8px"><button class="ib" data-a="xo" aria-label="Back">${icon('arrow-left')}</button><b style="font-weight:500">Exclude object</b></div><svg viewBox="0 0 ${mx} ${mx}" style="width:100%;max-height:260px;background:rgba(0,0,0,.18);border-radius:12px">${[1, 2, 3, 4, 5].map((i) => `<path d="M${(i * mx) / 6} 0V${mx}M0 ${(i * mx) / 6}H${mx}" stroke="rgba(255,255,255,.06)"/>`).join('')}${(x.objects || []).filter((o) => o.polygon).map((o) => `<polygon data-a="pick" data-v="${esc(o.name)}" points="${o.polygon.map((p) => `${+p[0]},${mx - p[1]}`).join(' ')}" fill="${out.includes(o.name) ? 'rgba(224,103,90,.25)' : this.pick === o.name ? 'rgba(240,179,80,.55)' : 'rgba(185,190,196,.55)'}" stroke="${o.name === x.current_object ? '#5B9BD8' : 'rgba(255,255,255,.3)'}" stroke-width="2" style="cursor:pointer"/>`).join('')}</svg>${names.map((o) => `<div class="it"><button class="n" style="text-align:left;height:36px;${this.pick === o ? 'color:var(--warning-color)' : ''}" data-a="pick" data-v="${esc(o)}">${esc(nm(o))}${o === x.current_object ? ' <span class="sub">printing now</span>' : ''}</button>${out.includes(o) ? '<span class="sub">Excluded</span>' : ''}</div>`).join('')}${this.pick && !out.includes(this.pick) ? `<button class="pill hot" style="width:100%;margin-top:8px" data-a="xgo">Exclude ${esc(nm(this.pick))}</button>` : ''}`; }
  async act(a, v, b, e) {
    const m = this.m, go = (x, p) => this.run(m.rpc(x, p, 60000));
    if (a === 'open' && e && (e.ctrlKey || e.metaKey) && this.cur === 1) { this.ms = this.ms || new Set(); a = 'mtog'; }
    if (a === 'tab') { this.tab = +v; this.sheet = null; this.xo = false; this.ms = null; if (+v === 3) this.lists(); }
    else if (a === 'flt') { this.f = +v; this.max = 8; } else if (a === 'more') this.max = 999; else if (a === 'hmore') this.hmax += 10;
    else if (a === 'met') this.met = +v; else if (a === 'day') this.day = this.day === v ? null : v;
    else if (a === 'stats') { this.stats = !this.stats; try { localStorage.setItem('k2pc-print-stats', this.stats ? 'on' : 'off'); } catch (e) { /* private mode */ } }
    else if (a === 'open') { if (!this.files.some((f) => f.path === v)) this.say('This file is no longer on the printer'); else this.sheet = { path: v, sel: {}, src: this.m.s.box && cfsOff(this.m.s.box) ? 'ext' : 'cfs' }; }
    else if (a === 'map') { const [f, n] = v.split(':'); this.sheet.sel[f] = +n; }
    else if (a === 'gone') this.say('This file is no longer on the printer');
    else if (a === 'back') this.sheet = null; else if (a === 'src') { if (!(v === 'cfs' && cfsGone(this.m.s.box))) this.sheet.src = v; }
    else if (a === 'pause') { if (await this.sure('⏸️ Pause the print?', `<b>${esc(nice(this.file || ''))}</b> stops where it is. You can resume it.`, 'Pause')) go('printer.print.pause'); } else if (a === 'resume') { if (!this.resumeHeld()) { this.resumeAt = Date.now(); this.later(0); setTimeout(() => this.later(0), 6100); go('printer.print.resume'); } }
    else if (a === 'cancel') { if (await this.sure('🛑 Cancel the print?', `<b>${esc(nice(this.file || ''))}</b> stops for good. It cannot be resumed.`, 'Cancel print', true, 'Keep printing')) go('printer.print.cancel'); }
    else if (a === 'estop') { if (await this.sure('🚨 Emergency stop?', 'Heaters, motors and the print stop right now. Then the firmware must restart.', 'Stop now', true)) go('printer.emergency_stop'); }
    else if (a === 'fw') { if (await this.sure('🔄 Restart the firmware?', 'Klipper restarts. Anything printing now is lost.', 'Restart', m.busy)) go('printer.firmware_restart'); }
    else if (a === 'xo') { this.xo = !this.xo; this.pick = null; } else if (a === 'pick') { this.pick = v; this.armed = null; }
    else if (a === 'xgo') { const n = this.pick; if (n && await this.sure('✂️ Skip this object?', `<b>${esc(n)}</b> is not printed for the rest of this print. This cannot be undone.`, 'Skip object', true)) { this.pick = null; this.run(m.gcode(`EXCLUDE_OBJECT NAME=${n}`)); } }
    else if (a === 'unq' || a === 'qup') { const q = await this.run(this.loadQ()); if (q) { const i = +v, f = this.queue[i], k = q.indexOf(f); if (k >= 0) { if (a === 'unq') q.splice(k, 1); else if (k > 0) q.splice(k - 1, 0, q.splice(k, 1)[0]); } await this.run(this.saveQ(q)); } }
    else if (a === 'addq') { const p = this.sheet.path, q = await this.run(this.loadQ()); if (q) { if (q.includes(p)) this.say('Already in the queue', 'ok'); else if ((await this.run(this.saveQ([...q, p]))) !== undefined) this.say(`Added to the queue, number ${q.length + 1}`, 'ok'); this.sheet = null; } }
    else if (a === 'del') { const p = this.sheet.path; if (m.busy && p === this.file) this.say('This file is printing now'); else if (await this.sure('🗑️ Delete this file?', `<b>${esc(nice(p))}</b> is removed from the printer.`, 'Delete', true)) { const r = await go('server.files.delete_file', { path: 'gcodes/' + p }); if (r) { this.sheet = null; this.say('File deleted', 'ok'); this.lists(); } } }
    else if (a === 'msel') this.ms = this.ms ? null : new Set();
    else if (a === 'mtog') { if (this.ms) { if (this.ms.has(v)) this.ms.delete(v); else this.ms.add(v); } }
    else if (a === 'mall') { const { r } = this.shown(); if (this.ms) { if (r.length && r.every((f) => this.ms.has(f.path))) r.forEach((f) => this.ms.delete(f.path)); else r.forEach((f) => this.ms.add(f.path)); } }
    else if (a === 'mdel') { const ps = [...(this.ms || [])], skip = ps.filter((p) => m.busy && p === this.file), todo = ps.filter((p) => !skip.includes(p)); if (!todo.length) { if (skip.length) this.say('This file is printing now'); }
      else if (await this.sure(`🗑️ Delete ${todo.length} file${todo.length > 1 ? 's' : ''}?`, `${todo.slice(0, 6).map((p) => `<b>${esc(nice(p))}</b>`).join('<br>')}${todo.length > 6 ? `<br>and ${todo.length - 6} more` : ''}<br><br>They are removed from the printer.${skip.length ? ' The file printing now is kept.' : ''}`, `Delete ${todo.length}`, true)) {
        let ok = 0; const bad = []; for (const p of todo) { try { await m.rpc('server.files.delete_file', { path: 'gcodes/' + p }, 60000); ok++; this.ms && this.ms.delete(p); } catch (x) { bad.push(nice(p)); } }
        this.say(bad.length ? `${ok} deleted, ${bad.length} failed: ${bad.slice(0, 3).join(', ')}` : `${ok} file${ok > 1 ? 's' : ''} deleted`, bad.length ? 'bad' : 'ok'); if (!bad.length) this.ms = null; this.lists(); } }
    else if (a === 'print') this.print();
    this.later(0);
  }
  async print() {
    const h = this.sheet, m = this.m; if (!h || this.starting) return;
    if (h.stop) return this.say('Choose a slot with filament', 'bad');
    { const box = m.s.box, gone = cfsGone(box), ext = !!box && (gone || h.src === 'ext'), name = esc(nice(h.path));
      if (ext) { // a wrong tap on the External spool tab is easy: confirm it
        const r = await this.ask('⚠️ External spool?', `<b>${name}</b> · CFS off for this print`, [['no', 'Cancel'], ...(gone ? [] : [['cfs', 'Use CFS']]), ['ok', 'Yes, Ext', 'go']]);
        if (r === 'cfs') { h.src = 'cfs'; this.say('Changed to the CFS slots. Check the slots, then tap Print.', 'ok'); return; }
        if (r !== 'ok') return; }
      else if (box) { // external filament left in the PTFE tube blocks the CFS from loading: it has to be pulled out by hand
        const was = (await this.lastSrc()) === 'ext' || cfsOff(box);
        if (was) { const ss = [...new Set(this.fil(this.md(h.path)).filter((f) => f.n <= 16).map((f) => h.sel[f.n] ?? this.mapOf(f.n)))].sort((x, y) => x - y).map((n) => `Slot ${n}`).join(', ');
          if (!(await this.sure('🧵 Pull back the Ext filament!', `The last print used the external spool. Pull it out of the PTFE tube by hand, or the CFS can't load ${ss || 'the slot'}.`, 'Done, print'))) return; } } }
    if (this.starting || this.sheet !== h) return;
    this.starting = true; this.later(0);
    try {
      const st = (await m.rpc('printer.objects.query', { objects: { print_stats: ['state'] } })).status.print_stats.state;
      if (st === 'printing' || st === 'paused') throw new Error('The printer is already printing');
      // External spool or CFS: the printer's CFS switch (box.enable) is set for every print, it goes back on after a restart
      const box = m.s.box, ext = !!box && (cfsGone(box) || h.src === 'ext');
      if (box && +box.enable !== (ext ? 0 : 1)) { await m.gcode(`BOX_ENABLE_CFS_PRINT ENABLE=${ext ? 0 : 1}`);
        const e = (await m.rpc('printer.objects.query', { objects: { box: ['enable'] } })).status.box.enable; m.s.box = { ...m.s.box, enable: e };
        if (+e !== (ext ? 0 : 1)) throw new Error(`The printer did not turn the CFS ${ext ? 'off' : 'on'}. Nothing was started.`); }
      if (!ext && this.slots()) {
        const fs = this.canMap ? this.fil(this.md(h.path)).filter((f) => f.n <= 16) : [], want = fs.map((f) => [f.n, h.sel[f.n] ?? this.mapOf(f.n)]);
        for (const [f, s] of want) if (this.mapOf(f) !== s) await m.gcode(`MAP_SLOT FILE=${f} SLOT=${s}`);
        const ok = () => want.every(([f, s]) => this.mapOf(f) === s);
        for (let i = 0; i < 5; i++) { const b = (await m.rpc('printer.objects.query', { objects: { box: ['map'] } })).status.box; m.s.box = { ...m.s.box, map: b.map }; if (ok()) break; await new Promise((r) => setTimeout(r, 700)); }
        if (!ok()) throw new Error('The printer did not accept the slot choice. Nothing was started.');
      }
      await m.rpc('printer.print.start', { filename: h.path }, 60000);
      await m.rpc('server.database.post_item', { namespace: 'k2_card', key: 'last_source', value: { src: ext ? 'ext' : 'cfs', file: h.path, t: Math.round(Date.now() / 1000) } }).catch(() => null);
      const q = await this.loadQ().catch(() => null); if (q && q.includes(h.path)) await this.saveQ(q.filter((x) => x !== h.path)).catch(() => null);
      this.sheet = null; this.tab = undefined; this.say('Print started', 'ok');
    } catch (e) { this.say(e.message); }
    this.starting = false; this.later(0);
  }
}

/* ---------- toolhead: radial control, Z offset, speed ---------- */
class K2ToolheadCard extends K2Base {
  constructor() { super(); this.pace = 300; this.zs = 0.01; }
  css() { return `
.pos{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:10px}.pos div{background:var(--in);border-radius:10px;padding:8px 10px;display:flex;justify-content:space-between}.pos span{color:var(--mut)}.pos b{font-weight:500}
svg{display:block;width:100%;max-width:420px;margin:auto;user-select:none;-webkit-user-select:none;touch-action:manipulation}#zo{display:block;width:64px;height:24px;margin-top:3px;padding:0 6px;border:1px solid var(--ln);border-radius:8px;background:rgba(0,0,0,.22);color:var(--primary-text-color);font:500 13px inherit;font-family:inherit}svg text{fill:var(--primary-text-color);text-anchor:middle;pointer-events:none;font-family:inherit}
.s{cursor:pointer;transition:filter .12s,opacity .2s}.s:hover,.s.hl{filter:brightness(1.3)}.s:active{filter:brightness(1.8)}.s.no{opacity:.35;pointer-events:none}.hm path:first-of-type{fill:url(#g0)}`; }
  frame() { return `<div id="pos"></div>${this.svg()}<div id="nt"></div><div class="ctl" id="zbox"><div class="sub">Z offset<input id="zo" aria-label="Z offset in mm" title="Z offset in mm. Type a value or use the arrows."></div><div class="grp" id="zg"></div><button class="pill sq" data-a="z" data-v="1" aria-label="Nozzle up">${icon('arrow-up')}</button><button class="pill sq" data-a="z" data-v="-1" aria-label="Nozzle down">${icon('arrow-down')}</button></div>
<div class="ctl" id="sbox"><div class="sub">Speed</div><span style="flex:1"></span><button class="pill sq" data-a="sp" data-v="-5" aria-label="Speed down 5%">${icon('minus')}</button><label class="num"><input id="sv" inputmode="numeric" aria-label="Speed percent">%</label><button class="pill sq" data-a="sp" data-v="5" aria-label="Speed up 5%">${icon('plus')}</button></div>`; }
  ready() { const i = this.$('sv'), pad = this.$('pad'), zi = this.$('zo');
    zi.addEventListener('change', () => { this.zset(zi.value); zi.blur(); }); zi.addEventListener('keydown', (e) => { if (e.key === 'Enter') zi.blur(); }); zi.addEventListener('focus', () => zi.select()); zi.addEventListener('blur', () => this.later(400));
    // hovering one piece lights its whole ring (same distance) or both Z buttons of that step
    const hl = (g) => pad.querySelectorAll('.s[data-g]').forEach((e) => e.classList.toggle('hl', !!g && e.dataset.g === g));
    pad.addEventListener('pointerover', (e) => { const t = e.target.closest('.s[data-g]'); hl(t && t.dataset.g); });
    pad.addEventListener('pointerleave', () => hl(null)); i.addEventListener('change', () => { this.speed(+i.value); i.blur(); }); i.addEventListener('keydown', (e) => { if (e.key === 'Enter') i.blur(); }); i.addEventListener('focus', () => i.select()); i.addEventListener('blur', () => this.later(400)); }
  svg() { const R = [34, 60.25, 86.5, 112.75, 139], c = 141, X = [1, 10, 50, 100], Z = [0.1, 1, 10, 50], K = 139 / 172.5, P = (r, a) => `${(c + r * Math.cos(a)).toFixed(2)} ${(c + r * Math.sin(a)).toFixed(2)}`; let s = '';
    const N = [['X', 1], ['Y', -1], ['X', -1], ['Y', 1]];
    N.forEach(([ax, d], q) => X.forEach((v, i) => { const k = (q * Math.PI) / 2, a = R[i] + 1.5, b = R[i + 1] - 1.5, h = (r) => Math.PI / 4 - 2.2 / r, r = (a + b) / 2; s += `<path class="s" data-a="mv" data-g="r${i}" data-ax="${ax}" data-v="${ax}${d * v}" fill="url(#g${i + 1})"d="M${P(a, k - h(a))}L${P(b, k - h(b))}A${b} ${b} 0 0 1 ${P(b, k + h(b))}L${P(a, k + h(a))}A${a} ${a} 0 0 0 ${P(a, k - h(a))}Z"><title>${ax}${d > 0 ? '+' : '-'}${v} mm</title></path>${q === 3 ? `<text x="${c + r * Math.cos(k)}" y="${c + r * Math.sin(k) + 5}" font-size="13">${v}</text>` : ''}`; }));
    s += `<circle class="s" data-a="ctr" cx="${c}" cy="${c}" r="31" fill="url(#g2)"><title>Move to center</title></circle><path d="M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6M19 19h-4v2h4a2 2 0 0 0 2-2v-4h-2M19 3h-4v2h4v4h2V5a2 2 0 0 0-2-2M5 5h4V3H5a2 2 0 0 0-2 2v4h2m0 6H3v4a2 2 0 0 0 2 2h4v-2H5z" fill="#E2E4E7" transform="translate(${c - 15.6} ${c - 15.6}) scale(1.3)" pointer-events="none"/>`;
    const H = 'M19.833 28.167v-5h3.333v5h4.167V21.5h2.5L21.5 14l-8.333 7.5h2.5v6.667h4.167Z';
    const Q = [['X', 'M63.219 8.5H14.495A5.995 5.995 0 0 0 8.5 14.495v48.724c0 5.851 7.555 8.259 10.892 3.454a188.5 188.5 0 0 1 47.28-47.28c4.805-3.337 2.397-10.892-3.454-10.892Z', 0, 0, 38.5, 28.2], ['Y', 'M338.5 63.219V14.495a5.995 5.995 0 0 0-5.995-5.995h-48.724c-5.851 0-8.259 7.555-3.454 10.892a188.5 188.5 0 0 1 47.28 47.28c3.337 4.805 10.892 2.397 10.892-3.454Z', 304, 0, 308.5, 28.2], ['Z', 'M283.781 338.5h48.724a5.995 5.995 0 0 0 5.995-5.995v-48.724c0-5.851-7.555-8.259-10.892-3.454a188.5 188.5 0 0 1-47.28 47.28c-4.805 3.337-2.397 10.892 3.454 10.892Z', 304, 304, 308.5, 332.2], ['', 'M8.5 283.781v48.724a5.995 5.995 0 0 0 5.995 5.995h48.724c5.851 0 8.259-7.555 3.454-10.892a188.5 188.5 0 0 1-47.28-47.28c-3.337-4.805-10.892-2.397-10.892 3.454Z']];
    s += `<g transform="translate(${c - 173.5 * K} ${c - 173.5 * K}) scale(${K})">${Q.map((q) => `<g class="s hm" data-a="home" data-v="${q[0]}"><title>Home ${q[0] || 'all'}</title><path d="${q[1]}"/>${q[0] ? `<path d="${H}" transform="translate(${q[2]} ${q[3]})" fill="#fff"/><text x="${q[4]}" y="${q[5]}" font-size="17" style="fill:#fff">${q[0]}</text>` : '<path d="M23.167 330.833v-7h4.667v7h5.833V321.5h3.5L25.5 311l-11.667 10.5h3.5v9.333h5.833Z" fill="#fff"/>'}</g>`).join('')}</g>`;
    Z.forEach((v, i) => [1, -1].forEach((d) => { const a = 29 + i * 27.8, y = d > 0 ? c - a - 26.5 : c + a; s += `<rect class="s" data-a="mv" data-g="z${i}" data-ax="Z" data-v="Z${d * v}" x="306" y="${y}" width="58" height="26.5" rx="${i === 3 ? 11 : 5}" fill="url(#g${Math.min(i + 1, 3)})"><title>Z${d > 0 ? '+' : '-'}${v} mm</title></rect>${d > 0 ? `<text x="335" y="${y + 18}" font-size="14">${v}</text>` : ''}`; }));
    s += `<circle class="s" data-a="off" cx="335" cy="${c}" r="26" fill="url(#g2)"><title>Motors off</title></circle><text x="335" y="${c - 3}" font-size="10" style="fill:#A0A5AB">Motors</text><text x="335" y="${c + 11}" font-size="11">off</text>`;
    const g = (i, a, b) => `<linearGradient id="g${i}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient>`;
    return `<svg id="pad" viewBox="0 0 366 282" aria-label="Toolhead control"><defs>${g(0, '#4E92D0', '#356FA6')}${g(1, '#4C545D', '#3E454D')}${g(2, '#3D444C', '#32383F')}${g(3, '#31373E', '#282D33')}${g(4, '#2A2F35', '#22262B')}</defs>${s}</svg>`; }
  draw() { const m = this.m, up = m.state === 'ready', s = m.s, t = s.toolhead || {}, g = s.gcode_move || {}, homed = up ? t.homed_axes || '' : '', lock = !up || m.busy || this.working, p = (s.motion_report || {}).live_position || [];
    this.put('pos', `<div class="pos">${['X', 'Y', 'Z'].map((a, i) => `<div><span>${a}</span><b>${homed.includes(a.toLowerCase()) && p[i] != null ? p[i].toFixed(i === 2 ? 2 : 1) : '--'}</b></div>`).join('')}</div>`);
    const has = (a) => a.toLowerCase().split('').every((x) => homed.includes(x));
    this.$('pad').querySelectorAll('.s').forEach((e) => { const d = e.dataset; e.classList.toggle('no', lock || (d.a === 'mv' && !has(d.ax)) || (d.a === 'ctr' && !has('XY'))); if (d.a === 'home') e.classList.toggle('un', up && !has(d.v || 'XYZ')); });
    this.put('nt', this.noteHtml() || (!up ? `<div class="msg">${esc(this.connText())}</div>` : m.busy ? `<div class="msg"><span style="flex:1">${this.locked ? 'Locked while printing' : this.tm ? `Z offset and speed unlocked, ${Math.floor(this.left / 60)}:${String(this.left % 60).padStart(2, '0')}` : 'Moves locked while printing'}</span>${this.tm ? `<button class="pill ${this.locked ? '' : 'go'}" style="flex:none;width:42px;height:38px;padding:0" data-a="${this.locked ? 'ul' : 'lk'}" aria-label="${this.locked ? 'Unlock Z offset and speed' : 'Lock again'}">${icon(this.locked ? 'lock-outline' : 'lock-open-variant-outline')}</button>` : ''}</div>` : this.working ? `<div class="msg">${icon('progress-clock')}${esc(this.working)}</div>` : !has('XYZ') ? `<div class="msg">${icon('home-outline')}Home the printer to move it</div>` : ''));
    const z = (g.homing_origin || [])[2]; const zi = this.$('zo'); if (this.shadowRoot.activeElement !== zi) zi.value = z == null ? '--' : (Math.abs(z) < 5e-4 ? 0 : z).toFixed(3);
    this.put('zg', [0.005, 0.01, 0.025, 0.05].map((x) => `<button data-a="zs" data-v="${x}" class="${x === this.zs ? 'on' : ''}">${x}</button>`).join(''));
    const adj = !up || this.locked; this.$('zbox').classList.toggle('off', adj); this.$('sbox').classList.toggle('off', adj); this.$('sv').disabled = this.$('zo').disabled = adj;
    clearTimeout(this.tick); if (m.busy && this.left) this.tick = setTimeout(() => this.later(0), 1000);
    const i = this.$('sv'); if (this.shadowRoot.activeElement !== i) i.value = this.want ?? Math.round((g.speed_factor ?? 1) * 100); }
  // typed Z offset: at most 0.2 mm away from the current one, so a slip of the finger cannot push the nozzle into the bed
  zset(t) { const v = parseFloat(String(t).replace(',', '.')), m = this.m, z = ((m.s.gcode_move || {}).homing_origin || [])[2]; if (m.state !== 'ready' || this.locked || !isFinite(v) || z == null || Math.abs(v - z) < 5e-4) return this.later(0);
    if (Math.abs(v - z) > 0.2005) return this.say('Z offset not changed: at most 0.2 mm at a time');
    this.run(m.gcode(`SET_GCODE_OFFSET Z=${v.toFixed(3)}${((m.s.toolhead || {}).homed_axes || '').includes('z') ? ' MOVE=1' : ''}`)); }
  // fast taps add up and go as one command
  speed(v) { if (this.locked || !isFinite(v) || v <= 0) return this.later(0); this.want = Math.max(5, Math.min(300, Math.round(v))); clearTimeout(this.spT); this.spT = setTimeout(async () => { await this.run(this.m.gcode(`M220 S${this.want}`)); setTimeout(() => { this.want = undefined; this.later(0); }, 600); }, 350); this.draw(); }
  async work(label, code) { this.working = label; this.draw(); await this.run(this.m.gcode(code)); this.working = null; this.later(0); }
  act(a, v) { const m = this.m; if (m.state !== 'ready') return;
    if (a === 'zs') { this.zs = +v; return this.draw(); }
    if (a === 'ul') return this.unlock(true);
    if (a === 'lk') return this.unlock(false);
    if (this.locked && (a === 'z' || a === 'sp')) return;
    if (a === 'z') { const d = (+v * this.zs).toFixed(3); return void this.run(m.gcode(`SET_GCODE_OFFSET Z_ADJUST=${d}${((m.s.toolhead || {}).homed_axes || '').includes('z') ? ' MOVE=1' : ''}`)); }
    if (a === 'sp') return this.speed((this.want ?? Math.round((m.s.gcode_move.speed_factor ?? 1) * 100)) + +v);
    if (m.busy || this.working) return;
    const rel = (c) => `SAVE_GCODE_STATE NAME=_k2_card\n${c}\nRESTORE_GCODE_STATE NAME=_k2_card`;
    if (a === 'mv') this.run(m.gcode(rel(`G91\nG1 ${v} F${v[0] === 'Z' ? 600 : 6000}`)));
    else if (a === 'ctr') this.run(m.gcode(rel(`G90\nG1 X${this.cfg.center_x || ((this.m.s.toolhead || {}).axis_maximum || [300])[0] / 2} Y${this.cfg.center_y || ((this.m.s.toolhead || {}).axis_maximum || [0, 300])[1] / 2} F6000`)));
    else if (a === 'home') this.work(v ? `Homing ${v}` : 'Homing', v ? `G28 ${v}` : 'G28');
    else if (a === 'off') this.run(m.gcode('M84')); }
}
/* ---------- rows with - number +, shared by Extruder and Machine ---------- */
class K2AdjCard extends K2Base {
  constructor() { super(); this.pace = 1000; this.want = {}; this.tm2 = {}; }
  css() { return `
.ctl:first-child{margin-top:0;padding-top:0;border-top:0}.ctl .sub{width:auto;flex:1}.num input{width:52px}`; }
  rows() { const F = this.F; return Object.keys(F).map((id) => { const { n, u } = F[id]; return `<div class="ctl" id="b${id}"><div class="sub" style="font-size:13px">${n}</div><button class="pill sq" data-a="st" data-v="${id},-1" aria-label="${n} down">${icon('minus')}</button><label class="num"><input id="${id}" inputmode="decimal" aria-label="${n}">${u}</label><button class="pill sq" data-a="st" data-v="${id},1" aria-label="${n} up">${icon('plus')}</button></div>`; }).join(''); }
  ready() { Object.keys(this.F).forEach((id) => { const i = this.$(id); i.addEventListener('change', () => { this.put2(id, parseFloat(i.value.replace(',', '.'))); i.blur(); }); i.addEventListener('keydown', (e) => { if (e.key === 'Enter') i.blur(); }); i.addEventListener('focus', () => i.select()); i.addEventListener('blur', () => this.later(400)); }); }
  nums(dis) { const F = this.F; for (const id in F) { const i = this.$(id), f = F[id], v = this.want[id] ?? f.v; i.disabled = dis || !!f.off; this.$('b' + id).classList.toggle('off', !dis && !!f.off); if (this.shadowRoot.activeElement !== i) i.value = v == null ? '--' : (+v).toFixed(f.d); } }
  step(v) { const [id, d] = v.split(','), f = this.F[id], c = this.want[id] ?? f.v; if (c != null) this.put2(id, +c + d * f.st); }
  // fast taps add up and go as one command
  put2(id, v) { const f = this.F[id]; if (this.m.state !== 'ready' || this.locked || f.off || !isFinite(v)) return this.later(0); const x = (this.want[id] = +Math.max(f.lo, Math.min(f.hi, v)).toFixed(f.d)); clearTimeout(this.tm2[id]);
    this.tm2[id] = setTimeout(async () => { if (this.locked || this.F[id].off) { this.want[id] = undefined; return this.later(0); } await this.run(this.m.gcode(f.c(x))); this.tm2[id] = setTimeout(() => { this.want[id] = undefined; this.later(0); }, 600); }, 500); this.draw(); }
}
/* ---------- extruder: flow, pressure advance, manual extrude / retract ---------- */
class K2ExtruderCard extends K2AdjCard {
  constructor() { super(); this.mm = 25; this.sp = 5; this.spools = []; }
  // key: label, unit, step, min, max, decimals, live value, command
  get F() { const s = this.m.s; return {
    fl: { n: 'Flow', u: '%', st: 1, lo: 50, hi: 150, d: 0, v: (s.gcode_move || {}).extrude_factor == null ? null : s.gcode_move.extrude_factor * 100, c: (x) => `M221 S${x}` },
    pa: { n: 'Pressure advance', u: 's', st: 0.002, lo: 0, hi: 0.2, d: 3, v: (s.extruder || {}).pressure_advance, c: (x) => `SET_PRESSURE_ADVANCE ADVANCE=${x}` } }; }
  css() { return `${super.css()}
.lb{display:flex;align-items:center;gap:10px;margin-top:8px}.lb .sub{width:82px;flex:none;white-space:nowrap}.bt{display:flex;gap:8px;margin-top:12px}`; }
  frame() { return `<div id="adj">${this.rows()}</div><div class="ctl" style="display:block" id="man"><div id="ch"></div></div><div id="off"></div><div id="nt"></div>`; }
  async lists() { if (this.m.spoolman) this.spools = await this.m.spoolList().catch(() => this.spools); this.later(0); }
  start() { super.start(); if (this.m && this.m.state === 'ready') this.lists(); }
  get mat() { return nozzleSpool(this.m, this.spools); }
  // paused print: keep the print's own temperature; idle: the spool's temperature
  get goal() { const e = this.m.s.extruder || {}, min = this.cfg.min_extrude_temp || 170, m = this.mat; if (this.m.busy && e.target >= min) return e.target; if (m && m.temp) return m.temp; if (e.target >= min) return e.target;
    // no Spoolman spool: the material the CFS reports for the active slot
    const b = this.m.s.box, n = b && !cfsOff(b) ? activeSlot(b) : 0, si = n ? slotInfo(b, n) : null; return (si && NOZZLE[si.type]) || 0; }
  // the nozzle is heated to the spool's temperature (M109) before extruding; it stays on until you turn it off or the printer's idle timeout does
  get heats() { return true; }
  get why() { const m = this.m; if (m.state !== 'ready') return this.connText(); if (this.working) { const e = m.s.extruder || {}; return this.heat && e.temperature < this.heat - 3 ? `Heating to ${Math.round(this.heat)} °C, now ${Math.round(e.temperature)} °C` : this.working; }
    return m.job === 'printing' ? 'Extrude and retract only work with the print paused' : this.locked ? 'Unlock to extrude or retract while paused' : !this.goal ? 'No known filament in the nozzle. Load a slot, or heat the nozzle first.' : !this.heats && (m.s.extruder || {}).temperature < this.goal - 3 ? `Heat the nozzle to ${Math.round(this.goal)} °C first` : ''; }
  draw() { const up = this.m.state === 'ready', adj = !up || this.locked, why = this.why; this.$('adj').classList.toggle('off', adj); this.$('man').classList.toggle('off', !!why);
    this.nums(adj);
    const seg = (a, cur, xs) => `<div class="grp">${xs.map((x) => `<button data-a="${a}" data-v="${x}" class="${x === cur ? 'on' : ''}">${x}</button>`).join('')}</div>`;
    this.put('ch', `<div class="lb" style="margin-top:0"><span class="sub">Length, mm</span>${seg('mm', this.mm, [5, 10, 25, 50, 100])}</div><div class="lb"><span class="sub">Speed, mm/s</span>${seg('sp', this.sp, [1, 2, 5, 10, 30])}</div><div class="bt"><button class="pill" data-a="ex" data-v="-1">${icon('arrow-up')}Retract</button><button class="pill go" data-a="ex" data-v="1">${icon('arrow-down')}Extrude${this.sp > 10 ? ' at 10' : ''}</button></div>`);
    const M = this.mat, G = Math.round(this.goal), e = this.m.s.extruder || {}, info = why ? '' : `${M ? `${M.name}, ${M.where}. ` : ''}${e.temperature < G - 3 ? `Heats to ${G} °C first` : `Nozzle at ${G} °C`}${this.m.busy ? '' : ', it stays on until you turn it off'}.${this.sp > 10 ? ' Extruding is limited to 10 mm/s, the nozzle cannot melt more.' : ''}`;
    this.put('off', up && !this.m.busy && !this.working && e.target > 0 ? `<button class="pill" style="width:100%;margin-top:8px" data-a="noff">${icon('fire-off')}Nozzle off, now ${Math.round(e.temperature)} of ${Math.round(e.target)} °C</button>` : '');
    this.put('nt', this.noteHtml() || (why ? `<div class="msg">${icon(this.working ? 'progress-clock' : 'information-outline')}<span>${esc(why)}</span></div>` : info ? `<div class="sub" style="margin-top:10px;line-height:1.45">${esc(info)}</div>` : ''));
    clearTimeout(this.tick); if (this.m.busy && this.left) this.tick = setTimeout(() => this.later(0), 1000); }
  async extrude(d) { this.working = 'Checking the filament'; this.draw(); await this.lists(); this.working = null; if (this.why) return this.draw();
    const g = Math.round(this.goal), v = d > 0 ? Math.min(10, this.sp) : this.sp; this.heat = g; this.working = `${d > 0 ? 'Extruding' : 'Retracting'} ${this.mm} mm`; this.draw();
    await this.run(this.m.gcode(`M109 S${g}\nSAVE_GCODE_STATE NAME=_k2_ext\nM83\nG1 E${d * this.mm} F${v * 60}\nM400\nRESTORE_GCODE_STATE NAME=_k2_ext`)); this.heat = 0; this.working = null; this.later(0); }
  act(a, v) {
    if (a === 'st') return this.step(v);
    if (a === 'mm' || a === 'sp') { this[a] = +v; return this.draw(); }
    if (a === 'noff' && !this.m.busy) return void this.run(this.m.gcode('M104 S0'));
    if (a === 'ex' && !this.why) this.extrude(+v); }
}
/* ---------- machine: motion limits ---------- */
class K2MachineCard extends K2AdjCard {
  // limits from printer.cfg, read once per connection
  get lim() { return this.m.lim || { max_velocity: 800, max_accel: 20000, max_accel_to_decel: 20000, square_corner_velocity: 10 }; }
  async lists() { const s = await this.m.settings(); if (s && s.printer) this.m.lim = s.printer; this.later(0); }
  start() { super.start(); if (this.m && this.m.state === 'ready') this.lists(); }
  // the print file rewrites acceleration and corner speed all the time, so only Velocity can be changed during a print
  get F() { const t = this.m.s.toolhead || {}, L = this.lim, off = this.m.busy; return {
    ve: { n: 'Velocity', u: 'mm/s', st: 50, lo: 10, hi: L.max_velocity, d: 0, v: t.max_velocity, c: (x) => `SET_VELOCITY_LIMIT VELOCITY=${x}` },
    ac: { n: 'Acceleration', u: 'mm/s²', st: 500, lo: 100, hi: L.max_accel, d: 0, v: t.max_accel, off, c: (x) => `SET_VELOCITY_LIMIT ACCEL=${x}` },
    ad: { n: 'Accel to decel', u: 'mm/s²', st: 500, lo: 100, hi: L.max_accel_to_decel, d: 0, v: t.max_accel_to_decel, off, c: (x) => `SET_VELOCITY_LIMIT ACCEL_TO_DECEL=${x}` },
    sc: { n: 'Corner speed', u: 'mm/s', st: 1, lo: 1, hi: 20, d: 0, v: t.square_corner_velocity, off, c: (x) => `SET_VELOCITY_LIMIT SQUARE_CORNER_VELOCITY=${x}` } }; }
  css() { return super.css() + '.num input{width:50px}.ctl .num{width:112px;box-sizing:border-box}'; }
  frame() { return `<div id="adj">${this.rows()}</div><div id="rs"></div><div id="nt"></div>`; }
  draw() { const m = this.m, up = m.state === 'ready', dis = !up || this.locked, L = this.lim, t = m.s.toolhead || {}; this.$('adj').classList.toggle('off', dis); this.nums(dis);
    const slow = up && t.max_velocity < L.max_velocity, same = !slow && ['max_accel', 'max_accel_to_decel', 'square_corner_velocity'].every((k) => t[k] === L[k]);
    this.put('rs', `<button class="pill ${dis || (m.busy ? !slow : same) ? 'off' : ''} ${this.armed === 'rst' ? 'arm' : ''}" style="width:100%;margin-top:12px" data-a="rst">${this.armed === 'rst' ? 'Tap again to reset' : `Reset ${m.busy ? 'velocity' : 'to printer.cfg'}`}</button>`);
    const why = !up ? this.connText() : this.locked ? 'Unlock to change the velocity limit while printing' : '';
    this.put('nt', this.noteHtml() || `${why ? `<div class="msg">${icon('information-outline')}<span>${esc(why)}</span></div>` : ''}${!up ? '' : `<div class="sub" style="margin-top:10px;line-height:1.45">${slow ? `Velocity is limited to ${Math.round(t.max_velocity)} mm/s and stays that way for the next prints. ` : ''}${m.busy ? 'Acceleration and corner speed are set by the print file.' : 'The next print sets its own acceleration and corner speed.'}</div>`}`);
    clearTimeout(this.tick); if (m.busy && this.left) this.tick = setTimeout(() => this.later(0), 1000); }
  act(a, v) { if (a === 'st') return this.step(v); const m = this.m, L = this.lim; if (a !== 'rst' || m.state !== 'ready' || this.locked || !this.arm('rst')) return;
    this.run(m.gcode(`SET_VELOCITY_LIMIT VELOCITY=${L.max_velocity}${m.busy ? '' : ` ACCEL=${L.max_accel} ACCEL_TO_DECEL=${L.max_accel_to_decel} SQUARE_CORNER_VELOCITY=${L.square_corner_velocity}`}`)); }
}
/* ---------- heightmap: bed mesh in 3D or from the top, saved meshes, full bed leveling ---------- */
class K2MeshCard extends K2Base {
  constructor() { super(); this.pace = 2000; this.o = { top: false, src: 'mesh', flat: true, wire: true, bed: false, sc: 0 }; try { Object.assign(this.o, JSON.parse(localStorage.getItem('k2pc-mesh') || '{}')); } catch (e) { /* private mode */ } this.az = -0.6; this.el = 0.75; this.bt = 70; }
  css() { return `
.grp button{font-size:12px}.two{display:flex;gap:8px;margin-top:8px}.st{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;text-align:center;margin-bottom:8px}.st span{display:block;color:var(--mut);font-size:12px;margin-bottom:3px}.st b{font-weight:500;font-size:13px}
canvas{display:block;width:100%;touch-action:pan-y;cursor:grab;border-radius:12px}.lg{display:flex;align-items:center;gap:8px;width:100%;font-size:12px;font-weight:400;color:var(--mut);height:28px}.lg i{flex:1;height:8px;border-radius:4px;background:linear-gradient(90deg,#4E92D0,#7B838B,#D6504A)}
.sh{width:100%;text-align:left;height:40px;font-size:14px}.ls{border-top:1px solid var(--ln);margin-top:12px;padding-top:4px}.ls+.ls{margin-top:4px}.pr{display:flex;align-items:center;gap:8px;padding:5px 0}.pr>button:first-child{flex:1;text-align:left;font-weight:400;line-height:1.4;min-width:0}.pr .pill{flex:none;height:36px}
#nm{box-sizing:border-box;flex:1;min-width:0;height:40px;border-radius:12px;border:1px solid var(--ln);background:rgba(0,0,0,.22);color:var(--primary-text-color);padding:0 12px;font-size:14px;font-family:inherit;outline:0}`; }
  frame() { return '<div id="top"></div><canvas id="cv" height="250"></canvas><div id="ct"></div><div id="nt"></div><div id="pf"></div><div id="sv" class="two" style="display:none"><input id="nm" maxlength="30" placeholder="Name to save this mesh" aria-label="Mesh name"><button class="pill" data-a="save" style="flex:none;padding:0 16px">Save</button></div><div id="lv"></div>'; }
  ready() {
    const c = this.$('cv'); let d = null; const at = (e) => { const b = c.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
    c.addEventListener('pointerdown', (e) => { d = { x: e.clientX, y: e.clientY, az: this.az, el: this.el, mv: false }; });
    c.addEventListener('pointermove', (e) => { if (!d) { if (e.pointerType === 'mouse') { this.pick = at(e); this.paint(); } return; }
      const dx = e.clientX - d.x, dy = e.clientY - d.y; if (!d.mv && Math.hypot(dx, dy) < 6) return; if (!d.mv) { d.mv = true; try { c.setPointerCapture(e.pointerId); } catch (x) { /* gone */ } } if (this.o.top) return;
      this.pick = null; this.az = d.az + dx * 0.01; if (e.pointerType === 'mouse') this.el = Math.max(0.15, Math.min(1.45, d.el + dy * 0.008)); this.paint(); });
    c.addEventListener('pointerup', (e) => { if (d && !d.mv) { this.pick = at(e); this.paint(); } d = null; }); c.addEventListener('pointercancel', () => { d = null; });
    c.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse' && !d) { this.pick = null; this.paint(); } });
    this.ro = new ResizeObserver(() => this.paint()); this.ro.observe(c);
    this.$('nm').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/[^\w-]/g, '_'); });
  }
  // mesh on screen: the active one, or a saved one picked from the list (looking does not load it)
  get mesh() { const b = this.m.s.bed_mesh; if (!b) return null; const P = b.profiles || {}, q = this.sel && this.sel !== b.profile_name && P[this.sel];
    if (q) { const k = q.mesh_params; return { n: this.sel, z: q.points, p: q.points, a: [+k.min_x, +k.min_y], b: [+k.max_x, +k.max_y], act: false }; }
    const p = b.probed_matrix || [], z = b.mesh_matrix || []; if (!p.length || !p[0].length) return null;
    return { n: b.profile_name || 'Not saved', z: this.o.src === 'probed' || !z.length || !z[0].length ? p : z, p, a: b.mesh_min, b: b.mesh_max, act: true }; }
  draw() {
    const m = this.m, up = m.state === 'ready', g = this.mesh, o = this.o, b = m.s.bed_mesh || {}, sg = (v) => `${v > 0 ? '+' : ''}${v.toFixed(3)}`, stop = !up || m.busy || !!this.working;
    const f = g ? g.p.flat() : [], c = (l, x) => `<div><span>${l}</span><b>${x}</b></div>`;
    this.put('top', g ? `<div class="st">${c('Range', (Math.max(...f) - Math.min(...f)).toFixed(3))}${c('Highest', sg(Math.max(...f)))}${c('Lowest', sg(Math.min(...f)))}${c('Points', `${g.p[0].length} × ${g.p.length}`)}</div>` : `<div class="sub" style="padding:6px 0 10px">${esc(up ? 'No mesh loaded. Each print measures its own area before it starts.' : this.connText())}</div>`);
    this.$('cv').style.display = g ? '' : 'none';
    const seg = (xs) => `<div class="grp">${xs.map(([a, v, l, on]) => `<button data-a="${a}" data-v="${v}" class="${on ? 'on' : ''}" aria-pressed="${!!on}">${l}</button>`).join('')}</div>`, lim = g ? this.lim(g) : 0;
    this.put('ct', !g ? '' : `<button class="lg" data-a="sc" aria-label="Change the scale"><span>-${lim.toFixed(2)}</span><i></i><span>+${lim.toFixed(2)} mm</span><span style="color:#8CC4EE">${o.sc ? 'Fixed' : 'Auto'} scale</span></button><div id="pk" class="sub" style="min-height:18px;margin:2px 0 4px"></div>
<div class="two">${seg([['top', 0, '3D', !o.top], ['top', 1, 'Top', o.top]])}${seg([['src', 'mesh', 'Mesh', o.src === 'mesh'], ['src', 'probed', 'Probed', o.src === 'probed']])}</div><div class="two">${seg([['tg', 'flat', 'Flat', o.flat], ['tg', 'wire', 'Wireframe', o.wire], ['tg', 'bed', 'Whole bed', o.bed]])}</div>`);
    this.put('nt', this.noteHtml() || (this.working ? `<div class="msg">${icon('progress-clock')}<span>${esc(this.working)}</span></div>` : ''));
    const P = b.profiles || {}, names = Object.keys(P), dis = stop ? 'off' : '';
    this.put('pf', !up ? '' : `<div class="ls"><button class="row sh" data-a="opn" data-v="pf" aria-expanded="${!!this.pf}"><span style="flex:1">Saved meshes</span><span class="sub">${names.length}</span>${icon('chevron-down', this.pf ? '' : 'transform:rotate(-90deg)')}</button>${!this.pf ? '' : names.map((n, i) => { const q = P[n].points.flat(), act = n === b.profile_name; return `<div class="pr"><button data-a="see" data-v="${i}"><span class="n" style="display:block;${g && g.n === n ? 'color:#8CC4EE' : ''}">${esc(n)}${act ? ' (active)' : ''}</span><span class="sub">${P[n].points[0].length} × ${P[n].points.length}, range ${(Math.max(...q) - Math.min(...q)).toFixed(3)}</span></button>${act ? '' : `<button class="pill ${dis}" data-a="load" data-v="${i}">Load</button>`}<button class="pill ${dis} ${this.armed === 'del' + i ? 'arm' : ''}" data-a="del" data-v="${i}" aria-label="Delete ${esc(n)}">${this.armed === 'del' + i ? 'Delete?' : icon('delete-outline')}</button></div>`; }).join('')}</div>`);
    this.names = names; const sv = this.$('sv'); sv.style.display = up && this.pf && g && g.act ? '' : 'none'; sv.classList.toggle('off', stop);
    this.put('lv', !up || !this.canLevel ? '' : `<div class="ls"><button class="row sh" data-a="opn" data-v="lv" aria-expanded="${!!this.lv}"><span style="flex:1">Level the bed</span>${icon('chevron-down', this.lv ? '' : 'transform:rotate(-90deg)')}</button>${!this.lv ? '' : `${m.busy ? `<div class="msg" style="margin:0 0 10px">${icon('lock-outline')}<span>Locked while printing</span></div>` : ''}<div class="${dis}"><div class="lb" style="display:flex;align-items:center;gap:10px"><span class="sub" style="width:72px;flex:none">Bed, °C</span>${seg([[ 'bt', 55, '55 PLA', this.bt === 55], ['bt', 70, '70 PETG', this.bt === 70], ['bt', 105, '105 ASA/ABS', this.bt === 105]])}</div><div class="two"><button class="pill ${this.armed === 'clr' ? 'arm' : ''}" data-a="clr">${this.armed === 'clr' ? 'Tap again' : 'Clear mesh'}</button><button class="pill ${this.armed === 'lev' ? 'arm' : 'go'}" data-a="lev">${this.armed === 'lev' ? 'Tap to start' : 'Level bed'}</button></div><div class="sub" style="margin-top:10px;line-height:1.45">Heats, homes and measures the whole bed (9 × 9), then saves it as default. Leave the plate on and empty. A print still measures its own area at the start.</div></div>`}</div>`);
    this.paint();
  }
  lim(g) { if (this.o.sc) return this.o.sc; const k = Math.max(0.02, ...g.p.flat().map(Math.abs)); return Math.ceil(k * 50) / 50; }
  col(v, L, al = 1) { const k = Math.max(-1, Math.min(1, v / L)), A = [123, 131, 139], B = k < 0 ? [78, 146, 208] : [214, 80, 74], q = Math.abs(k); return `rgba(${A.map((x, i) => Math.round(x + (B[i] - x) * q)).join(',')},${al})`; }
  paint() {
    const c = this.$('cv'), g = this.m && this.mesh, o = this.o, w = c.clientWidth; if (!g || !w) return;
    const h = o.top ? 270 : 250, dpr = Math.min(3, window.devicePixelRatio || 1), W = Math.round(w * dpr), H = Math.round(h * dpr); if (c.width !== W || c.height !== H) { c.width = W; c.height = H; } c.style.height = h + 'px';
    const x = c.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, w, h); x.lineJoin = 'round'; x.font = '11px Roboto, sans-serif';
    const tx = (this.m.s.toolhead || {}).axis_maximum || [300, 300], BX = Math.floor(tx[0] / 10) * 10, BY = Math.floor(tx[1] / 10) * 10, lo = o.bed ? [0, 0] : g.a, hi = o.bed ? [BX, BY] : g.b;
    const mx = (lo[0] + hi[0]) / 2, my = (lo[1] + hi[1]) / 2, span = Math.max(hi[0] - lo[0], hi[1] - lo[1]) || 1, L = this.lim(g), az = o.top ? 0 : this.az, el = o.top ? Math.PI / 2 : this.el, sa = Math.sin(az), ca = Math.cos(az), se = Math.sin(el), ce = Math.cos(el);
    const raw = (X, Y, Z) => { const a = (X - mx) / span, b = -(Y - my) / span, z = (Z / L) * 0.22; return [a * ca - b * sa, (a * sa + b * ca) * se - z * ce, a * sa + b * ca]; };
    const cs = [[lo[0], lo[1]], [hi[0], lo[1]], [hi[0], hi[1]], [lo[0], hi[1]]], ex = cs.flatMap((q) => [raw(q[0], q[1], L), raw(q[0], q[1], -L)]), x0 = Math.min(...ex.map((q) => q[0])), x1 = Math.max(...ex.map((q) => q[0])), y0 = Math.min(...ex.map((q) => q[1])), y1 = Math.max(...ex.map((q) => q[1]));
    const k = Math.min((w - 76) / (x1 - x0), (h - 44) / (y1 - y0)), P = (X, Y, Z) => { const q = raw(X, Y, Z); return [w / 2 + (q[0] - (x0 + x1) / 2) * k, h / 2 + (q[1] - (y0 + y1) / 2) * k, q[2]]; };
    const poly = (pts, fill, st, lw = 1) => { x.beginPath(); pts.forEach((q, i) => (i ? x.lineTo(q[0], q[1]) : x.moveTo(q[0], q[1]))); x.closePath(); if (fill) { x.fillStyle = fill; x.fill(); } if (st) { x.strokeStyle = st; x.lineWidth = lw; x.stroke(); } };
    const base = o.top ? 0 : -L, fr = cs.map((q) => P(q[0], q[1], base)); poly(fr, 'rgba(225,228,232,.03)', 'rgba(225,228,232,.18)');
    const R = g.z.length, C = g.z[0].length, gx = (j) => g.a[0] + ((g.b[0] - g.a[0]) * j) / (C - 1 || 1), gy = (i) => g.a[1] + ((g.b[1] - g.a[1]) * i) / (R - 1 || 1), V = g.z.map((r, i) => r.map((z, j) => P(gx(j), gy(i), z)));
    const cells = []; for (let i = 0; i < R - 1; i++) for (let j = 0; j < C - 1; j++) { const q = [V[i][j], V[i][j + 1], V[i + 1][j + 1], V[i + 1][j]]; cells.push({ q, z: (g.z[i][j] + g.z[i][j + 1] + g.z[i + 1][j + 1] + g.z[i + 1][j]) / 4, d: q.reduce((a, p) => a + p[2], 0) }); }
    cells.sort((a, b) => a.d - b.d); const cell = (s) => { const f = this.col(s.z, L); poly(s.q, f, o.wire ? 'rgba(18,20,23,.6)' : f, o.wire ? 0.9 : 0.6); };
    if (o.flat && !o.top) { cells.filter((s) => s.z < 0).forEach(cell); poly([[g.a[0], g.a[1]], [g.b[0], g.a[1]], [g.b[0], g.b[1]], [g.a[0], g.b[1]]].map((q) => P(q[0], q[1], 0)), 'rgba(225,228,232,.16)', 'rgba(225,228,232,.5)'); cells.filter((s) => s.z >= 0).forEach(cell); } else cells.forEach(cell);
    // labels: corner coordinates and the front edge
    x.fillStyle = '#A0A5AB'; const cen = [w / 2, h / 2]; cs.forEach((q, i) => { const p = fr[i], s = `${Math.round(q[0])}, ${Math.round(q[1])}`, tw = x.measureText(s).width; const by = !o.top && o.flat && p[1] < cen[1] ? Math.min(p[1], P(q[0], q[1], 0)[1]) : p[1]; x.fillText(s, Math.max(1, Math.min(w - tw - 1, p[0] < cen[0] ? p[0] - tw - 5 : p[0] + 5)), Math.max(11, Math.min(h - 3, p[1] < cen[1] ? by - 4 : by + 13))); });
    const fm = [(fr[0][0] + fr[1][0]) / 2, (fr[0][1] + fr[1][1]) / 2]; x.fillStyle = '#8CC4EE'; x.textAlign = 'center'; const dy = fm[1] < cen[1] ? -5 : 14; x.fillText('Front', fm[0], Math.min(h - 3, Math.max(11, fm[1] + dy))); x.textAlign = 'left';
    let txt = o.top ? 'Tap a point to read it' : 'Drag to rotate, tap a point to read it';
    if (this.pick) { let bst = null; V.forEach((r, i) => r.forEach((p, j) => { const d = Math.hypot(p[0] - this.pick[0], p[1] - this.pick[1]) - p[2] * 2; if (!bst || d < bst.d) bst = { d, p, i, j }; })); if (bst.d < 40) { x.beginPath(); x.arc(bst.p[0], bst.p[1], 5, 0, 7); x.fillStyle = '#E2E4E7'; x.fill(); x.strokeStyle = '#1F2226'; x.lineWidth = 2; x.stroke(); const z = g.z[bst.i][bst.j]; txt = `X ${Math.round(gx(bst.j))}  Y ${Math.round(gy(bst.i))}:  ${z > 0 ? '+' : ''}${z.toFixed(3)} mm`; } }
    const pk = this.$('pk'); if (pk) pk.textContent = `${g.act ? '' : `Saved mesh "${g.n}", not loaded. `}${txt}`;
  }
  // full bed leveling only where the printer has Creality's BED_LEVELING; CXSAVE_CONFIG saves without a restart on the K2
  async lists() { const h = await this.m.help(); this.canLevel = h.includes('BED_LEVELING'); this.saveCmd = h.includes('CXSAVE_CONFIG') ? 'CXSAVE_CONFIG' : 'SAVE_CONFIG'; this.later(0); }
  start() { super.start(); if (this.m && this.m.state === 'ready') this.lists(); }
  keep() { try { localStorage.setItem('k2pc-mesh', JSON.stringify(this.o)); } catch (e) { /* private mode */ } this.draw(); }
  async work(label, code) { this.working = label; this.draw(); await this.run(this.m.gcode(code)); this.working = null; this.later(0); }
  async act(a, v) {
    const o = this.o, m = this.m;
    if (a === 'top') { o.top = v === '1'; this.pick = null; return this.keep(); }
    if (a === 'src') { o.src = v; this.pick = null; return this.keep(); }
    if (a === 'tg') { o[v] = !o[v]; this.pick = null; return this.keep(); }
    if (a === 'sc') { const q = [0, 0.25, 0.5]; o.sc = q[(q.indexOf(o.sc) + 1) % 3]; return this.keep(); }
    if (a === 'opn') { this[v] = !this[v]; return this.draw(); }
    if (a === 'bt') { this.bt = +v; return this.draw(); }
    const n = this.names && this.names[+v];
    if (a === 'see') { this.sel = this.sel === n ? null : n; this.pick = null; return this.draw(); }
    if (m.state !== 'ready' || m.busy || this.working) return;
    if (a === 'load') { this.sel = null; return void this.work(`Loading ${n}`, `BED_MESH_PROFILE LOAD="${n}"`); }
    if (a === 'del') { if (await this.sure('🗑️ Delete this mesh?', `The saved mesh <b>${esc(n)}</b> is removed.`, 'Delete', true) && !m.busy) { this.sel = null; this.work(`Deleting ${n}`, `BED_MESH_PROFILE REMOVE="${n}"\n${this.saveCmd || 'SAVE_CONFIG'}`); } return; }
    if (a === 'save') { const i = this.$('nm'), s = i.value.trim(); if (!s) return this.say('Type a name first'); i.value = ''; return void this.work(`Saving ${s}`, `BED_MESH_PROFILE SAVE="${s}"\n${this.saveCmd || 'SAVE_CONFIG'}`); }
    if (a === 'clr') { if (await this.sure('🧹 Clear the mesh?', 'The loaded mesh stops being used until one is loaded again.', 'Clear') && !m.busy) this.work('Clearing the mesh', 'BED_MESH_CLEAR'); return; }
    // leftover objects of the last print would shrink the measured area. At the end (or on an error) the nozzle goes off and the bed goes back to what it was
    if (a === 'lev' && await this.sure('📐 Measure a new mesh?', 'The printer heats and probes the bed. This takes a few minutes.', 'Measure') && !m.busy) { const off = `M104 S0\nM140 S${(m.s.heater_bed || {}).target || 0}`; this.sel = null;
      this.work('Leveling the bed. This takes several minutes.', `EXCLUDE_OBJECT_DEFINE RESET=1\nBED_LEVELING BED_TEMP=${this.bt} EXTRUDER_TEMP=150\n${off}`).then(() => { if (m.state === 'ready' && !m.busy && (m.s.extruder || {}).target > 0) m.gcode(off).catch(() => {}); }); }
  }
}
/* ---------- Spoolman: spool in use + all spools (read only, through Moonraker) ---------- */
class K2SpoolCard extends K2Base {
  constructor() { super(); this.pace = 5000; this.spools = null; this.act_id = null; try { this.all = localStorage.getItem('k2pc-spools') === 'on'; } catch (e) { this.all = false; } }
  css() { return `
.top{display:flex;gap:14px;align-items:center}.rg{width:68px;flex:none}.rg svg{display:block;width:68px}.rg svg text{fill:var(--primary-text-color);font-size:23px;font-weight:500;text-anchor:middle;font-family:inherit}
.sh{width:100%;text-align:left;height:40px;font-size:14px}.ln{margin-top:4px;line-height:1.3}
.gh{display:flex;align-items:center;gap:10px;font-size:12px;font-weight:500;color:#8CC4EE;margin:14px 0 6px}.gh::after{content:'';flex:1;height:2px;border-radius:2px;background:rgba(91,155,216,.45)}.sh+.gh{margin-top:4px}
.sp{display:flex;align-items:center;gap:10px;width:100%;text-align:left;padding:9px 8px;border-radius:10px;font-weight:400;line-height:1.35}.sp.on{background:rgba(91,155,216,.14)}.sp .w{text-align:right;flex:none;width:64px}
.mb{height:4px;border-radius:3px;background:var(--in);margin-top:5px;overflow:hidden}.mb div{height:4px;border-radius:3px}.ls{border-top:1px solid var(--ln);margin:12px 0 -8px;padding-top:4px}
.tag{font-size:11px;font-weight:500;color:#8CC4EE;background:rgba(91,155,216,.2);border-radius:8px;padding:3px 7px;white-space:nowrap}`; }
  frame() { return '<div id="nt"></div><div id="body"></div>'; }
  start() { super.start(); clearInterval(this.poll); this.poll = setInterval(() => { if (!document.hidden && this.m.state === 'ready') this.lists(); }, 60000); if (this.m && this.m.state === 'ready') this.lists(); }
  disconnectedCallback() { super.disconnectedCallback(); clearInterval(this.poll); }
  async lists() {
    try {
      const st = await this.m.rpc('server.spoolman.status'), sp = await this.m.spoolList(true);
      this.act_id = st.spool_id; this.spools = sp; this.err = null;
    } catch (e) { this.err = /method not found|not found/i.test(e.message) ? 'Moonraker has no Spoolman link. Add a [spoolman] section with your Spoolman address to moonraker.conf.' : /spoolman/i.test(e.message) ? e.message : 'Spoolman did not answer'; }
    this.later(0);
  }
  info(s) { const f = s.filament || {}, full = s.initial_weight || f.weight || 0, left = Math.max(0, s.remaining_weight || 0), pc = full ? Math.min(1, left / full) : 0;
    const hex = (f.multi_color_hexes || f.color_hex || '888888').split(',').map((x) => '#' + x.replace(/[^0-9a-f]/gi, '').slice(0, 6));
    return { f, left, pc, full, hex, bg: hex.length > 1 ? `linear-gradient(135deg,${hex.join(',')})` : hex[0], vendor: (f.vendor || {}).name || 'No vendor', tone: pc <= 0.1 ? '#D6504A' : pc <= 0.25 ? '#C9932E' : '#4E92D0' }; }
  order(s) { return slotNo(s); }
  draw() {
    this.put('nt', this.noteHtml());
    if (!this.spools) { this.put('body', `<div class="sub">${esc(this.connText() || this.err || 'Loading spools')}</div>`); return; }
    if (!this.spools.length) { this.put('body', '<div class="sub">No spools in Spoolman yet</div>'); return; }
    const list = [...this.spools].sort((a, b) => this.order(a) - this.order(b) || String(a.location || '~').localeCompare(String(b.location || '~')) || a.id - b.id), s = list.find((x) => x.id === this.sel) || list.find((x) => x.id === this.act_id) || list[0], i = this.info(s), C = 2 * Math.PI * 44;
    const dt = (x) => (x ? new Date(x).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '--');
    const len = (x) => (x.remaining_length == null ? '--' : `${Math.round(x.remaining_length / 1000)} m`);
    // every CFS slot gets a row, even with no spool in it
    const rows = [...list, ...(allSlots(this.m.s.box) || []).map((x) => x.n).filter((n) => !list.some((x) => this.order(x) === n)).map((n) => ({ empty: true, id: -n, location: `Slot ${n}` }))].sort((a, b) => this.order(a) - this.order(b) || a.id - b.id);
    this.put('body', `${this.err ? `<div class="msg warn" style="margin:0 0 10px">${icon('alert-circle-outline')}${esc(this.err)}</div>` : ''}<div class="top"><div class="rg"><svg viewBox="0 0 104 104" role="img" aria-label="${Math.round(i.pc * 100)} % left"><circle cx="52" cy="52" r="44" fill="none" stroke="rgba(225,228,232,.1)" stroke-width="10"/><circle cx="52" cy="52" r="44" fill="none" stroke="${i.tone}" stroke-width="10" stroke-linecap="round" stroke-dasharray="${(C * i.pc).toFixed(1)} ${C.toFixed(1)}" transform="rotate(-90 52 52)"/><text x="52" y="60">${Math.round(i.pc * 100)}%</text></svg></div>
<div style="flex:1;min-width:0"><div class="row">${reelOf(s, 26)}<span class="n" style="font-weight:500;font-size:15px;line-height:1.3">${esc(i.f.name || 'Unnamed')}</span>${s.id === this.act_id ? '<span class="tag">In use</span>' : ''}</div>
<div class="ln"><b style="font-weight:500">${kg(i.left)}</b> <span class="sub">of ${kg(i.full)} ·${len(s)} · ${esc(i.f.material || '--')} · ${esc(s.location || 'No location')}</span></div>
<div class="sub ln">#${s.id} | ${esc(i.vendor)} · ${s.first_used ? `used ${dt(s.first_used)} to ${dt(s.last_used)}` : 'never used'}</div></div></div>
<div class="ls"><button class="row sh" data-a="all" aria-expanded="${this.all}"><span style="flex:1">All spools</span><span class="sub">${list.length}</span>${icon('chevron-down', this.all ? '' : 'transform:rotate(-90deg)')}</button>${!this.all ? '' : rows.map((x, k) => { const g = (y) => (this.order(y) < 9 ? 'In the printer' : y.location || 'No location'), hd = !k || g(rows[k - 1]) !== g(x) ? `<div class="gh"><span>${esc(g(x))}</span></div>` : ''; if (x.empty) return `${hd}<div class="sp em">${reelSvg(null, null, 28)}<span style="flex:1" class="sub">${esc(x.location)} · Empty</span></div>`; const n = this.info(x); return `${hd}<button class="sp ${x.id === s.id ? 'on' : ''}" data-a="sel" data-v="${x.id}">${reelOf(x, 28)}<span style="flex:1;min-width:0"><span class="n" style="display:block">${esc(n.f.name || 'Unnamed')}</span><span class="sub">#${x.id} · ${esc(n.f.material || '--')} · ${esc(x.location || 'Not set')}</span></span>${x.id === this.act_id ? icon('printer-3d-nozzle', 'color:#6DB0E0') : ''}<span class="w">${kg(n.left)}<div class="mb"><div style="width:${(n.pc * 100).toFixed(0)}%;background:${n.tone}"></div></div></span></button>`; }).join('') + '<div style="height:8px"></div>'}</div>`);
  }
  act(a, v) { if (a === 'all') { this.all = !this.all; if (!this.all) this.sel = null; try { localStorage.setItem('k2pc-spools', this.all ? 'on' : 'off'); } catch (e) { /* private mode */ } this.draw(); } else if (a === 'sel') { this.sel = +v === this.act_id ? null : +v; this.draw(); } }
}
/* ---------- Temperature graph: data comes from Home Assistant's own history, not from the printer ---------- */
// the lines of the graph: [label, colour, temperature sensor, target number], from the card's temperature entities
const TEMP_KEYS = [['nozzle', 'Nozzle', '#D6504A'], ['bed', 'Bed', '#C9932E'], ['chamber', 'Chamber', '#4E92D0'], ['mcu', 'MCU', '#3FAF7A']];
const tempLines = (t) => TEMP_KEYS.filter(([k]) => t && t[k]).map(([k, n, c]) => [n, c, t[k], (k !== 'mcu' && t[k + '_target']) || null]);
// label, hours, x tick (s); all use raw history (a 4th value true = 5 min averages)
const RANGES = [['5 min', 1 / 12, 60], ['30 min', 0.5, 600], ['1 h', 1, 900]];
class K2TempCard extends K2Base {
  get T() { return tempLines(this.cfg.temps); }
  constructor() { super(); this.noMoon = true; this.rg = 1; this.hide = {}; this.d = null; this.seq = 0;
    try { this.open = localStorage.getItem('k2pc-temps') !== 'off'; } catch (e) { this.open = true; }
    this.vis = () => { if (!document.hidden) this.load(); }; }
  css() { return `
.sh{width:100%;text-align:left;height:24px;font-size:14px}.lgd{display:grid;grid-template-columns:repeat(var(--n,4),minmax(0,1fr));gap:6px;margin-top:10px}.lgd button{text-align:left;background:var(--in);border-radius:10px;padding:8px;line-height:1.35}.lgd .sub{display:block}.lgd .no{opacity:.45}.lgd .k{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--mut);font-weight:400}.lgd .k i{width:10px;height:3px;border-radius:2px}.lgd b{font-weight:500;font-size:14px}
.seg{display:flex;gap:6px;margin-top:8px}.seg button{flex:1;height:34px;border-radius:10px;background:var(--in);font-size:12px}.seg .on{background:rgba(91,155,216,.25);color:#8CC4EE}
svg.ch{display:block;width:100%;margin-top:10px;touch-action:pan-y;cursor:crosshair}svg.ch text{fill:var(--mut);font-size:11px;font-family:inherit}`; }
  frame() { return '<div id="hd"></div><div id="lg"></div><div id="pl"></div><div id="ft"></div>'; }
  ready() {
    const p = this.$('pl'), at = (e) => { const s = p.querySelector('svg'); if (!s) return; const b = s.getBoundingClientRect(); this.hx = Math.max(34, Math.min(360, ((e.clientX - b.left) / b.width) * 360)); clearTimeout(this.hT); this.draw(); };
    p.addEventListener('pointermove', at); p.addEventListener('pointerdown', at);
    p.addEventListener('pointerleave', (e) => { clearTimeout(this.hT); this.hT = setTimeout(() => { this.hx = null; this.draw(); }, e.pointerType === 'mouse' ? 0 : 4000); });
  }
  set hass(h) {
    const old = this._h; this._h = h; if (!old) { this.load(); return; }
    if (!this.d) return;
    let ch = false; const now = Date.now();
    this.T.forEach(([, , s, t], i) => [s, t].forEach((id, k) => { if (id && h.states[id] !== old.states[id]) { ch = true; if (k || !RANGES[this.rg][3]) this.d[i][k ? 't' : 'v'].push([now, this.num(h.states[id])]); } }));
    if (ch) this.later(3000);
  }
  num(s) { const v = s ? parseFloat(s.state === undefined ? s.s : s.state) : NaN; return isFinite(v) ? v : null; }
  start() { super.start(); clearInterval(this.poll); this.poll = setInterval(() => { if (!document.hidden && Date.now() - this.at > 300000) this.load(); }, 30000); document.addEventListener('visibilitychange', this.vis); if (this._h) this.load(); }
  disconnectedCallback() { super.disconnectedCallback(); clearInterval(this.poll); clearTimeout(this.hT); document.removeEventListener('visibilitychange', this.vis); }
  async load() {
    if (!this._h || !this.built || !this.open || !this.T.length) return;
    const q = ++this.seq, hist = (ids, t0) => this._h.callWS({ type: 'history/history_during_period', start_time: t0, end_time: new Date().toISOString(), entity_ids: ids, minimal_response: true, no_attributes: true, significant_changes_only: false });
    this.at = Date.now();
    try {
      const t0 = new Date(Date.now() - RANGES[this.rg][1] * 3600000).toISOString(), S = this.T.map((x) => x[2]), T = this.T.map((x) => x[3]), TI = T.filter(Boolean);
      const row = (a) => (a || []).map((x) => [x.lu * 1000, this.num(x)]);
      let v, t;
      if (!RANGES[this.rg][3]) { const a = await hist([...S, ...TI], t0); v = S.map((s) => row(a[s])); t = T.map((s) => row(a[s])); } else {
        const [a, b] = await Promise.all([this._h.callWS({ type: 'recorder/statistics_during_period', start_time: t0, statistic_ids: S, period: '5minute', types: ['mean'] }), hist(TI, t0)]);
        v = S.map((s) => { const o = []; (a[s] || []).forEach((x) => { if (o.length && x.start - o[o.length - 1][0] > 400000) o.push([o[o.length - 1][0] + 150000, null]); o.push([x.start + 150000, x.mean]); }); return o; }); t = T.map((s) => row(b[s]));
      }
      if (q !== this.seq) return;
      this.d = this.T.map((x, i) => ({ v: v[i], t: t[i] })); this.err = null;
    } catch (e) { if (q !== this.seq) return; this.err = 'Home Assistant did not return the history'; }
    this.later(0);
  }
  draw() {
    this.put('hd', `<button class="row sh" data-a="open" aria-expanded="${this.open}">${icon('chart-line')}<span style="flex:1">Temperature graph</span>${icon('chevron-down', this.open ? '' : 'transform:rotate(-90deg)')}</button>`);
    if (!this.open) { ['lg', 'pl', 'ft'].forEach((x) => this.put(x, '')); return; }
    if (!this.T.length) { this.put('lg', ''); this.put('pl', '<div class="sub" style="padding:14px 0">Pick the temperature sensors in the card editor (Printer, Temperatures).</div>'); this.put('ft', ''); return; }
    if (!this.d) { this.put('lg', ''); this.put('pl', `<div class="sub" style="padding:14px 0">${this.err || 'Loading history'}</div>`); this.put('ft', ''); return; }
    const W = 360, H = 150, x0 = 34, y0 = 8, t1 = Date.now(), t0 = t1 - RANGES[this.rg][1] * 3600000, st = this._h.states, X = (t) => x0 + ((t - t0) / (t1 - t0)) * (W - x0);
    const S = this.T.map(([n, c, s, tg], i) => {
      const cut = (a) => { const k = a.findIndex((p) => p[0] >= t0); const j = k < 0 ? a.length - 1 : k - 1; return (j > 0 ? a.splice(0, j) : 0, a); };
      const v = [...cut(this.d[i].v), [t1, this.num(st[s])]], t = [...cut(this.d[i].t), [t1, this.num(st[tg])]];
      return { n, c, v, t, on: !this.hide[n] };
    });
    const on = S.filter((s) => s.on), all = on.flatMap((s) => [...s.v, ...s.t.filter((p) => p[1] > 0)]).map((p) => p[1]).filter((x) => x != null);
    let lo = 0, hi = all.length ? Math.max(...all) : 100;
    if (on.length === 1 && all.length) { lo = Math.min(...all); const pad = Math.max(1, (hi - lo) * 0.12); lo = Math.max(0, lo - pad); hi += pad; }
    const raw = (hi - lo) / 3, e = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 5, 10].find((k) => k * e >= raw) * e; lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
    const Y = (v) => y0 + H - ((v - lo) / (hi - lo)) * H, f = (x) => x.toFixed(1);
    const line = (a) => { let o = '', pen = false, px = -9; a.forEach(([t, v], i) => { if (v == null) { pen = false; return; } const x = X(Math.max(t, t0)); if (pen && x - px < 0.8 && i < a.length - 1) return; o += `${pen ? 'L' : 'M'}${f(x)} ${f(Y(v))}`; pen = true; px = x; }); return o; };
    const steps = (a) => { let o = '', q = null; a.forEach(([t, v]) => { const x = f(X(Math.max(t, t0))); if (q) o += `H${x}`; if (v > 0) { o += q ? `V${f(Y(v))}` : `M${x} ${f(Y(v))}`; q = v; } else q = null; }); return o; };
    const grid = []; for (let v = lo; v <= hi + step / 2; v += step) grid.push(`<path d="M${x0} ${f(Y(v))}H${W}" stroke="rgba(225,228,232,${v === lo ? 0.2 : 0.07})"/><text x="${x0 - 6}" y="${f(Y(v) + 4)}" text-anchor="end">${+v.toFixed(1)}°</text>`);
    const gap = RANGES[this.rg][2] * 1000, off = new Date().getTimezoneOffset() * 60000, xs = [];
    for (let t = Math.ceil((t0 - off) / gap) * gap + off; t < t1; t += gap) { const x = X(t); if (x < x0 + 8 || x > W - 4) continue; const w = x > W - 24; xs.push(`<text x="${w ? W : f(x)}" y="${y0 + H + 17}" text-anchor="${w ? 'end' : 'middle'}">${RANGES[this.rg][3] ? new Date(t).toLocaleTimeString('en-US', { hour: 'numeric' }) : clock(t)}</text>`); }
    const ht = this.hx == null ? null : t0 + ((this.hx - x0) / (W - x0)) * (t1 - t0), at = (a, t) => { let r = null; for (const p of a) { if (p[0] > t) break; r = p[1]; } return r; };
    const cur = S.map((s) => (ht == null ? s.v[s.v.length - 1][1] : at(s.v, ht)));
    this.put('lg', `<div class="lgd" style="--n:${Math.max(2, S.length)}">${S.map((s, i) => { const tg = ht == null ? s.t[s.t.length - 1][1] : at(s.t, ht); return `<button data-a="tg" data-v="${s.n}" class="${s.on ? '' : 'no'}" aria-pressed="${s.on}"><span class="k"><i style="background:${s.c}"></i>${s.n}</span><b>${cur[i] == null ? '--' : cur[i].toFixed(1) + '°'}</b><span class="sub">${!this.T[i][3] ? 'Board' : tg > 0 ? 'of ' + Math.round(tg) + '°' : 'Off'}</span></button>`; }).join('')}</div>`);
    this.put('pl', `<svg class="ch" viewBox="0 0 ${W} ${H + 30}" role="img" aria-label="Nozzle, bed, chamber and board temperature, last ${RANGES[this.rg][0]}">${grid.join('')}${xs.join('')}${on.map((s) => `<path d="${steps(s.t)}" fill="none" stroke="${s.c}" stroke-width="1" stroke-dasharray="3 4" opacity=".75"/><path d="${line(s.v)}" fill="none" stroke="${s.c}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`).join('')}${ht == null ? '' : `<path d="M${f(this.hx)} ${y0}V${y0 + H}" stroke="rgba(225,228,232,.45)"/>${S.map((s, i) => (s.on && cur[i] != null ? `<circle cx="${f(this.hx)}" cy="${f(Y(cur[i]))}" r="4" fill="${s.c}" stroke="#1F2226" stroke-width="2"/>` : '')).join('')}`}</svg>`);
    this.put('ft', `<div class="row" style="justify-content:space-between;margin-top:2px"><span class="sub">${ht == null ? (this.err || (RANGES[this.rg][3] ? '5 min averages, dashed = target' : 'Dashed = target')) : clock(ht)}</span></div><div class="seg">${RANGES.map((x, i) => `<button data-a="rg" data-v="${i}" class="${i === this.rg ? 'on' : ''}">${x[0]}</button>`).join('')}</div>`);
  }
  act(a, v) {
    if (a === 'open') { this.open = !this.open; try { localStorage.setItem('k2pc-temps', this.open ? 'on' : 'off'); } catch (e) { /* private mode */ } if (this.open) this.load(); }
    if (a === 'tg') { const n = { ...this.hide, [v]: !this.hide[v] }; if (this.T.some((x) => !n[x[0]])) this.hide = n; }
    if (a === 'rg') { this.rg = +v; this.d = null; this.hx = null; this.load(); }
    this.draw();
  }
}
// panels used inside the main card (not listed in the card picker)
const def = (t, c) => { if (!customElements.get(t)) customElements.define(t, c); };
def('k2pc-print-card', K2PrintCard);
def('k2pc-toolhead-card', K2ToolheadCard);
def('k2pc-spool-card', K2SpoolCard);
def('k2pc-temp-card', K2TempCard);
def('k2pc-extruder-card', K2ExtruderCard);
def('k2pc-mesh-card', K2MeshCard);
def('k2pc-machine-card', K2MachineCard);
/* ---------- macros: by category, plus every other macro with search ---------- */
// Favorites: the macros picked in the card editor (with an optional label: "NAME: Label"), then every macro with search.
// During a print a macro runs only with the padlock open.
// left out on purpose: its ACCEL goes to Klipper as acceleration per Hz, far above what the printer can take
const MACRO_HIDE = ['excitate_axis_at_freq'];
// macros that only read: they run without a question
const READS = /^(get_|query_|show_|help$|status$|slot_spools$)|_(status|query)$/;
class K2MacroCard extends K2Base {
  constructor() { super(); this.pace = 2000; this.open = ''; try { this.open = localStorage.getItem('k2pc-macros') || ''; } catch (e) { /* private mode */ } this.spools = []; this.mac = null; this.sel = null; this.log = []; this.find = ''; }
  css() { return `
.sh{width:100%;text-align:left;height:44px;font-size:14px}.gp{border-top:1px solid var(--ln)}.gp:first-child{border-top:0}.gr{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;padding:2px 0 12px}
.gr .pill{font-weight:400;font-size:13px;padding:0 8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#C4C9CF}.gr .pill.on{background:#2F4154;color:#8CC4EE}.pill.off2{opacity:.45}.sr{display:grid;grid-template-columns:104px repeat(4,minmax(0,1fr));gap:8px;align-items:center;margin-bottom:8px}.sr .pill{font-size:14px;padding:0;color:#C4C9CF}.sr .pill.on{background:#2F4154;color:#8CC4EE}.all .pill{font-size:11px;height:36px}.all{max-height:300px;overflow-y:auto;padding-bottom:0;margin-bottom:12px}
#pan{background:rgba(0,0,0,.2);border-radius:12px;padding:12px;margin:0 0 12px}.pf{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:10px}.pf label{font-size:12px;color:var(--mut)}
.pf input,#q{box-sizing:border-box;width:100%;height:40px;border-radius:12px;border:1px solid var(--ln);background:rgba(0,0,0,.22);color:var(--primary-text-color);padding:0 12px;font-size:14px;font-family:inherit;outline:0}.pf input{margin-top:4px}#q{margin-bottom:10px}
#po div{font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;max-height:170px;overflow-y:auto;white-space:pre-wrap;overflow-wrap:anywhere;margin-top:10px;color:#C4C9CF}`; }
  frame() { return '<div id="gs"></div><div class="gp"><div id="ah"></div><input id="q" type="search" placeholder="Search macros" aria-label="Search macros" style="display:none"><div id="al"></div></div><div id="nt"></div>'; }
  ready() { const p = this.pan = document.createElement('div'); p.id = 'pan'; p.innerHTML = '<div id="pd"></div><div id="pp"></div><div id="pb"></div><div id="po"></div>'; this.$('q').addEventListener('input', (e) => { this.find = e.target.value.trim().toLowerCase().replace(/\s+/g, '_'); this.draw(); }); }
  async lists() { const s = await this.m.settings();
    if (s) { this.mac = {}; for (const k in s) if (/^gcode_macro [^_]/.test(k)) { const n = k.slice(12).toLowerCase(); if (!MACRO_HIDE.includes(n)) this.mac[n] = s[k]; } } this.later(0); }
  start() { super.start(); if (this.m && this.m.state === 'ready') this.lists(); }
  get groups() { const f = (this.cfg.macros || []).map((x) => { const [k, l] = String(x).split(/:(.*)/); return [k.trim().toLowerCase(), (l || '').trim() || k.trim().toUpperCase().replace(/_/g, ' ')]; }).filter((x) => x[0]); return f.length ? [['fav', 'Favorites', f]] : []; }
  item(n) { return { p: 1 }; }
  // parameters and their start values, read from the macro itself
  params(n) { const o = this.item(n), r = {}; if (o.ps) return { ...o.ps }; for (const x of String((this.mac[n] || {}).gcode || '').matchAll(/params\.(\w+)(?:\s*\|\s*default\(\s*["']?([\w.+-]*)["']?\s*\))?/g)) { const k = x[1].toUpperCase(); if (!r[k]) r[k] = x[2] || ''; }
    return r; }
  desc(n) { const c = (this.mac[n] || {}).description; return (c && c !== 'G-Code macro' ? c : 'No description.'); }
  // why this macro cannot run right now
  stop(n) { const m = this.m, o = this.item(n); return m.state !== 'ready' ? this.connText() : this.working ? `${this.working} is running` : !m.busy || o.q ? '' : !o.p ? 'Not available during a print' : this.locked ? 'Unlock to run this during a print' : ''; }
  draw() {
    const M = this.mac, up = this.m.state === 'ready'; if (!M) { this.put('gs', `<div class="sub" style="padding:6px 0 10px">${esc(up ? 'Reading the macros' : this.connText())}</div>`); return; }
    const btn = (n, l) => `<button class="pill ${this.sel === n ? 'on' : ''} ${!up || (this.m.busy && this.stop(n) && this.working == null) ? 'off2' : ''}" data-a="sel" data-v="${n}" title="${esc(n.toUpperCase())}">${esc(l)}</button>`;
    const head = (k, l, c) => `<button class="row sh" data-a="opn" data-v="${k}" aria-expanded="${this.open === k}"><span style="flex:1">${l}</span><span class="sub">${c}</span>${icon('chevron-down', this.open === k ? '' : 'transform:rotate(-90deg)')}</button>`;
    // the four slots of one action share a row: Load 1 2 3 4
    const rows = (ys) => [['load', 'Load slot'], ['print_from', 'Print from slot'], ['switch', 'Switch to slot']].map(([a, l]) => { const z = ys.filter((x) => new RegExp(`^${a}_slot_\\d$`).test(x[0])); return z.length ? `<div class="sr"><span class="sub">${l}</span>${z.map((x) => btn(x[0], x[0].slice(-1))).join('')}</div>` : ''; }).join(''), one = (ys) => ys.filter((x) => !/_slot_\d$/.test(x[0]));
    this.put('gs', this.groups.map(([k, l, xs]) => { const ys = xs.filter((x) => M[x[0]]); return !ys.length ? '' : `<div class="gp">${head(k, l, ys.length)}${this.open !== k ? '' : `${rows(ys)}<div class="gr">${one(ys).map((x) => btn(x[0], x[1])).join('')}</div>${ys.some((x) => x[0] === this.sel) ? '<div class="slot"></div>' : ''}`}</div>`; }).join(''));
    const all = Object.keys(M).sort(), ao = this.open === 'all', hit = all.filter((n) => n.includes(this.find)); this.put('ah', head('all', 'All macros', all.length)); this.$('q').style.display = ao ? '' : 'none';
    this.put('al', !ao ? '' : `${hit.length ? `<div class="gr all">${hit.map((n) => btn(n, n.toUpperCase())).join('')}</div>` : '<div class="sub" style="padding-bottom:12px">No macro with this name</div>'}${hit.includes(this.sel) ? '<div class="slot"></div>' : ''}`);
    const slot = this.shadowRoot.querySelector('.slot'); if (slot && this.pan.parentNode !== slot) slot.append(this.pan); else if (!slot) this.pan.remove();
    if (slot) this.panel(); this.put('nt', slot ? '' : this.noteHtml());
    clearTimeout(this.tick); if (this.m.busy && this.left) this.tick = setTimeout(() => this.later(0), 1000);
  }
  panel() {
    const n = this.sel, o = this.item(n), why = this.stop(n), mine = this.working && this.ran === n;
    if (this.shown !== n) { this.shown = n; const ps = this.params(n); this.put('pp', Object.keys(ps).length ? `<div class="pf">${Object.keys(ps).map((k) => `<label>${esc(k)}<input data-p="${esc(k)}" value="${esc(ps[k])}" autocomplete="off" autocapitalize="characters" spellcheck="false"></label>`).join('')}</div>` : ''); }
    this.put('pd', `<div style="font-size:13px;line-height:1.45">${esc(this.desc(n))}</div>`);
    this.put('pb', `${mine ? `<div class="msg">${icon('progress-clock')}<span>Running</span></div>` : why ? `<div class="msg">${icon('information-outline')}<span>${esc(why)}</span></div>` : `<button class="pill go" style="width:100%;margin-top:12px" data-a="run">${o.q ? 'Run again' : 'Run'}</button>`}${this.noteHtml()}`);
    const l = this.ran === n ? this.log : []; this.put('po', l.length ? `<div>${l.map(esc).join('\n')}</div>` : ''); if (l.length) { const b = this.$('po').firstChild; b.scrollTop = b.scrollHeight; }
  }
  line(s, w) { if (!this.rec || w === 'cmd' || NOISE.test(s)) return; s = String(s).replace(/^(\/\/|!!)\s?/, ''); if (!s.trim() || s === 'ok') return; this.log.push(...s.split('\n')); this.log = this.log.slice(-60); this.later(200); }
  async exec() { const n = this.sel; if (!n || this.stop(n)) return; const old = /^[a-z]\d+$/.test(n); let c = n.toUpperCase();
    for (const i of this.pan.querySelectorAll('[data-p]')) { const v = i.value.trim().replace(',', '.'); if (!v) continue; if (!/^[\w.+-]+$/.test(v)) return this.say(`${i.dataset.p}: use only letters and numbers`); c += old ? ` ${i.dataset.p}${v}` : ` ${i.dataset.p}=${v}`; }
    this.say(''); this.log = []; this.ran = n; this.rec = true; clearTimeout(this.recT); this.working = c.split(' ')[0]; this.draw(); await this.run(this.m.gcode(c)); this.working = null; this.recT = setTimeout(() => { this.rec = false; }, 2500); this.later(0); }
  act(a, v) {
    if (a === 'opn') { this.open = this.open === v ? '' : v; this.sel = null; try { localStorage.setItem('k2pc-macros', this.open); } catch (e) { /* private mode */ } return this.draw(); }
    if (a === 'sel') { this.sel = this.sel === v && !this.item(v).q ? null : v; this.shown = null; this.draw(); if (this.sel && this.item(v).q) this.exec(); return; }
    if (a === 'run') this.confirmRun(); }
  async confirmRun() { const n = this.sel; if (!n || this.stop(n)) return; const ps = [...this.pan.querySelectorAll('[data-p]')].filter((i) => i.value.trim()).map((i) => `${i.dataset.p}=${i.value.trim()}`);
    if (!READS.test(n) && !(await this.sure(`▶️ Run ${n.toUpperCase()}?`, `${esc(this.desc(n))}${ps.length ? `<br><code>${esc(ps.join(' '))}</code>` : ''}`, 'Run'))) return;
    if (this.sel === n) this.exec(); }
}
def('k2pc-macro-card', K2MacroCard);
/* ---------- timelapse: the K2's own videos ---------- */
// Videos in Moonraker's timelapse folder (moonraker-timelapse, or any script that copies the K2's own videos and a preview .jpg there).
// Names look like 2026-12-12_0739_<file>.mp4: the start of the print, then the file name.
class K2TimelapseCard extends K2Base {
  constructor() { super(); this.pace = 5000; this.vids = null; this.max = 6; this.play = null; }
  css() { return `
.tl{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 10px}.tl .v{display:block;width:100%;text-align:left;font-weight:400}.tl .im{position:relative;width:100%;aspect-ratio:16/9;border-radius:10px;background:var(--in);overflow:hidden;display:flex;align-items:center;justify-content:center}
.tl img{width:100%;height:100%;object-fit:cover;display:block}.tl .pb{position:absolute;inset:auto 6px 6px auto;width:28px;height:28px;border-radius:50%;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;color:#fff}
.tl .t{font-size:12.5px;margin-top:5px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;line-height:1.3}.tl .on .im{outline:2px solid var(--a)}
video{width:100%;max-height:60vh;border-radius:12px;background:#000;display:block}.pr{margin:8px 0 14px}.pr a{color:inherit;text-decoration:none}
.ib{width:38px;height:38px;border-radius:11px;display:flex;align-items:center;justify-content:center;background:var(--in);flex:none}`; }
  frame() { return '<div id="pl"></div><div id="ls"></div><div id="nt"></div>'; }
  start() { super.start(); if (this.m && this.m.state === 'ready') this.lists(); }
  async lists() { const d = await this.m.rpc('server.files.list', { root: 'timelapse' }).catch(() => null); if (!d) return this.later(0);
    const all = new Set(d.map((f) => f.path)); this.vids = d.filter((f) => /\.(mp4|mkv|webm)$/i.test(f.path)).sort((a, b) => b.modified - a.modified).map((f) => { const b = f.path.replace(/\.\w+$/, ''); return { ...f, jpg: ['.jpg', '.jpeg', '.png'].map((x) => b + x).find((x) => all.has(x)) }; }); this.later(0); }
  url(p) { return this.m.url('timelapse', p); }
  info(f) { const n = f.path.split('/').pop().replace(/\.\w+$/, ''), m = /^(\d{4})-(\d\d)-(\d\d)_(\d\d)(\d\d)_(.*)$/.exec(n); const t = m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5]).getTime() : f.modified * 1000;
    const r = /^(.*?)_((?:\d+h)?(?:\d+m)?(?:\d+s)?)$/.exec(m ? m[6] : n) || [0, m ? m[6] : n, ''];
    return { name: nice(r[1]).replace(/_/g, ' '), when: `${day(t / 1000)}, ${clock(t)}${r[2] ? ` · ${r[2].replace(/(\d)([hm])(?=\d)/g, '$1$2 ')}` : ''}`, mb: `${Math.round(f.size / 1048576)} MB` }; }
  draw() {
    const v = this.vids; if (!v) { this.put('ls', `<div class="sub" style="padding:4px 0">${esc(this.m.state === 'ready' ? 'Reading the videos' : this.connText())}</div>`); this.put('pl', ''); return; }
    const p = v.find((f) => f.path === this.play); if (this.play && !p) this.play = null;
    if (p) { const i = this.info(p); this.put('pl', `<video src="${esc(this.url(p.path))}" ${p.jpg ? `poster="${esc(this.url(p.jpg))}"` : ''} controls autoplay playsinline preload="metadata"></video><div class="row pr"><div style="flex:1;min-width:0"><div class="n">${esc(i.name)}</div><div class="sub">${esc(i.when)} · ${i.mb}</div></div><a class="ib" href="${esc(this.url(p.path))}" download target="_blank" rel="noopener" aria-label="Download">${icon('download')}</a><button class="ib" data-a="close" aria-label="Close video">${icon('close')}</button></div>`); } else this.put('pl', '');
    this.put('ls', !v.length ? '<div class="sub" style="padding:4px 0">No timelapse videos in the Moonraker timelapse folder yet.</div>'
      : `<div class="tl">${v.slice(0, this.max).map((f) => { const i = this.info(f); return `<button class="v ${f.path === this.play ? 'on' : ''}" data-a="play" data-v="${esc(f.path)}"><div class="im">${f.jpg ? `<img loading="lazy" src="${esc(this.url(f.jpg))}" alt="">` : icon('filmstrip')}<span class="pb">${icon('play')}</span></div><div class="t">${esc(i.name)}</div><div class="sub">${esc(i.when)}</div></button>`; }).join('')}</div>${v.length > this.max ? `<button class="pill" style="width:100%;margin-top:12px" data-a="more">Show all ${v.length}</button>` : ''}`);
    this.put('nt', this.noteHtml()); }
  act(a, v) { if (a === 'play') { this.play = this.play === v ? null : v; this.draw(); if (this.play) this.$('pl').scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } else if (a === 'close') { this.play = null; this.draw(); } else if (a === 'more') { this.max = 999; this.draw(); } }
}
def('k2pc-timelapse-card', K2TimelapseCard);
/* ---------- console: printer messages and manual commands ---------- */
class K2ConsoleCard extends K2Base {
  constructor() { super(); this.pace = 2000; this.rows = []; this.o = { f: 'all', noise: false, cut: 0 }; this.old = []; this.find = '';
    try { Object.assign(this.o, JSON.parse(localStorage.getItem('k2pc-console') || '{}')); this.old = JSON.parse(localStorage.getItem('k2pc-console-cmd') || '[]'); } catch (e) { /* private mode */ } }
  css() { return `
#box{display:flex;flex-direction:column;min-height:0}.tb{display:flex;gap:8px;align-items:center}.tb input,.snd input{box-sizing:border-box;flex:1;min-width:0;height:40px;border-radius:12px;border:1px solid var(--ln);background:rgba(0,0,0,.22);color:var(--primary-text-color);padding:0 12px;font-size:14px;font-family:inherit;outline:0}.tb input:focus,.snd input:focus{border-color:var(--a)}.tb .pill.on{background:#2F4154;color:#8CC4EE}
#fl .grp{margin-top:8px}#lg{height:260px;overflow-y:auto;overscroll-behavior:contain;margin:10px 0;padding:8px 10px;box-sizing:border-box;border-radius:12px;background:rgba(0,0,0,.25);font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;color:#C4C9CF}
#lg div{display:flex;gap:8px;overflow-wrap:anywhere;white-space:pre-wrap}#lg time{color:#7F868D;flex:none}#lg .c{color:#8CC4EE;cursor:pointer}#lg .e{color:#F0897D}#lg p{margin:0;color:var(--mut)}
.snd{display:flex;gap:8px}.snd .pill{flex:none;padding:0 16px}.sg{display:flex;gap:6px;overflow-x:auto;padding-bottom:8px;scrollbar-width:none}.sg .pill{flex:none;height:32px;font-size:12px;font-weight:400;padding:0 10px;color:#C4C9CF}
dialog{border:0;margin:0;padding:12px;box-sizing:border-box;width:100vw;max-width:none;height:100vh;height:100dvh;max-height:none;background:#17191C;color:inherit}dialog::backdrop{background:#17191C}dialog #box{height:100%}dialog #lg{flex:1;height:auto;min-height:0}`; }
  frame() { return `<div id="in"><div id="box"><div class="tb"><input id="q" type="search" placeholder="Search" aria-label="Search the console"><button class="pill sq" data-a="flt" id="bf" aria-label="Filter">${icon('filter-variant')}</button><button class="pill sq" data-a="clr" aria-label="Clear">${icon('delete-sweep-outline')}</button><button class="pill sq" data-a="full" id="bx" aria-label="Full screen"></button></div><div id="fl"></div><div id="lg" role="log"></div><div id="sg"></div><div class="snd" id="sd"><input id="cm" placeholder="Command" aria-label="Command" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" enterkeyhint="send"><button class="pill go" data-a="send" id="bs"></button></div><div id="nt"></div></div></div><dialog id="dg" aria-label="Console"></dialog>`; }
  ready() {
    this.$('q').addEventListener('input', (e) => { this.find = e.target.value.trim().toLowerCase(); this.draw(); }); const c = this.$('cm');
    c.addEventListener('input', () => { this.armed = null; this.draw(); }); c.addEventListener('focus', () => { this.foc = true; this.draw(); }); c.addEventListener('blur', () => setTimeout(() => { this.foc = false; this.later(0); }, 200));
    c.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); this.send(); } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); this.pos = Math.max(-1, Math.min(this.old.length - 1, (this.pos ?? -1) + (e.key === 'ArrowUp' ? 1 : -1))); c.value = this.old[this.pos] || ''; this.draw(); } });
    this.$('dg').addEventListener('close', () => this.shrink()); // also the phone's back button
  }
  disconnectedCallback() { super.disconnectedCallback(); const d = this.built && this.$('dg'); if (d && d.open) this.shrink(); }
  shrink() { const d = this.$('dg'), b = this.$('box'); if (d.open) d.close(); if (b.parentNode === d) { this.$('in').append(b); this.end = true; this.draw(); } }
  start() { super.start(); if (this.m && this.m.state === 'ready') this.lists(); }
  // the printer only keeps its last 1000 messages, so what is already here stays; only newer ones are added
  async lists() { if (this.got === this.m.ws) return; this.got = this.m.ws; const [g, h] = await Promise.all([this.m.rpc('server.gcode_store', { count: 1000 }).catch(() => null), this.m.rpc('printer.gcode.help', {}).catch(() => null)]);
    if (h) this.help = Object.keys(h).filter((k) => !k.startsWith('_')).sort(); if (!g) { this.got = null; return; }
    const last = this.rows.length ? this.rows[this.rows.length - 1].t : 0, add = g.gcode_store.filter((x) => x.time > last + 0.2 || !last); for (const x of add) this.add(x.message, x.type === 'command' ? 'cmd' : 'gcode', x.time); this.rows.sort((a, b) => a.t - b.t); this.end = true; this.later(0); }
  add(s, w, at) { s = String(s); const n = w !== 'cmd' && NOISE.test(s); this.rows.push({ t: at || Date.now() / 1000, k: w === 'cmd' ? 'c' : /^!!/.test(s) ? 'e' : '', n, s: s.replace(/^(\/\/|!!)\s?/gm, '') });
    if (this.rows.length > 1000) { const i = this.rows.findIndex((x) => x.n); this.rows.splice(i < 0 ? 0 : i, 1); } return n; }
  line(s, w) { const n = this.add(s, w); if (!n || this.o.noise) this.later(200); }
  say(x, k) { if (k || !this.rows.some((y) => y.k === 'e' && Date.now() / 1000 - y.t < 5 && x && y.s.includes(String(x).split('\n')[0]))) super.say(x, k); }
  moon(what, data) { if (what !== 'error') super.moon(what, data); } // errors already show as red lines
  draw() {
    const m = this.m, o = this.o, up = m.state === 'ready', lg = this.$('lg'), full = this.$('dg').open;
    const list = this.rows.filter((x) => x.t > o.cut && (o.noise || !x.n) && (o.f === 'all' || x.k === (o.f === 'cmd' ? 'c' : 'e')) && (!this.find || x.s.toLowerCase().includes(this.find))).slice(-400);
    const stick = this.end || lg.scrollHeight - lg.scrollTop - lg.clientHeight < 30; this.end = false;
    this.put('lg', list.length ? list.map((x) => `<div class="${x.k}" ${x.k === 'c' ? `data-a="use" data-v="${esc(x.s)}"` : ''}><time>${new Date(x.t * 1000).toLocaleTimeString('en-GB')}</time><span>${x.k === 'c' ? '&gt; ' : ''}${esc(x.s)}</span></div>`).join('') : `<p>${esc(!up && !this.rows.length ? this.connText() : this.find || o.f !== 'all' ? 'Nothing matches' : 'No messages yet')}</p>`);
    if (stick) lg.scrollTop = lg.scrollHeight;
    const seg = (xs) => `<div class="grp">${xs.map(([a, v, l, on]) => `<button data-a="${a}" data-v="${v}" class="${on ? 'on' : ''}" aria-pressed="${!!on}">${l}</button>`).join('')}</div>`;
    this.put('fl', this.ff ? seg([['f', 'all', 'All', o.f === 'all'], ['f', 'cmd', 'Commands', o.f === 'cmd'], ['f', 'err', 'Errors', o.f === 'err']]) + seg([['noise', 0, 'Hide temperatures', !o.noise], ['noise', 1, 'Show temperatures', o.noise]]) : '');
    this.$('bf').classList.toggle('on', !!this.ff || o.f !== 'all' || o.noise); this.put('bx', icon(full ? 'fullscreen-exit' : 'fullscreen')); this.$('bx').setAttribute('aria-label', full ? 'Close full screen' : 'Full screen');
    const v = this.$('cm').value.trim(), k = v.toUpperCase(), sg = !this.foc || !up || this.locked ? [] : !v ? this.old.slice(0, 6) : / /.test(v) || k.length < 2 ? [] : [...new Set([...(this.help || []).filter((x) => x.startsWith(k)), ...(this.help || []).filter((x) => x.includes(k))])].filter((x) => x !== k).slice(0, 8);
    this.put('sg', sg.length ? `<div class="sg">${sg.map((x) => `<button class="pill" data-a="use" data-v="${esc(x)}">${esc(x)}</button>`).join('')}</div>` : '');
    const dis = !up || this.locked; this.$('sd').classList.toggle('off', dis); this.$('cm').disabled = dis; this.put('bs', 'Send');
    this.put('nt', this.noteHtml() || (up && this.locked ? `<div class="msg">${icon('lock-outline')}<span style="flex:1">Locked while printing</span><button class="pill" style="flex:none;height:32px;padding:0 12px" data-a="unl">Unlock</button></div>` : ''));
    clearTimeout(this.tick); if (m.busy && this.left) this.tick = setTimeout(() => this.later(0), 1000);
  }
  // during a print every command is confirmed first
  async send() { const c = this.$('cm'), v = c.value.trim(); if (!v || this.m.state !== 'ready' || this.locked) return; if (this.m.busy && !(await this.sure('⌨️ Send during the print?', `<code>${esc(v)}</code> goes to the printer while it prints.`, 'Send'))) return;
    c.value = ''; this.pos = -1; this.old = [v, ...this.old.filter((x) => x !== v)].slice(0, 30); this.end = true; try { localStorage.setItem('k2pc-console-cmd', JSON.stringify(this.old)); } catch (e) { /* private mode */ } this.run(this.m.gcode(v)); this.draw(); }
  act(a, v) {
    const o = this.o, keep = () => { this.end = true; try { localStorage.setItem('k2pc-console', JSON.stringify(o)); } catch (e) { /* private mode */ } this.draw(); };
    if (a === 'flt') { this.ff = !this.ff; return this.draw(); }
    if (a === 'f') { o.f = v; return keep(); }
    if (a === 'noise') { o.noise = v === '1'; return keep(); }
    if (a === 'clr') { o.cut = Math.max(Date.now() / 1000, this.rows.length ? this.rows[this.rows.length - 1].t : 0); return keep(); }
    if (a === 'unl') return this.unlock(true);
    if (a === 'send') return this.send();
    if (a === 'use') { if (this.m.state !== 'ready' || this.locked) return; const c = this.$('cm'); c.value = v; this.armed = null; c.focus(); return this.draw(); }
    if (a === 'full') { const d = this.$('dg'); if (d.open) return this.shrink(); d.append(this.$('box')); d.showModal(); this.$('cm').blur(); this.end = true; this.draw(); }
  }
}
def('k2pc-console-card', K2ConsoleCard);
/* ---------- one Home Assistant number in a row: icon, name, reading, - value + (tap or type) ---------- */
// entity: number / input_number to set. kind: fan | temp | (none). actual: what the printer really has (fan pin, temperature sensor).
// lock: true = during a print it only shows the reading until the shared unlock timer runs.
class K2NumberCard extends K2Base {
  constructor() { super(); this.noMoon = true; }
  setConfig(c) { if (!c || !c.entity) throw new Error('entity: the number to control'); this.noMoon = !c.host; super.setConfig(c); this.seen = ''; if (this.built) this.draw(); }
  set hass(h) { this._h = h; const c = this.cfg, k = [c.entity, c.actual].map((e) => { const s = e && h.states[e]; return s ? s.state + s.last_changed : ''; }).join('|'); if (k !== this.seen) { this.seen = k; this.later(0); } }
  get hass() { return this._h; }
  getCardSize() { return 1; }
  getGridOptions() { return { columns: 12, min_columns: 6 }; }
  st(e) { return (e && this._h && this._h.states[e]) || null; }
  num(e) { const s = this.st(e), v = s ? parseFloat(s.state) : NaN; return isFinite(v) ? v : null; }
  get locked() { return this.cfg.lock !== false && !!this.m && this.m.busy && !this.m.left; }
  css() { return `

.hc{padding:8px 0 0}.ic{width:38px;height:38px;border-radius:50%;display:flex;align-items:center;justify-content:center;flex:none;color:var(--c);background:color-mix(in srgb,var(--c) 18%,transparent)}.ic ha-icon{--mdc-icon-size:21px}
.tx{flex:1;min-width:0;text-align:left;line-height:1.35}.tx b{display:block;font-weight:500;font-size:14px}.tx span{display:block;font-size:12px;color:var(--mut)}.num{width:84px;flex:none}.num input{width:40px}.num.w input{width:44px}.sq{flex-basis:40px}.ct{display:flex;gap:6px;flex:none}[hidden]{display:none!important}`; }
  frame() { const c = this.cfg, n = esc(c.name || c.entity); return `<div class="row" style="gap:10px"><button class="ic" id="ic" data-a="more" aria-label="${n} details">${'<ha-icon icon="' + esc(c.icon || 'mdi:tune-variant') + '"></ha-icon>'}</button><button class="tx" data-a="more"><b>${n}</b><span id="sc"></span></button><div class="ct" id="ct"><button class="pill sq" data-a="st" data-v="-1" aria-label="${n} down">${icon('minus')}</button><label class="num"><input id="iv" inputmode="decimal" aria-label="${n}"><span id="un"></span></label><button class="pill sq" data-a="st" data-v="1" aria-label="${n} up">${icon('plus')}</button></div></div><div id="nt"></div>`; }
  ready() { const i = this.$('iv'); i.addEventListener('change', () => { this.typed(i.value); i.blur(); }); i.addEventListener('keydown', (e) => { if (e.key === 'Enter') i.blur(); }); i.addEventListener('focus', () => i.select()); i.addEventListener('blur', () => this.later(100)); }
  get lim() { const a = (this.st(this.cfg.entity) || {}).attributes || {}, c = this.cfg, st = +(c.step ?? a.step ?? 1) || 1; return { lo: +(c.min ?? a.min ?? 0), hi: +(c.max ?? a.max ?? 100), st, d: st % 1 ? 1 : 0, u: a.unit_of_measurement || (c.kind === 'fan' ? '%' : '') }; }
  draw() { if (!this._h) return; const c = this.cfg, L = this.lim, v = this.num(c.entity), a = this.num(c.actual), lock = this.locked; let sub = '', col = 'var(--mut)';
    if (c.kind === 'fan') { const x = c.actual ? a : v; sub = x == null ? 'unavailable' : x <= 0 ? 'off' : `${Math.round(x)} %`; if (x > 0) col = 'var(--a)'; }
    else if (c.kind === 'temp') { const t = v || 0, b = c.band || 3; // grey = no reading, amber = heating, red = hot (45 °C or more), blue = safe to touch
      sub = a == null ? 'Now: unavailable' : `Now ${a.toFixed(1)} °C · ${t > 0 && a < t - b ? 'heating' : t > 0 && a <= t + b ? 'ready' : a >= 45 ? 'still hot' : 'safe to touch'}`; if (lock) sub += ` · target ${Math.round(t)} °C`;
      if (a != null) col = t > 0 && a < t - b ? 'var(--warning-color,#E0A040)' : a >= 45 ? 'var(--error-color,#D9635B)' : 'var(--a)'; }
    else { sub = c.sub || ''; col = 'var(--a)'; }
    this.$('ic').style.setProperty('--c', col); this.put('sc', esc(sub)); this.$('ct').hidden = lock; this.$('ct').classList.toggle('off', v == null);
    if (this.want != null && v != null && Math.abs(v - this.want) < L.st / 10) this.want = null;
    const i = this.$('iv'); i.disabled = lock || v == null; if (this.shadowRoot.activeElement !== i) i.value = v == null ? '--' : (this.want ?? v).toFixed(L.d); this.put('un', esc(L.u)); this.put('nt', this.noteHtml()); }
  typed(t) { const L = this.lim, v = parseFloat(String(t).replace(',', '.')); if (!isFinite(v)) return this.later(0); if (v < L.lo || v > L.hi) return this.say(`Not changed: use ${L.lo} to ${L.hi} ${L.u}`); this.set2(v, 0); }
  // fast taps add up and go as one command
  set2(v, wait) { if (this.locked) return this.later(0); const L = this.lim, x = this.want = +Math.max(L.lo, Math.min(L.hi, v)).toFixed(L.d), e = this.cfg.entity; clearTimeout(this.sT); clearTimeout(this.wT);
    this.sT = setTimeout(async () => { if (this.locked) { this.want = null; return this.later(0); } try { await this._h.callService(e.split('.')[0], 'set_value', { value: x }, { entity_id: e }); } catch (x2) { this.want = null; this.say(x2.message || 'Not changed'); }
      this.wT = setTimeout(() => { this.want = null; this.later(0); }, 5000); }, wait); this.draw(); }
  act(a, v) { const c = this.cfg;
    if (a === 'st') { const n = this.want ?? this.num(c.entity); if (n != null && !this.locked) this.set2(n + +v * this.lim.st, 500); return; }
    // while locked, the details window must not offer a way to change it
    const e = this.locked ? (/^sensor\./.test(c.actual || '') ? c.actual : null) : c.entity; if (a === 'more' && e) this.dispatchEvent(new CustomEvent('hass-more-info', { bubbles: true, composed: true, detail: { entityId: e } })); }
}
def('k2pc-number-card', K2NumberCard);
/* ---------- CFS: the slots of every CFS unit, active slot, humidity and temperature ---------- */
class K2CfsCard extends K2Base {
  constructor() { super(); this.pace = 2000; this.pick = null; }
  css() { return `
.un{margin-bottom:12px}.un:last-child{margin-bottom:0}.uh{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--mut);margin-bottom:8px}.uh b{color:var(--primary-text-color);font-weight:500;font-size:13px}.uh .wet{color:var(--warning-color)}
.sl{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}.sl button{display:flex;flex-direction:column;align-items:center;gap:3px;padding:8px 2px;border-radius:12px;line-height:1.25;min-width:0;font-weight:400}.sl button.on{background:rgba(91,155,216,.16)}.sl button.pk{outline:1px solid var(--ln)}
.dk{width:32px;height:32px;border-radius:50%;border:2px solid var(--ln);display:flex;align-items:center;justify-content:center;margin-bottom:2px}.dk.rl{width:auto;height:auto;padding:1px;border-color:transparent}.on .dk{border:3px solid var(--a)}.dk.em{border-style:dashed;background:none}
.sl small{font-size:11px;color:var(--mut)}.sl b{font-size:12.5px;font-weight:600;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.sl i{font-style:normal;font-size:10.5px;color:var(--mut);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dt{margin-top:8px;padding:9px 11px;border-radius:10px;background:var(--in);font-size:12.5px;line-height:1.45}`; }
  frame() { return '<div id="body"></div><div id="nt"></div>'; }
  start() { super.start(); clearInterval(this.poll); if (this.cfg.spoolman) this.poll = setInterval(() => { if (!document.hidden && this.m.state === 'ready') this.lists(); }, 60000); if (this.m && this.m.state === 'ready') this.lists(); }
  disconnectedCallback() { super.disconnectedCallback(); clearInterval(this.poll); }
  async lists() { if (this.cfg.spoolman) await this.m.spoolList().catch(() => null); this.later(0); }
  ent(id) { const s = id && this._h && this._h.states[id]; return s && isFinite(parseFloat(s.state)) ? parseFloat(s.state) : null; }
  draw() {
    const m = this.m, b = m.s.box; this.put('nt', this.noteHtml());
    if (m.state !== 'ready') return this.put('body', `<div class="sub">${esc(this.connText())}</div>`);
    if (cfsGone(b)) return this.put('body', `<div class="sub">${b ? 'The CFS is unplugged or not answering. Prints use the external spool.' : 'This printer reports no CFS.'}</div>`);
    const act = cfsOff(b) ? 0 : activeSlot(b), sp = m.spools, ext = cfsOff(b) && spoolIn(sp, EXT);
    const html = units(b).map((k, u) => { const T = b[k] || {}, t = u ? null : this.ent(this.cfg.cfs_temperature), h = u ? null : this.ent(this.cfg.cfs_humidity);
      const tv = t ?? (isFinite(parseFloat(T.temperature)) ? parseFloat(T.temperature) : null), hv = h ?? (isFinite(parseFloat(T.dry_and_humidity)) ? parseFloat(T.dry_and_humidity) : null);
      const slots = [1, 2, 3, 4].map((j) => slotInfo(b, u * 4 + j, sp));
      return `<div class="un"><div class="uh">${icon('tray-full')}<b>Unit ${u + 1}</b><span style="flex:1"></span>${tv != null ? `<span>${icon('thermometer', '--mdc-icon-size:15px')}${Math.round(tv)} °C</span>` : ''}${hv != null ? `<span class="${hv > (+this.cfg.humidity_warning || 40) ? 'wet' : ''}">${icon('water-percent', '--mdc-icon-size:15px')}${Math.round(hv)} %</span>` : ''}</div>
<div class="sl">${slots.map((x) => { const sp2 = x.spool, f = (sp2 && sp2.filament) || {}, full = sp2 ? sp2.initial_weight || f.weight || 0 : 0, pc = sp2 && full ? Math.round(Math.max(0, sp2.remaining_weight || 0) / full * 100) : null;
        return `<button class="${x.n === act ? 'on' : ''} ${this.pick === x.n ? 'pk' : ''}" data-a="pick" data-v="${x.n}" aria-label="Slot ${x.n}"><span class="dk ${x.color && !x.empty ? 'rl' : 'em'}">${x.empty ? '' : x.color ? reelOf(sp2, 32, x.color) : icon('help', 'opacity:.5')}</span><small>Slot ${x.n}</small><b>${esc(x.empty ? 'Empty' : x.type || '?')}</b><i>${esc(x.empty ? '' : pc != null ? `${pc} %` : sp2 ? '' : x.label !== x.mat ? x.label : '')}</i></button>`; }).join('')}</div></div>`; }).join('');
    const p = this.pick && slotInfo(b, this.pick, sp), ps = p && p.spool, pf = (ps && ps.filament) || {};
    const det = !p ? '' : `<div class="dt"><b style="font-weight:500">Slot ${p.n}${p.n === act ? ', at the toolhead' : ''}</b><br>${p.empty ? 'Empty' : esc([p.mat || 'Unknown material', ps ? `${spoolName(ps)} (#${ps.id})` : '', (pf.vendor || {}).name].filter(Boolean).join(' · '))}${ps ? `<br>${kg(ps.remaining_weight)} left of ${kg(ps.initial_weight || pf.weight)}` : ''}${p.remain ? `<br>About ${Math.round(p.remain)} m left (CFS)` : ''}${!ps && this.cfg.spoolman && !p.empty ? `<br><span class="sub">No Spoolman spool here. Set a spool's Location to "Slot ${p.n}".</span>` : ''}</div>`;
    this.put('body', `${cfsOff(b) ? `<div class="msg" style="margin:0 0 10px">${icon('information-outline')}<span>The CFS is off: the external spool feeds the printer${ext ? `, ${esc(spoolName(ext))}` : ''}.</span></div>` : ''}${html}${det}`);
  }
  act(a, v) { if (a === 'pick') { this.pick = this.pick === +v ? null : +v; this.draw(); } }
}
def('k2pc-cfs-card', K2CfsCard);

/* ---------- the card: header, then one foldable section per panel ---------- */
const PANELS = {
  print: ['Print', 'printer-3d', 'k2pc-print-card', 'Current print, files, queue and history'],
  cfs: ['CFS', 'tray-full', 'k2pc-cfs-card', 'CFS slots, humidity and temperature'],
  spoolman: ['Spoolman', 'printer-3d-nozzle', 'k2pc-spool-card', 'Spool in use and all spools'],
  temperatures: ['Temperatures', 'thermometer', null, 'Targets and a graph from Home Assistant'],
  toolhead: ['Toolhead', 'axis-arrow', 'k2pc-toolhead-card', 'Move, home, Z offset, speed'],
  extruder: ['Extruder', 'printer-3d-nozzle-outline', 'k2pc-extruder-card', 'Flow, pressure advance, extrude and retract'],
  machine: ['Machine', 'speedometer', 'k2pc-machine-card', 'Velocity and acceleration limits'],
  heightmap: ['Heightmap', 'grid', 'k2pc-mesh-card', 'Bed mesh in 3D, saved meshes, bed leveling'],
  macros: ['Macros', 'code-braces', 'k2pc-macro-card', 'Favorite macros and all macros with search'],
  console: ['Console', 'console', 'k2pc-console-card', 'Printer messages and manual commands'],
  timelapse: ['Timelapse', 'filmstrip', 'k2pc-timelapse-card', 'Timelapse videos from Moonraker'],
};
const PRINTER_PANELS = ['print', 'temperatures', 'toolhead', 'extruder', 'machine', 'heightmap', 'macros', 'console', 'timelapse'];
const DEFAULT_PANELS = ['print', 'temperatures', 'toolhead', 'extruder', 'heightmap', 'macros', 'console'];
const OPEN_FIRST = ['print', 'cfs', 'spoolman'];
const TEMP_FIELDS = ['nozzle', 'nozzle_target', 'bed', 'bed_target', 'chamber', 'chamber_target', 'mcu'];
const STATE_TEXT = { printing: 'Printing', paused: 'Paused', complete: 'Finished', cancelled: 'Cancelled', error: 'Error', standby: 'Ready' };

class K2PrinterCard extends HTMLElement {
  static getConfigElement() { return document.createElement(TAG + '-editor'); }
  static getStubConfig(hass) { return { name: 'K2', ...detect(hass) }; }
  setConfig(c) { if (!c) throw new Error('No configuration'); this.cfg = c; this.built = false; if (this.isConnected) this.build(); }
  set hass(h) { this._h = h; (this.kids || []).forEach((e) => { e.hass = h; }); if (!this.built && this.cfg && this.isConnected) this.build(); }
  get hass() { return this._h; }
  getCardSize() { return 6; }
  getGridOptions() { return { columns: 12, min_columns: 6 }; }
  connectedCallback() { if (!this.shadowRoot) { this.attachShadow({ mode: 'open' }); this.shadowRoot.addEventListener('click', (e) => { const b = e.target.closest('[data-sec]'); if (b) this.toggle(b.dataset.sec); }); }
    if (this.cfg && !this.built) this.build(); if (this.m) this.m.add(this); }
  disconnectedCallback() { if (this.m) this.m.remove(this); }
  get panels() { const c = this.cfg, pr = c.show_printer !== false ? (Array.isArray(c.panels) ? c.panels : DEFAULT_PANELS).filter((p) => PRINTER_PANELS.includes(p)) : [];
    const order = c.order && Array.isArray(c.order) ? c.order : ['print', 'cfs', 'spoolman', ...PRINTER_PANELS.slice(1)];
    const on = new Set([...pr, ...(c.show_cfs !== false ? ['cfs'] : []), ...(c.show_spoolman ? ['spoolman'] : [])]); return [...order.filter((p) => on.has(p)), ...[...on].filter((p) => !order.includes(p))]; }
  // what every panel gets: the printer, the padlock settings, Spoolman on/off, and its own options
  base() { const c = this.cfg; return { host: c.host, lock: c.lock !== false, unlock_minutes: c.unlock_minutes, spoolman: !!c.show_spoolman }; }
  opened(p) { try { const v = localStorage.getItem(`k2pc-open-${this.cfg.name || ''}-${p}`); if (v) return v === '1'; } catch (e) { /* private mode */ } return (this.cfg.open || OPEN_FIRST).includes(p); }
  build() {
    if (!this.shadowRoot) return; this.built = true; const c = this.cfg; if (this.m) this.m.remove(this); this.m = Moonraker.get(c.host); if (this.m && c.show_spoolman) this.m.spoolman = true; if (this.m) this.m.add(this);
    this.kids = []; this.secs = {};
    this.shadowRoot.innerHTML = `<style>${CSS}
ha-card{padding:12px 14px 6px}.hd{display:flex;align-items:center;gap:10px;padding:2px 2px 8px}.hd .t{flex:1;min-width:0;font-size:16px;font-weight:500}.chip{font-size:12px;color:var(--mut);background:var(--in);border-radius:10px;padding:5px 9px;white-space:nowrap;display:flex;gap:5px;align-items:center}.chip.on{color:#8CC4EE;background:rgba(91,155,216,.18)}.chip.bad{color:var(--warning-color)}
.sec{border-top:1px solid var(--ln)}.sh{width:100%;display:flex;align-items:center;gap:10px;height:46px;font-size:14px;text-align:left;font-weight:500}.sh ha-icon{color:var(--a)}.sh .cv{color:var(--mut);transition:transform .2s}.sh[aria-expanded="false"] .cv{transform:rotate(-90deg)}.bd{padding:2px 0 14px}.bd[hidden]{display:none}.setup{padding:4px 2px 12px;line-height:1.5}</style>
<ha-card><div class="hd">${icon('printer-3d', 'color:var(--a);--mdc-icon-size:22px')}<span class="t">${esc(c.name || 'K2')}</span><span id="chip"></span></div><div id="secs"></div></ha-card>`;
    const box = this.shadowRoot.getElementById('secs'), list = this.panels;
    if (!c.host) box.innerHTML = `<div class="setup sub">${icon('cog-outline')} Open the card editor and set the printer address (Moonraker, for example <b>192.168.1.50:7125</b>).</div>`;
    for (const p of list) { if (!c.host && p !== 'temperatures') continue; const [t, ic] = PANELS[p], s = document.createElement('div'); s.className = 'sec';
      s.innerHTML = `<button class="sh" data-sec="${p}" aria-expanded="false">${icon(ic)}<span style="flex:1">${t}</span>${icon('chevron-down', '')}</button><div class="bd" hidden></div>`;
      s.querySelector('.sh ha-icon:last-child').classList.add('cv'); box.append(s); this.secs[p] = { s, made: false }; if (this.opened(p)) this.toggle(p, true); }
    if (!list.length) box.innerHTML = '<div class="setup sub">Turn on at least one module in the card editor.</div>';
    this.chip();
  }
  make(p) { const c = this.cfg, b = this.base(), mk = (tag, extra) => { const e = document.createElement(tag); e.setConfig({ ...b, ...extra }); if (this._h) e.hass = this._h; this.kids.push(e); return e; };
    if (p === 'temperatures') { const t = Object.fromEntries(TEMP_FIELDS.map((k) => [k, c[k]]).filter((x) => x[1])), out = [];
      [['nozzle', 'Nozzle', 'printer-3d-nozzle-heat'], ['bed', 'Bed', 'radiator'], ['chamber', 'Chamber', 'heat-wave']].forEach(([k, n, ic]) => { if (/^(number|input_number)\./.test(t[k + '_target'] || '')) out.push(mk('k2pc-number-card', { entity: t[k + '_target'], actual: t[k], kind: 'temp', name: n, icon: 'mdi:' + ic })); });
      out.push(mk('k2pc-temp-card', { temps: t })); return out; }
    return [mk(PANELS[p][2], p === 'macros' ? { macros: c.macros } : p === 'cfs' ? { cfs_humidity: c.cfs_humidity, cfs_temperature: c.cfs_temperature, humidity_warning: c.humidity_warning } : {})]; }
  toggle(p, force) { const x = this.secs[p]; if (!x) return; const bd = x.s.querySelector('.bd'), sh = x.s.querySelector('.sh'), open = force ?? bd.hidden;
    if (open && !x.made) { x.made = true; x.els = this.make(p); } if (x.els) { if (open) bd.append(...x.els); else x.els.forEach((e) => e.remove()); }
    bd.hidden = !open; sh.setAttribute('aria-expanded', String(open)); if (force == null) try { localStorage.setItem(`k2pc-open-${this.cfg.name || ''}-${p}`, open ? '1' : '0'); } catch (e) { /* private mode */ } }
  // the header chip follows the printer: Printing 42 %, Paused, Ready, Offline
  moon() { clearTimeout(this.ct); this.ct = setTimeout(() => this.chip(), 500); }
  chip() { const el = this.shadowRoot && this.shadowRoot.getElementById('chip'); if (!el) return; const m = this.m; if (!m) return void (el.innerHTML = '');
    const ps = (m.s.print_stats || {}).state, v = m.s.virtual_sdcard || {};
    el.innerHTML = m.state !== 'ready' ? `<span class="chip ${m.state === 'blocked' || m.state === 'halted' ? 'bad' : ''}">${{ connecting: 'Connecting', offline: 'Offline', starting: 'Starting', halted: 'Klipper stopped', blocked: 'Not reachable' }[m.state] || m.state}</span>`
      : `<span class="chip ${m.busy ? 'on' : ''}">${m.busy ? `${STATE_TEXT[ps]} ${Math.floor((v.progress || 0) * 100)} %` : STATE_TEXT[ps] || 'Ready'}</span>`; }
}

/* ---------- finds the K2's entities: Moonraker integration names first, then Creality integrations ---------- */
const PATTERNS = {
  nozzle: [/^sensor\..*_extruder_temperature$/, /^sensor\..*nozzle_temperature$/, /^sensor\..*_extruder_temp$/],
  nozzle_target: [/^number\..*_extruder_target$/, /^number\..*nozzle.*target/],
  bed: [/^sensor\..*_bed_temperature$/, /^sensor\..*heater_bed.*temp/],
  bed_target: [/^number\..*_bed_target$/, /^number\..*bed.*target/],
  chamber: [/^sensor\..*_chamber_temp(erature)?$/, /^sensor\..*box_temperature$/],
  chamber_target: [/^number\..*_chamber_heater_target$/, /^number\..*chamber.*target/],
  mcu: [/^sensor\..*_mcu_temp(erature)?$/],
  cfs_humidity: [/^sensor\..*cfs.*humidity$/],
  cfs_temperature: [/^sensor\..*cfs.*temperature$/],
};
const detect = (hass) => { const ids = Object.keys((hass && hass.states) || {}), out = {}; let pre = null;
  const k2 = (id) => /k2|creality/i.test(id);
  for (const k of Object.keys(PATTERNS)) { let hit = null; for (const re of PATTERNS[k]) { const all = ids.filter((i) => re.test(i)); hit = (pre && all.find((i) => i.split('.')[1].startsWith(pre))) || all.find(k2) || all[0]; if (hit) break; }
    if (hit) { out[k] = hit; if (!pre && k === 'nozzle') pre = hit.split('.')[1].split('_').slice(0, -2).join('_') + '_'; } }
  // the address the integration was set up with, when the printer's device shows it
  const e = (hass && hass.entities && out.nozzle && hass.entities[out.nozzle]) || null, d = e && hass.devices && hass.devices[e.device_id], u = d && d.configuration_url;
  if (u) { const p = parseHost(u); if (p) out.host = p.http.replace(/^https?:\/\//, '').replace(/:(80|4408|4409)$/, ':7125'); }
  return out; };

/* ---------- visual editor: three modules (printer, CFS, Spoolman) ---------- */
const EDITOR_SCHEMA = (c) => [
  { name: 'name', selector: { text: {} } },
  { name: 'host', selector: { text: {} } },
  { type: 'expandable', name: '', title: 'K2 printer', icon: 'mdi:printer-3d', flatten: true, expanded: true, schema: [
    { name: 'show_printer', selector: { boolean: {} } },
    ...(c.show_printer === false ? [] : [
      { name: 'panels', selector: { select: { multiple: true, mode: 'list', options: PRINTER_PANELS.map((p) => ({ value: p, label: `${PANELS[p][0]}: ${PANELS[p][3]}` })) } } },
      { type: 'expandable', name: '', title: 'Temperatures', flatten: true, schema: [
        { type: 'grid', name: '', flatten: true, schema: [
          { name: 'nozzle', selector: { entity: { domain: 'sensor' } } }, { name: 'nozzle_target', selector: { entity: { domain: ['number', 'input_number', 'sensor'] } } },
          { name: 'bed', selector: { entity: { domain: 'sensor' } } }, { name: 'bed_target', selector: { entity: { domain: ['number', 'input_number', 'sensor'] } } },
          { name: 'chamber', selector: { entity: { domain: 'sensor' } } }, { name: 'chamber_target', selector: { entity: { domain: ['number', 'input_number', 'sensor'] } } },
          { name: 'mcu', selector: { entity: { domain: 'sensor' } } }] }] },
      { name: 'macros', selector: { text: { multiple: true } } },
      { type: 'grid', name: '', flatten: true, schema: [{ name: 'lock', selector: { boolean: {} } }, { name: 'unlock_minutes', selector: { number: { min: 1, max: 60, mode: 'box', unit_of_measurement: 'min' } } }] }]) ] },
  { type: 'expandable', name: '', title: 'CFS', icon: 'mdi:tray-full', flatten: true, schema: [
    { name: 'show_cfs', selector: { boolean: {} } },
    ...(c.show_cfs === false ? [] : [{ type: 'grid', name: '', flatten: true, schema: [{ name: 'cfs_humidity', selector: { entity: { domain: 'sensor' } } }, { name: 'cfs_temperature', selector: { entity: { domain: 'sensor' } } }] },
      { name: 'humidity_warning', selector: { number: { min: 10, max: 90, mode: 'box', unit_of_measurement: '%' } } }]) ] },
  { type: 'expandable', name: '', title: 'Spoolman', icon: 'mdi:printer-3d-nozzle', flatten: true, schema: [{ name: 'show_spoolman', selector: { boolean: {} } }] },
];
const EDITOR_LABELS = { name: 'Name', host: 'Printer address (Moonraker)', show_printer: 'Show the printer module', panels: 'Printer panels', nozzle: 'Nozzle temperature', nozzle_target: 'Nozzle target', bed: 'Bed temperature', bed_target: 'Bed target',
  chamber: 'Chamber temperature', chamber_target: 'Chamber target', mcu: 'Board (MCU) temperature', macros: 'Favorite macros', lock: 'Lock live changes while printing', unlock_minutes: 'Unlocked for',
  show_cfs: 'Show the CFS module', cfs_humidity: 'Humidity sensor (optional)', cfs_temperature: 'Temperature sensor (optional)', humidity_warning: 'Humidity warning above', show_spoolman: 'Show the Spoolman module' };
const EDITOR_HELP = { host: 'IP or name of the K2, port 7125 if left out. From an https dashboard use a wss:// address (see the README).', panels: 'Each panel is a foldable section. Leave empty for the default set.',
  macros: 'Macro names, optionally with a label: LOAD_FILAMENT: Load', lock: 'Z offset, speed, flow, console and macros need a tap on the padlock during a print.',
  cfs_humidity: 'Leave empty to use what the CFS reports through Moonraker.', show_spoolman: 'Needs a [spoolman] section in moonraker.conf. Spool Location "Slot 1".."Slot 4" (5..8 for a second CFS) or "Ext" links a spool to a slot.' };
class K2PrinterCardEditor extends HTMLElement {
  setConfig(c) { this._config = c; this.render(); }
  set hass(h) { this._hass = h; if (this.form) this.form.hass = h; this.fill(); }
  connectedCallback() { this.render(); this.fill(); }
  // a card with no entities yet gets the ones found in Home Assistant, once
  fill() { const c = this._config; if (!c || !this._hass || this.filled) return; this.filled = true; if (TEMP_FIELDS.some((k) => k in c) && c.host) return;
    const d = detect(this._hass), add = Object.fromEntries(Object.entries(d).filter(([k]) => !(k in c))); if (Object.keys(add).length) this.changed({ ...c, ...add }); }
  changed(v) { this._config = v; this.render(); this.dispatchEvent(new CustomEvent('config-changed', { detail: { config: v }, bubbles: true, composed: true })); }
  render() {
    if (!this._config || !this.isConnected) return;
    if (!this.form) { this.form = document.createElement('ha-form'); this.form.computeLabel = (s) => EDITOR_LABELS[s.name] || s.title || s.name; this.form.computeHelper = (s) => EDITOR_HELP[s.name];
      this.form.addEventListener('value-changed', (e) => { e.stopPropagation(); const v = { ...e.detail.value }; for (const k of Object.keys(v)) if (v[k] === '' || v[k] == null || (Array.isArray(v[k]) && !v[k].length)) delete v[k]; this.changed(v); });
      this.append(this.form); }
    const d = { show_printer: true, show_cfs: true, lock: true, unlock_minutes: 5, ...this._config };
    this.form.hass = this._hass; this.form.schema = EDITOR_SCHEMA(d); this.form.data = d;
  }
}
if (!customElements.get(TAG)) customElements.define(TAG, K2PrinterCard);
if (!customElements.get(TAG + '-editor')) customElements.define(TAG + '-editor', K2PrinterCardEditor);
window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === TAG)) window.customCards.push({ type: TAG, name: 'K2 Printer Card', description: 'Creality K2 printer, CFS and Spoolman, straight from Moonraker.', preview: false, documentationURL: 'https://github.com/paulorfo/k2-printer-card' });
console.info(`%c K2-PRINTER-CARD %c v${K2_VERSION} `, 'background:#356FA6;color:#fff;border-radius:3px 0 0 3px', 'background:#e5e7eb;color:#111;border-radius:0 3px 3px 0');
