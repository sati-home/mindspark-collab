// Browsers split a large message into several frames (Chrome does from
// somewhere above 130 kB), Node's own WebSocket client does not - so these
// frames are written by hand.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { acceptUpgrade } from '../src/collab/ws.js';

const frame = (fin, op, data) => {
  const p = Buffer.from(data), mask = randomBytes(4);
  const head = p.length < 126 ? Buffer.from([(fin ? 0x80 : 0) | op, 0x80 | p.length]) : Buffer.from([(fin ? 0x80 : 0) | op, 0x80 | 126, p.length >> 8, p.length & 255]);
  return Buffer.concat([head, mask, Buffer.from(p.map((b, i) => b ^ mask[i & 3]))]);
};

describe('ws fragmentation', () => {
  const sockets = [], servers = [];
  after(() => { sockets.forEach(s => s.destroy()); servers.forEach(s => s.close()); });
  // Sends the frames, waits for the server's verdict, answers what it saw.
  async function exchange(frames, opts) {
    const srv = http.createServer(); servers.push(srv);
    const seen = { messages: [], code: null, pongs: 0 };
    let done; const settled = new Promise(r => { done = r; });
    srv.on('upgrade', (req, sock, head) => { const ws = acceptUpgrade(req, sock, head, opts);
      ws.on('message', m => { if (m === 'END') done(); else seen.messages.push(m); }); ws.on('close', c => { seen.code = c; done(); }); });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const s = net.connect(srv.address().port, '127.0.0.1'); sockets.push(s); s.on('error', () => {});
    s.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
    await new Promise(r => s.once('data', r));
    s.on('data', d => { if (d[0] === 0x8a) seen.pongs++; });
    for (const f of [...frames, frame(true, 1, 'END')]) s.write(f);
    await settled; await new Promise(r => setTimeout(r, 10));
    return seen;
  }

  test('a text message in several frames arrives whole, even when a character is cut in half', async () => {
    const euro = Buffer.from('a€b');
    const r = await exchange([frame(false, 1, euro.subarray(0, 2)), frame(false, 0, euro.subarray(2, 3)), frame(true, 0, euro.subarray(3))]);
    assert.deepEqual(r.messages, ['a€b']); assert.equal(r.code, null);
  });
  test('a ping between fragments is answered and does not disturb the message', async () => {
    const r = await exchange([frame(false, 1, 'he'), frame(true, 9, 'p'), frame(true, 0, 'llo')]);
    assert.deepEqual(r.messages, ['hello']); assert.equal(r.pongs, 1);
  });
  test('the size cap applies to the whole message, not to each frame', async () => {
    const r = await exchange([frame(false, 1, 'x'.repeat(60)), frame(true, 0, 'x'.repeat(60))], { maxFrame: 100 });
    assert.deepEqual(r.messages, []); assert.equal(r.code, 1009);
  });
  test('a message in more than 4096 fragments closes with 1009, however small they are', async () => {
    const r = await exchange([frame(false, 1, 'a'), ...Array.from({ length: 4096 }, () => frame(false, 0, ''))]);
    assert.deepEqual(r.messages, []); assert.equal(r.code, 1009);
  });
  test('a continuation with nothing to continue closes with 1002', async () => {
    assert.equal((await exchange([frame(true, 0, 'x')])).code, 1002);
  });
  test('a new message before the last one finished closes with 1002', async () => {
    assert.equal((await exchange([frame(false, 1, 'a'), frame(true, 1, 'b')])).code, 1002);
  });
  test('a fragmented control frame closes with 1002', async () => {
    assert.equal((await exchange([frame(false, 9, 'p')])).code, 1002);
  });
  test('a fragmented binary message is ignored like a whole one', async () => {
    const r = await exchange([frame(false, 2, 'a'), frame(true, 0, 'b'), frame(true, 1, 'next')]);
    assert.deepEqual(r.messages, ['next']); assert.equal(r.code, null);
  });
});
