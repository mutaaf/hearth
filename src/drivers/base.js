import { EventEmitter } from 'node:events';
import { unsupported } from '../errors.js';
import { wake } from '../wol.js';

// Every brand implements this shape. The hub and web UI only talk to it, so
// adding a brand (Roku, Android TV, Vizio…) means one new file in drivers/.
//
// Emits 'state' whenever `state` changes and calls `onCredentials` when the TV
// hands out a pairing key that should be persisted.
export class Driver extends EventEmitter {
  static brand = 'unknown';
  capabilities = { volumeLevel: false, inputs: false, toast: false, appIcons: false };

  constructor(tv, { onCredentials = () => {}, onInfo = () => {} } = {}) {
    super();
    this.tv = tv;
    this.onCredentials = onCredentials;
    this.onInfo = onInfo;
    this.state = { online: false, power: 'unknown', volume: null, muted: null, app: null };
  }

  setState(patch) {
    const next = { ...this.state, ...patch };
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = next;
    this.emit('state', this.state);
  }

  // Lifecycle
  start() {}
  async stop() {}
  async pair() { throw unsupported('Pairing'); }
  // Connection doctor: a harmless check that the TV answers and still trusts
  // us. → { ok, auth: 'ok'|'missing'|'rejected'|'prompt', how?, detail }
  async verify() {
    return { ok: Boolean(this.state.online), auth: this.tv.credentials ? 'ok' : 'missing', detail: this.state.online ? 'Answering' : 'Not answering' };
  }

  // Remote
  // opts.hold: ms the button was held (brands without real holds treat it as a click)
  async key(_name, _opts) { throw unsupported('That button'); }
  async powerOn() {
    if (!this.tv.macs?.length) throw unsupported('Turning on (no MAC address known yet)');
    await wake(this.tv.macs, this.tv.ip);
  }
  async powerOff() { throw unsupported('Turning off'); }
  async setVolume(_level) { throw unsupported('Setting the volume level'); }
  async setBrightness(_level) { throw unsupported('Setting the brightness'); }
  async setPictureMode(_mode) { throw unsupported('Setting the picture mode'); }
  async apps() { return []; }
  async launch(_appId) { throw unsupported('Launching apps'); }
  async inputs() { return []; }
  async setInput(_id) { throw unsupported('Switching inputs'); }
  async toast(_message) { throw unsupported('On-screen messages'); }

  // Trackpad + keyboard (browsers, search boxes). capabilities.pointer /
  // capabilities.keyboard tell the app which a TV supports.
  // pointer({ type: 'move'|'click'|'scroll', dx, dy })
  async pointer(_input) { throw unsupported('A pointer'); }
  // text({ text } | { backspace: n } | { enter: true })
  async text(_input) { throw unsupported('Typing'); }
}
