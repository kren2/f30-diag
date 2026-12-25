// What the B46/B48 engine computer (DME, address 0x12) reports, and how to read it.
// Sources and confidence for every identifier: docs/PROTOCOL.md
(function (root) {
  const F30 = (root.F30 = root.F30 || {});

  const u16 = (b, i) => (b[i] << 8) | b[i + 1];
  const s16 = (b, i) => (u16(b, i) << 16) >> 16;

  // Module variant numbers (F150) for which the dme_bx8 file is the right one.
  const WRITE_VARIANTS = ['0F 1D 20', '0F 1D 22', '0F 1D 24']; // t_grtb 1.691
  const KNOWN_VARIANTS = [...WRITE_VARIANTS, '0F 1D 26']; // additional read mapping only

  const DID = { AEP1: 0x4022, AEP2: 0x4023, IBS: 0x402b, BZE: 0x403b };

  // Single values: identifier, size and scaling are all stated in the ECU file.
  const LIVE = [
    { id: 'voltage', did: 0x460c, size: 2, label: 'System voltage', unit: 'V', digits: 2, decode: (b) => u16(b, 0) * 0.023481, min: 5, max: 18 },
    { id: 'battCurrent', did: 0x4606, size: 2, label: 'Battery current', unit: 'A', digits: 1, decode: (b) => u16(b, 0) * 0.08 - 200, min: -200, max: 1500 },
    { id: 'altCurrent', did: 0x4604, size: 2, label: 'Alternator output', unit: 'A', digits: 0, decode: (b) => s16(b, 0) / 8, min: -50, max: 400 },
    { id: 'rpm', did: 0x4807, size: 2, label: 'Engine speed', unit: 'rpm', digits: 0, decode: (b) => u16(b, 0) * 0.25, min: 0, max: 8000 },
    { id: 'coolant', did: 0x4300, size: 1, label: 'Coolant temperature', unit: '°C', digits: 0, decode: (b) => b[0] * 0.75 - 48, min: -48, max: 143 },
    { id: 'oil', did: 0x4402, size: 2, label: 'Oil temperature', unit: '°C', digits: 0, decode: (b) => u16(b, 0) * 0.75 - 48, min: -48, max: 180 },
    { id: 'boost', did: 0x4205, size: 2, label: 'Pressure before throttle', unit: 'hPa', digits: 0, decode: (b) => (u16(b, 0) * 20) / 256, min: 300, max: 4000 },
  ];

  function decodeLive(item, bytes) {
    if (bytes.length !== item.size) return { ok: false, why: `expected ${item.size} bytes, got ${bytes.length}` };
    const value = item.decode(bytes);
    if (value < item.min || value > item.max) return { ok: false, why: 'value out of range' };
    return { ok: true, value };
  }

  const bad = (why) => ({ ok: false, why });

  // Everything below: field order and scaling come from the ECU file, byte
  // positions follow from that order. Implausible content is refused, not shown.

  function decodeIbs(b) {
    if (b.length !== 28) return bad(`expected 28 bytes, got ${b.length}`);
    const temperature = s16(b, 0) * 0.1;
    const voltage = u16(b, 2) * 0.00025 + 6;
    const current = u16(b, 4) * 0.08 - 200;
    if (temperature < -40 || temperature > 100) return bad('battery temperature out of range');
    if (voltage < 8 || voltage > 16.5) return bad('battery voltage out of range');
    return { ok: true, temperature, voltage, current };
  }

  // Compares the battery sensor record with two separately documented values.
  function crossCheckIbs(ibs, voltage, current) {
    if (!ibs || !ibs.ok || voltage == null || current == null) return false;
    return Math.abs(ibs.voltage - voltage) <= 0.8 && Math.abs(ibs.current - current) <= 20;
  }

  function decodeAep2(b) {
    if (b.length !== 29) return bad(`expected 29 bytes, got ${b.length}`);
    const charge = Array.from(b.slice(17, 23));
    if (b[0] < 30 || b[0] > 130) return bad('battery capacity out of range');
    if (charge[0] > 100) return bad('charge level out of range');
    const soh = b[1] - 128; // stored with an offset of 128, not as a signed byte
    return {
      ok: true,
      capacityAh: b[0],
      health: soh >= 0 && soh <= 100 ? soh : null,
      charge: charge[0],
      chargeHistory: charge.slice(1).map((v) => (v <= 100 ? v : null)),
      startLimit: b[11] <= 100 ? b[11] : null,
    };
  }

  function decodeAep1(b) {
    // Revision 22.002 reads through data byte 69. Restrict to that layout until others are verified.
    if (b.length !== 70) return bad(`expected 70 bytes, got ${b.length}`);
    const km = (index) => {
      const raw = u16(b, index * 2);
      return raw === 0xffff ? null : raw * 10;
    };
    const odometer = km(12);
    const last = km(18);
    const previous = km(19);
    if (!odometer || odometer > 600000) return bad('odometer out of range');
    if (last === null && previous !== null) return bad('missing most recent registration');
    if (last !== null && last > odometer + 20) return bad('registration is ahead of the odometer');
    if (last !== null && previous !== null && previous > last) return bad('registrations are out of order');
    // Words 13 to 17: the odometer on each of the last five days.
    for (let day = 13; day <= 17; day++) if (km(day) > odometer) return bad('daily mileage is ahead of the odometer');
    return {
      ok: true,
      odometer,
      lastRegistration: last,
      previousRegistration: previous,
      chargedAh: u16(b, 0),
      dischargedAh: u16(b, 2),
    };
  }

  const CONDITION = ['ok', 'check', 'replace', null];

  function decodeBze(b) {
    // The ECU file lists more fields after these, so longer replies are normal.
    if (b.length < 24) return bad(`reply too short (${b.length} bytes)`);
    const active = (b[23] & 0x10) !== 0;
    if (active && b[0] > 130) return bad('usable capacity out of range');
    return {
      ok: true,
      active,
      usableAh: b[0],
      usableHistory: Array.from(b.slice(1, 6)),
      condition: CONDITION[b[23] & 0x03],
      waterLoss: (b[23] & 0x04) !== 0,
      deepDischarged: (b[23] & 0x08) !== 0,
      replacements: b[22] & 0x0f,
      wrongReplacement: (b[22] & 0x10) !== 0,
    };
  }

  F30.dme = { ADDRESS: 0x12, KNOWN_VARIANTS, WRITE_VARIANTS, DID, LIVE, decodeLive, decodeIbs, crossCheckIbs, decodeAep1, decodeAep2, decodeBze };
  if (typeof module !== 'undefined') module.exports = F30;
})(globalThis);
