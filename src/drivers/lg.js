import { parseLgMedia } from '../../web/playback.js';
import { createRequire } from 'node:module';
import path from 'node:path';
import LGTV, { POWER_STATES } from 'lgtv2';
import WebSocket from 'ws';
import { Backoff } from '../backoff.js';
import { badRequest, HearthError, isUnreachable, offline, unsupported } from '../errors.js';
import { isMac } from '../discovery.js';
import { keyCode } from '../keys.js';
import { hearthHome } from '../store.js';
import { TOAST_ICON } from '../toast-icon.js';
import { Driver } from './base.js';

// LG webOS (2014+). Talks SSAP over a websocket on :3001 (wss) or :3000 (ws);
// lgtv2 handles the handshake, the pairing prompt and the port fallback.
const SSAP = {
  volume: 'ssap://audio/getVolume',
  setVolume: 'ssap://audio/setVolume',
  foreground: 'ssap://com.webos.applicationManager/getForegroundAppInfo',
  media: 'ssap://com.webos.media/getForegroundAppInfo',
  getSettings: 'ssap://settings/getSystemSettings', // category + keys (one unknown key fails the whole read)
  setSettings: 'ssap://settings/setSystemSettings',
  launchPoints: 'ssap://com.webos.applicationManager/listLaunchPoints',
  launch: 'ssap://system.launcher/launch',
  inputs: 'ssap://tv/getExternalInputList',
  switchInput: 'ssap://tv/switchInput',
  turnOff: 'ssap://system/turnOff',
  screenOn: 'ssap://com.webos.service.tvpower/power/turnOnScreen',
  settingDesc: 'ssap://settings/getSystemSettingDesc', // what values a setting can take, and which its menu shows now
  toast: 'ssap://system.notifications/createToast',
  alert: 'ssap://system.notifications/createAlert',
  closeAlert: 'ssap://system.notifications/closeAlert',
  systemInfo: 'ssap://system/getSystemInfo',
  network: 'ssap://com.webos.service.connectionmanager/getinfo',
  pointer: 'ssap://com.webos.service.networkinput/getPointerInputSocket',
  power: 'ssap://com.webos.service.tvpower/power/getPowerState',
  insertText: 'ssap://com.webos.service.ime/insertText',
  deleteText: 'ssap://com.webos.service.ime/deleteCharacters',
  enter: 'ssap://com.webos.service.ime/sendEnterKey',
};

// The TV's own service, which only the TV itself may call (see #setPicture).
const LUNA_SET_SETTINGS = 'luna://com.webos.settingsservice/setSystemSettings';

const PAIR_TIMEOUT = 60_000;
const PIN_TIMEOUT = 120_000;

// lgtv2's signed app manifest; PIN pairing sends the same one. pairing.json
// isn't in lgtv2's exports, so it's required relative to lgtv2 itself, the
// way lgtv2 loads it (and the way the phone app's node:module shim answers).
const lgtv2Require = createRequire(createRequire(import.meta.url).resolve('lgtv2'));
const MANIFEST = lgtv2Require('./pairing.json').manifest;
// lgtv2 reports "tried every port" as ECONNFAILED; that's "not there" too.
const gone = (err) => isUnreachable(err) || err?.code === 'ECONNFAILED';

// Text a TV's own font can draw: no emoji or variation selectors, plain quotes.
export function tvText(message) {
  return String(message ?? '')
    .replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\uFE0F\u200D]/gu, '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

// SDR, HDR and Dolby Vision have their own modes: "cinema", "hdrCinema", "dolbyHdrCinema".
const rangeOf = (mode) => /^(dolbyHdr|technicolorHdr|hdr)(?=[A-Z])/.exec(mode)?.[0] ?? '';

// The modes the TV's own menu offers for what's on now. Should it mark none
// for the signal it's showing, every mode of that kind.
export function offeredModes(all, current) {
  const shown = all.filter((m) => m.visible).map((m) => m.value);
  if (shown.includes(current)) return shown;
  return all.map((m) => m.value).filter((m) => rangeOf(m) === rangeOf(current));
}

export class LgDriver extends Driver {
  static brand = 'lg';
  capabilities = { volumeLevel: true, inputs: true, toast: true, appIcons: true, pointer: true, keyboard: true };
  // HDMI app id → the CEC name of what's plugged in ("PlayStation 5").
  #inputLabels = new Map();
  #client = null;
  #pointer = null;

  constructor(tv, opts = {}) {
    super(tv, opts);
    this.pinUrls = opts.pinUrls; // tests point PIN pairing at a fake TV
    this.url = opts.url; // tests point the main connection at a fake TV
  }

  start() {
    if (this.#client) return;
    const client = new LGTV({
      ...(this.url ? { url: this.url } : { host: this.tv.ip }),
      // '' rather than undefined so lgtv2 never reads a stray ~/.lgtv2 key file.
      clientKey: this.tv.credentials?.clientKey ?? '',
      keyFile: path.join(hearthHome(), 'lg', this.tv.id),
      saveKey: (key, cb) => {
        this.onCredentials({ clientKey: key });
        cb();
      },
      learnMac: false,
      // lgtv2's own loop retries every N ms forever (two ports each time);
      // we pace it ourselves with jittered backoff (2 s → 60 s).
      reconnect: 0,
      timeout: 8000,
    });
    this.#watch(client); // the constructor connects
    // Every handler checks it's still the current client: reconnect() swaps
    // clients, and the old one's late 'connect' or 'close' used to land on the
    // new connection (a null client crash, or "Off" on a TV that works).
    client.on('connect', () => {
      if (this.#client !== client) return;
      this.#dialing = false;
      clearTimeout(this.#dialTimer);
      this.#backoff.up();
      this.#onConnect(client);
    });
    client.on('prompt', () => this.#client === client && this.emit('prompt'));
    client.on('close', () => {
      if (this.#client !== client) return;
      this.#dialing = false;
      this.#pointer = null;
      this.setState({ online: false, power: 'off', app: null });
      this.#reconnectSoon(client);
    });
    // Connection errors are expected whenever the TV is off; the reconnect
    // loop retries and 'close' already marks the TV offline.
    // A TV that was already off when Hearth started never connects, so 'close' never fires: say so
    // instead of leaving the first-boot 'unknown' up (webOS drops Wi-Fi when fully off).
    client.on('error', (err) => {
      if (this.#client !== client) return;
      this.#dialing = false;
      if (!client.connected) {
        this.setState({ online: false, power: 'off', app: null, inputLabel: null });
        this.#reconnectSoon(client);
      }
      this.emit('connection-error', err);
    });
    this.#client = client;
  }

  // 20 s at most between tries while the TV is off: a TV switched on by its
  // own remote is back in Hearth within that, and a button press or an open
  // app doesn't wait for it at all (#connectNow).
  #backoff = new Backoff({ max: 20_000 });
  #reconnectTimer = null;
  #dialing = false;
  #dialedAt = 0;
  #dialTimer = null;
  #reconnectSoon(client) {
    if (this.#client !== client || this.#reconnectTimer) return;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      this.#dial(client);
    }, this.#backoff.next());
    this.#reconnectTimer.unref?.();
  }

  // `soon`: someone is waiting, so a try still hanging on a TV that was off
  // (a dead address can take 8 s to fail) doesn't hold up a fresh one.
  #dial(client, soon = false) {
    if (this.#client !== client || client.connected) return;
    if (this.#dialing && Date.now() - this.#dialedAt < (soon ? 300 : 9000)) return;
    client.connect();
    this.#watch(client);
  }

  // lgtv2 reports an error only when it differs from the last one, so a TV
  // that stays off fails silently from the second try on. Before this
  // watchdog, that ended the reconnect loop: an LG that was off for a while
  // never came back until Hearth restarted.
  #watch(client) {
    this.#dialing = true;
    this.#dialedAt = Date.now();
    clearTimeout(this.#dialTimer);
    this.#dialTimer = setTimeout(() => {
      if (this.#client !== client || client.connected) return;
      this.#dialing = false;
      this.#reconnectSoon(client);
    }, 9000);
    this.#dialTimer.unref?.();
  }

  // Someone is waiting (a button, a refresh, the app just opened): try now
  // rather than at the next backoff tick.
  #connectNow() {
    const client = this.#client;
    if (!client || client.connected) return;
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
    this.#backoff.reset();
    this.#dial(client, true);
  }

  // Connected, or connect and wait a moment for it. A TV that's really off
  // still fails fast (offline).
  async #ready(ms = 4000) {
    if (!this.#client) this.start();
    if (this.#client.connected) return this.#client;
    this.#connectNow();
    await new Promise((resolve, reject) => {
      const done = (err) => {
        clearTimeout(t);
        clearInterval(again);
        this.off('connect', ok);
        err ? reject(err) : resolve();
      };
      const ok = () => done();
      const t = setTimeout(() => done(offline()), ms);
      // lgtv2 says nothing when a try fails the same way as the last one, so a
      // try that died just before this press still looks in flight: dial again
      // every second while someone waits (seen as a press failing "offline"
      // right after the TV came on).
      const again = setInterval(() => this.#client && this.#dial(this.#client, true), 1000);
      this.on('connect', ok);
    });
    return this.#client;
  }

  // The phone slept: iOS may have dropped the socket without either side
  // noticing, so it looks connected and commands go nowhere. Ask the TV
  // something first: a socket that answers is kept (the app opens with the TV
  // already connected); one that doesn't is replaced, and we wait for the new
  // one so the house shows the truth. Before 2026-11-18 every app open tore
  // down a working connection and showed the LG as off until it redialled.
  async reconnect({ probeMs = 1500, waitMs = 3500 } = {}) {
    const client = this.#client;
    if (!client) return;
    if (client.connected && (await answers(client, SSAP.power, probeMs))) {
      if (this.#client === client) this.refresh?.();
      return;
    }
    if (this.#client !== client) return;
    await this.stop();
    this.#backoff.reset();
    this.start();
    await this.#ready(waitMs).catch(() => {}); // off: the lookout keeps knocking
  }

  setActive(active) {
    if (active) this.#connectNow();
  }

  async stop() {
    const client = this.#client;
    this.#client = null;
    this.#pointer = null;
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
    clearTimeout(this.#dialTimer);
    this.#dialing = false;
    if (client) await client.disconnect().catch(() => {});
  }

  // Two ways in. Default: the TV asks "Allow?" and someone presses OK on its
  // remote. PIN mode, for TVs nobody can reach: the TV shows a number, you
  // type it in the app (first call returns { needsPin }, second sends it).
  pair({ mode, pin } = {}) {
    if (this.#client?.connected) return Promise.resolve();
    if (pin) return this.#finishPin(pin);
    if (mode === 'pin') return this.#startPin();
    this.start();
    return new Promise((resolve, reject) => {
      let prompted = false;
      const finish = (err) => {
        clearTimeout(timer);
        this.off('connect', onConnect);
        this.off('prompt', onPrompt);
        this.off('connection-error', onError);
        if (err) {
          // Don't leave a half-paired TV re-prompting every 5 seconds.
          this.stop();
          reject(err);
        } else resolve();
      };
      const onConnect = () => finish();
      const onPrompt = () => (prompted = true);
      const onError = (err) => {
        if (/reject|denied|cancel/i.test(err.message)) finish(new HearthError(403, 'Pairing was declined on the TV'));
        else if (!prompted && gone(err)) finish(offline());
      };
      const timer = setTimeout(
        () => finish(new HearthError(408, prompted ? 'Nobody pressed Allow on the TV in time' : 'The TV never answered')),
        PAIR_TIMEOUT,
      );
      this.on('connect', onConnect);
      this.on('prompt', onPrompt);
      this.on('connection-error', onError);
    });
  }

  #pin = null;

  async #startPin() {
    this.#pin?.ws.terminate();
    const urls = this.pinUrls ?? [`wss://${this.tv.ip}:3001`, `ws://${this.tv.ip}:3000`];
    let lastErr;
    for (const url of urls) {
      try {
        const ws = await new Promise((resolve, reject) => {
          const sock = new WebSocket(url, { rejectUnauthorized: false, handshakeTimeout: 5000 });
          sock.once('open', () => resolve(sock));
          sock.once('error', reject);
        });
        const session = { ws, waiting: new Map(), key: null };
        ws.on('message', (raw) => {
          let msg;
          try {
            msg = JSON.parse(raw.toString());
          } catch {
            return;
          }
          if (msg.type === 'registered' && msg.payload?.['client-key']) session.key = msg.payload['client-key'];
          session.waiting.get(msg.id)?.(msg);
        });
        ws.on('close', () => {
          for (const fn of session.waiting.values()) fn({ type: 'error', error: 'closed' });
        });
        session.timer = setTimeout(() => ws.terminate(), PIN_TIMEOUT);
        this.#pin = session;
        const res = await this.#pinSend('register', 'register', {
          forcePairing: false,
          pairingType: 'PIN',
          manifest: MANIFEST,
        });
        if (res.type === 'error') throw new HearthError(502, `The TV refused PIN pairing (${res.error})`);
        return { needsPin: true };
      } catch (err) {
        lastErr = err;
        this.#pin?.ws.terminate();
        this.#pin = null;
        if (err instanceof HearthError) throw err;
      }
    }
    throw gone(lastErr) ? offline() : lastErr;
  }

  #pinSend(type, id, payload, uri) {
    const { ws, waiting } = this.#pin;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        resolve({ type: 'error', error: 'timeout' });
      }, 15_000);
      waiting.set(id, (msg) => {
        clearTimeout(timer);
        waiting.delete(id);
        resolve(msg);
      });
      ws.send(JSON.stringify({ type, id, ...(uri ? { uri } : {}), payload }));
    });
  }

  async #finishPin(pin) {
    const session = this.#pin;
    if (!session || session.ws.readyState !== WebSocket.OPEN) {
      throw new HearthError(409, 'The number timed out. Tap “Show the number again”.');
    }
    const registered = new Promise((resolve) => session.waiting.set('register', resolve));
    const res = await this.#pinSend('request', 'pin', { pin: String(pin) }, 'ssap://pairing/setPin');
    if (res.type === 'error' || res.payload?.returnValue === false) {
      throw new HearthError(400, 'That number didn’t match. Check the TV and try again.');
    }
    const reg = session.key ? { payload: { 'client-key': session.key } } : await Promise.race([registered, new Promise((r) => setTimeout(() => r(null), 10_000))]);
    const key = reg?.payload?.['client-key'];
    clearTimeout(session.timer);
    session.ws.close();
    this.#pin = null;
    if (!key) throw new HearthError(502, 'The TV accepted the number but didn’t finish pairing. Try again.');
    this.tv.credentials = { ...this.tv.credentials, clientKey: key };
    this.onCredentials({ clientKey: key });
    await this.stop();
    this.start();
  }

  // "Turn on via Wi-Fi/LAN" is what lets Wake-on-LAN reach a sleeping LG.
  // Read it on every connect and switch it on if someone turned it off.
  async #ensureWakeOnLan(client) {
    if (!client) return;
    const ask = (uri, payload) => new Promise((resolve) => client.request(uri, payload, (err, res) => resolve(err ? null : res)));
    const read = await ask(SSAP.getSettings, { category: 'network', keys: ['wolwowlOnOff'] });
    const value = read?.settings?.wolwowlOnOff;
    if (value == null) return; // firmware without the setting
    let on = value === 'true' || value === true;
    if (!on) {
      const set = await ask(SSAP.setSettings, { category: 'network', settings: { wolwowlOnOff: 'true' } });
      on = Boolean(set?.returnValue);
    }
    this.setState({ wakeOnLan: on });
  }

  async #onConnect(client) {
    this.setState({ online: true, power: 'on' });
    this.emit('connect');
    if (!client || this.#client !== client) return;
    this.#ensureWakeOnLan(client).catch(() => {});
    this.#closeAlert().catch(() => {});
    client.subscribe(SSAP.volume, (err, res) => {
      if (err || !res) return;
      const v = res.volumeStatus ?? res;
      this.setState({ volume: v.volume ?? null, muted: v.muteStatus ?? v.muted ?? null });
    });
    client.subscribe(SSAP.foreground, (err, res) => {
      if (err || !res) return;
      const on = this.state.power === 'on';
      // Asleep: nothing is "playing", whatever the launcher last had up.
      this.setState({ app: on ? res.appId || null : null, inputLabel: on ? (this.#inputLabels.get(res.appId) ?? null) : null });
    });
    // The media pipeline's play state (webOS 4+); older sets just never answer.
    client.subscribe(SSAP.media, (err, res) => {
      if (err || !res) return;
      this.setState({ media: this.state.power === 'on' ? parseLgMedia(res) : null });
    });
    // "OLED light" / "backlight" in the TV's menus. A set that won't say has no slider.
    client.subscribe(SSAP.getSettings, { category: 'picture', keys: ['backlight'] }, (err, res) => {
      const level = Number.parseInt(res?.settings?.backlight, 10);
      if (err || !Number.isFinite(level)) return;
      this.capabilities = { ...this.capabilities, brightness: true };
      this.setState({ brightness: level });
    });
    // Also changes by itself: each input has its mode, and HDR and Dolby Vision switch to theirs.
    client.subscribe(SSAP.getSettings, { category: 'picture', keys: ['pictureMode'] }, (err, res) => {
      if (!err && res?.settings?.pictureMode) this.#gotPictureMode(client, res.settings.pictureMode);
    });
    client.subscribePowerState((err, res) => {
      if (err || !res) return;
      const power = res.state === 'unknown' ? 'on' : res.state;
      const was = this.state.power;
      // Asleep (Active Standby / Screen Off): nothing is "playing" any more.
      this.setState(power === 'on' ? { power } : { power, app: null, inputLabel: null, media: null });
      if (power === 'on' && was !== 'on') this.refresh();
    });

    // Learn what's plugged into each HDMI port (CEC names) for activity.
    client
      .request(SSAP.inputs)
      .then((res) => {
        for (const d of res?.devices ?? []) if (d.appId && d.label) this.#inputLabels.set(d.appId, d.label);
        if (this.state.app) this.setState({ inputLabel: this.#inputLabels.get(this.state.app) ?? null });
      })
      .catch(() => {});

    const info = {};
    if (!this.tv.model) {
      const sys = await client.request(SSAP.systemInfo).catch(() => null);
      if (sys?.modelName) info.model = sys.modelName;
    }
    if (!this.tv.macs?.length) {
      const net = await client.request(SSAP.network).catch(() => null);
      const macs = [net?.wiredInfo?.macAddress, net?.wifiInfo?.macAddress].filter(isMac).map((m) => m.toLowerCase());
      if (macs.length) info.macs = macs;
    }
    if (Object.keys(info).length) this.onInfo(info);
  }

  async #gotPictureMode(client, pictureMode) {
    this.setState({ pictureMode });
    const res = await client.request(SSAP.settingDesc, { category: 'picture', keys: ['pictureMode'] }).catch(() => null);
    const all = res?.results?.[0]?.values?.arrayExt;
    if (all && this.state.pictureMode === pictureMode) this.setState({ pictureModes: offeredModes(all, pictureMode) });
  }

  // Re-read power, foreground app, volume and picture mode. Subscriptions normally push
  // these, but a command or a power transition is worth double-checking.
  async refresh() {
    const client = this.#client;
    if (!client?.connected) return this.#connectNow();
    const [fg, vol, pw, pic] = await Promise.all([
      client.request(SSAP.foreground).catch(() => null),
      client.request(SSAP.volume).catch(() => null),
      client.request(SSAP.power).catch(() => null),
      client.request(SSAP.getSettings, { category: 'picture', keys: ['pictureMode'] }).catch(() => null),
    ]);
    if (pic?.settings?.pictureMode) this.#gotPictureMode(client, pic.settings.pictureMode);
    const patch = {};
    const power = pw?.state ? (POWER_STATES[pw.state] ?? 'on') : this.state.power;
    if (pw?.state) patch.power = power;
    if (fg && power === 'on') {
      patch.app = fg.appId || null;
      patch.inputLabel = this.#inputLabels.get(fg.appId) ?? null;
    }
    if (power !== 'on') Object.assign(patch, { app: null, inputLabel: null });
    const v = vol?.volumeStatus ?? vol;
    if (v && (v.volume != null || v.muteStatus != null || v.muted != null)) {
      patch.volume = v.volume ?? this.state.volume;
      patch.muted = v.muteStatus ?? v.muted ?? this.state.muted;
    }
    this.setState(patch);
  }

  async #request(uri, payload) {
    return (await this.#ready()).request(uri, payload);
  }

  async #button(name) {
    return this.#input('button', { name });
  }

  // Everything on the pointer-input socket: buttons, moves, clicks, scrolls.
  async #input(type, payload) {
    await this.#ready();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        this.#pointer ??= await this.#client.getSocket(SSAP.pointer);
        this.#pointer.send(type, payload);
        return;
      } catch (err) {
        // The input socket can go stale while the main one stays up; reopen once.
        this.#pointer = null;
        if (attempt) throw err;
      }
    }
  }

  // webOS has no press-and-hold over the network; a hold is one click (the
  // app repeats arrows and volume itself while a finger stays down).
  async key(name) {
    const code = keyCode('lg', name);
    if (!code) throw unsupported(`The "${name}" button`);
    // A launcher installed on the TV: its own helper only sees the physical remote's Home.
    if (name === 'home' && this.tv.homeApp) {
      try {
        await this.#request(SSAP.launch, { id: this.tv.homeApp });
        return;
      } catch (err) {
        if (err.code !== 'ESSAP') throw err; // ESSAP: the TV said no (the app is gone)
      }
    }
    await this.#button(code);
  }

  async powerOn() {
    if (this.#client?.connected && this.state.power === 'screen_off') {
      await this.#request(SSAP.screenOn);
      return;
    }
    await super.powerOn();
  }

  async powerOff() {
    await this.#request(SSAP.turnOff);
  }

  async setVolume(level) {
    await this.#request(SSAP.setVolume, { volume: Math.max(0, Math.min(100, Math.round(level))) });
  }

  // webOS answers 401 when an app writes picture settings, but a TV runs an
  // alert's onclose itself, with its own rights: open a blank alert and close it.
  // One at a time, and only the newest value, so a slide can't land out of order.
  #picture = {}; // waiting to be sent
  #pictureRun = null;
  #openAlert = null; // one whose close failed: it would stay over the picture
  setBrightness(level) {
    return this.#setPicture({ backlight: String(Math.max(0, Math.min(100, Math.round(level)))) });
  }

  // The TV answers yes to a mode it can't use, and does nothing: wait until it says it changed.
  async setPictureMode(mode) {
    if (!this.state.pictureModes?.includes(mode)) throw new HearthError(400, 'This TV doesn’t offer that picture mode right now');
    await this.#setPicture({ pictureMode: mode });
    for (let i = 0; i < 20 && this.state.pictureMode !== mode; i++) await new Promise((r) => setTimeout(r, 100));
    if (this.state.pictureMode !== mode) throw new HearthError(502, 'The TV didn’t change its picture mode');
  }

  #setPicture(settings) {
    Object.assign(this.#picture, settings);
    this.#pictureRun ??= this.#sendPicture().finally(() => {
      this.#pictureRun = null;
      this.#picture = {}; // after a failure, nothing old goes out with the next change
    });
    return this.#pictureRun;
  }

  async #sendPicture() {
    // The mode goes first: each one keeps its own brightness.
    for (let key; (key = ['pictureMode', 'backlight'].find((k) => k in this.#picture)); ) {
      if (this.#openAlert) await this.#closeAlert().catch(() => {}); // someone may have dismissed it
      const params = { category: 'picture', settings: { [key]: this.#picture[key] } };
      delete this.#picture[key];
      const run = { uri: LUNA_SET_SETTINGS, params };
      const { alertId } = await this.#request(SSAP.alert, {
        message: ' ',
        buttons: [{ label: '', onClick: LUNA_SET_SETTINGS, params }],
        onclose: run,
        onfail: run,
      });
      this.#openAlert = alertId;
      await this.#closeAlert();
    }
  }

  async #closeAlert() {
    if (!this.#openAlert) return;
    await this.#request(SSAP.closeAlert, { alertId: this.#openAlert });
    this.#openAlert = null;
  }

  async apps() {
    const res = await this.#request(SSAP.launchPoints);
    return (res.launchPoints ?? []).map((lp) => ({ id: lp.id, title: lp.title, icon: lp.icon || lp.largeIcon || null }));
  }

  async launch(id) {
    await this.#request(SSAP.launch, { id });
  }

  async inputs() {
    const res = await this.#request(SSAP.inputs);
    return (res.devices ?? []).map((d) => ({ id: d.id, label: d.label || d.id, connected: Boolean(d.connected) }));
  }

  async setInput(id) {
    await this.#request(SSAP.switchInput, { inputId: id });
  }

  async pointer({ type, dx = 0, dy = 0 } = {}) {
    const x = Math.round(Number(dx) || 0);
    const y = Math.round(Number(dy) || 0);
    if (type === 'move') return this.#input('move', { dx: x, dy: y, down: 0 });
    if (type === 'click') return this.#input('click');
    if (type === 'scroll') return this.#input('scroll', { dx: x, dy: y });
    throw unsupported(`Pointer "${type}"`);
  }

  async text({ text, backspace, enter } = {}) {
    if (text) await this.#request(SSAP.insertText, { text: String(text).slice(0, 500), replace: 0 });
    if (backspace) await this.#request(SSAP.deleteText, { count: Math.min(100, Number(backspace) || 1) });
    if (enter) await this.#request(SSAP.enter);
  }

  // webOS draws toasts with its own font, which has no emoji: a message with
  // one could show up blank. So emoji go, Hearth's flame goes in as the icon,
  // and curly quotes become plain ones.
  async toast(message) {
    const text = tvText(message);
    if (!text) throw badRequest('Type a message with some words in it');
    await this.#request(SSAP.toast, { message: text, iconData: TOAST_ICON, iconExtension: 'png' });
  }

  // ── Connection doctor: read-only. Waits for the websocket to either
  // connect with our key, ask the TV for permission again (key no longer
  // accepted), or be refused. Never sends a button.
  async verify(timeout = 8000) {
    if (!this.tv.credentials?.clientKey) return { ok: false, auth: 'missing', how: 'lg-pin', detail: 'Not paired yet' };
    this.start();
    if (!this.#client.connected) {
      const outcome = await new Promise((resolve) => {
        const done = (v) => {
          clearTimeout(timer);
          this.off('connect', onConnect);
          this.off('prompt', onPrompt);
          this.off('connection-error', onError);
          resolve(v);
        };
        const onConnect = () => done('ok');
        const onPrompt = () => done('prompt');
        const onError = (err) => {
          if (/reject|denied|cancel|403/i.test(err.message)) done('rejected');
        };
        const timer = setTimeout(() => done('timeout'), timeout);
        this.on('connect', onConnect);
        this.on('prompt', onPrompt);
        this.on('connection-error', onError);
      });
      if (outcome === 'prompt' || outcome === 'rejected') {
        return { ok: true, auth: outcome, how: 'lg-pin', detail: outcome === 'prompt' ? 'The TV no longer recognises Hearth’s key and is asking again' : 'The TV refused Hearth’s key' };
      }
      if (outcome === 'timeout') return { ok: false, auth: 'ok', detail: 'The TV didn’t answer on ports 3001/3000' };
    }
    const t0 = Date.now();
    const sys = await this.#client.request(SSAP.systemInfo).catch((err) => ({ error: err.message }));
    const power = await this.#client.request('ssap://com.webos.service.tvpower/power/getPowerState').catch(() => null);
    if (sys?.error) return { ok: true, auth: /401|403|denied/i.test(sys.error) ? 'rejected' : 'ok', how: 'lg-pin', detail: sys.error };
    return { ok: true, auth: 'ok', detail: `${sys?.modelName ?? 'LG'} answered in ${Date.now() - t0} ms${power?.state ? ` · ${power.state}` : ''}` };
  }

  // ── Health & diagnostics (read-only SSAP queries) ──
  async diagnostics() {
    if (!this.#client?.connected) return { connected: false };
    const ask = (uri) => this.#client.request(uri).catch((err) => ({ error: err.message }));
    const [system, software, network, volume, power, launchPoints, inputs, foreground] = await Promise.all([
      ask(SSAP.systemInfo),
      ask('ssap://com.webos.service.update/getCurrentSWInformation'),
      ask(SSAP.network),
      ask(SSAP.volume),
      ask('ssap://com.webos.service.tvpower/power/getPowerState'),
      ask(SSAP.launchPoints),
      ask(SSAP.inputs),
      ask(SSAP.foreground),
    ]);
    return {
      connected: true,
      url: this.#client.urls?.[0] ?? null,
      system,
      software,
      network,
      volume,
      power,
      launchPointCount: launchPoints?.launchPoints?.length ?? null,
      inputs: inputs?.devices?.map((d) => ({ id: d.id, label: d.label, connected: d.connected })) ?? inputs,
      foreground,
    };
  }
}

// Does this connection still answer? (false on an error or no reply in `ms`)
function answers(client, uri, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    try {
      client.request(uri, (err) => {
        clearTimeout(t);
        resolve(!err);
      });
    } catch {
      clearTimeout(t);
      resolve(false);
    }
  });
}
