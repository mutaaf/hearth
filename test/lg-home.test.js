import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { LgDriver } from '../src/drivers/lg.js';

async function fakeTv() {
  const server = new WebSocketServer({ port: 0 });
  await new Promise((r) => server.once('listening', r));
  const tv = { url: `ws://127.0.0.1:${server.address().port}`, got: [], installed: ['org.example.launcher'] };
  server.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const text = raw.toString();
      if (text.startsWith('type:button')) return tv.got.push(/name:(\w+)/.exec(text)[1]);
      const { id, type, uri, payload } = JSON.parse(text);
      const reply = (body, kind = 'response') => ws.send(JSON.stringify({ type: kind, id, payload: { returnValue: true, ...body } }));
      if (type === 'register') return reply({ 'client-key': 'k' }, 'registered');
      if (uri.endsWith('/getPointerInputSocket')) return reply({ socketPath: tv.url });
      if (uri.endsWith('/system.launcher/launch')) {
        if (tv.dropOnLaunch) return ws.terminate();
        if (!tv.installed.includes(payload.id)) return ws.send(JSON.stringify({ type: 'error', id, error: '-101 "no such app"', payload: {} }));
        tv.got.push(payload.id);
      }
      reply({});
    });
  });
  tv.close = async () => {
    for (const ws of server.clients) ws.terminate();
    await new Promise((r) => server.close(r));
  };
  return tv;
}

async function withDriver(run) {
  const tv = await fakeTv();
  const record = { id: 'lg-h', brand: 'lg', name: 'Den', ip: '127.0.0.1', macs: ['aa:bb:cc:dd:ee:ff'], model: 'X', credentials: { clientKey: 'k' } };
  const driver = new LgDriver(record, { url: tv.url });
  try {
    driver.start();
    await new Promise((r) => driver.once('connect', r));
    await run(driver, tv, record);
  } finally {
    await driver.stop();
    await tv.close();
  }
}

async function pressHome(driver, tv) {
  const before = tv.got.length;
  await driver.key('home');
  for (let i = 0; i < 100 && tv.got.length === before; i++) await new Promise((r) => setTimeout(r, 10));
  return tv.got.slice(before);
}

test('Home opens the chosen app, as set at the time of the press', () =>
  withDriver(async (driver, tv, record) => {
    assert.deepEqual(await pressHome(driver, tv), ['HOME']);
    record.homeApp = 'org.example.launcher';
    assert.deepEqual(await pressHome(driver, tv), ['org.example.launcher']);
    delete record.homeApp;
    assert.deepEqual(await pressHome(driver, tv), ['HOME']);
  }));

test('a chosen app the TV no longer has: the normal Home', () =>
  withDriver(async (driver, tv, record) => {
    record.homeApp = 'org.example.gone';
    assert.deepEqual(await pressHome(driver, tv), ['HOME']);
  }));

test('a TV that drops during the launch: the error surfaces, no Home sent', () =>
  withDriver(async (driver, tv, record) => {
    record.homeApp = 'org.example.launcher';
    tv.dropOnLaunch = true;
    await assert.rejects(driver.key('home'));
    assert.deepEqual(tv.got, []);
  }));
