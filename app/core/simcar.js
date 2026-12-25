// A pretend F30. Bytes in, bytes out, so the same code backs the demo mode in the
// app, the TCP simulator on the laptop and the tests. The values are invented.
(function (root) {
  const F30 = (root.F30 = root.F30 || {});
  const { CONTROL, encode, FrameParser } = F30.hsfz;

  const VIN = 'WBA00000000000000';
  const w = (n) => [(n >> 8) & 0xff, n & 0xff];

  class SimCar {
    constructor() {
      this.odometer = 84210;
      this.lastRegistration = 0xffff;
      this.previousRegistration = 0xffff;
      this.replacements = 0;
      this.requests = [];
      this.tick = 0;
      this.faults = {
        0x12: [[0x21, 0x36, 0x01, 0x28], [0x1f, 0xb1, 0x01, 0x2f]],
        0x63: [[0xb7, 0xf8, 0xc1, 0x28]],
      };
      this.modules = [0x01, 0x10, 0x12, 0x18, 0x29, 0x30, 0x40, 0x56, 0x60, 0x63, 0x72, 0x78];
    }

    dmeData(did) {
      const volts = 12.42 + 0.03 * Math.sin(this.tick++ / 5);
      const amps = -11.5;
      const current = w(Math.round((amps + 200) / 0.08));
      switch (did) {
        case 0x460c: return w(Math.round(volts / 0.023481));
        case 0x4606: return current;
        case 0x4604: return w(0);
        case 0x4807: return w(0);
        case 0x4300: return [Math.round((31 + 48) / 0.75)];
        case 0x4402: return w(Math.round((29 + 48) / 0.75));
        case 0x4205: return w(Math.round((1008 * 256) / 20));
        case 0x402b: return [...w(214), ...w(Math.round((volts - 6) / 0.00025)), ...current, ...new Array(22).fill(0)];
        case 0x4023: return [80, 71 + 128, 68, 12, 40, 11, 11, 12, 12, 12, 12, 46, 46, 46, 45, 45, 45, 67, 69, 72, 70, 74, 75, 0, 0, 0, 0, 0, 0];
        case 0x4022: {
          const words = new Array(20).fill(0);
          words[0] = 5120;
          words[1] = 5068;
          words[12] = Math.floor(this.odometer / 10);
          words[18] = this.lastRegistration;
          words[19] = this.previousRegistration;
          return [...words.flatMap(w), ...new Array(30).fill(0)];
        }
        case 0x403b: return [58, 59, 59, 61, 62, 62, 80, 54, 55, 58, 56, 59, 60, 80, 20, 20, 21, 21, 22, 22, 80, 0, this.replacements, 0x11, ...new Array(46).fill(0)];
        default: return null;
      }
    }

    answer(target, uds) {
      this.requests.push({ target, uds: Array.from(uds) });
      const refuse = (nrc) => [[0x7f, uds[0], nrc]];
      if (uds[0] === 0x22) {
        const did = (uds[1] << 8) | uds[2];
        let data = null;
        if (did === 0xf150) data = target === 0x12 ? [0x0f, 0x1d, 0x24] : [0x0f, target, 0x40];
        else if (did === 0xf190 && target === 0x10) data = Array.from(VIN, (c) => c.charCodeAt(0));
        else if (target === 0x12) data = this.dmeData(did);
        return data ? [[0x62, uds[1], uds[2], ...data]] : refuse(0x31);
      }
      if (uds[0] === 0x19 && uds[1] === 0x02) {
        // "Still working" first, as real modules do.
        return [[0x7f, 0x19, 0x78], [0x59, 0x02, 0xff, ...(this.faults[target] || []).flat()]];
      }
      if (uds[0] === 0x14) {
        this.faults[target] = [];
        return [[0x54]];
      }
      if (uds[0] === 0x31 && target === 0x12) {
        // Only the exact battery message. Written out here, so a wrong one in the app is noticed.
        if (Array.from(uds).join() !== [0x31, 0x01, 0xf0, 0x30, 0x00, 0x10, 0x00].join()) return refuse(0x31);
        this.previousRegistration = this.lastRegistration;
        this.lastRegistration = Math.floor(this.odometer / 10);
        this.replacements++;
        return [[0x71, 0x01, 0xf0, 0x30, 0x00]];
      }
      return refuse(0x11);
    }

    // One session per connection. `reply` receives whole frames.
    session(reply) {
      const parser = new FrameParser();
      return (chunk) => {
        for (const { control, payload } of parser.push(chunk)) {
          if (control !== CONTROL.DIAG) continue;
          const [source, target] = payload;
          const uds = payload.slice(2);
          reply(encode(CONTROL.ACK, payload.slice(0, Math.min(payload.length, 7))));
          if (!this.modules.includes(target)) continue; // absent modules stay silent
          for (const message of this.answer(target, uds)) {
            reply(encode(CONTROL.DIAG, Uint8Array.from([target, source, ...message])));
          }
        }
      };
    }
  }

  F30.SimCar = SimCar;
  F30.SIM_VIN = VIN;
  if (typeof module !== 'undefined') module.exports = F30;
})(globalThis);
