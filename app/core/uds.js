// UDS request/response on top of HSFZ, with the safety policy in one place:
// nothing reaches the car unless policyCheck() lets it through.
(function (root) {
  const F30 = (root.F30 = root.F30 || {});
  const { CONTROL, GATEWAY_ERRORS } = F30.hsfz;

  const NRC = {
    0x10: 'general reject',
    0x11: 'service not supported',
    0x12: 'sub-function not supported',
    0x13: 'wrong message length or format',
    0x21: 'busy, try again',
    0x22: 'conditions not correct (is the ignition on?)',
    0x24: 'request sequence error',
    0x31: 'not supported by this module',
    0x33: 'security access denied',
    0x72: 'general programming failure',
    0x78: 'still working',
    0x7e: 'not available in this session',
    0x7f: 'service not available in this session',
    0x83: 'engine is running',
  };

  class DiagError extends Error {
    constructor(kind, message, extra) {
      super(message);
      this.name = 'DiagError';
      this.kind = kind; // policy | expired | closed | gateway | no-ack | timeout | negative | malformed
      Object.assign(this, extra);
    }
  }

  const CLEAR_FAULTS = [0x14, 0xff, 0xff, 0xff];

  // Sets the battery bit and nothing else. These are the bytes BMW's own job sends, read from
  // dme_bx8.prg. Not yet tried on a car. See docs/PROTOCOL.md, "Battery registration".
  // Routine F030 also resets engine adaptations, chosen by these same three bytes, so nothing
  // but this exact message may ever be sent to it.
  const REGISTER_BATTERY = [0x31, 0x01, 0xf0, 0x30, 0x00, 0x10, 0x00];

  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

  function policyCheck(uds, intent, allowRegistration) {
    const bytes = Array.from(uds);
    if (bytes[0] === 0x22 && bytes.length === 3) return;
    if (bytes[0] === 0x19 && bytes[1] === 0x02 && bytes.length === 3) return;
    if (intent === 'clear-faults' && same(bytes, CLEAR_FAULTS)) return;
    if (intent === 'register-battery' && allowRegistration && same(bytes, REGISTER_BATTERY)) return;
    throw new DiagError('policy', `Blocked: ${F30.toHex(bytes)} is not on the allowed list`);
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  class UdsClient {
    // transport: { send(Uint8Array): Promise, onData, onClose }
    constructor(transport, options = {}) {
      this.transport = transport;
      this.tester = options.tester ?? 0xf4;
      this.allowRegistration = false; // opened by Car.registerBattery() for one message, after its checks
      this.registrationSent = false; // never reset: one registration per connection, whatever came back
      this.log = options.log || (() => {});
      this.note = options.note || (() => {}); // failures, in words, for the shared log
      this.timing = { ack: 5000, response: 2000, pending: 10000, pendingMax: 60000, probe: 800, busyWait: 200, ...options.timing };
      this.parser = new F30.hsfz.FrameParser();
      this.queue = Promise.resolve();
      this.waiter = null;
      this.hasAcked = new Set();
      this.overdue = new Set(); // modules that owe a reply: it could arrive later and pass for a new one
      this.closed = false;
      transport.onData = (chunk) => this._onData(chunk);
      transport.onClose = (reason) => this._onClose(reason);
    }

    // One request at a time: replies carry no sequence number to match on.
    request(target, uds, options = {}) {
      const run = this.queue.then(() => this._withBusyRetry(target, uds, options));
      this.queue = run.catch(() => {});
      return run;
    }

    async _withBusyRetry(target, uds, options) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await this._exchange(target, uds, options);
        } catch (error) {
          // Only reads are repeated. A write is never sent twice.
          const isRead = uds[0] === 0x22 || uds[0] === 0x19;
          const again = error.nrc === 0x21 || error.control === 0xff;
          if (!again || !isRead || attempt >= 3) throw error;
          await sleep(this.timing.busyWait);
        }
      }
    }

    async _exchange(target, uds, options) {
      policyCheck(uds, options.intent, this.allowRegistration && target === 0x12);
      if (this.closed) throw new DiagError('closed', 'Not connected to the car');
      if (options.notAfter !== undefined && Date.now() >= options.notAfter) {
        throw new DiagError('expired', 'The checks took too long. Nothing was sent, try again.');
      }
      if (uds[0] === 0x31) {
        const left = options.notAfter - Date.now();
        if (!Number.isSafeInteger(options.notAfter) || left <= 0 || left > 3000) {
          throw new DiagError('policy', 'Blocked: invalid registration deadline');
        }
        if (this.registrationSent) throw new DiagError('policy', 'Blocked: the registration was already sent once');
        if (this.overdue.has(target)) throw new DiagError('policy', 'Blocked: a late answer could be mistaken for a new one');
        this.registrationSent = true;
      }
      const reply = new Promise((resolve, reject) => {
        this.waiter = { target, uds, resolve, reject, acked: false, pending: false, timer: null, started: Date.now(), timeout: options.timeout };
      });
      reply.catch(() => {});
      const waiter = this.waiter;
      this._arm(this.timing.ack, 'no-ack', 'The car did not acknowledge the request');
      this.log('tx', target, uds);
      try {
        const dispatch = await this.transport.send(F30.hsfz.encodeDiag(this.tester, target, uds), options.notAfter);
        // Only an explicit pre-socket rejection is proof that a write never left.
        if (uds[0] === 0x31 && dispatch?.notSent === 'expired' && this.waiter === waiter) {
          this.registrationSent = false;
          this._settle(waiter, 'reject', new DiagError('expired', 'The checks expired before dispatch. Check again.'));
        }
      } catch (error) {
        // A failed write means the socket is gone, even if nobody reported it.
        this._onClose(`The connection to the car was lost (${error.message})`);
      }
      return reply;
    }

    _arm(ms, kind, message) {
      const waiter = this.waiter;
      clearTimeout(waiter.timer);
      waiter.timer = setTimeout(() => {
        this.overdue.add(waiter.target);
        // The gateway acknowledges on behalf of a module. If it did so before and
        // is silent now, the link is gone: cable out, or the car went to sleep.
        if (kind === 'no-ack' && this.hasAcked.has(waiter.target)) {
          this._drop('The car stopped answering. Check that the ignition is still on and the cable is in.');
        } else {
          this._settle(waiter, 'reject', new DiagError(kind, message));
        }
      }, ms);
    }

    _settle(waiter, how, value) {
      if (this.waiter !== waiter) return;
      clearTimeout(waiter.timer);
      this.waiter = null;
      if (how === 'reject') this.note(`${F30.toHex([waiter.target])}  ${value.message}`);
      waiter[how](value);
    }

    _onClose(reason) {
      if (this.closed) return;
      this.closed = true;
      if (this.waiter) {
        this._settle(this.waiter, 'reject', new DiagError('closed', reason || 'The connection to the car was lost'));
      }
      if (this.onClosed) this.onClosed(reason);
    }

    // For the user's own disconnect: nothing still queued may go out afterwards.
    close() {
      this._drop('Disconnected');
    }

    _drop(reason) {
      this._onClose(reason);
      if (this.transport.close) this.transport.close();
    }

    _onData(chunk) {
      let frames;
      try {
        frames = this.parser.push(chunk);
      } catch (error) {
        this._drop(error.message);
        return;
      }
      frames.forEach((frame) => this._onFrame(frame));
    }

    _onFrame({ control, payload }) {
      if (control === CONTROL.ALIVE_REQUEST) {
        // The gateway drops testers that do not answer this.
        Promise.resolve(
          this.transport.send(F30.hsfz.encode(CONTROL.ALIVE_RESPONSE, Uint8Array.from([0x00, this.tester])))
        ).catch(() => {});
        return;
      }
      const waiter = this.waiter;
      if (!waiter) return;
      if (GATEWAY_ERRORS[control] || (control >= 0x40 && control <= 0x4f)) {
        const text = GATEWAY_ERRORS[control] || `gateway error 0x${control.toString(16)}`;
        this._settle(waiter, 'reject', new DiagError('gateway', `Gateway: ${text}`, { control }));
        return;
      }
      if (control === CONTROL.ACK) {
        // Some gateways echo only the header. EdiabasLib accepts that as well.
        if ((payload.length < 2 || payload[1] === waiter.target) && !waiter.acked) {
          waiter.acked = true;
          this.hasAcked.add(waiter.target);
          this._arm(waiter.timeout ?? this.timing.response, 'timeout', 'The module did not answer');
        }
        return;
      }
      if (control !== CONTROL.DIAG) {
        // Content left out: identification frames carry the VIN.
        this.note(`Ignored frame type 0x${control.toString(16)}, ${payload.length} bytes`);
        return;
      }
      if (payload[0] !== waiter.target || payload[1] !== this.tester) return;
      this._onReply(waiter, payload.slice(2));
    }

    _onReply(waiter, uds) {
      const service = waiter.uds[0];
      if (uds[0] === 0x7f && uds[1] === service) {
        this.log('rx', waiter.target, uds);
        const nrc = uds[2];
        if (nrc === 0x78) {
          waiter.acked = true;
          waiter.pending = true;
          const left = this.timing.pendingMax - (Date.now() - waiter.started);
          this._arm(Math.max(0, Math.min(this.timing.pending, left)), 'timeout', 'The module kept asking for more time');
          return;
        }
        const code = (nrc ?? 0).toString(16).padStart(2, '0').toUpperCase();
        this._settle(waiter, 'reject', new DiagError('negative', `Module refused: ${NRC[nrc] || 'unknown reason'} (0x${code})`, { nrc, pending: waiter.pending, complete: uds.length === 3 }));
        return;
      }
      // Drop late replies that belong to an earlier, timed-out request.
      if (uds[0] !== service + 0x40) return;
      const echoed = { 0x22: 2, 0x19: 1, 0x31: 3 }[service] || 0;
      for (let i = 1; i <= echoed; i++) if (uds[i] !== waiter.uds[i]) return;
      this.log('rx', waiter.target, uds);
      this._settle(waiter, 'resolve', uds.slice(1 + echoed));
    }
  }

  F30.uds = { UdsClient, DiagError, policyCheck, CLEAR_FAULTS, REGISTER_BATTERY };
  if (typeof module !== 'undefined') module.exports = F30;
})(globalThis);
