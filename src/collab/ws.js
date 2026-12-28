// A deliberately small RFC 6455 server: text frames, close, ping/pong.
// No extensions, masked client frames only (unmasked ones close with 1002).
// Fragmented messages are put back together: a browser splits a large one
// into several frames by itself. The client only ever sends JSON text, so
// this is all the contract needs.
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';

// The most one message may carry, however many frames it comes in. The client sends anything over a million
// characters in parts of that size, and a part is JSON inside JSON: up to 3
// bytes per character on the wire (test/upstream-pin.test.mjs checks the fit).
export const MAX_FRAME = 4 * 1024 * 1024;
// Each fragment costs memory beyond its bytes, so tiny ones are capped by count
// (Chrome's are around 128 kB: a full-size message is a few dozen).
const MAX_FRAGMENTS = 4096;

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
// Text frames must be valid UTF-8 (RFC 6455 8.1); Buffer#toString would
// silently substitute U+FFFD, so decode strictly and close 1007 instead.
const utf8 = new TextDecoder('utf-8', { fatal: true });

export class ServerSocket extends EventEmitter {
  constructor(socket, maxFrame, destroyAfterMs = 3000) {
    super();
    this.socket = socket; this.maxFrame = maxFrame; this.buf = Buffer.alloc(0); this.closed = false;
    this.partial = null;                            // { op, chunks, size } while a fragmented message is arriving
    this.destroyAfterMs = destroyAfterMs;
    socket.on('data', d => this._onData(d));
    socket.on('close', () => this._finish(1006));
    socket.on('error', () => this._finish(1006));
  }
  send(text) { if (!this.closed) this.socket.write(frame(0x1, Buffer.from(String(text), 'utf8'))); }
  close(code = 1000) {
    if (this.closed) return;
    const wire = Number.isInteger(code) && code >= 1000 && code <= 4999
      && code !== 1004 && code !== 1005 && code !== 1006 ? code : 1000;
    const b = Buffer.alloc(2); b.writeUInt16BE(wire);
    try { this.socket.write(frame(0x8, b)); } catch {}
    this.socket.end(); this._finish(wire);
    // A peer that never answers the close would keep the TCP socket half-open
    // (and its 'data' events flowing) indefinitely; give it a moment, then cut.
    const t = setTimeout(() => { try { this.socket.destroy(); } catch {} }, this.destroyAfterMs);
    if (t.unref) t.unref();
  }
  _finish(code) { if (this.closed) return; this.closed = true; this.buf = Buffer.alloc(0); this.partial = null; this.emit('close', code); }
  _onData(chunk) {
    if (this.closed) return;                        // nothing after close is ever parsed - or buffered
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.closed) return;
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0, op = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
      if (b0 & 0x70) return this.close(1002);           // RSV1-3 are only meaningful with a negotiated extension; there is none
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      const control = op >= 0x8;
      if (len + (control || !this.partial ? 0 : this.partial.size) > this.maxFrame) return this.close(1009);
      if (!masked) return this.close(1002);
      if (control ? !fin : (op === 0x0) !== !!this.partial) return this.close(1002);   // a split control frame, a continuation of nothing, or a new message inside another
      if (this.buf.length < off + 4 + len) return;
      const mask = this.buf.subarray(off, off + 4);
      const payload = Buffer.from(this.buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(off + 4 + len);
      if (!control) {
        const msg = this.partial || { op, chunks: [], size: 0 };
        if (msg.chunks.length >= MAX_FRAGMENTS) return this.close(1009);
        msg.chunks.push(payload); msg.size += len;
        this.partial = fin ? null : msg;
        if (!fin || msg.op !== 0x1) continue;           // still arriving, or binary: ignored
        let text; try { text = utf8.decode(Buffer.concat(msg.chunks)); } catch { return this.close(1007); }
        this.emit('message', text);
      }
      else if (op === 0x8) { this.close(payload.length >= 2 ? payload.readUInt16BE(0) : 1005); return; }
      else if (op === 0x9) this.socket.write(frame(0xA, payload));
      // 0xA pong: ignored.
    }
  }
}

function frame(op, payload) {
  let head;
  if (payload.length < 126) { head = Buffer.from([0x80 | op, payload.length]); }
  else if (payload.length < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(payload.length, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(payload.length), 2); }
  return Buffer.concat([head, payload]);
}

export function acceptUpgrade(req, socket, head, { maxFrame = MAX_FRAME, destroyAfterMs = 3000 } = {}) {
  const key = req.headers['sec-websocket-key'];
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); socket.destroy();
    return null;
  }
  // Only RFC 6455 (version 13) is spoken here; RFC 6455 4.2.2 says to answer
  // 426 naming the versions the server does understand.
  if (String(req.headers['sec-websocket-version'] || '').trim() !== '13') {
    socket.write('HTTP/1.1 426 Upgrade Required\r\nSec-WebSocket-Version: 13\r\nConnection: close\r\n\r\n'); socket.destroy();
    return null;
  }
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
    + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  const ws = new ServerSocket(socket, maxFrame, destroyAfterMs);
  if (head && head.length) ws._onData(head);
  return ws;
}
