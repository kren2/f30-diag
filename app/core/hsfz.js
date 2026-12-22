// HSFZ: the framing BMW F-series cars use on the ENET cable (TCP 6801).
//   4 bytes length (big endian, counts everything after the 6-byte header)
//   2 bytes control word
//   for diagnostic frames: 1 byte source, 1 byte target, then the UDS message
(function (root) {
  const F30 = (root.F30 = root.F30 || {});

  const CONTROL = {
    DIAG: 0x01,
    ACK: 0x02,
    IDENT: 0x11,
    ALIVE_REQUEST: 0x12,
    ALIVE_RESPONSE: 0x13,
  };

  const GATEWAY_ERRORS = {
    0x40: 'the car rejected this tester address',
    0x41: 'the car did not recognise the control word',
    0x42: 'the car says the message format is wrong',
    0x43: 'no module at this address',
    0x44: 'message too large',
    0x45: 'the car is not ready for diagnostics',
    0xff: 'the car is out of memory for diagnostics',
  };

  const MAX_LENGTH = 0x20000;

  function encode(control, payload) {
    const out = new Uint8Array(6 + payload.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, payload.length);
    view.setUint16(4, control);
    out.set(payload, 6);
    return out;
  }

  function encodeDiag(source, target, uds) {
    return encode(CONTROL.DIAG, Uint8Array.from([source, target, ...uds]));
  }

  // TCP delivers a stream, so frames can arrive split or glued together.
  class FrameParser {
    constructor() {
      this.buffer = new Uint8Array(0);
    }

    push(chunk) {
      const joined = new Uint8Array(this.buffer.length + chunk.length);
      joined.set(this.buffer);
      joined.set(chunk, this.buffer.length);
      const view = new DataView(joined.buffer);
      const frames = [];
      let at = 0;
      while (joined.length - at >= 6) {
        const length = view.getUint32(at);
        if (length > MAX_LENGTH) throw new Error('Received data that is not a valid ENET frame');
        if (joined.length - at < 6 + length) break;
        frames.push({
          control: view.getUint16(at + 4),
          payload: joined.slice(at + 6, at + 6 + length),
        });
        at += 6 + length;
      }
      this.buffer = joined.slice(at);
      return frames;
    }
  }

  // Discovery reply payload, e.g. "DIAGADR10BMWMAC001A37xxxxxxBMWVINWBA..."
  function parseIdent(text) {
    const vin = /BMWVIN([A-HJ-NPR-Z0-9]{17})/.exec(text);
    const mac = /BMWMAC([0-9A-Fa-f]{12})/.exec(text);
    if (!vin && !mac) return null;
    return { vin: vin ? vin[1] : null, mac: mac ? mac[1].toUpperCase() : null };
  }

  const toHex = (bytes) =>
    Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');

  F30.hsfz = { CONTROL, GATEWAY_ERRORS, encode, encodeDiag, FrameParser, parseIdent };
  F30.toHex = toHex;
  if (typeof module !== 'undefined') module.exports = F30;
})(globalThis);
