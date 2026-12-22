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
    // journal: { get(), set(entry) } remembers a registration across connections.
    async checkRegistration({ journal } = {}) {
      const problems = [];
      const live = async (id) => {
        const item = dme.LIVE.find((entry) => entry.id === id);
        const { bytes } = await this.tryRead(dme.ADDRESS, item.did);
        const result = bytes ? dme.decodeLive(item, bytes) : { ok: false };
        return result.ok ? result.value : null;
      };
      const variant = await this.readDmeVariant();
      if (!dme.KNOWN_VARIANTS.includes(variant)) problems.push('This engine computer is not one the command is documented for.');
      const voltage = await live('voltage');
      if (voltage === null) problems.push('The battery voltage could not be read.');
      else if (voltage < 12) problems.push(`The battery is at ${voltage.toFixed(1)} V. Charge it to at least 12 V first.`);
      const { bytes } = await this.tryRead(dme.ADDRESS, dme.DID.AEP1);
      const record = bytes ? dme.decodeAep1(bytes) : { ok: false };
      if (!record.ok) problems.push('The battery history could not be read, so the result could not be checked.');
      else if (record.lastRegistration !== null && Math.abs(record.odometer - record.lastRegistration) <= 20) {
        problems.push('A battery is already registered at this mileage.');
      }
      const earlier = journal?.get();
      if (earlier && !(record.ok && Math.abs(record.odometer - earlier.odometer) > 1000)) {
        problems.push(`This app already sent a registration on ${earlier.date}. It does not send another one so soon.`);
      }
      // Last, so that as little time as possible passes before the message goes out.
      const engineOffAt = Date.now();
      const rpm = await live('rpm');
      if (rpm === null) problems.push('The engine speed could not be read.');
      else if (rpm > 0) problems.push('The engine is running. Switch it off and leave the ignition on.');
      return { problems, record, engineOffAt };
    }

    // Sends the registration once, never again, then reads the record back.
    // outcome: blocked (nothing sent) | verified | accepted (record not updated yet) | refused | unknown
    async registerBattery({ settle = 1000, journal } = {}) {
      const { problems, record: before, engineOffAt } = await this.checkRegistration({ journal });
      if (problems.length) return { outcome: 'blocked', problems };
      if (this.client.registrationSent) return { outcome: 'blocked', problems: ['The registration was already sent once.'] };
      if (journal) {
        // Written first: if the app dies while sending, it still knows.
        journal.set({ odometer: before.odometer, date: new Date().toDateString() });
        if (journal.get()?.odometer !== before.odometer) {
          return { outcome: 'blocked', problems: ['This device could not save a note that the registration was sent.'] };
        }
      }
      let outcome = 'accepted';
      let why = null;
      this.client.allowRegistration = true;
      try {
        await this.client.request(dme.ADDRESS, F30.uds.REGISTER_BATTERY,
          { intent: 'register-battery', timeout: 5000, notAfter: engineOffAt + 3000 });
      } catch (error) {
        why = error.message;
        if (!this.client.registrationSent) {
          journal?.set(null);
          return { outcome: 'blocked', problems: [why] };
        }
        // Only a plain no from the module itself is a refusal. After "still working",
        // or when the gateway objects, the routine may have run.
        outcome = error.kind === 'negative' && !error.pending ? 'refused' : 'unknown';
      } finally {
        this.client.allowRegistration = false;
      }
      for (let attempt = 0; attempt < 3 && !this.client.closed; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, settle));
        const { bytes } = await this.tryRead(dme.ADDRESS, dme.DID.AEP1).catch(() => ({}));
        const after = bytes ? dme.decodeAep1(bytes) : { ok: false };
        if (after.ok && after.lastRegistration !== null && after.lastRegistration !== before.lastRegistration &&
            Math.abs(after.lastRegistration - after.odometer) <= 20) {
          return { outcome: 'verified', before, after };
        }
      }
      if (outcome === 'refused') journal?.set(null);
      return { outcome, why, before };
    }
  }

  F30.Car = Car;
  F30.MODULES = MODULES;
  F30.decodeFaults = decodeFaults;
  if (typeof module !== 'undefined') module.exports = F30;
})(globalThis);
