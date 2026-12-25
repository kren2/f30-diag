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

  const STOP = 'Do not repeat registration on this or another device. Check the replacement history independently with BMW ISTA.';
  const STORAGE = 'This device could not verify its saved registration record. ' + STOP;

  // Compare both slots with the original snapshot. A later odometer can advance,
  // but the actual replacement mileage must still match the attempt.
  function evidence(entry, history, immediate = false) {
    if (!history?.ok) return 'unread';
    const { odometer, lastRegistration: last, previousRegistration: previous } = history;
    const delta = odometer - entry.odometer;
    if (delta < 0 || (immediate && delta > 20)) return 'conflict';
    if (last === entry.last && previous === entry.previous) return 'unchanged';
    if (last !== null && last !== entry.last && Math.abs(last - entry.odometer) <= 20 &&
        previous === entry.last) return 'shifted';
    return 'conflict';
  }

  function contradicts(entry, observed) {
    return observed === 'conflict' || (entry.verified && observed === 'unchanged') ||
      (entry.answer !== 'yes' && observed === 'shifted');
  }

  // Same decision for the immediate result, refresh and reconnect. Only a saved
  // positive answer and the expected shift together justify a success message.
  function earlierAttempt(entry, history, immediate = false) {
    if (entry == null) return null;
    const result = (state, text, blocks = true) => ({ state, blocks, text });
    if (entry.storageError) return result('unknown', STORAGE);
    const observed = evidence(entry, history, immediate);
    const reason = entry.nrc != null ? ` (0x${hex2(entry.nrc)})` : '';
    if (entry.version !== 2 || !entry.complete) {
      return result('unknown', 'An earlier attempt has an incomplete record. ' + STOP);
    }
    if (entry.conflict || contradicts(entry, observed)) {
      if (entry.answer === 'none') {
        return result('unknown', 'The battery history changed without a confirmed response. ' + STOP);
      }
      const prefix = entry.answer === 'no' ? `The car refused registration${reason}.` : 'Registration is unconfirmed.';
      return result('unknown', prefix + ' The reply and battery history disagree. ' + STOP);
    }
    if (entry.answer === 'yes') {
      if (observed === 'unread' && entry.verified) {
        return result('verified', 'Registration was verified earlier. The history is unavailable now. Do not register this battery again.');
      }
      if (observed === 'shifted') {
        // Allow a future replacement only after a verified registration still matches.
        if (entry.verified && !immediate && history.odometer > entry.odometer + 1000) return null;
        return result('verified', 'Done. The car accepted registration and its history shows the expected change. Do not register this battery again.');
      }
      return result('accepted', 'The car accepted the request. Its history has not confirmed the change. ' + STOP);
    }
    if (entry.answer === 'no' && entry.refused && observed === 'unchanged') {
      return result('refused', `The car refused registration${reason} and its history stayed the same. Check the log and resolve the cause before trying again.`, false);
    }
    return result('unknown', `Registration is unconfirmed${reason}. ${STOP}`);
  }

  function save(journal, vin, entry) {
    try {
      journal.set(entry, vin);
      return JSON.stringify(journal.get(vin)) === JSON.stringify(entry);
    } catch { return false; }
  }

  // A contradictory reading remains a stop even if a subsequent read looks plausible.
  function inspectAttempt(journal, vin, history) {
    let entry;
    try { entry = journal.get(vin); } catch { entry = { storageError: true }; }
    const result = earlierAttempt(entry, history);
    if (entry?.version === 2 && entry.complete && !entry.conflict && history.ok) {
      const observed = evidence(entry, history);
      const conflict = contradicts(entry, observed);
      if (conflict || (result?.state === 'verified' && !entry.verified)) {
        const update = conflict ? { conflict: true, conflictingHistory: history } : { verified: true };
        if (!save(journal, vin, { ...entry, ...update })) return earlierAttempt({ storageError: true });
      }
    }
    return result;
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
      if (!dme.WRITE_VARIANTS.includes(variant)) problems.push('This engine computer is not one the command is documented for.');
      const state = await record(dme.DID.AEP2, dme.decodeAep2);
      if (!state.ok) problems.push('The battery size the car expects could not be read.');
      const history = await record(dme.DID.AEP1, dme.decodeAep1);
      const earlier = vin && journal ? inspectAttempt(journal, vin, history) : null;
      if (!history.ok) problems.push('The battery history could not be read, so the result could not be checked.');
      else if (earlier?.state !== 'verified' && history.lastRegistration !== null && Math.abs(history.odometer - history.lastRegistration) <= 20) {
        problems.push('A battery is already registered at this mileage.');
      }
      if (earlier?.blocks) problems.push(earlier.text);
      const checkedAt = Date.now();
      const ibs = await record(dme.DID.IBS, dme.decodeIbs);
      const current = await live('battCurrent');
      // Last, so that as little time as possible passes before the message goes out.
      const voltage = await live('voltage');
      if (voltage === null) problems.push('The battery voltage could not be read.');
      else if (voltage < 12) problems.push(`The battery is at ${voltage.toFixed(1)} V. Charge it to at least 12 V first.`);
      if (!ibs.ok || current === null) problems.push('The battery sensor could not be read.');
      else if (ibs.voltage < 12) problems.push(`The battery sensor reads ${ibs.voltage.toFixed(2)} V. Both readings must be at least 12 V.`);
      else if (voltage !== null && !dme.crossCheckIbs(ibs, voltage, current)) problems.push('The battery sensor and the engine computer disagree.');
      const rpm = await live('rpm');
      if (rpm === null) problems.push('The engine speed could not be read.');
      else if (rpm > 0) problems.push('The engine is running. Switch it off and leave the ignition on.');
      if (this.client.overdue.has(dme.ADDRESS) || this.client.overdue.has(GATEWAY)) problems.push('An answer from the car went missing. Disconnect, connect again and retry.');
      const snapshot = Object.freeze({
        vin, variant, capacityAh: state.capacityAh, odometer: history.odometer,
        last: history.lastRegistration, previous: history.previousRegistration,
      });
      return { problems, vin, variant, record: history, capacityAh: state.capacityAh, checkedAt, snapshot };
    }

    // The screen passes the snapshot behind the user's confirmation. Repeat every
    // check and compare the identity, specification and both history slots before saving.
    async registerBattery({ settle = 1000, journal, confirmed } = {}) {
      const blocked = (...problems) => ({ outcome: 'blocked', problems });
      if (!confirmed || !journal) return blocked('Review the car and confirm the replacement first.');
      const { problems, vin, record: before, checkedAt, snapshot } = await this.checkRegistration({ journal });
      if (problems.length) return blocked(...problems);
      if (Object.keys(snapshot).some(key => snapshot[key] !== confirmed[key])) {
        return blocked('The car, battery size, mileage or history changed. Reconnect and review the new readings.');
      }
      if (this.client.registrationSent) return blocked('The registration was already sent once on this connection.');
      let prior;
      try { prior = journal.get(vin); } catch { return blocked(STORAGE); }
      const earlier = earlierAttempt(prior, before);
      if (earlier?.blocks) return blocked(earlier.text);
      const entry = { ...snapshot, version: 2, date: new Date().toDateString(), at: Date.now(), complete: false };
      // A crash or failed update leaves an incomplete, locked record.
      if (!save(journal, vin, entry)) return blocked('This device could not save the registration record. Check local storage.');
      let answer = 'none';
      let why = null;
      let nrc = null;
      this.client.allowRegistration = true;
      try {
        const status = await this.client.request(dme.ADDRESS, F30.uds.REGISTER_BATTERY,
          { intent: 'register-battery', timeout: 5000, notAfter: checkedAt + 3000 });
        answer = 'yes';
        if (status.length > 1 || (status.length === 1 && status[0] !== 0)) why = `Additional status ${F30.toHex(status)}`;
      } catch (error) {
        why = error.message;
        if (!this.client.registrationSent) {
          return blocked(save(journal, vin, prior) ? why : STORAGE);
        }
        nrc = error.nrc ?? null;
        if (error.kind === 'negative' && error.complete && !error.pending && NOT_STARTED.includes(nrc)) answer = 'no';
      } finally {
        this.client.allowRegistration = false;
      }

      const answered = { ...entry, answer, nrc, why };
      if (!save(journal, vin, answered)) this.client.note('Could not save the reply. The initial lock remains.');
      let after = null;
      let unchanged = true;
      let conflict = false;
      for (let attempt = 0; attempt < 3 && !this.client.closed; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, settle));
        const { bytes } = await this.tryRead(dme.ADDRESS, dme.DID.AEP1).catch(() => ({}));
        const record = bytes ? dme.decodeAep1(bytes) : null;
        after = record?.ok ? record : null;
        const observed = evidence(entry, after, true);
        if (observed !== 'unchanged') unchanged = false;
        conflict = contradicts(answered, observed);
        if (conflict || observed === 'shifted') break;
      }
      const completed = {
        ...answered, complete: true, conflict, after,
        refused: answer === 'no' && unchanged && after !== null,
        verified: answer === 'yes' && !conflict && evidence(entry, after, true) === 'shifted',
      };
      const result = earlierAttempt(completed, after, true);
      // A transient failure saving the reply can recover when the full result is saved.
      const saved = save(journal, vin, completed);
      return { outcome: result.state, text: saved ? result.text : STORAGE, storageError: !saved, why, nrc, before, after };
    }
  }

  F30.Car = Car;
  F30.MODULES = MODULES;
  F30.decodeFaults = decodeFaults;
  F30.inspectAttempt = inspectAttempt;
  F30.earlierAttempt = earlierAttempt;
  if (typeof module !== 'undefined') module.exports = F30;
})(globalThis);
