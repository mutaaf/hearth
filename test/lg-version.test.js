import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { LgDriver } from '../src/drivers/lg.js';

// A webOS 26 TV: the update service is closed to apps, the config isn't.
test('a TV that refuses to give its software information still tells its version', async () => {
  const server = new WebSocketServer({ port: 0 });
  await new Promise((r) => server.once('listening', r));
  server.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const { id, type, uri, payload } = JSON.parse(raw.toString());
      const reply = (body, kind = 'response') => ws.send(JSON.stringify({ type: kind, id, payload: { returnValue: true, ...body } }));
      if (type === 'register') return reply({ 'client-key': 'k' }, 'registered');
      if (uri.endsWith('/getCurrentSWInformation')) return ws.send(JSON.stringify({ type: 'error', id, error: '401 insufficient permissions', payload: {} }));
      if (uri === 'ssap://config/getConfigs') return reply({ configs: { [payload.configNames[0]]: '43.22.53' } });
      reply({});
    });
  });
  const driver = new LgDriver({ id: 'lg-v', brand: 'lg', name: 'Den', ip: '127.0.0.1', macs: ['aa:bb:cc:dd:ee:ff'], model: 'X', credentials: { clientKey: 'k' } }, { url: `ws://127.0.0.1:${server.address().port}` });
  try {
    driver.start();
    await new Promise((r) => driver.once('connect', r));
    assert.equal((await driver.diagnostics()).software.firmwareVersion, '43.22.53');
  } finally {
    await driver.stop();
    for (const ws of server.clients) ws.terminate();
    await new Promise((r) => server.close(r));
  }
});
