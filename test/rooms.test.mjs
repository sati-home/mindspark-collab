// test/rooms.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRooms } from '../src/collab/rooms.js';

// Fake sockets and storage: the relay logic is what's under test, not I/O.
class FakeWs extends EventEmitter { constructor() { super(); this.sent = []; } send(t) { this.sent.push(JSON.parse(t)); } }
function memStorage() {
  const rooms = new Map();
  return { room(id) { if (!rooms.has(id)) rooms.set(id, new Map()); const m = rooms.get(id);
    return { async get(k) { return m.get(k); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } }; } };
}
const last = ws => ws.sent[ws.sent.length - 1];

// A storage adapter that rejects undefined values, mirroring storage.js's SQLite binding.
function throwingStorage() {
  const store = new Map();
  return { room() { return {
    async get(k) { return store.get(k); },
    async put(k, v) { if (v === undefined) throw new TypeError('cannot bind undefined'); store.set(k, v); },
    async delete(k) { store.delete(k); },
  }; } };
}

// A storage adapter whose get() resolves on a later tick, to exercise the join/close race.
function delayedStorage() {
  const rooms = new Map();
  return { room(id) { if (!rooms.has(id)) rooms.set(id, new Map()); const m = rooms.get(id);
    return {
      async get(k) { await new Promise(r => setTimeout(r, 5)); return m.get(k); },
      async put(k, v) { m.set(k, v); },
      async delete(k) { m.delete(k); },
    }; } };
}

describe('rooms', () => {
  test('welcome carries id, colour, stored snapshot and the peers already present; join is broadcast', async () => {
    const st = memStorage(); await st.room('r').put('snapshot', { title: 'S' });
    const rooms = createRooms(st);
    const a = new FakeWs(), b = new FakeWs();
    await rooms.join('r', a);
    assert.equal(a.sent[0].t, 'welcome'); assert.match(a.sent[0].id, /^[0-9a-f]{8}$/);
    assert.deepEqual(a.sent[0].snapshot, { title: 'S' }); assert.deepEqual(a.sent[0].peers, []);
    await rooms.join('r', b);
    assert.deepEqual(b.sent[0].peers, [{ id: a.sent[0].id, color: a.sent[0].color, name: '' }]);
    assert.notEqual(b.sent[0].color, a.sent[0].color, 'colours are unique while any are free');
    assert.deepEqual(last(a), { t: 'join', id: b.sent[0].id, color: b.sent[0].color });
    assert.equal(rooms.size(), 1);
  });

  test('ops and cursors are relayed to the others, tagged with the sender; never echoed back', async () => {
    const rooms = createRooms(memStorage());
    const a = new FakeWs(), b = new FakeWs(), c = new FakeWs();
    await rooms.join('r', a); await rooms.join('r', b); await rooms.join('r', c);
    const before = a.sent.length;
    a.emit('message', JSON.stringify({ t: 'op', ops: [{ t: 'node', id: 'n1', n: { text: 'x' } }] }));
    assert.deepEqual(last(b), { t: 'op', ops: [{ t: 'node', id: 'n1', n: { text: 'x' } }], from: a.sent[0].id });
    assert.deepEqual(last(c), last(b));
    assert.equal(a.sent.length, before, 'sender does not get its own op');
    a.emit('message', JSON.stringify({ t: 'cur', x: 1, y: 2 }));
    assert.equal(last(b).t, 'cur'); assert.equal(last(b).from, a.sent[0].id);
  });

  test('a snapshot is stored opaquely and NOT relayed; a name is stored, truncated to 40 chars and broadcast', async () => {
    const st = memStorage(); const rooms = createRooms(st);
    const a = new FakeWs(), b = new FakeWs();
    await rooms.join('r', a); await rooms.join('r', b);
    const before = b.sent.length;
    a.emit('message', JSON.stringify({ t: 'snapshot', map: { title: 'v2', nodes: {} } }));
    await new Promise(r => setTimeout(r, 5));
    assert.deepEqual(await st.room('r').get('snapshot'), { title: 'v2', nodes: {} });
    assert.equal(b.sent.length, before);
    a.emit('message', JSON.stringify({ t: 'name', name: 'A'.repeat(50) }));
    assert.deepEqual(last(b), { t: 'name', id: a.sent[0].id, name: 'A'.repeat(40) });
    const c = new FakeWs(); await rooms.join('r', c);
    assert.equal(c.sent[0].peers.find(p => p.id === a.sent[0].id).name, 'A'.repeat(40));
  });

  test('leaving broadcasts leave and the room is dropped when empty', async () => {
    const rooms = createRooms(memStorage());
    const a = new FakeWs(), b = new FakeWs();
    await rooms.join('r', a); await rooms.join('r', b);
    a.emit('close', 1000);
    assert.deepEqual(last(b), { t: 'leave', id: a.sent[0].id });
    assert.equal(rooms.size(), 1);
    b.emit('close', 1000);
    assert.equal(rooms.size(), 0);
  });

  test('garbage frames are ignored', async () => {
    const rooms = createRooms(memStorage());
    const a = new FakeWs(), b = new FakeWs();
    await rooms.join('r', a); await rooms.join('r', b);
    const before = b.sent.length;
    a.emit('message', '{not json');
    assert.equal(b.sent.length, before);
  });

  test('a snapshot message without map does not crash the process; the room keeps relaying afterwards', async () => {
    const rooms = createRooms(throwingStorage());
    const a = new FakeWs(), b = new FakeWs();
    await rooms.join('r', a); await rooms.join('r', b);
    a.emit('message', JSON.stringify({ t: 'snapshot' }));
    await new Promise(r => setTimeout(r, 5));
    a.emit('message', JSON.stringify({ t: 'op', ops: [] }));
    assert.deepEqual(last(b), { t: 'op', ops: [], from: a.sent[0].id });
  });

  test('a socket that closes while storage.get is pending is cleaned up, and never receives a welcome', async () => {
    const rooms = createRooms(delayedStorage());
    const a = new FakeWs();
    const joined = rooms.join('r', a);
    a.emit('close', 1000);
    await joined;
    assert.equal(rooms.size(), 0);
    assert.equal(a.sent.length, 0);
  });

  test('a bare JSON array is ignored, not relayed without a from tag', async () => {
    const rooms = createRooms(memStorage());
    const a = new FakeWs(), b = new FakeWs();
    await rooms.join('r', a); await rooms.join('r', b);
    const before = b.sent.length;
    a.emit('message', JSON.stringify([1, 2, 3]));
    assert.equal(b.sent.length, before);
  });
});

// Large messages travel in parts (MindSpark 1.1.6): the room stores a
// snapshot's parts and replays them to a joiner, and relays an op's parts.
describe('rooms: messages in parts', () => {
  const settle = () => new Promise(r => setTimeout(r, 40));
  const say = (ws, m) => ws.emit('message', JSON.stringify(m));
  const split = (map, id, n = 2) => {
    const s = JSON.stringify({ t: 'snapshot', map }), size = Math.ceil(s.length / n);
    return Array.from({ length: n }, (_, i) => ({ t: 'part', k: 'snapshot', id, i, n, d: s.slice(i * size, (i + 1) * size) }));
  };
  const received = ws => {
    const parts = ws.sent.filter(m => m.t === 'part');
    return parts.length ? JSON.parse(parts.map(p => p.d).join('')).map : null;
  };

  // delayedStorage: parts sent back to back overlap in the storage calls, which
  // is what a real socket does when several frames arrive in one chunk.
  test('a snapshot sent in parts is stored, not relayed, and replayed to a joiner after the welcome', async () => {
    const rooms = createRooms(delayedStorage());
    const a = new FakeWs(), b = new FakeWs(), c = new FakeWs();
    await rooms.join('r', a); await rooms.join('r', b);
    const before = b.sent.length;
    for (const p of split({ nodes: { n1: { text: 'big' } } }, 'u1', 3)) say(a, p);
    await settle();
    assert.equal(b.sent.length, before, 'snapshot parts are for the room, not the peers');
    await rooms.join('r', c);
    assert.equal(c.sent[0].t, 'welcome');
    assert.equal(c.sent[0].snapshot, null);
    assert.equal(c.sent[0].snapshotParts, 3);
    assert.deepEqual(received(c), { nodes: { n1: { text: 'big' } } });
  });

  test('a welcome with a whole snapshot announces no parts', async () => {
    const st = memStorage(); await st.room('r').put('snapshot', { title: 'S' });
    const a = new FakeWs(); await createRooms(st).join('r', a);
    assert.equal(a.sent[0].snapshotParts, 0);
  });

  test('an op sent in parts is relayed to the others, tagged with the sender', async () => {
    const rooms = createRooms(memStorage());
    const a = new FakeWs(), b = new FakeWs();
    await rooms.join('r', a); await rooms.join('r', b);
    const part = { t: 'part', k: 'op', id: 'o1', i: 0, n: 2, d: '{"t":"op"' };
    say(a, part); await settle();
    assert.deepEqual(last(b), { ...part, from: a.sent[0].id });
  });

  test('a peer without write access can neither relay an op in parts nor store a snapshot in parts', async () => {
    const st = memStorage(); const rooms = createRooms(st);
    const viewer = new FakeWs(), b = new FakeWs();
    await rooms.join('r', viewer, { canWrite: async () => false }); await rooms.join('r', b);
    const before = b.sent.length;
    say(viewer, { t: 'part', k: 'op', id: 'o1', i: 0, n: 1, d: '{"t":"op","ops":[]}' });
    for (const p of split({ nodes: {} }, 'u1')) say(viewer, p);
    await settle();
    assert.equal(b.sent.length, before);
    assert.equal(await st.room('r').get('snapshot'), undefined);
  });

  test('a malformed part is dropped', async () => {
    const rooms = createRooms(memStorage());
    const a = new FakeWs(), b = new FakeWs();
    await rooms.join('r', a); await rooms.join('r', b);
    const before = b.sent.length;
    say(a, { t: 'part', k: 'op', id: 'o1', i: 5, n: 2, d: 'x' }); await settle();
    assert.equal(b.sent.length, before);
  });

  test('a sender that leaves mid-upload leaves no parts in storage', async () => {
    const keys = new Set();
    const st = { room() { const m = new Map(); return {
      async get(k) { return m.get(k); }, async put(k, v) { m.set(k, v); keys.add(k); }, async delete(k) { m.delete(k); keys.delete(k); } }; } };
    const shared = st.room('r'); const rooms = createRooms({ room: () => shared });
    const a = new FakeWs(); await rooms.join('r', a);
    say(a, split({ nodes: {} }, 'u1')[0]); await settle();
    assert.ok(keys.size > 0, 'the first part is stored while the upload is open');
    a.emit('close', 1006); await settle();
    assert.deepEqual([...keys], []);
  });
});

describe('rooms: forged control messages', () => {
  // A 'welcome' carrying a snapshot makes a joining guest adopt it.
  for (const t of ['welcome', 'join', 'leave', 'anything']) {
    test(`a peer's '${t}' is not relayed`, async () => {
      const rooms = createRooms(memStorage());
      const a = new FakeWs(), b = new FakeWs();
      await rooms.join('r', a); await rooms.join('r', b);
      const before = b.sent.length;
      a.emit('message', JSON.stringify({ t, id: 'x', snapshot: { nodes: {} } }));
      assert.equal(b.sent.length, before);
    });
  }
  test("a peer's ping is relayed: it is the heartbeat the others reap cursors by", async () => {
    const rooms = createRooms(memStorage());
    const a = new FakeWs(), b = new FakeWs();
    await rooms.join('r', a); await rooms.join('r', b);
    a.emit('message', JSON.stringify({ t: 'ping' }));
    assert.deepEqual(last(b), { t: 'ping', from: a.sent[0].id });
  });
});

describe('rooms.exclusive', () => {
  const tick = () => new Promise(r => setTimeout(r, 5));
  test('runs work on one room one at a time and in order; another room does not wait; a failure does not block the next', async () => {
    const rooms = createRooms(memStorage()); const log = [];
    const slow = rooms.exclusive('r', async () => { log.push('a1'); await tick(); log.push('a2'); throw new Error('boom'); });
    const next = rooms.exclusive('r', async () => { log.push('b'); return 7; });
    const other = rooms.exclusive('other', async () => { log.push('o'); });
    await other;
    await assert.rejects(slow, /boom/);
    assert.equal(await next, 7);
    assert.deepEqual(log.filter(x => x !== 'o'), ['a1', 'a2', 'b']);
    assert.ok(log.indexOf('o') < log.indexOf('a2'));
  });
});
