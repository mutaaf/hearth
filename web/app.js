// Hearth web app. No framework, no build step: state lives in `tvs`, the
// server pushes changes over /api/events, and render() repaints. Touch feel
// lives in feel.js, the setup wizard in setup.js, skins are pure CSS.
// First: it notes whether an older Hearth left storage here before this launch writes any.
import { createWhatsNew } from './whatsnew.js';
import { applySkin, feedback, gesturePad, haptic, HAPTIC_HINT, hapticSupport, pressable, prefs, savePrefs, sound, soundOn } from './feel.js';
import { createSetup } from './setup.js';
import { currentScreen, screen, scrollDepth, track } from './analytics.js';
import { plain, quip } from './quips.js';
import { createEggs } from './eggs.js';
import { createTour } from './tour.js';
import { createGuide } from './guide.js';
import { hydrate, STAR, storeIconImg, tvIconImg } from './icons.js';
import { createInstall } from './install.js';
import { createAway, keepOffline } from './away.js'; // away: Light Racer
import { createHousehold } from './household.js'; // who's in the house
import { createPull } from './pull.js';
import { awake, badge, launch, noZoom, onResume, persist } from './native.js';
import { createBulk } from './bulk.js';
import { createAnnounce } from './announce.js';
import { createScenes } from './scenes.js';
import { createLauncher } from './launcher.js';
import { createHealth } from './health.js'; // health
import { createEnergy } from './energy.js';
import { createDoctor } from './doctor.js'; // doctor
import { createLink } from './link.js';
import { createWake } from './wake.js';
import { createShare, inviteIn } from './share.js';
import { activityBadge, activityOf, createModes, housePalette, paletteFor, renderRightNow } from './modes.js';

const $ = (sel, el = document) => el.querySelector(sel);
const tvs = new Map();
const appCache = new Map();
let nearby = [];
let current = null;
let tab = 'remote';
let editing = null;
let firstPaint = true;
let greeted = false;

applySkin();

// Friendly names for what's on screen (LG reports the foreground app id).
const APP_NAMES = {
  netflix: 'Netflix',
  'youtube.leanback.v4': 'YouTube',
  'youtube.leanback.kids.v4': 'YouTube Kids',
  amazon: 'Prime Video',
  'com.disney.disneyplus-prod': 'Disney+',
  hulu: 'Hulu',
  'com.hbo.hbomax': 'Max',
  'spotify-beehive': 'Spotify',
  'com.apple.appletv': 'Apple TV',
  'com.webos.app.livetv': 'Live TV',
  'com.webos.app.home': 'Home',
  'com.webos.app.homeconnect': 'Home',
  'com.webos.app.browser': 'Browser',
  'com.webos.app.photovideo': 'Photos',
  'com.webos.app.screensaver': 'Screensaver',
};
const KEY_LABEL = {
  up: 'UP', down: 'DOWN', left: 'LEFT', right: 'RIGHT', ok: 'OK', back: 'BACK', home: 'HOME', menu: 'MENU',
  volup: 'VOL+', voldown: 'VOL-', mute: 'MUTE', chup: 'CH+', chdown: 'CH-', play: 'PLAY', pause: 'PAUSE',
  rewind: 'REW', forward: 'FFWD', source: 'SOURCE', info: 'INFO', exit: 'EXIT', stop: 'STOP',
};

// ── Helpers ──────────────────────────────────────────────
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// The demo on mutaafaziz.com/hearth/demo swaps the server for simulated TVs
// (web/demo.js), and the phone app (hearth-app) for the hub running on the
// phone itself (window.HearthHost, same { api, events } shape); everything
// else in the app is identical.
const demo = window.HearthDemo ?? window.HearthHost;
// The phone app carries the demo too (demo.html): offer it there, not at home.
if (window.HearthHost?.native && !window.HearthDemo) {
  for (const el of document.querySelectorAll('.demo-link, .demo-row, .pro-row')) el.hidden = false;
}
// The phone app's "Share usage stats" (hearth-app src/telemetry.js and its usage counts): shown only when the
// app says where the switch is. Off: the app sends no counts or crash reports and deletes its install ids.
const usageSwitch = () => window.HearthHost?.native && !window.HearthDemo && typeof window.HearthHost.usage === 'boolean';
if (usageSwitch()) document.querySelector('.usage-row').hidden = false;
if (window.HearthHost) document.documentElement.dataset.host = 'app'; // hides web-only bits (style.css)

async function api(method, path, body) {
  if (demo) return demo.api(method, path, body);
  const init = { method };
  if (method !== 'GET' && method !== 'DELETE') {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body ?? {});
  }
  // Never hang: pairing, launches that wake TVs, the doctor and AI notes can
  // legitimately take a while; everything else answers in seconds.
  const slow = /\/(pair|launch|doctor|insights|scan|bulk|power|key|volume|input|wake-test|guide|draft|try)$|^\/handoff\/|^\/ai\/|^\/tvs$|\/run$/.test(path); // keys may wake the TV first
  init.signal = AbortSignal.timeout?.(slow ? 90_000 : 15_000);
  let res;
  try {
    res = await fetch(`/api${path}`, init);
  } catch (err) {
    if (err?.name === 'TimeoutError') throw new Error('Hearth took too long to answer. Try again.');
    throw new Error('Can’t reach Hearth right now');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) household.locked(); // this phone was removed from the house
  if (!res.ok) throw new Error(data.error || `Something went wrong (${res.status})`);
  return data;
}

const household = createHousehold({ api, note, isDemo: Boolean(demo) });
const eggs = createEggs({ note, feedback, savePrefs: (p) => (savePrefs(p), refreshFields(), render()) });
document.querySelector('.masthead .brand')?.addEventListener('click', () => eggs.logo());

// The toast. kind: true/'error', 'success', 'wake', or info (default).
// It sits in the top layer (popover), so it shows over open sheets too, and
// it's never blank: an empty or junk message becomes a friendly line.
// Short by design: 1.6-3 s (errors 3.6 s). The same line again doesn't restart
// it (a burst of failed presses used to keep one up for good); a finger on it
// pauses it; a flick in any direction but down, or a tap, sends it away.
const NOTE_ICON = { error: '!', success: '✓', wake: '⚡', info: '' };
const noteMs = (type, text) => (type === 'error' ? 3600 : Math.min(3000, 1600 + text.length * 18));
const toast = { timer: 0, until: 0, text: '', held: false, hiding: 0 };
function note(message, kind = false) {
  const type = kind === true ? 'error' : kind || 'info';
  const text = plain(message, type === 'error' ? quip('oops') : '');
  if (!text) return;
  if (type === 'error') track('ui_error', { message: text.slice(0, 80), screen: currentScreen() ?? '' });
  const el = $('#note');
  const up = el.classList.contains('show');
  if (up && text === toast.text && el.dataset.kind === type) return; // already saying it
  clearTimeout(toast.hiding);
  el.querySelector('.note-text').textContent = text;
  el.querySelector('.note-ico').textContent = NOTE_ICON[type] ?? '';
  el.dataset.kind = type;
  toast.text = text;
  const ms = noteMs(type, text);
  el.style.setProperty('--note-ms', `${ms}ms`);
  if (toast.held) return; // mid-drag: new words, same gesture; the timer starts on release
  el.style.translate = '';
  el.style.opacity = '';
  try {
    // Re-open it when a sheet opened since: the top layer stacks by order, so
    // the toast must go back on top of that dialog (or it sits dimmed under it).
    const open = el.matches(':popover-open');
    if (open && document.querySelector('dialog:modal')) el.hidePopover();
    if (!open || !el.matches(':popover-open')) el.showPopover();
  } catch {}
  el.classList.remove('show', 'paused');
  void el.offsetWidth; // restart the entrance and the timer bar
  el.classList.add('show');
  armNote(ms);
}
function armNote(ms) {
  clearTimeout(toast.timer);
  toast.until = Date.now() + ms;
  toast.timer = setTimeout(hideNote, ms);
}
function hideNote() {
  const el = $('#note');
  clearTimeout(toast.timer);
  toast.until = 0;
  toast.held = false;
  toast.text = '';
  el.classList.remove('show', 'paused');
  clearTimeout(toast.hiding);
  toast.hiding = setTimeout(() => {
    if (el.classList.contains('show')) return;
    el.style.translate = '';
    el.style.opacity = '';
    try {
      el.hidePopover();
    } catch {}
  }, 450);
}
// Timers sleep with the app in the background: a toast that outlived its
// time while away goes the moment the app is back.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && toast.until && !toast.held && Date.now() >= toast.until) hideNote();
});
// Flick it away (up or sideways), or tap it. The pill follows the finger, and
// pointer capture keeps the gesture ours when the finger leaves the pill.
{
  const el = document.querySelector('#note');
  let g = null;
  el?.addEventListener('pointerdown', (e) => {
    if (!el.classList.contains('show')) return;
    g = { x: e.clientX, y: e.clientY, t: performance.now(), dx: 0, dy: 0, left: Math.max(0, toast.until - Date.now()), text: toast.text };
    try {
      el.setPointerCapture(e.pointerId);
    } catch {}
    clearTimeout(toast.timer); // a finger on it holds it
    toast.held = true;
    el.classList.add('paused');
  });
  el?.addEventListener('pointermove', (e) => {
    if (!g) return;
    g.dx = e.clientX - g.x;
    g.dy = e.clientY - g.y;
    const dy = g.dy < 0 ? g.dy : g.dy * 0.2; // down only rubber-bands
    el.style.translate = `${g.dx}px ${dy}px`;
    el.style.opacity = String(Math.max(0.2, 1 - Math.max(Math.abs(g.dx) / 220, -g.dy / 90, 0)));
  });
  const end = (e) => {
    if (!g) return;
    const { dx, dy, t, left, text: g0text } = g;
    g = null;
    toast.held = false;
    el.classList.remove('paused');
    const v = Math.hypot(dx, dy) / Math.max(1, performance.now() - t); // px/ms
    const tap = Math.hypot(dx, dy) < 8 && e.type === 'pointerup';
    const flung = dy < -24 || Math.abs(dx) > 60 || (v > 0.35 && (dy < 0 || Math.abs(dx) > Math.abs(dy)));
    if (tap || flung) {
      if (flung) el.style.translate = `${dx * 2.5}px ${Math.min(dy, 0) * 2.5 - (Math.abs(dx) > Math.abs(dy) ? 0 : 60)}px`;
      el.style.opacity = '0';
      return hideNote();
    }
    el.style.translate = '';
    el.style.opacity = '';
    armNote(Math.max(1200, g0text === toast.text ? left : noteMs(el.dataset.kind, toast.text))); // let go: it finishes its time
  };
  el?.addEventListener('pointerup', end);
  el?.addEventListener('pointercancel', end);
  el?.addEventListener('lostpointercapture', end);
}

const isOn = (t) => t.state?.online && t.state.power === 'on';
// Older Samsungs answer the network even asleep, so we can't know: "Ready".
const isUnknown = (t) => t.state?.online && t.state.power === 'unknown';
const isStandby = (t) => t.state?.online && /standby|screen_off|screen_saver/.test(t.state.power);
const ledClass = (t) => (!t.paired ? 'unpaired' : isOn(t) ? 'on' : isStandby(t) ? 'standby' : 'off');
// The link (web/link.js): who Hearth is looking for, who just moved.
let link = null;
const statusWord = (t) =>
  link?.isSeeking(t.id) && !t.state?.online ? 'Looking…' : link?.justMoved(t.id) && t.state?.online ? 'New address · found' :
  t.state?.unavailable ? 'Needs setup' : !t.paired ? (t.state?.online ? 'On · tap to connect' : 'Off · tap to connect') : isOn(t) ? 'On' : isUnknown(t) ? 'Ready' : t.state?.online ? 'Asleep' : 'Off';
const BRANDS = { lg: 'LG', samsung: 'Samsung', roku: 'Roku', androidtv: 'Google TV', appletv: 'Apple TV' };
const brandName = (b) => BRANDS[b] ?? 'TV';

function appName(t) {
  if (t.state?.appTitle) return t.state.appTitle;
  if (t.state?.inputLabel) return t.state.inputLabel; // what's on that HDMI port
  const id = t.state?.app;
  if (!id) return isOn(t) ? 'On' : '';
  const cached = appCache.get(t.id)?.find((a) => a.id === id);
  if (cached) return cached.title;
  if (APP_NAMES[id]) return APP_NAMES[id];
  const hdmi = id.match(/hdmi(\d)/i);
  if (hdmi) return `HDMI ${hdmi[1]}`;
  const last = id.split('.').pop().replace(/[-_]/g, ' ');
  return last.charAt(0).toUpperCase() + last.slice(1);
}

function tint(text) {
  let h = 0;
  for (const c of text) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `oklch(0.55 0.15 ${h})`;
}

// ── House view ───────────────────────────────────────────
function renderHouse() {
  const list = [...tvs.values()];
  const on = list.filter(isOn).length;
  badge(on); // the app icon: how many TVs are on
  $('#empty').hidden = list.length > 0;
  $('#units').hidden = list.length === 0;
  $('#allOff').disabled = list.length === 0;
  $('#heroLine').textContent =
    list.length === 0 ? 'One remote for the whole house.'
    : on === 0 ? 'All quiet. Every screen is off.'
    : on === list.length ? `All ${on} screen${on === 1 ? ' is' : 's are'} on.`
    : `${on} of ${list.length} screens are on.`;
  $('#onCount').textContent = list.length ? `${on} on · ${list.length} total · long-press a TV to select` : '';
  renderRightNow(list); // modes.js: the house's "Right now" line

  const banner = $('#nearby');
  banner.hidden = !nearby.length;
  if (nearby.length) {
    $('#nearbyName').textContent = nearby.length === 1 ? `New TV nearby: ${nearby[0].name}` : `${nearby.length} new TVs nearby`;
  }

  const units = $('#units');
  units.classList.toggle('settled', !firstPaint);
  units.innerHTML = list
    .map((t, i) => `
      <article data-brand="${esc(t.brand)}" class="unit ${ledClass(t)} ${link?.isSeeking(t.id) && !t.state?.online ? 'seeking' : ''} ${link?.justMoved(t.id) ? 'moved' : ''} act-${activityOf(t).kind} ${bulk?.isSelected(t.id) ? 'selected' : ''}" style="--i:${i}" data-press="long" data-open="${esc(t.id)}" tabindex="0" role="button" aria-label="${esc(t.name)}, ${esc(statusWord(t))}. Long-press to select."${bulk?.selecting ? ` aria-pressed="${bulk.isSelected(t.id)}"` : ''}>
        <span class="sel-check" aria-hidden="true"></span>
        <div class="screen"><div class="scan"></div>${activityBadge(t)}<span class="now">${esc(appName(t))}</span></div>
        ${t.paired || t.canWake ? `<button type="button" class="quick" data-press="down" data-quick="${esc(t.id)}" aria-label="Power ${esc(t.name)}"><svg><use href="#i-power"/></svg></button>` : ''}
        <div class="unit-meta">
          <h3 class="unit-name">${esc(t.name)}</h3>
          <p class="unit-sub mono">${esc([t.room !== t.name ? t.room : '', brandName(t.brand), t.model].filter(Boolean).join(' · '))}</p>
          <span class="unit-state mono"><span class="led"></span>${esc(statusWord(t))}</span>
        </div>
        ${t.paired ? '' : '<span class="unit-pair mono">Tap to connect</span>'}
        ${t.paired && !t.state?.online && !wentOff(t) && !link?.isSeeking(t.id) ? `<button type="button" class="unit-fix" data-press="up" data-doctor="fix" data-tv="${esc(t.id)}">Fix</button>` : ''}
      </article>`)
    .join('');
  if (list.length) firstPaint = false;
  launcher.renderHouse();
  houseField?.setShape(on ? 'hearth-house' : 'hearth-flame', { pin: true });
  houseField?.set({ palette: housePalette(list) }); // games glow neon, browsing ice
}

// ── Remote view ──────────────────────────────────────────
function renderSwitcher() {
  const list = [...tvs.values()];
  const bar = $('#switcher');
  const html = list
    .map((t) => `<button type="button" role="tab" class="switch ${t.id === current ? 'active' : ''}" data-press="up" data-switch="${esc(t.id)}" aria-selected="${t.id === current}"><span class="led ${ledClass(t)}"></span>${esc(t.name)}</button>`)
    .join('');
  if (bar.innerHTML !== html) {
    bar.innerHTML = html;
    bar.querySelector('.active')?.scrollIntoView({ inline: 'center', block: 'nearest' });
  }
}

// A paired TV that isn't answering. Still paired, so there's nothing to fix:
// say how to turn it on, and say so plainly when it keeps switching itself off.
// Off the network is "off" unless a press just failed (`off.trouble`): a TV
// switched off with its own remote, or off for days, is not a problem to fix.
const wentOff = (t) => t.paired && !t.state?.online && !t.off?.trouble;
function renderFixBanner(t) {
  const show = t.paired && !t.state?.online;
  $('#fixBanner').hidden = !show;
  if (!show) return;
  const auto = t.off?.autoOff;
  const btn = $('#fixBannerBtn');
  btn.dataset.tv = t.id;
  if (auto) {
    $('#fixBannerTitle').textContent = `Turns itself off after ~${auto.minutes} min`;
    $('#fixBannerText').textContent = 'A setting on the TV does it. Hearth is still connected.';
    btn.textContent = 'How to stop it';
    btn.removeAttribute('data-doctor');
    btn.dataset.action = 'tv-health-now';
  } else {
    const off = wentOff(t);
    $('#fixBannerTitle').textContent = off ? 'Switched off' : 'Not responding';
    $('#fixBannerText').textContent = off ? (canWakeNow(t) ? 'Press any button and it wakes up. Still connected.' : 'Turn it on with its own remote, or let your phone do it.') : 'Asleep, unplugged, or moved?';
    if (off && !canWakeNow(t)) {
      // Off, and the phone can't turn it on yet: the coach sets that up.
      btn.textContent = 'Set up';
      btn.removeAttribute('data-doctor');
      btn.dataset.action = 'tv-wake';
      btn.dataset.from = 'banner';
    } else {
      btn.textContent = off ? 'Check it' : 'Fix it';
      btn.dataset.doctor = 'fix';
      delete btn.dataset.action;
    }
  }
}

function renderRemote() {
  const t = tvs.get(current);
  if (!t) return;
  const caps = t.capabilities ?? {};
  renderSwitcher();
  const bits = [statusWord(t)];
  if (isOn(t) && t.state.app) bits.push(appName(t));
  if (isOn(t) && t.state.nowPlaying) bits.push(t.state.nowPlaying);
  if (t.state?.unavailable) bits.push(t.state.unavailable);
  if (t.state?.volume != null) bits.push(`vol ${t.state.volume}${t.state.muted ? ' (muted)' : ''}`);
  $('#rStatus').textContent = bits.join(' · ');
  $('#rLed').className = `led ${ledClass(t)}`;
  $('#p-remote').classList.toggle('offline', !t.state?.online);
  $('#pairBanner').hidden = t.paired;
  renderFixBanner(t);

  const showMeter = caps.volumeLevel && t.state?.volume != null;
  $('#meter').hidden = !showMeter;
  if (showMeter) {
    $('#meterFill').style.height = `${t.state.muted ? 0 : t.state.volume}%`;
    $('#meterVal').textContent = t.state.muted ? '×' : t.state.volume;
  }

  // Tabs adapt to what this TV can do.
  $('#sayTab').hidden = !caps.toast;
  $('#tabs').classList.toggle('three', !caps.toast);
  if (tab === 'say' && !caps.toast) setTab('remote');
  $('#sourceKey').hidden = t.brand !== 'samsung';
  for (const el of document.querySelectorAll('#apps .app')) {
    el.classList.toggle('current', el.dataset.app === t.state?.app);
    el.classList.toggle('fav', Boolean(t.favorites?.includes(el.dataset.app)));
  }
  renderFavorites(t);
  launcher.renderPanel(t);
  renderLcd(t);
  renderAurora(t);
  modes?.update(t); // modes.js: activity chip + auto Trackpad/Gamepad
}

// 8-bit skin: the dot-matrix screen narrates the TV.
let lastKey = '';
function renderLcd(t) {
  if (prefs.skin !== '8bit') return;
  $('#lcd1').textContent = t.name.toUpperCase();
  $('#lcd2').textContent = !t.paired ? 'NOT CONNECTED' : isOn(t) ? (appName(t) || 'ON').toUpperCase() : isStandby(t) ? 'STANDBY' : 'OFF';
  const v = t.state?.volume;
  $('#lcd3').innerHTML = v == null
    ? '<b>VOL</b>--'
    : `<b>VOL</b>${Array.from({ length: 10 }, (_, i) => `<i class="${!t.state.muted && i < Math.round(v / 10) ? '' : 'off'}"></i>`).join('')}`;
  $('#lcd4').textContent = lastKey ? `> ${lastKey}` : '> READY';
}

function lcdKey(key) {
  if (prefs.skin !== '8bit') return;
  lastKey = KEY_LABEL[key] ?? key.toUpperCase();
  $('#lcd4').textContent = `> ${lastKey}`;
  const lcd = $('#lcd');
  lcd.classList.remove('flash');
  void lcd.offsetWidth;
  lcd.classList.add('flash');
}

function setTab(name) {
  if (name !== tab) track('remote_tab', { tab: name });
  tab = name;
  const aurora = prefs.skin === 'aurora';
  for (const b of document.querySelectorAll('#tabs .tab, .sheet-bar [data-tab]')) b.classList.toggle('active', b.dataset.tab === name);
  // Aurora keeps the orb on screen and slides the other panels up over it.
  for (const p of document.querySelectorAll('.panel')) p.hidden = p.dataset.panel !== name && !(aurora && p.dataset.panel === 'remote');
  $('#scrim').hidden = !(aurora && name !== 'remote');
  $('.panels').scrollTop = 0;
}

async function loadExtras(t) {
  if (!t.state?.online || !t.paired) return;
  try {
    const apps = await api('GET', `/tvs/${t.id}/apps`);
    appCache.set(t.id, apps);
    if (current === t.id) renderApps(t, apps);
  } catch (err) {
    if (current === t.id) $('#apps').innerHTML = `<p class="hint mono">${esc(err.message)}</p>`;
  }
  if (t.capabilities?.inputs) {
    try {
      const inputs = await api('GET', `/tvs/${t.id}/inputs`);
      if (current === t.id) renderInputs(inputs);
    } catch {}
  } else if (current === t.id) {
    $('#inputs').innerHTML = '';
  }
}

function monogram(title) {
  const span = document.createElement('span');
  span.textContent = (title.match(/[A-Za-z0-9+]/) ?? ['•'])[0].toUpperCase();
  return span;
}

function renderApps(t, apps) {
  const shelf = $('#apps');
  if (!apps.length) {
    shelf.innerHTML = '<p class="hint mono">No apps reported by this TV.</p>';
    return;
  }
  shelf.innerHTML = apps.map((a) => appTile(t, a)).join('');
  hydrate(shelf, api);
  renderRemote();
}

function appTile(t, a) {
  return `<button type="button" class="app" data-press="long" data-app="${esc(a.id)}">
        <span class="app-icon" style="--tint:${tint(a.title)}"><span>${esc(monogram(a.title).textContent)}</span>${
          (t.capabilities?.appIcons && a.icon ? tvIconImg(t.id, a.icon) : '') + storeIconImg(a.title, { strict: true })
        }</span>
        <span>${esc(a.title)}</span>${STAR}</button>`;
}

let favoritesHtml = '';
function renderFavorites(t) {
  const apps = appCache.get(t.id) ?? [];
  const favorites = (t.favorites ?? []).map((id) => apps.find((a) => a.id === id)).filter(Boolean);
  const html = favorites.length
    ? favorites.map((a) => appTile(t, a)).join('')
    : apps.length ? '<p class="hint mono">Hold an app on this TV to make it a favorite.</p>' : '';
  const row = $('#favorites');
  $('#favTitle').hidden = !favorites.length;
  if (html !== favoritesHtml) {
    favoritesHtml = html;
    row.innerHTML = html;
    hydrate(row, api);
  }
  for (const el of row.querySelectorAll('.app')) el.classList.toggle('current', el.dataset.app === t.state?.app);
}

async function toggleFavorite(t, id) {
  if (!id) return note('Can’t find that app on this TV', true);
  const before = t.favorites ?? [];
  const adding = !before.includes(id);
  const show = (favorites) => {
    tvs.set(t.id, { ...tvs.get(t.id), favorites });
    if (current === t.id) renderRemote();
  };
  const favorites = adding ? [...before, id] : before.filter((f) => f !== id);
  show(favorites);
  try {
    await api('PATCH', `/tvs/${t.id}`, { favorites });
    feedback('success');
    note(adding ? 'Added to favorites' : 'Removed from favorites', 'success');
  } catch (err) {
    show(before);
    note(err.message, true);
  }
}

function renderInputs(inputs) {
  $('#inputs').innerHTML = inputs.length
    ? inputs.map((i) => `<button type="button" class="chip ${i.connected ? '' : 'off'}" data-press="up" data-input="${esc(i.id)}">${esc(i.label)}</button>`).join('')
    : '<p class="hint mono">No inputs reported.</p>';
}


// ── Aurora: the smart strip, edge sliders, smart dock, living fields ──
const latency = [];
function noteLatency(ms) {
  latency.push(ms);
  if (latency.length > 12) latency.shift();
}
const avgLatency = () => (latency.length ? Math.round(latency.reduce((a, b) => a + b, 0) / latency.length) : null);

function ago(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

// Things worth knowing right now, in priority order. Cycles in the ticker.
function insights(t) {
  const out = [];
  const others = [...tvs.values()].filter((o) => o.id !== t.id && isOn(o));
  const hour = new Date().getHours();
  if (t.state?.unavailable) out.push(t.state.unavailable);
  if (!t.paired) out.push('Not connected yet — tap Connect above');
  if (isOn(t) && t.state.nowPlaying) out.push(`Now playing: ${t.state.nowPlaying}`);
  else if (t.paired && !isOn(t) && !isUnknown(t)) out.push(canWakeNow(t) ? `${t.state?.online ? 'Asleep' : 'Off'} · press any button to wake it` : 'Off · turn it on with its own remote once');
  if (t.state?.muted) out.push('Muted · tap the ring to unmute');
  if ((t.state?.volume ?? 0) >= 60) out.push(`Loud · volume ${t.state.volume}`);
  if (isOn(t) && t.since && Date.now() - t.since > 2 * 3600e3) out.push(`On for ${ago(Date.now() - t.since)} · time for a break?`);
  if ((hour >= 22 || hour < 5) && (isOn(t) || others.length)) out.push('Late night · hold ⏻ to turn every TV off');
  if (others.length) out.push(`${others.length} other screen${others.length > 1 ? 's' : ''} on: ${others.map((o) => `${o.name}${appName(o) && appName(o) !== 'On' ? ` (${appName(o)})` : ''}`).join(', ')}`);
  if (t.capabilities?.remote === false) out.push('Google TV: volume, mute and apps work · arrows need Google’s code');
  out.push('Drag the orb like a joystick · flick to swipe · hold OK for a long press');
  return out;
}

let tickerTimer = 0;
let tickerIndex = 0;
function renderAurora(t) {
  if (prefs.skin !== 'aurora') return;
  const on = isOn(t);
  $('#hudKicker span').textContent = `${t.name} · ${brandName(t.brand)}${t.model ? ` ${t.model}` : ''}`;
  $('#hudTitle').textContent = !t.paired ? 'Not connected' : on ? (t.state.app || t.state.appTitle ? appName(t) : 'Home screen') : t.state?.online ? 'Asleep' : 'Off';
  const chips = [];
  if (t.paired && t.since) chips.push(`<span class="${on ? 'hot' : ''}">${on ? 'On' : 'Off'} ${ago(Date.now() - t.since)}</span>`);
  const ms = avgLatency();
  if (ms != null && t.state?.online) chips.push(`<span>${ms < 80 ? '◉' : '◎'} ${ms} ms</span>`);
  if (t.state?.muted) chips.push('<span class="hot">Muted</span>');
  if (t.capabilities?.remote === false) chips.push('<span>Cast</span>');
  $('#hudChips').innerHTML = chips.join('');

  const v = t.state?.volume;
  const vol = $('.hud-vol');
  vol.classList.toggle('muted', Boolean(t.state?.muted));
  $('#hudVol').textContent = v == null ? '±' : t.state.muted ? '×' : v;
  $('#hudVolLabel').textContent = t.state?.muted ? 'muted' : 'vol';
  $('#hudVolArc').setAttribute('stroke-dasharray', `${v == null ? 0 : t.state.muted ? 0 : v} 100`);
  renderVolSlider(t);

  const lines = insights(t);
  const ticker = $('#hudTicker');
  if (!tickerTimer) {
    tickerTimer = setInterval(() => {
      const tv = tvs.get(current);
      if (!tv || prefs.skin !== 'aurora') return;
      const all = insights(tv);
      tickerIndex = (tickerIndex + 1) % all.length;
      ticker.textContent = all[tickerIndex];
      ticker.classList.remove('swap');
      void ticker.offsetWidth;
      ticker.classList.add('swap');
    }, 5000);
  }
  if (!ticker.textContent || !lines.includes(ticker.textContent)) ticker.textContent = lines[0];
  renderDock(t);
  orbMood(t);
}

// Most-used apps per TV, remembered on this phone.
function usage() {
  try {
    return JSON.parse(localStorage.getItem('hearth.usage') || '{}');
  } catch {
    return {};
  }
}
function countUse(tvIdValue, appId) {
  const u = usage();
  u[tvIdValue] ??= {};
  u[tvIdValue][appId] = (u[tvIdValue][appId] ?? 0) + 1;
  try {
    localStorage.setItem('hearth.usage', JSON.stringify(u));
  } catch {}
}

const playing = new Map();
function renderDock(t) {
  const apps = appCache.get(t.id) ?? [];
  const counts = usage()[t.id] ?? {};
  const favorites = t.favorites ?? [];
  const place = (a) => (favorites.includes(a.id) ? favorites.indexOf(a.id) : favorites.length);
  const top = [...apps].sort((a, b) => place(a) - place(b) || (counts[b.id] ?? 0) - (counts[a.id] ?? 0)).slice(0, 3);
  const caps = t.capabilities ?? {};
  const html = [
    `<button type="button" class="dock-item ${t.state?.muted ? 'on' : ''}" data-press="down" data-key="mute" aria-label="Mute"><svg><use href="#i-mute"/></svg><small>${t.state?.muted ? 'Unmute' : 'Mute'}</small></button>`,
    // Only the TV's own word on play/pause (Apple TV pushes it); otherwise neutral.
    caps.remote === false ? '' : `<button type="button" class="dock-item" data-press="down" data-dock="playpause" aria-label="Play or pause"><svg><use href="#i-${t.state?.playing === 'playing' ? 'pause' : 'play'}"/></svg><small>${t.state?.playing === 'playing' ? 'Pause' : t.state?.playing === 'paused' ? 'Play' : 'Play/Pause'}</small></button>`,
    ...top.map((a) => `<button type="button" class="dock-item app ${a.id === t.state?.app ? 'current' : ''}" data-press="up" data-app="${esc(a.id)}"><i style="--tint:${tint(a.title)}">${
      esc((a.title.match(/[A-Za-z0-9+]/) ?? ['•'])[0].toUpperCase()) + (t.capabilities?.appIcons && a.icon ? tvIconImg(t.id, a.icon) : '') + storeIconImg(a.title, { strict: true })
    }</i><small>${esc(a.title)}</small></button>`),
    `<button type="button" class="dock-item" data-press="up" data-tab="apps" aria-label="All apps"><svg><use href="#i-grid"/></svg><small>Apps</small></button>`,
    caps.inputs || t.brand === 'samsung' || caps.toast ? `<button type="button" class="dock-item" data-press="up" data-tab="${caps.inputs || t.brand === 'samsung' ? 'inputs' : 'say'}" aria-label="More"><svg><use href="#i-dots"/></svg><small>More</small></button>` : '',
  ].join('');
  const dock = $('#smartDock');
  if (dock.innerHTML !== html) {
    dock.innerHTML = html;
    hydrate(dock, api);
  }
}

// The volume slider (aurora): a real slider when the TV can set a level —
// slide anywhere on it and the fill follows your finger (a full slide is 40
// steps, so one swipe can't blast the room), with a tick per step. Tap the
// top/bottom for one step, hold to keep going. TVs that only know up/down get
// the same feel, one step per notch of slide. Channel is a plain rocker.
const VOL_SPAN = 40;
let volDrag = null; // { level } while a finger is sliding
function renderVolSlider(t) {
  const el = $('#volSlider');
  if (!el) return;
  const v = volDrag ? volDrag.level : t.state?.volume;
  const known = v != null && !t.state?.muted;
  el.classList.toggle('absolute', Boolean(t.capabilities?.volumeLevel && t.state?.volume != null));
  el.style.setProperty('--level', known ? v / 100 : 0);
  $('#volVal').textContent = t.state?.muted && !volDrag ? 'mute' : v == null ? 'vol' : v;
  el.setAttribute('aria-valuenow', v ?? 0);
}

function setupSliders() {
  const el = $('#volSlider');
  if (!el) return;
  let g = null;
  let sendTimer = null;
  let lastSent = null;
  const tv = () => (current ? tvs.get(current) : null);
  const absolute = () => {
    const t = tv();
    return Boolean(t?.capabilities?.volumeLevel && t.state?.volume != null);
  };
  // Send the slid level at most every 150 ms, and once more on release.
  const sendLevel = (now = false) => {
    if (!volDrag || volDrag.level === lastSent) return;
    if (!now && sendTimer) return;
    const id = current;
    const level = volDrag.level;
    lastSent = level;
    api('POST', `/tvs/${id}/volume`, { level }).catch((err) => note(err.message, true));
    clearTimeout(sendLevel.egg);
    sendLevel.egg = setTimeout(() => !volDrag && eggs.volume(level), 700); // where it came to rest
    if (!now) sendTimer = setTimeout(() => {
      sendTimer = null;
      sendLevel();
    }, 150);
  };
  const flash = (up) => {
    const cap = el.querySelector(up ? '.up' : '.down');
    cap.classList.remove('hit');
    void cap.offsetWidth;
    cap.classList.add('hit');
  };
  const stop = () => {
    if (!g) return;
    clearTimeout(g.timer);
    el.classList.remove('active', 'sliding');
    g = null;
  };
  el.addEventListener('pointerdown', (e) => {
    if (!current || e.button > 0) return;
    stop();
    try {
      el.setPointerCapture(e.pointerId);
    } catch {}
    const r = el.getBoundingClientRect();
    const up = e.clientY < r.top + r.height / 2;
    g = { id: e.pointerId, y: e.clientY, h: r.height, up, slid: false, steps: 0, timer: 0, delay: 420, start: tv()?.state?.volume ?? 0 };
    el.classList.add('active');
    haptic('tick');
    // Hold without sliding: keep stepping, faster and faster.
    const again = () => {
      if (!g || g.slid) return;
      g.held = true;
      sendKey(g.up ? 'volup' : 'voldown', { repeat: true });
      flash(g.up);
      g.delay = Math.max(80, g.delay * 0.75);
      g.timer = setTimeout(again, g.delay);
    };
    g.timer = setTimeout(again, g.delay);
  });
  el.addEventListener('pointermove', (e) => {
    if (!g || e.pointerId !== g.id || g.held) return;
    const dy = g.y - e.clientY; // up is positive
    if (!g.slid && Math.abs(dy) < 8) return;
    if (!g.slid) {
      g.slid = true;
      clearTimeout(g.timer);
      el.classList.add('sliding');
    }
    const steps = Math.round((dy / g.h) * VOL_SPAN);
    if (absolute()) {
      const level = Math.max(0, Math.min(100, g.start + steps));
      if (level !== volDrag?.level) {
        if (volDrag) haptic('tick');
        volDrag = { level };
        renderVolSlider(tv());
        sendLevel();
      }
    } else {
      // Up/down only: one key per step crossed.
      while (g.steps < steps) {
        g.steps++;
        sendKey('volup', { repeat: true });
        flash(true);
      }
      while (g.steps > steps) {
        g.steps--;
        sendKey('voldown', { repeat: true });
        flash(false);
      }
    }
  });
  const lift = (e) => {
    if (!g || e.pointerId !== g.id) return;
    const { slid, held, up } = g;
    stop();
    if (e.type === 'pointercancel') return;
    if (slid && volDrag) {
      clearTimeout(sendTimer);
      sendTimer = null;
      sendLevel(true);
      const t = tv();
      if (t?.state) t.state.volume = volDrag.level; // until the TV confirms
      volDrag = null;
      feedback('success');
      renderVolSlider(tv());
    } else if (!slid && !held) {
      sendKey(up ? 'volup' : 'voldown');
      flash(up);
    }
  };
  el.addEventListener('pointerup', lift);
  el.addEventListener('pointercancel', lift);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      sendKey(e.key === 'ArrowUp' ? 'volup' : 'voldown');
    }
  });
}

// Sheets over the orb get a segmented bar + a scrim to tap away.
function setupSheets() {
  const scrim = document.createElement('div');
  scrim.className = 'scrim';
  scrim.id = 'scrim';
  scrim.hidden = true;
  scrim.addEventListener('click', () => setTab('remote'));
  $('#remote').append(scrim);
  for (const panel of document.querySelectorAll('.panel:not(.device)')) {
    panel.insertAdjacentHTML('afterbegin', `<div class="sheet-bar">
      <button type="button" data-press="up" data-tab="apps">Apps</button>
      <button type="button" data-press="up" data-tab="inputs">Inputs</button>
      <button type="button" data-press="up" data-tab="say" class="say-tab">Say</button>
      <button type="button" class="close" data-press="up" data-tab="remote" aria-label="Close">✕</button>
    </div>`);
  }
}

// The living fields: one behind the orb, one behind the house.
let orbField = null;
let houseField = null;
function makeField(canvas, stage, opts) {
  const AF = window.AuroraField;
  if (!AF || !window.HearthShapes || !canvas) return null;
  window.HearthShapes.register(AF);
  try {
    // container: the canvas's own CSS box. By default aurora-field sizes the
    // drawing from the parent, which squashed it (the house field is 72dvh of
    // a full-height page) and blurred it. maxDpr 3: sharp on 3× iPhones.
    // fpsFloor 30: the governor's first step down is resolution, so only give
    // it up when frames really suffer.
    return AF.create(canvas, { palette: 'ember', cycle: 0, interactive: false, stage, container: canvas, maxDpr: 3, fpsFloor: 30, ...opts });
  } catch {
    return null;
  }
}
function mountOrb() {
  if (prefs.skin !== 'aurora' || orbField) return;
  const small = innerWidth < 500;
  orbField = makeField($('#orbField'), $('#orbStage'), {
    shapes: ['mind', 'hearth-tv', 'hearth-remote', 'hearth-flame', 'hearth-signal'], initial: 'mind', count: small ? 1800 : 3200, stars: 70, depth: 2.4,
    // A halo just outside the orb's ring, so the particles frame the pad.
    radius: (w) => w * 0.66,
  });
  if (orbField) requestAnimationFrame(() => orbField?.resize());
}
function unmountOrb() {
  orbField?.destroy();
  orbField = null;
  orbPalette = 'ember';
}
let mood = '';
function orbMood(t) {
  if (!orbField) return;
  const next = !t.paired ? 'hearth-tv' : link?.isSeeking(t.id) && !t.state?.online ? 'hearth-signal' : !t.state?.online ? 'hearth-flame' : 'mind';
  if (next !== mood) {
    mood = next;
    orbField.setShape(next, { pin: true });
    orbField.set({ autonomy: next === 'hearth-flame' ? 0.35 : 1 });
  }
  // Tint the particles with what's on: games neon, browsing ice; looking for it, ice.
  const palette = t.state?.online ? paletteFor(activityOf(t).kind) : next === 'hearth-signal' ? 'ice' : 'ember';
  if (palette !== orbPalette) {
    orbPalette = palette;
    orbField.set({ palette });
  }
}
let orbPalette = 'ember';
function orbPointer(type, x, y) {
  if (!orbField) return;
  const zone = $('.orb-zone').getBoundingClientRect();
  const pad = $('#pad').getBoundingClientRect();
  const canvas = $('#orbField').getBoundingClientRect();
  orbField.pointer(type, x + pad.left - canvas.left, y + pad.top - canvas.top);
  void zone;
}
function mountHouseField() {
  if (prefs.skin !== 'aurora' || houseField || current) return;
  const anyOn = [...tvs.values()].some(isOn);
  houseField = makeField($('#houseField'), $('#houseStage'), {
    shapes: ['hearth-house', 'hearth-flame', 'mind'], initial: anyOn ? 'hearth-house' : 'hearth-flame', count: innerWidth < 500 ? 1100 : 2200, stars: 60,
  });
}
function unmountHouseField() {
  houseField?.destroy();
  houseField = null;
}
function refreshFields() {
  unmountOrb();
  unmountHouseField();
  mood = '';
  if (current) mountOrb();
  else mountHouseField();
}

// The masthead frosts once the house scrolls (style.css html.scrolled).
addEventListener('scroll', () => document.documentElement.classList.toggle('scrolled', scrollY > 8), { passive: true });

// What's on screen, for analytics (phone app only, web/analytics.js): the
// open overlay or sheet wins, else the house or a TV's remote. One observer
// instead of a call in every module that opens something.
const houseDepth = scrollDepth(window, 'house');
const OVERLAYS = [['setup', '#setup'], ['health', '#health'], ['energy', '#energy'], ['scene_editor', '#sceneEditor'], ['away', '#away']];
const SHEETS = { settingsSheet: 'settings', editSheet: 'tv_settings', announceSheet: 'announce', shareSheet: 'share_house', shortcutsSheet: 'shortcuts' };
function whereNow() {
  for (const [name, sel] of OVERLAYS) {
    const el = document.querySelector(sel);
    if (el && !el.hidden) return name;
  }
  const sheet = document.querySelector('dialog[open]');
  if (sheet) return SHEETS[sheet.id] ?? (sheet.id ? sheet.id.replace(/Sheet$/, '').replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`) : 'sheet');
  return $('#remote').hidden ? 'house' : 'remote';
}
function noteScreen() {
  const name = whereNow();
  if (name === currentScreen()) return;
  if (currentScreen() === 'house') houseDepth.report({ tvs: tvs.size });
  const t = name === 'remote' && tvs.get(current);
  screen(name, t ? { brand: t.brand, mode: modes?.mode ?? '' } : { tvs: tvs.size });
}
new MutationObserver(noteScreen).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['hidden', 'open'] });
document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && currentScreen() === 'house' && houseDepth.report({ tvs: tvs.size }));

// ── Commands ─────────────────────────────────────────────
// Any button on a sleeping TV wakes it first (Hub.wakeFor); say so, once,
// so the wait reads as "on it" rather than "broken".
const canWakeNow = (t) => t?.paired && t.brand !== 'androidtv' && (t.state?.online || t.canWake);
let wakeNoted = 0;
function noteWaking(id) {
  const t = tvs.get(id);
  if (!t || isOn(t) || isUnknown(t) || !canWakeNow(t) || Date.now() - wakeNoted < 20_000) return;
  wakeNoted = Date.now();
  note(quip('wakingPress', { tv: t.name }), 'wake');
}
// Keys go through one queue so a fast swipe-swipe-tap arrives in order.
let keyQueue = Promise.resolve();
function sendKey(key, opts = {}) {
  if (!current) return;
  const id = current;
  feedback(opts.repeat ? 'tick' : 'key', key);
  lcdKey(key);
  if ((key === 'volup' || key === 'voldown') && !$('#meter').hidden) {
    const m = $('#meter');
    m.classList.remove('bump');
    void m.offsetWidth;
    m.classList.add('bump');
  }
  noteWaking(id);
  const body = { key, ...(opts.hold ? { hold: Math.round(opts.hold) } : {}) };
  modes?.noteKey(key); // playing or browsing? (Stream Center)
  eggs.key(key);
  keyQueue = keyQueue.then(() => {
    const t0 = performance.now();
    return api('POST', `/tvs/${id}/key`, body).then(() => noteLatency(performance.now() - t0));
  }).catch((err) => {
    feedback('error');
    if (/didn’t wake up/.test(err.message)) return link.wakeFailed(id);
    note(err.message, true);
  });
}

async function power(id, on) {
  const t = tvs.get(id);
  track('power', { on, scope: 'one', brand: t?.brand ?? '' });
  if (isUnknown(t)) on = true; // a toggle: powerOn sends WOL + POWER
  haptic('heavy');
  sound(on ? 'on' : 'off');
  try {
    await api('POST', `/tvs/${id}/power`, { on });
    note(on ? quip('waking', { tv: t.name }) : quip('tvOff', { tv: t.name }), on ? 'wake' : 'success');
    eggs.power(id);
  } catch (err) {
    feedback('error');
    if (on && /didn’t wake up/.test(err.message)) return link.wakeFailed(id);
    note(err.message, true);
  }
}

async function allOff() {
  track('power', { on: false, scope: 'all', tvs: tvs.size });
  haptic('heavy');
  sound('off');
  try {
    const res = await api('POST', '/all/power', { on: false });
    const failed = res.results.filter((r) => !r.ok);
    if (failed.length) {
      feedback('error');
      note(`Couldn’t reach: ${failed.map((f) => f.name).join(', ')}`, true);
    } else {
      feedback('success');
      note(quip('allOff'), 'success');
      eggs.allOff();
    }
  } catch (err) {
    feedback('error');
    note(err.message, true);
  }
}

async function say(message) {
  try {
    await api('POST', `/tvs/${current}/toast`, { message });
    feedback('success');
    note(quip('sent'), 'success');
    eggs.said(message);
  } catch (err) {
    feedback('error');
    note(err.message, true);
  }
}

// ── Sheets ───────────────────────────────────────────────
function openSheet(id) {
  const dlg = $(id);
  if (!dlg.open) dlg.showModal();
  return dlg;
}

function openEdit(id = current) {
  const t = tvs.get(id);
  if (!t) return;
  editing = id;
  $('#editName').value = t.name;
  $('#editRoom').value = t.room;
  $('#editMeta').textContent = [brandName(t.brand), t.model, t.ip].filter(Boolean).join(' · ');
  doctor.renderCodes($('#codesBox'), t); // doctor
  renderWakeRow(t);
  openSheet('#editSheet');
}

// TV settings: one row that says how this TV turns on, and opens the coach.
function renderWakeRow(t) {
  const sub = $('#wakeRowSub');
  sub.textContent = 'Checking…';
  api('GET', `/tvs/${t.id}/wake-plan`)
    .then((p) => editing === t.id && (sub.textContent = p.summary))
    .catch(() => (sub.textContent = 'Set it up'));
}


function openSettings() {
  for (const card of document.querySelectorAll('[data-skin-pick]')) card.classList.toggle('active', card.dataset.skinPick === prefs.skin);
  for (const b of document.querySelectorAll('[data-mode-pick]')) {
    b.classList.toggle('active', b.dataset.modePick === prefs.mode);
    b.setAttribute('aria-checked', String(b.dataset.modePick === prefs.mode));
  }
  $('#prefHaptics').checked = prefs.haptics;
  $('#prefHapticsHint').textContent = HAPTIC_HINT[hapticSupport()];
  $('#prefSound').checked = soundOn();
  if (usageSwitch()) $('#prefUsage').checked = window.HearthHost.usage;
  health.renderAiSettings($('#aiSettings')); // health
  openSheet('#settingsSheet');
}

// ── health: report cards + diagnostics + AI notes ─────────
const health = createHealth({ root: $('#health'), note, haptic, feedback, demo });
// ── energy: what each TV costs (power bill → price per kWh) ──
const energy = createEnergy({ root: $('#energy'), api, note, haptic, feedback, demo, getTvs: () => tvs });

// ── Connection guide + support queue (web/guide.js) ─────
const guide = createGuide({ api, note });

// ── Setup wizard ─────────────────────────────────────────
const setup = createSetup({
  root: $('#setup'),
  api,
  note,
  guide,
  onTv: (tv) => {
    tvs.set(tv.id, tv);
    render();
  },
  onClose: () => render(),
  // "Joining someone's house? Scan their code" (web/share.js; `share` is made further down).
  onJoin: () => share.join({ how: 'setup' }),
});

// ── Bulk select + scenes ─────────────────────────────────
const scenes = createScenes({ api, note, getTvs: () => [...tvs.values()] });
const launcher = createLauncher({
  api,
  note,
  getTvs: () => [...tvs.values()],
  getCurrent: () => (current ? tvs.get(current) : null),
  getSelected: () => bulk.selectedIds(),
  isSelecting: () => bulk.selecting,
  toggleFavorite,
});
const bulk = createBulk({
  api,
  note,
  getTvs: () => [...tvs.values()],
  render: () => !current && renderHouse(),
  openEdit: (id) => openEdit(id),
  saveAsScene: (prefill) => {
    bulk.exit();
    scenes.openEditor(null, { name: 'My scene', ...prefill });
  },
});

// "Tell everyone": one message on every TV that can show it.
const announce = createAnnounce({ api, note });

// ── doctor: fix connections + codes & pairing ─────────────
const doctor = createDoctor({
  api,
  note,
  getTv: (id) => tvs.get(id),
  onPair: pairAgain,
  onGuide: (t, symptom) => guide.open({ tvId: t.id, device: { brand: t.brand, model: t.model }, name: t.name, symptom }),
});

const wake = createWake({
  api,
  getTv: (id) => tvs.get(id),
  feedback,
  track,
  note,
  onSaved: (tv) => {
    tvs.set(tv.id, tv);
    current ? renderRemote() : render();
  },
});
// "Share this house" / "Join a house" (web/share.js).
const share = createShare({
  api,
  getTvs: () => [...tvs.values()],
  feedback,
  track,
  note,
  onTvs: (list) => {
    for (const tv of list) tvs.set(tv.id, tv);
    render();
  },
});
// An invite opened as a link: #house=<id>.<key> (the phone app turns
// hearth://join#… into this). Taken out of the address at once.
function houseInvite() {
  const m = location.hash.match(/^#house=(.+)$/);
  if (!m) return false;
  history.replaceState(null, '', `${location.pathname}${location.search}#/`);
  const invite = inviteIn(decodeURIComponent(m[1]));
  if (invite) share.join({ invite, how: 'link' });
  return true;
}
link = createLink({
  getTv: (id) => tvs.get(id),
  current: () => current,
  feedback,
  track,
  onFix: (id) => doctor.handle({ dataset: { doctor: 'fix', tv: id } }),
  onWake: (id) => wake.open(id, { from: 'failed' }),
  onWakeVia: async (id, via) => {
    try {
      const tv = await api('PATCH', `/tvs/${id}`, { wakeVia: via });
      tvs.set(tv.id, tv);
      track('wake_via_set', { how: 'offer', on: true });
      feedback('success');
    } catch (err) {
      note(err.message, true);
    }
  },
  onChange: () => (current ? renderRemote() : render()),
});

// Forget the old key, then jump straight into the right pairing step.
async function pairAgain(tv, how) {
  if (!tv) return;
  try {
    await api('POST', `/tvs/${tv.id}/unpair`);
  } catch (err) {
    return note(err.message, true);
  }
  const fresh = (await api('GET', '/tvs').catch(() => [])).find((t) => t.id === tv.id) ?? { ...tv, paired: false };
  tvs.set(fresh.id, fresh);
  setup.open({ tvId: tv.id, candidate: fresh, step: how === 'lg-pin' ? 'pin' : 'pair', repair: true });
}

// ── Install on home screens + share with family ──────────
const install = createInstall({ api, note, isDemo: Boolean(demo), invite: household.invite });
const away = createAway({ isDemo: Boolean(demo) });

// ── Routing ──────────────────────────────────────────────
// The tour of each screen, the first time it's seen (web/tour.js). Waits
// for the screen to settle; skipped while setup or a sheet is up.
const tour = createTour();
// "What's new", once after an update (web/whatsnew.js); the tour waits for it.
// A callout with `go` (web/whatsnew-notes.js) closes the sheet and opens its place;
// the tour stays away then, so it doesn't land on top of that place.
const whatsNewGo = {
  'scene-say': () => scenes.openEditor(),
  wake: () => {
    const t = tvs.get(current) ?? [...tvs.values()].find((x) => x.paired !== false);
    return t ? wake.open(t.id, { from: 'whatsnew' }) : setup.open();
  },
  settings: () => openSettings(),
};
const whatsNew = createWhatsNew({
  track,
  haptic,
  onClose: ({ went } = {}) => went || tourSoon(),
  onGo: (to) => whatsNewGo[to]?.(),
});
let tourTimer = 0;
function tourSoon() {
  clearTimeout(tourTimer);
  tourTimer = setTimeout(() => {
    if (tour.open || setup.isOpen || whatsNew.isOpen) return;
    if (!$('#remote').hidden) tour.firstTime('remote');
    else if (tvs.size) tour.firstTime('house');
  }, 900);
}

function route() {
  houseInvite();
  const m = location.hash.match(/^#\/tv\/([\w-]+)/);
  const t = m && tvs.get(m[1]);
  if (tour.open && tour.name !== (t ? 'remote' : 'house')) tour.end(); // about the screen we're leaving
  if (t) {
    const changed = current !== t.id;
    current = t.id;
    try {
      localStorage.setItem('hearth.lastTv', t.id); // the "Remote" home-screen shortcut
    } catch {}
    $('#house').hidden = true;
    $('#remote').hidden = false;
    if (changed) {
      modes?.enter(t);
      lastKey = '';
      $('#apps').innerHTML = '<p class="hint mono">Turn the TV on to see its apps.</p>';
      $('#inputs').innerHTML = '';
      const cached = appCache.get(t.id);
      if (cached) renderApps(t, cached);
      loadExtras(t);
      if (prefs.skin === '8bit') {
        const lcd = $('#lcd');
        lcd.classList.remove('boot');
        void lcd.offsetWidth;
        lcd.classList.add('boot');
        if (soundOn()) setTimeout(() => sound('success'), 900);
      }
    }
    renderRemote();
    awake(true);
    unmountHouseField();
    mountOrb();
  } else {
    current = null;
    $('#remote').hidden = true;
    $('#house').hidden = false;
    awake(false);
    modes?.leave();
    unmountOrb();
    mountHouseField();
    renderHouse();
  }
  tourSoon();
}

function render() {
  if (current) renderRemote();
  else renderHouse();
}

// ── Live updates ─────────────────────────────────────────
// The live stream heals itself: a stream the browser gave up on (CLOSED, e.g.
// a proxy answered non-200) is reopened with backoff, and coming back to the
// app reopens it at once. While it's down the app says "Reconnecting…"
// (html.stale) instead of showing old state as if it were live.
let liveEs = null;
let esRetry = null;
let esDelay = 2000;
function reconnectEvents() {
  clearTimeout(esRetry);
  esRetry = null;
  liveEs?.close();
  connectEvents();
}
document.addEventListener('visibilitychange', () => {
  if (!demo && document.visibilityState === 'visible' && liveEs && liveEs.readyState !== 1) reconnectEvents();
});
function connectEvents() {
  const es = demo ? demo.events() : new EventSource('/api/events');
  away.watch(demo ? null : es);
  if (!demo) {
    liveEs = es;
    es.addEventListener('open', () => document.documentElement.classList.remove('stale'));
    es.addEventListener('hello', () => {
      document.documentElement.classList.remove('stale');
      esDelay = 2000;
    });
    es.addEventListener('error', () => {
      if (liveEs !== es) return;
      document.documentElement.classList.add('stale');
      if (es.readyState === 2 && !esRetry) {
        household.recheck();
        esRetry = setTimeout(reconnectEvents, esDelay);
        esDelay = Math.min(30_000, esDelay * 2);
      }
    });
  }
  es.addEventListener('hello', (e) => {
    tvs.clear();
    for (const t of JSON.parse(e.data)) tvs.set(t.id, t);
    route();
    // First visit with no TVs: go straight into setup.
    if (!greeted && !tvs.size && !setup.isOpen) setup.open();
    if (!greeted) scenes.load();
    if (!greeted) followLaunch();
    if (!greeted && !window.HearthDemo) setTimeout(() => guide.checkTickets(), 5000); // answers to "send it to us"
    if (!greeted) setTimeout(() => eggs.opened(), 2500);
    if (!greeted) setTimeout(() => whatsNew.maybeShow({ blocked: () => setup.isOpen || tour.open || Boolean(document.querySelector('dialog[open]')) }), 700);
    launcher.load();
    greeted = true;
    bulk.prune();
  });
  es.addEventListener('tv', (e) => {
    const t = JSON.parse(e.data);
    const wasOnline = tvs.get(t.id)?.state?.online;
    tvs.set(t.id, t);
    if (t.id === current && t.state?.online && !wasOnline) loadExtras(t);
    if (t.state?.online && !wasOnline) launcher.statusSoon();
    if (location.hash.includes(t.id) && !current) route();
    else render();
    energy.live();
  });
  es.addEventListener('removed', (e) => {
    const { id } = JSON.parse(e.data);
    tvs.delete(id);
    bulk.prune();
    if (current === id) location.hash = '#/';
    else render();
  });
  es.addEventListener('scene', (e) => scenes.onEvent('scene', JSON.parse(e.data)));
  es.addEventListener('doctor', (e) => doctor.onEvent(JSON.parse(e.data))); // doctor
  // A healed TV is told by the link (web/link.js), not a toast.
  es.addEventListener('healed', (e) => link.healed(JSON.parse(e.data)));
  es.addEventListener('looking', (e) => link.looking(JSON.parse(e.data)));
  es.addEventListener('wake-via', (e) => link.wakeVia(JSON.parse(e.data)));
  es.addEventListener('scenes', (e) => scenes.onEvent('scenes', JSON.parse(e.data)));
  es.addEventListener('nearby', (e) => {
    const was = nearby.length;
    nearby = JSON.parse(e.data);
    if (nearby.length > was && greeted) haptic('hold');
    if (!current) renderHouse();
  });
}

function tickClock() {
  $('#clock').textContent = new Date().toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

// ── Every press in the app ───────────────────────────────
function onPress(el, info) {
  const d = el.dataset;
  if (d.install) return install.handle(el);
  if (d.house) return household.handle(el);
  if (d.en) return energy.handle(el);
  if (d.doctor) return doctor.handle(el); // doctor
  if (d.guide) return guide.handle(el);
  if (d.setup) return setup.handle(el, info);
  // ── bulk select + scenes ──
  if (d.bulk) return bulk.handle(el, info);
  if (d.ed !== undefined || d.scene || d.sceneNew) return scenes.handle(el, info);
  if (d.launch || d.launchAll || d.launchMode || d.wakeToggle !== undefined) return launcher.handle(el, info);
  if (d.key) return sendKey(d.key, { ...(info.long ? { hold: info.held } : {}), repeat: info.repeat });
  if (d.quick) {
    const t = tvs.get(d.quick);
    return power(t.id, !isOn(t));
  }
  if (d.open) {
    const t = tvs.get(d.open);
    if (bulk.selecting) return bulk.toggle(t.id);
    if (info.long) return bulk.enter(t.id);
    haptic('tap');
    if (!t.paired) return setup.open({ tvId: t.id, candidate: t });
    location.hash = `#/tv/${t.id}`;
    return;
  }
  if (d.switch) {
    haptic('tap');
    location.hash = `#/tv/${d.switch}`;
    return;
  }
  if (d.dock === 'playpause') {
    const t = tvs.get(current);
    // Live state when the TV reports it (Apple TV); otherwise alternate.
    const live = t?.state?.playing === 'playing' ? true : t?.state?.playing === 'paused' ? false : null;
    playing.set(current, live != null ? !live : !(playing.get(current) ?? true));
    return sendKey(playing.get(current) ? 'play' : 'pause');
  }
  if (d.tab) {
    haptic('tick');
    return setTab(d.tab);
  }
  if (d.app) {
    if (info.long) return toggleFavorite(tvs.get(current), d.app);
    countUse(current, d.app);
    feedback('key', 'ok');
    noteWaking(current);
    return api('POST', `/tvs/${current}/launch`, { id: d.app }).catch((err) => note(err.message, true));
  }
  if (d.input) {
    feedback('key', 'ok');
    noteWaking(current);
    return api('POST', `/tvs/${current}/input`, { id: d.input }).catch((err) => note(err.message, true));
  }
  if (d.msg) return say(d.msg);
  if (d.modePick) {
    savePrefs({ mode: d.modePick });
    refreshFields();
    feedback('success');
    return openSettings();
  }
  if (d.skinPick) {
    savePrefs({ skin: d.skinPick });
    refreshFields();
    feedback('success');
    openSettings();
    render();
    return;
  }
  if (el.hasAttribute('data-close')) return el.closest('dialog')?.close();

  if (d.action) track('tap', { action: d.action, screen: currentScreen() ?? '' });
  switch (d.action) {
    case 'setup':
      haptic('tap');
      return setup.open();
    case 'nearby':
      haptic('tap');
      return nearby.length === 1 ? setup.open({ candidate: nearby[0] }) : setup.open();
    case 'settings':
      haptic('tap');
      return openSettings();
    case 'whatsnew': // Settings → What's new
      haptic('tap');
      $('#settingsSheet').close();
      return whatsNew.open(undefined, 'settings');
    case 'tour': // "?" in a header, or Settings → Show me around
      haptic('tap');
      $('#settingsSheet').close();
      return tour.start($('#remote').hidden ? 'house' : 'remote');
    case 'select':
      return bulk.selecting ? bulk.exit() : bulk.enter();
    // ── health
    case 'health':
      haptic('tap');
      return health.openHouse();
    case 'tv-guide': {
      const t = tvs.get(editing);
      $('#editSheet').close();
      return t && guide.open({ tvId: t.id, device: { brand: t.brand, model: t.model }, name: t.name });
    }
    case 'tv-health':
      $('#editSheet').close();
      return health.openTv(editing);
    case 'share-house':
      haptic('tap');
      $('#settingsSheet').close();
      return share.give();
    case 'join-house':
      haptic('tap');
      $('#settingsSheet').close();
      return share.join({ how: 'settings' });
    case 'energy':
      haptic('tap');
      $('#settingsSheet').close();
      return energy.open();
    case 'tv-health-now':
      haptic('tap');
      return health.openTv(current);
    case 'edit':
      haptic('tap');
      return openEdit();
    case 'tv-wake': {
      haptic('tap');
      const id = el.dataset.tv || editing || current;
      if ($('#editSheet').open) $('#editSheet').close();
      return wake.open(id, { from: el.dataset.from || 'settings' });
    }
    case 'pair':
      return setup.open({ tvId: current, candidate: tvs.get(current) });
    case 'power': {
      // Tap: this TV on/off. Hold: every TV in the house off.
      if (info.long) return allOff();
      const t = tvs.get(current);
      return power(t.id, !isOn(t));
    }
    case 'all-off':
      return allOff();
    case 'announce':
      return announce.open();
    case 'forget':
      return forget();
    case 'pro': // the phone app's Pro screen (purchase and restore), any time
      $('#settingsSheet').close();
      return window.HearthHost?.openPro?.();
    case 'racer':
      $('#settingsSheet').close();
      return away.play();
    case 'test-feel':
      if (!prefs.haptics) {
        savePrefs({ haptics: true });
        $('#prefHaptics').checked = true;
      }
      feedback('success');
      return note({ vibrate: 'Bzzt! That’s the feel.', ios: 'Feel that? If not: iPhone Settings → Sounds & Haptics → System Haptics.', 'old-ios': 'iPhone haptics need iOS 18 or newer.', none: 'Haptics work on phones, not computers.' }[hapticSupport()]);
  }
}

async function forget() {
  try {
    await api('DELETE', `/tvs/${editing}`);
    feedback('success');
    $('#editSheet').close();
    tvs.delete(editing);
    if (current === editing) location.hash = '#/';
    else render();
  } catch (err) {
    note(err.message, true);
  }
}

const KEYBOARD = {
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
  Enter: 'ok', Backspace: 'back', Escape: 'back', h: 'home', '+': 'volup', '=': 'volup', '-': 'voldown', m: 'mute',
};

let modes = null;
function wire() {
  pressable(document, onPress);
  install.mount();
  modes = createModes({ api, note, sendKey, getTv: () => tvs.get(current), appName });
  setupSliders();
  setupSheets();
  gesturePad($('#pad'), {
    send: (key, opts) => sendKey(key, opts),
    onPointer: orbPointer,
    flash: (zone, hold) => {
      const el = $(`#pad [data-key="${zone}"]`);
      el?.classList.add('pressed');
      if (!hold) setTimeout(() => el?.classList.remove('pressed'), 130);
    },
  });

  document.addEventListener('confirm-short', (e) => {
    haptic('tick');
    const forgetting = e.target.closest('[data-action="forget"]');
    note(
      e.target.closest('[data-bulk="forget"]') ? 'Keep holding to forget the selected TVs'
      : e.target.closest('[data-ed="delete"]') ? 'Keep holding to delete this scene'
      : forgetting ? 'Keep holding to forget this TV'
      : e.target.closest('[data-launch-all]') ? launcher.shortHoldHint(e.target)
      : 'Keep holding to turn every TV off',
    );
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && bulk.selecting) return bulk.exit();
    if (e.target.closest('input, dialog, #setup, #sceneEditor, #health')) return;
    if ((e.key === 'Enter' || e.key === ' ') && e.target.closest('button, [role="button"]')) {
      if (e.target.matches('.unit')) e.target.click();
      return;
    }
    if (!current || e.metaKey || e.ctrlKey) return;
    const key = KEYBOARD[e.key];
    if (key) {
      e.preventDefault();
      sendKey(key);
    }
  });
  // .unit is an <article role=button>; make keyboard "click" open it.
  document.addEventListener('click', (e) => {
    const unit = e.target.closest('.unit');
    if (unit && e.detail === 0 && !e.target.closest('.quick')) onPress(unit, { long: false, held: 0 });
  });

  $('#prefHaptics').addEventListener('change', (e) => {
    savePrefs({ haptics: e.target.checked });
    if (e.target.checked) feedback('success'); // (on iPhone the switch itself taps too)
  });
  $('#prefSound').addEventListener('change', (e) => {
    savePrefs({ sound: e.target.checked });
    sound('success');
  });
  $('#prefUsage').addEventListener('change', (e) => {
    if (usageSwitch()) window.HearthHost.setUsage?.(e.target.checked);
  });

  $('#sayForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const msg = $('#sayInput').value.trim();
    if (msg) say(msg).then(() => ($('#sayInput').value = ''));
  });

  $('#editForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const tv = await api('PATCH', `/tvs/${editing}`, { name: $('#editName').value, room: $('#editRoom').value });
      tvs.set(tv.id, tv);
      feedback('success');
      $('#editSheet').close();
      render();
    } catch (err) {
      note(err.message, true);
    }
  });

  // Tapping the dimmed backdrop closes a sheet.
  for (const dlg of document.querySelectorAll('dialog')) {
    dlg.addEventListener('click', (e) => {
      if (e.target === dlg) dlg.close();
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && current) awake(true);
  });
  window.addEventListener('hashchange', route);
}

wire();
tickClock();
setInterval(tickClock, 30_000);
// ── Native: home-screen shortcuts, pull to refresh, coming back to the app ──
const launched = launch();
noZoom();
persist();

// Pull to refresh (and coming back after a while): every TV re-reads what
// it's doing, then the live stream restarts with the full, fresh picture.
async function refreshAll() {
  track('refresh', { screen: currentScreen() ?? '' });
  await api('POST', '/refresh', {});
  if (!demo) reconnectEvents();
  const t = current && tvs.get(current);
  if (t) loadExtras(t);
  scenes.load();
  launcher.load();
}
createPull({ onRefresh: refreshAll });
onResume(() => {
  if (!demo && document.querySelector('.door') == null) refreshAll().catch(() => {});
});

// A shortcut asked for something: do it once the TVs are known.
function followLaunch() {
  if (launched.go === 'last') {
    let id = null;
    try {
      id = localStorage.getItem('hearth.lastTv');
    } catch {}
    const t = (id && tvs.get(id)) || [...tvs.values()].find(isOn) || [...tvs.values()][0];
    if (t) location.hash = `#/tv/${t.id}`;
    if (t && launched.mode) setTimeout(() => modes?.set(launched.mode), 300);
  }
  if (launched.action === 'all-off' && tvs.size) {
    location.hash = '#/';
    const btn = $('#allOff');
    btn.classList.add('beckon');
    setTimeout(() => btn.classList.remove('beckon'), 6000);
    note('Hold the button to turn every TV off');
  }
  launched.go = launched.action = null;
}

household.gate().then(connectEvents);
keepOffline();
