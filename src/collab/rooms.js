// One room per map id while anyone is connected. A dependency-free RELAY, the
// same as upstream's Durable Object: it broadcasts ops/cursors/presence between
// sockets, stores one opaque latest snapshot so a late joiner can sync, and
// never interprets the map itself. How a snapshot is stored (whole or in
// parts, with its revision) and which peer messages may be relayed is
// upstream's to decide: those functions come from collab-http, unmodified.
import { randomUUID, randomInt } from 'node:crypto';
import { isRelayedPeerMessage, isValidPart, storeSnapshot, storeSnapshotPart, dropSnapshotUpload,
  readSnapshot, readSnapshotPart } from '../../upstream/collab-http.js';

const COLORS = ['#e0613a', '#3a6ea5', '#2e9e6b', '#9a5bb8', '#d0902e', '#c14d7a', '#1f8a8a', '#b8513a'];

export function createRooms(storage) {
  const rooms = new Map();   // id -> { sockets: Map<ws, {id, color, name}> }

  const room = id => { let r = rooms.get(id); if (!r) { r = { sockets: new Map() }; rooms.set(id, r); } return r; };
  const peers = (r, except) => [...r.sockets].filter(([w]) => w !== except).map(([, a]) => ({ id: a.id, color: a.color, name: a.name || '' }));
  const broadcast = (r, sender, data) => { const s = JSON.stringify(data); for (const [w] of r.sockets) { if (w === sender) continue; try { w.send(s); } catch {} } };

  // Upstream's storage code is written for a Durable Object, which runs one
  // storage operation of a room at a time. Here two frames or requests can
  // overlap between awaits and lose each other's read-modify-write, so
  // everything that touches a room's stored map goes through this queue.
  const tails = new Map();   // id -> the last queued work, settled or not
  function exclusive(roomId, fn) {
    const run = (tails.get(roomId) || Promise.resolve()).then(fn);
    const tail = run.catch(() => {}).then(() => { if (tails.get(roomId) === tail) tails.delete(roomId); });
    tails.set(roomId, tail);
    return run;
  }

  // `canWrite` (optional) is asked before a socket may change shared state -
  // storing a snapshot or relaying an op. Cursors, names and pings are not
  // writes. Without it (or when it answers true) the room is open, as before.
  async function join(roomId, ws, { canWrite } = {}) {
    const mayWrite = async () => { try { return canWrite ? !!(await canWrite()) : true; } catch { return false; } };
    const r = room(roomId);
    const taken = new Set([...r.sockets.values()].map(a => a.color));
    const color = COLORS.find(c => !taken.has(c)) || COLORS[randomInt(COLORS.length)];
    const me = { id: randomUUID().slice(0, 8), color, name: '' };
    r.sockets.set(ws, me);
    let uploads = false;                                                                // has this socket ever sent a snapshot in parts?
    const store = storage.room(roomId);

    // Listeners go on before any await: a close during the storage round-trip below
    // must still be observed, or the room would leak the socket forever.
    ws.on('message', async text => {
      try {
        let m; try { m = JSON.parse(text); } catch { return; }
        if (!m || typeof m !== 'object' || Array.isArray(m)) return;
        if (m.t === 'snapshot') { await exclusive(roomId, async () => { if (await mayWrite()) await storeSnapshot(store, m.map); }); return; } // stored opaquely, not relayed
        if (m.t === 'part') {                                                             // a piece of a message too large for one frame
          if (!isValidPart(m)) return;
          if (m.k === 'snapshot') { uploads = true; await exclusive(roomId, async () => { if (await mayWrite()) await storeSnapshotPart(store, me.id, m); }); return; }
          if (canWrite && !(await mayWrite())) return;                                    // the other kind is an op: a write as well
          m.from = me.id; broadcast(r, ws, m); return;
        }
        if (m.t === 'name') { me.name = String(m.name || '').slice(0, 40); broadcast(r, ws, { t: 'name', id: me.id, name: me.name }); return; }
        if (!isRelayedPeerMessage(m)) return;                                             // welcome/join/leave are the room's to send, never a peer's
        if (m.t === 'op' && canWrite && !(await mayWrite())) return;                      // a viewer's edits go nowhere (ungated rooms relay synchronously)
        m.from = me.id;                                                                   // tag, relay to the others
        broadcast(r, ws, m);
      } catch (err) { console.warn('rooms: message handler failed', err); }             // never let a bad frame or a storage failure crash the process
    });
    ws.on('close', () => {
      r.sockets.delete(ws);
      broadcast(r, ws, { t: 'leave', id: me.id });
      if (r.sockets.size === 0) rooms.delete(roomId);
      if (uploads) exclusive(roomId, () => dropSnapshotUpload(store, me.id))            // a half-sent snapshot is not kept
        .catch(err => console.warn('rooms: upload cleanup failed', err));
    });

    // Queued as a whole, so the stored parts cannot be replaced while they are read out.
    await exclusive(roomId, async () => {
      const snap = await readSnapshot(store);
      if (!r.sockets.has(ws)) return;                                                   // closed while the read was pending
      ws.send(JSON.stringify({ t: 'welcome', id: me.id, color, snapshot: snap.snapshot, snapshotParts: snap.n, peers: peers(r, ws) }));
      for (let i = 0; i < snap.n; i++) {
        const part = await readSnapshotPart(store, snap.id, i, snap.n);
        if (!part || !r.sockets.has(ws)) break;                                         // the joiner gives up waiting and carries on without it
        ws.send(JSON.stringify(part));
      }
      broadcast(r, ws, { t: 'join', id: me.id, color });
    });
  }
  return { join, exclusive, size: () => rooms.size };
}
