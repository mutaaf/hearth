import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { LgDriver, offeredModes } from '../src/drivers/lg.js';

const SETTINGS = 'ssap://settings/getSystemSettings';
const SDR = ['vivid', 'normal', 'cinema', 'game'];
const HDR = ['hdrVivid', 'hdrCinema', 'hdrGame'];
const describe = (visible) => [...SDR, ...HDR].map((value) => ({ value, visible: visible.includes(value) }));

// A pretend webOS TV: closing an alert runs its onclose, like the real one.
async function fakeTv({ backlight, pictureMode = 'game' }) {
  const server = new WebSocketServer({ port: 0 });
  await new Promise((r) => server.once('listening', r));
  const tv = { backlight, pictureMode, visible: SDR, set: [], open: new Map(), overlapped: false };
  server.on('connection', (ws) => {
    const watch = {};
    tv.push = (key, v) => watch[key]?.(v);
    ws.on('message', (raw) => {
      const { id, type, uri, payload } = JSON.parse(raw.toString());
      const reply = (body, kind = 'response') => ws.send(JSON.stringify({ type: kind, id, payload: { returnValue: true, ...body } }));
      if (type === 'register') return reply({ 'client-key': 'k' }, 'registered');
      if (uri === SETTINGS && payload.category === 'picture') {
        if (tv.backlight == null) return ws.send(JSON.stringify({ type: 'error', id, error: '500 Application error', payload: {} }));
        const [key] = payload.keys;
        const say = (v) => reply({ settings: { [key]: v } });
        if (type === 'subscribe') watch[key] = say;
        return say(tv[key]);
      }
      if (uri.endsWith('/getSystemSettingDesc')) return reply({ results: [{ values: { arrayExt: describe(tv.visible) } }] });
      if (uri.endsWith('/createAlert')) {
        if (tv.open.size) tv.overlapped = true;
        const alertId = `a${tv.set.length}`;
        tv.open.set(alertId, payload);
        return setTimeout(() => reply({ alertId }), 20);
      }
      if (uri.endsWith('/closeAlert')) {
        if (tv.dropOnClose) {
          tv.dropOnClose = false;
          return ws.terminate();
        }
        const { onclose } = tv.open.get(payload.alertId);
        tv.open.delete(payload.alertId);
        assert.equal(onclose.uri, 'luna://com.webos.settingsservice/setSystemSettings');
        const [[key, v]] = Object.entries(onclose.params.settings);
        tv.set.push(v);
        reply({});
        if (v === tv.ignores) return;
        tv[key] = v;
        return watch[key]?.(v);
      }
      reply({});
    });
  });
  tv.url = `ws://127.0.0.1:${server.address().port}`;
  tv.close = async () => {
    for (const ws of server.clients) ws.terminate();
    await new Promise((r) => server.close(r));
  };
  return tv;
}

async function withDriver(opts, run) {
  const tv = await fakeTv(opts);
  const driver = new LgDriver({ id: 'lg-b', brand: 'lg', name: 'Den', ip: '127.0.0.1', macs: ['aa:bb:cc:dd:ee:ff'], model: 'X', credentials: { clientKey: 'k' } }, { url: tv.url });
  try {
    driver.start();
    await new Promise((r) => driver.once('connect', r));
    await run(driver, tv);
  } finally {
    await driver.stop();
    await tv.close();
  }
}

async function until(fn) {
  for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(fn(), String(fn));
}

test('brightness comes from the TV and follows changes', () =>
  withDriver({ backlight: '100' }, async (driver) => {
    await until(() => driver.state.brightness === 100);
    assert.equal(driver.capabilities.brightness, true);
    await driver.setBrightness(42.4);
    await until(() => driver.state.brightness === 42);
  }));

test('a slide sends one alert at a time and ends on the newest level', () =>
  withDriver({ backlight: '100' }, async (driver, tv) => {
    await Promise.all([90, 80, 70, 60, -5].map((level) => driver.setBrightness(level)));
    assert.deepEqual(tv.set, ['90', '0']);
    assert.equal(tv.overlapped, false);
    assert.equal(tv.open.size, 0);
    await driver.setBrightness(150);
    assert.equal(tv.set.at(-1), '100');
  }));

test('an alert left open by a lost connection is closed on the next one', () =>
  withDriver({ backlight: '100' }, async (driver, tv) => {
    tv.dropOnClose = true;
    driver.setBrightness(30).catch(() => {});
    await until(() => tv.open.size === 1);
    await until(() => tv.dropOnClose === false);
    for (let i = 0; i < 800 && tv.open.size; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(tv.open.size, 0);
    assert.deepEqual(tv.set, ['30']);
  }));

test('the picture mode: what the TV offers, changed from here or by the TV itself', () =>
  withDriver({ backlight: '60' }, async (driver, tv) => {
    await until(() => driver.state.pictureModes);
    assert.equal(driver.state.pictureMode, 'game');
    assert.deepEqual(driver.state.pictureModes, SDR);
    await assert.rejects(driver.setPictureMode('hdrCinema'), (e) => e.status === 400);
    await driver.setPictureMode('cinema');
    await until(() => driver.state.pictureMode === 'cinema');

    tv.visible = HDR; // an HDR film starts
    tv.pictureMode = 'hdrCinema';
    tv.push('pictureMode', 'hdrCinema');
    await until(() => driver.state.pictureModes.includes('hdrVivid'));
    assert.equal(driver.state.pictureMode, 'hdrCinema');
    assert.deepEqual(driver.state.pictureModes, HDR);
    await driver.setPictureMode('hdrVivid');
    assert.deepEqual(tv.set, ['cinema', 'hdrVivid']);
    tv.ignores = 'hdrGame';
    await assert.rejects(driver.setPictureMode('hdrGame'), (e) => e.status === 502);
    assert.equal(driver.state.pictureMode, 'hdrVivid');
  }));

test('a mode and a level asked together: the mode goes first', () =>
  withDriver({ backlight: '60' }, async (driver, tv) => {
    await until(() => driver.state.pictureModes);
    await Promise.all([driver.setBrightness(50), driver.setBrightness(40), driver.setPictureMode('vivid')]);
    assert.deepEqual(tv.set, ['50', 'vivid', '40']);
  }));

test('no mode of the current kind marked visible: every one of that kind', () => {
  assert.deepEqual(offeredModes(describe(SDR), 'hdrGame'), HDR);
  assert.deepEqual(offeredModes(describe(HDR), 'game'), SDR);
  assert.deepEqual(offeredModes(describe(SDR), 'game'), SDR);
});

test('a TV that won’t say its brightness gets no slider', () =>
  withDriver({ backlight: null }, async (driver) => {
    await until(() => driver.state.volume !== undefined && driver.state.online);
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!driver.capabilities.brightness);
  }));
