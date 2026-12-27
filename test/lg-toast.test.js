import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { LgDriver, tvText } from '../src/drivers/lg.js';

test('on-screen messages: emoji out (webOS has no glyphs for them), plain quotes, trimmed', () => {
  assert.equal(tvText('Dinner’s ready! 🍽️'), "Dinner's ready!");
  assert.equal(tvText('👋🏽 Come “downstairs”  now'), 'Come "downstairs" now');
  assert.equal(tvText('🌙'), '');
  assert.equal(tvText('x'.repeat(200)).length, 120);
});

test('a TV that ignores toasts with an icon gets the words alone, and no icon again', async () => {
  const server = new WebSocketServer({ port: 0 });
  await new Promise((r) => server.once('listening', r));
  const toasts = [];
  server.on('connection', (ws) => ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.uri?.endsWith('createToast')) {
      toasts.push(Boolean(msg.payload.iconData));
      if (msg.payload.iconData) return;
    }
    ws.send(JSON.stringify({ type: msg.type === 'register' ? 'registered' : 'response', id: msg.id, payload: { returnValue: true, 'client-key': 'k', state: 'Active' } }));
  }));
  const driver = new LgDriver({ id: 'lg-t', brand: 'lg', name: 'Den', ip: '127.0.0.1', macs: [], credentials: { clientKey: 'k' } }, { url: `ws://127.0.0.1:${server.address().port}` });
  const connected = new Promise((r) => driver.once('connect', r));
  driver.start();
  try {
    await connected;
    await driver.toast('Dinner');
    await driver.toast('Now');
    assert.deepEqual(toasts, [true, false, false]);
  } finally {
    await driver.stop();
    for (const ws of server.clients) ws.terminate();
    await new Promise((r) => server.close(r));
  }
});

test('a slow connection is not silence: a TV that takes icons gets the message once', async () => {
  const server = new WebSocketServer({ port: 0 });
  await new Promise((r) => server.once('listening', r));
  const toasts = [];
  server.on('connection', (ws) => ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.uri?.endsWith('createToast')) toasts.push(Boolean(msg.payload.iconData));
    const answer = () => ws.send(JSON.stringify({ type: msg.type === 'register' ? 'registered' : 'response', id: msg.id, payload: { returnValue: true, 'client-key': 'k', state: 'Active' } }));
    if (msg.type === 'register') setTimeout(answer, 1000);
    else answer();
  }));
  const driver = new LgDriver({ id: 'lg-s', brand: 'lg', name: 'Den', ip: '127.0.0.1', macs: [], credentials: { clientKey: 'k' } }, { url: `ws://127.0.0.1:${server.address().port}` });
  driver.start();
  try {
    await driver.toast('Dinner');
    assert.deepEqual(toasts, [true]);
  } finally {
    await driver.stop();
    for (const ws of server.clients) ws.terminate();
    await new Promise((r) => server.close(r));
  }
});
