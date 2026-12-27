import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { LgDriver } from '../src/drivers/lg.js';
import { Hub } from '../src/hub-core.js';
import { Store } from '../src/store.js';

test('an LG showing its screensaver is awake: buttons go straight through, and power on ends it', async () => {
  const server = new WebSocketServer({ port: 0 });
  await new Promise((r) => server.once('listening', r));
  const url = `ws://127.0.0.1:${server.address().port}`;
  const pressed = [];
  server.on('connection', (ws) => ws.on('message', (raw) => {
    const text = raw.toString();
    if (text.startsWith('type:button')) return pressed.push(/name:(\w+)/.exec(text)[1]);
    const { id, type } = JSON.parse(text);
    ws.send(JSON.stringify({ type: type === 'register' ? 'registered' : 'response', id, payload: { returnValue: true, 'client-key': 'k', state: 'Screen Saver', socketPath: url } }));
  }));
  class Lg extends LgDriver {
    constructor(tv, opts) { super(tv, { ...opts, url }); }
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hearth-saver-'));
  const store = new Store(dir);
  await store.save([{ id: 'lg-s', brand: 'lg', name: 'Den', room: '', ip: '127.0.0.1', macs: ['aa:bb:cc:dd:ee:ff'], model: 'X', credentials: { clientKey: 'k' } }]);
  const hub = await new Hub({ store, drivers: { lg: Lg }, probeFn: async () => null }).init();
  const until = async (ok) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); };
  try {
    const driver = hub.driver('lg-s');
    await until(() => driver.state.power === 'screen_saver');
    assert.equal(await hub.wakeFor('lg-s'), false);
    await hub.power('lg-s', true);
    await until(() => pressed.length);
    assert.deepEqual(pressed, ['UP']);
  } finally {
    await hub.close();
    for (const ws of server.clients) ws.terminate();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});
