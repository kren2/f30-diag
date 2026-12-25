// Car-level operations used by the screens.
(function (root) {
  const F30 = (root.F30 = root.F30 || {});
  const { dme } = F30;

  const GATEWAY = 0x10;

  const MODULES = {
    0x01: 'Airbags', 0x02: 'Steering column', 0x0e: 'Rear side radar', 0x10: 'Gateway', 0x12: 'Engine (DME)',
    0x17: 'Fuel pump', 0x18: 'Transmission', 0x19: 'xDrive transfer case', 0x1c: 'Chassis management',
    0x20: 'Tyre pressure', 0x21: 'Front radar', 0x29: 'Brakes (DSC)', 0x2a: 'Parking brake', 0x30: 'Power steering',
    0x35: 'Touch controller', 0x36: 'Phone / telematics', 0x37: 'Audio amplifier', 0x3d: 'Head-up display',
    0x3f: 'Sound generator', 0x40: 'Front electronics (FEM)', 0x43: 'Left headlight', 0x44: 'Right headlight',
    0x48: 'Video module', 0x54: 'Satellite radio', 0x56: 'Roof', 0x57: 'Night vision', 0x5d: 'Driver camera',
    0x5e: 'Gear selector', 0x60: 'Instrument cluster', 0x61: 'Combox', 0x63: 'Head unit', 0x67: 'iDrive controller',
    0x6d: 'Driver seat', 0x6e: 'Passenger seat', 0x71: 'Trailer module', 0x72: 'Rear electronics (REM)',
    0x76: 'Adaptive dampers', 0x77: 'Surround cameras', 0x78: 'Climate control',
  };

  // Battery and charging codes of the engine computer, described in our own words.
  const FAULTS = {
    '1D3701': 'Idle speed raised because battery charge is low',
    '1D3702': 'Emergency recharge was aborted',
    '1F1B54': 'Alternator stopped supplying power',
    '1F1B55': 'Battery voltage too low while driving',
    '1FB101': 'Battery dropped below the level needed for a safe start',
    '210201': 'Alternator electrical fault',
    '210401': 'Alternator overheated',
    '210601': 'Alternator mechanical fault',
    '210801': 'Wrong alternator type fitted',
    '210C01': 'No communication with the alternator',
    '213301': 'System voltage too high',
    '213401': 'System voltage too low',
    '213501': 'Battery deeply discharged',
    '213601': 'Something draws too much current while parked',
    '213701': 'Car was run without a battery',
    '213801': 'Battery was deeply discharged in transport mode',
    '213901': 'Electrical consumers were reduced to save power',
    '213A20': 'System voltage above working range',
    '213A21': 'System voltage below working range',
    '213B01': 'Battery detected as faulty',
    '213B02': 'Something draws too much current while parked',
    '213B03': 'Battery voltage too low',
    '213C01': 'Battery deeply discharged',
    '215001': 'Battery sensor (IBS) communication fault',
    '215101': 'Battery sensor (IBS) temperature implausible',
    '215104': 'Battery sensor (IBS) voltage implausible',
    '215108': 'Battery sensor (IBS) current implausible',
    '215701': 'Battery sensor (IBS) internal fault',
    '215801': 'Battery sensor (IBS) wake-up line shorted',
    '215901': 'Battery sensor (IBS) version does not match',
    '215A01': 'Battery sensor (IBS) wake-up line open',
    'CD8D2D': 'Battery sensor (IBS) missing on the LIN bus',
    'CD8E12': 'Alternator missing on the LIN bus',
    'CD8F01': 'Battery sensor (IBS) missing on the LIN bus',
  };

  const hex2 = (n) => n.toString(16).padStart(2, '0').toUpperCase();

  function decodeFaults(reply) {
    const body = reply.slice(1); // first byte: supported status bits
    if (reply.length < 1 || body.length % 4 !== 0) throw new Error('Fault list has an unexpected length');
    const faults = [];
    for (let i = 0; i < body.length; i += 4) {
      const code = hex2(body[i]) + hex2(body[i + 1]) + hex2(body[i + 2]);
      const status = body[i + 3];
      faults.push({
        code,
        present: (status & 0x01) !== 0,
        confirmed: (status & 0x08) !== 0,
        pending: (status & 0x04) !== 0,
        warningLight: (status & 0x80) !== 0,
        text: FAULTS[code] || null,
      });
    }
    return faults.sort((a, b) => Number(b.present) - Number(a.present) || a.code.localeCompare(b.code));
  }

  // Refusals that come before a routine starts: not supported, busy, conditions, session, security.
  const NOT_STARTED = [0x11, 0x12, 0x13, 0x21, 0x22, 0x24, 0x31, 0x33, 0x7e, 0x7f, 0x83];

  const RETRY_AFTER = 10 * 60 * 1000;

  // What a registration noted earlier by this device means now, judged by the car's own record.
  // entry: { odometer, date, at, last, previous, tries, answer }. Returns null once it no longer matters.
  // The app settles this itself: the record either lists the battery, or shows that nothing happened.
  function earlierAttempt(entry, history, now = Date.now()) {
    if (!entry) return null;
    const on = `on ${entry.date}`;
    const result = (state, blocks, text) => ({ state, blocks, text });
    if (!history.ok) return result('unread', true, `This app sent a registration ${on}. Whether it worked can only be checked once the battery history can be read.`);
    if (history.odometer > entry.odometer + 1000) return null; // by now it is the next battery
    if (history.lastRegistration !== null && history.lastRegistration >= entry.odometer - 20) {
      return result('done', true, `This app registered a battery ${on}, and the car lists it. It does not send another one so soon.`);
    }
    if (entry.answer === 'yes') {
      return result('accepted', true, `The car accepted a registration from this app ${on}. Its history does not show it in the place this app reads, but the car said yes, so it is not sent again.`);
    }
    const unchanged = history.odometer >= entry.odometer &&
      history.lastRegistration === entry.last && history.previousRegistration === entry.previous;
    if (!unchanged) {
      return result('changed', true, `After the attempt ${on}, the car’s battery history neither lists a new battery nor matches what it was before. Nothing more is sent. Share the log with Claude to work out what happened.`);
    }
    if ((entry.tries ?? 1) >= 2) {
      return result('spent', true, `Two attempts got no clear answer, and the car’s battery history did not change. A third would not go differently. Share the log with Claude to find out why.`);
    }
    const waited = now - entry.at;
    if (!(waited >= RETRY_AFTER)) {
      return result('wait', true, `An attempt ${on} got no clear answer, and the car lists no new battery so far. Switch the ignition off, wait ten minutes, switch it on and connect again. If the car still lists none then, you can try once more.`);
    }
    return result('retry', false, `An attempt ${on} got no clear answer, and the car still lists no new battery, so it did not register. You can try once more, for the last time.`);
  }

  // A note that cannot be read may hide a registration, so it counts as a stop, never as "no note".
  const UNREADABLE = {
    state: 'unreadable', blocks: true,
    text: 'This device cannot read its own note about earlier registrations, so it cannot tell whether one was already sent, and it sends nothing. Look at \u201cLast battery registered at\u201d: if it shows today\u2019s mileage, the battery is registered. To start the note afresh, delete this app and install it again, or on the laptop clear this site\u2019s data in the browser.',
  };

  // noted: the saved entry for this car, or null. earlier: what it means now, or null.
  function attemptStatus(journal, vin, history) {
    if (!journal || !vin) return { noted: null, earlier: null };
    try {
      const noted = journal.get(vin) || null;
      return { noted, earlier: earlierAttempt(noted, history) };
    } catch {
      return { noted: null, earlier: UNREADABLE };
    }
  }

  class Car {
    constructor(client) {
      this.client = client;
    }

    read(target, did, options) {
      return this.client.request(target, [0x22, did >> 8, did & 0xff], options);
    }

    // A missing value must not hide the others, but a lost connection must surface.
    async tryRead(target, did) {
      try {
        return { bytes: await this.read(target, did) };
      } catch (error) {
        if (error.kind === 'closed') throw error;
        return { error };
      }
    }

    async readVin() {
      const { bytes } = await this.tryRead(GATEWAY, 0xf190);
      const vin = bytes ? String.fromCharCode(...bytes).replace(/[^A-Z0-9]/g, '') : '';
      return vin.length === 17 ? vin : null;
    }

    // The variant index says which ECU file describes this engine computer.
    async readDmeVariant() {
      const { bytes } = await this.tryRead(dme.ADDRESS, 0xf150);
      return bytes ? F30.toHex(bytes) : null;
    }

    async readBattery() {
      const get = async (did, decode) => {
        const { bytes, error } = await this.tryRead(dme.ADDRESS, did);
        return bytes ? { ...decode(bytes), raw: F30.toHex(bytes) } : { ok: false, why: error.message };
      };
      const single = (id) => {
        const item = dme.LIVE.find((entry) => entry.id === id);
        return get(item.did, (bytes) => dme.decodeLive(item, bytes));
      };
      const voltage = await single('voltage');
      const ibs = await get(dme.DID.IBS, dme.decodeIbs);
      const current = await single('battCurrent');
      return {
        voltage,
        current,
        ibs,
        ibsVerified: dme.crossCheckIbs(ibs, voltage.value, current.value),
        state: await get(dme.DID.AEP2, dme.decodeAep2),
        history: await get(dme.DID.AEP1, dme.decodeAep1),
        detection: await get(dme.DID.BZE, dme.decodeBze),
      };
    }

    async readLive() {
      const values = [];
      for (const item of dme.LIVE) {
        const { bytes, error } = await this.tryRead(dme.ADDRESS, item.did);
        values.push({ item, ...(bytes ? dme.decodeLive(item, bytes) : { ok: false, why: error.message }) });
      }
      return values;
    }

    async readFaults(address) {
      return decodeFaults(await this.client.request(address, [0x19, 0x02, 0x0c], { timeout: 4000 }));
    }

    async scan(onModule, isCancelled = () => false) {
      const addresses = Object.keys(MODULES).map(Number);
      const found = [];
      for (let i = 0; i < addresses.length && !isCancelled(); i++) {
        const address = addresses[i];
        const module = { address, name: MODULES[address], faults: null, error: null };
        try {
          await this.read(address, 0xf150, { timeout: this.client.timing.probe });
        } catch (error) {
          if (error.kind === 'closed') throw error;
          if (error.kind !== 'negative') {
            onModule(null, i + 1, addresses.length);
            continue; // not fitted to this car
          }
        }
        try {
          module.faults = await this.readFaults(address);
        } catch (error) {
          if (error.kind === 'closed') throw error;
          module.error = error.message;
        }
        found.push(module);
        onModule(module, i + 1, addresses.length);
      }
      return found;
    }

    clearFaults(address) {
      return this.client.request(address, F30.uds.CLEAR_FAULTS, { intent: 'clear-faults', timeout: 5000 });
    }

    // Everything that must be true before a registration may be sent. Reads only.
    // journal: { get(vin), set(entry, vin) } remembers a registration across connections.
    async checkRegistration({ journal } = {}) {
      const problems = [];
      const live = async (id) => {
        const item = dme.LIVE.find((entry) => entry.id === id);
        const { bytes } = await this.tryRead(dme.ADDRESS, item.did);
        const result = bytes ? dme.decodeLive(item, bytes) : { ok: false };
        return result.ok ? result.value : null;
      };
      const record = async (did, decode) => {
        const { bytes } = await this.tryRead(dme.ADDRESS, did);
        return bytes ? decode(bytes) : { ok: false };
      };
      const vin = await this.readVin();
      if (!vin) problems.push('The car’s VIN could not be read.');
      const variant = await this.readDmeVariant();
      if (!dme.KNOWN_VARIANTS.includes(variant)) problems.push('This engine computer is not one the command is documented for.');
      const state = await record(dme.DID.AEP2, dme.decodeAep2);
      if (!state.ok) problems.push('The battery size the car expects could not be read.');
      const history = await record(dme.DID.AEP1, dme.decodeAep1);
      const { noted, earlier } = attemptStatus(journal, vin, history);
      if (!history.ok) problems.push('The battery history could not be read, so the result could not be checked.');
      else if (earlier?.state !== 'done' && history.lastRegistration !== null && Math.abs(history.odometer - history.lastRegistration) <= 20) {
        problems.push('A battery is already registered at this mileage.');
      }
      if (earlier?.blocks) problems.push(earlier.text);
      const ibs = await record(dme.DID.IBS, dme.decodeIbs);
      const current = await live('battCurrent');
      // Last, so that as little time as possible passes before the message goes out.
      const checkedAt = Date.now();
      const voltage = await live('voltage');
      if (voltage === null) problems.push('The battery voltage could not be read.');
      else if (voltage < 12) problems.push(`The battery is at ${voltage.toFixed(1)} V. Charge it to at least 12 V first.`);
      if (!ibs.ok || current === null) problems.push('The battery sensor could not be read.');
      else if (voltage !== null && !dme.crossCheckIbs(ibs, voltage, current)) problems.push('The battery sensor and the engine computer disagree.');
      const rpm = await live('rpm');
      if (rpm === null) problems.push('The engine speed could not be read.');
      else if (rpm > 0) problems.push('The engine is running. Switch it off and leave the ignition on.');
      if (this.client.overdue.has(dme.ADDRESS)) problems.push('An answer from the engine computer went missing. Disconnect, connect again and retry.');
      // retryOf: the unanswered attempt this one would repeat. notice: what to tell the user about it.
      const retry = earlier?.state === 'retry';
      return { problems, vin, record: history, capacityAh: state.capacityAh, checkedAt, retryOf: retry ? noted : null, notice: retry ? earlier.text : null };
    }

    // Sends the registration once per connection, then reads the record back.
    // outcome: blocked (nothing sent) | verified | accepted (record does not show it yet) | refused | unknown
    async registerBattery({ settle = 1000, journal } = {}) {
      const { problems, vin, record: before, checkedAt, retryOf } = await this.checkRegistration({ journal });
      if (problems.length) return { outcome: 'blocked', problems };
      if (this.client.registrationSent) return { outcome: 'blocked', problems: ['The registration was already sent once on this connection.'] };
      const entry = {
        odometer: before.odometer, date: new Date().toDateString(), at: Date.now(),
        last: before.lastRegistration, previous: before.previousRegistration, tries: retryOf ? (retryOf.tries ?? 1) + 1 : 1,
      };
      // Storage can fail at any moment. A failed write must not lose the outcome of a message already sent.
      const write = (value) => {
        try { journal?.set(value, vin); return true; } catch { return false; }
      };
      // When it is certain that nothing ran, the note goes back to what it was.
      const forget = () => write(retryOf);
      if (journal) {
        // Written first: if the app dies while sending, it still knows.
        let saved = false;
        try { saved = write(entry) && journal.get(vin)?.at === entry.at; } catch { /* not saved */ }
        if (!saved) {
          return { outcome: 'blocked', problems: ['This device could not save a note that the registration was sent.'] };
        }
      }
      let reply = 'none'; // yes | no | none (silence, or a failure once it had started)
      let why = null;
      let nrc = null;
      this.client.allowRegistration = true;
      try {
        const status = await this.client.request(dme.ADDRESS, F30.uds.REGISTER_BATTERY,
          { intent: 'register-battery', timeout: 5000, notAfter: checkedAt + 3000 });
        // BMW's own job reports OKAY for any positive reply and looks at nothing after it
        // (docs/PROTOCOL.md). A status other than none or 00 is kept for the log.
        reply = 'yes';
        if (status.length > 1 || (status.length === 1 && status[0] !== 0)) why = `The car said yes, with status ${F30.toHex(status)}`;
      } catch (error) {
        why = error.message;
        if (!this.client.registrationSent) {
          forget();
          return { outcome: 'blocked', problems: [why] };
        }
        // Only these say that the routine did not start. After "still working", a gateway
        // error, a cut-off reply or a failure while running, it may have.
        if (error.kind === 'negative' && error.complete && !error.pending && NOT_STARTED.includes(error.nrc)) {
          reply = 'no';
          nrc = error.nrc;
        }
      } finally {
        this.client.allowRegistration = false;
      }
      if (reply === 'yes') write({ ...entry, answer: 'yes' });

      const near = (a, b) => a !== null && b !== null && a >= b && a - b <= 20;
      let after = null;
      let listed = false;
      for (let attempt = 0; attempt < 3 && !listed && !this.client.closed; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, settle));
        const { bytes } = await this.tryRead(dme.ADDRESS, dme.DID.AEP1).catch(() => ({}));
        const record = bytes ? dme.decodeAep1(bytes) : { ok: false };
        after = record.ok ? record : null;
        // The new entry is at today's mileage, and the old one moved down a place.
        listed = record.ok && near(record.odometer, before.odometer) && Math.abs(record.lastRegistration - record.odometer) <= 20 &&
          record.lastRegistration !== null && record.previousRegistration === before.lastRegistration;
      }
      const unchanged = after !== null && near(after.odometer, before.odometer) &&
        after.lastRegistration === before.lastRegistration && after.previousRegistration === before.previousRegistration;
      // The car's own record is the proof, also when its answer was lost.
      if (listed && reply !== 'no') return { outcome: 'verified', why, before, after };
      if (reply === 'no' && unchanged) {
        forget();
        return { outcome: 'refused', why, nrc, before };
      }
      if (reply === 'yes' && (after === null || unchanged)) return { outcome: 'accepted', why, before };
      const doubt = after === null ? 'Its battery history could not be read afterwards'
        : unchanged ? null : 'Its battery history does not fit that answer';
      return { outcome: 'unknown', why: [why, doubt].filter(Boolean).join('. ') || null, before, after };
    }
  }

  F30.Car = Car;
  F30.MODULES = MODULES;
  F30.decodeFaults = decodeFaults;
  F30.earlierAttempt = earlierAttempt;
  F30.attemptStatus = attemptStatus;
  if (typeof module !== 'undefined') module.exports = F30;
})(globalThis);
