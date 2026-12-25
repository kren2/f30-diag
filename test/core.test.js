const test = require('node:test');
const assert = require('node:assert/strict');
const F30 = require('../app/core/index.js');
const { UdsClient } = F30.uds;

const FAST = { ack: 60, response: 40, pending: 60, pendingMax: 300, probe: 40, busyWait: 5 };

function connect(options = {}) {
  const sim = options.sim || new F30.SimCar();
  const transport = { sent: [] };
  const toCar = sim.session((frame) => setImmediate(() => transport.onData(frame)));
  transport.send = async (bytes) => { transport.sent.push(bytes); toCar(bytes); };
  const client = new UdsClient(transport, { timing: FAST, ...options });
  return { sim, transport, client, car: new F30.Car(client) };
}

// A transport where the test plays the car byte by byte.
function manual() {
  const transport = { sent: [], send: async (b) => { transport.sent.push(Array.from(b)); } };
  const client = new UdsClient(transport, { timing: FAST });
  const tick = () => new Promise(setImmediate);
  const ack = (t) => transport.onData(F30.hsfz.encode(2, Uint8Array.from([0xf4, t])));
  const say = (t, ...uds) => transport.onData(F30.hsfz.encodeDiag(t, 0xf4, uds));
  return { transport, client, tick, ack, say };
}

test('frame bytes match the documented HSFZ layout', () => {
  assert.equal(F30.toHex(F30.hsfz.encodeDiag(0xf4, 0x12, [0x22, 0x40, 0x2b])), '00 00 00 05 00 01 F4 12 22 40 2B');
});

test('frames survive any split of the TCP stream', () => {
  const bytes = [...F30.hsfz.encodeDiag(0x12, 0xf4, [0x62, 1, 2, 3]), ...F30.hsfz.encode(2, Uint8Array.from([0xf4, 0x12]))];
  for (let cut = 0; cut <= bytes.length; cut++) {
    const p = new F30.hsfz.FrameParser();
    const frames = [...p.push(Uint8Array.from(bytes.slice(0, cut))), ...p.push(Uint8Array.from(bytes.slice(cut)))];
    assert.deepEqual(frames.map((f) => f.control), [1, 2]);
  }
});

test('garbage on the wire closes the connection instead of hanging', async () => {
  const { client, transport, tick } = manual();
  const pending = client.request(0x12, [0x22, 0x40, 0x2b]);
  await tick();
  transport.onData(Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0, 1]));
  await assert.rejects(pending, { kind: 'closed' });
});

test('only reads pass the policy by default', () => {
  const { policyCheck, CLEAR_FAULTS, REGISTER_BATTERY } = F30.uds;
  policyCheck([0x22, 0x40, 0x2b]);
  policyCheck([0x19, 0x02, 0x0c]);
  policyCheck(CLEAR_FAULTS, 'clear-faults');
  const blocked = [
    [CLEAR_FAULTS], [REGISTER_BATTERY], [REGISTER_BATTERY, 'register-battery', false],
    [[0x31, 0x01, 0xf0, 0x30, 0xff, 0xff, 0xff], 'register-battery', true],
    [[0x31, 0x01, 0xf0, 0x30, 0x10, 0x00, 0x00], 'register-battery', true],
    [[0x31, 0x01, 0xf0, 0x30], 'register-battery', true],
    [[0x14, 0x21, 0x36, 0x01], 'clear-faults'],
  ];
  for (let sid = 0; sid <= 0xff; sid++) if (![0x22, 0x19].includes(sid)) blocked.push([[sid, 0x01, 0x02]]);
  for (const args of blocked) assert.throws(() => policyCheck(...args), { kind: 'policy' }, F30.toHex(args[0]));
});

test('a blocked request puts nothing on the wire', async () => {
  const { client, transport, car } = connect();
  await assert.rejects(client.request(0x12, [0x2e, 0x10, 0x00, 1]), { kind: 'policy' });
  await assert.rejects(client.request(0x12, F30.uds.REGISTER_BATTERY, { intent: 'register-battery' }), { kind: 'policy' });
  await car.checkRegistration();
  assert.ok(transport.sent.every((b) => b[8] === 0x22));
});

test('battery values decode and cross-check', async () => {
  const b = await connect().car.readBattery();
  assert.ok(Math.abs(b.voltage.value - 12.42) < 0.05);
  assert.ok(Math.abs(b.ibs.voltage - 12.42) < 0.05);
  assert.ok(Math.abs(b.ibs.current + 11.5) < 0.1);
  assert.ok(Math.abs(b.ibs.temperature - 21.4) < 0.01);
  assert.equal(b.ibsVerified, true);
  assert.equal(b.state.capacityAh, 80);
  assert.equal(b.state.health, 71);
  assert.equal(b.state.charge, 67);
  assert.deepEqual(b.state.chargeHistory, [69, 72, 70, 74, 75]);
  assert.equal(b.history.odometer, 84210);
  assert.equal(b.history.lastRegistration, null);
  assert.equal(b.detection.condition, 'check');
  assert.equal(b.detection.usableAh, 58);
});

test('scaling limits match the ranges printed in the ECU file', () => {
  const { dme } = F30;
  const live = (id, ...bytes) => dme.LIVE.find((l) => l.id === id).decode(bytes);
  assert.ok(Math.abs(0xffff * 0.00025 + 6 - 22.3837) < 0.0002);
  assert.ok(Math.abs(live('battCurrent', 0xff, 0xff) - 5042.8) < 0.01);
  assert.equal(live('coolant', 0xb8), 90);
  assert.equal(live('rpm', 0x0c, 0x80), 800);
  assert.equal(Math.round(live('boost', 0xff, 0xff)), 5120);
  assert.equal(live('altCurrent', 0xff, 0xf8), -1);
});

// Expected results taken from an independent project, not from our own simulator:
// github.com/lennoncarvalho/bmw-self-service (offsets count from the 62 xx xx header).
test('battery records agree with an independent decoder', () => {
  const { dme } = F30;
  const aep2 = new Uint8Array(32); // 32-byte reply, health at 4 as byte - 128, charge at 20
  aep2.set([0x62, 0x40, 0x23, 90, 128 + 83]);
  aep2[20] = 64;
  const state = dme.decodeAep2(aep2.slice(3));
  assert.equal(state.health, 83);
  assert.equal(state.charge, 64);
  const ibs = new Uint8Array(31); // 31-byte reply, voltage at 5..6, x 0.00025 + 6
  ibs.set([0x62, 0x40, 0x2b, 0, 200, 0x61, 0xa8]);
  assert.equal(dme.decodeIbs(ibs.slice(3)).voltage, 12.25);
});

test('implausible or badly sized battery data is refused', () => {
  const { dme } = F30;
  assert.equal(dme.decodeIbs(Uint8Array.from([0, 214, 0, 0, 0, 0])).ok, false);
  assert.equal(dme.decodeIbs(Uint8Array.from([1])).ok, false);
  assert.equal(dme.decodeAep2(new Uint8Array(28)).ok, false);
  assert.equal(dme.decodeAep2(new Uint8Array(28).fill(255)).ok, false);
  assert.equal(dme.decodeAep1(new Uint8Array(68).fill(255)).ok, false);
  assert.equal(dme.decodeBze(new Uint8Array(20)).ok, false);
  assert.equal(dme.decodeBze(new Uint8Array(70).fill(255)).ok, false);
  assert.equal(dme.decodeLive(dme.LIVE[0], Uint8Array.from([1])).ok, false);
  assert.equal(dme.crossCheckIbs({ ok: true, voltage: 12.4, current: -10 }, 14.2, -10), false);
  assert.equal(dme.crossCheckIbs({ ok: true, voltage: 12.4, current: -10 }, undefined, undefined), false);
});

test('fault codes decode, present ones first', async () => {
  const faults = await connect().car.readFaults(0x12);
  assert.deepEqual(faults.map((f) => [f.code, f.present, f.confirmed]), [['1FB101', true, true], ['213601', false, true]]);
  assert.throws(() => F30.decodeFaults(Uint8Array.from([0xff, 1, 2, 3])));
  assert.deepEqual(F30.decodeFaults(Uint8Array.from([0xff])), []);
});

test('scan finds fitted modules only, and can be cancelled', async () => {
  const { car, sim } = connect();
  const found = await car.scan(() => {});
  assert.deepEqual(found.map((m) => m.address).sort((a, b) => a - b), sim.modules);
  let seen = 0;
  await car.scan(() => { seen++; }, () => seen >= 3);
  assert.equal(seen, 3);
});

test('clearing faults targets one module', async () => {
  const { car, sim } = connect();
  await car.clearFaults(0x12);
  assert.deepEqual(await car.readFaults(0x12), []);
  assert.equal((await car.readFaults(0x63)).length, 1);
  assert.deepEqual(sim.requests.filter((r) => r.uds[0] === 0x14), [{ target: 0x12, uds: [0x14, 0xff, 0xff, 0xff] }]);
});

const registrations = (sim) => sim.requests.filter((r) => r.uds[0] === 0x31);

test('registration is sent once, to the engine computer, and read back', async () => {
  const { car, sim, client } = connect();
  const result = await car.registerBattery({ settle: 1 });
  assert.equal(result.outcome, 'verified');
  assert.equal(result.after.lastRegistration, 84210);
  assert.deepEqual(registrations(sim), [{ target: 0x12, uds: [0x31, 0x01, 0xf0, 0x30, 0x00, 0x10, 0x00] }]);
  // The gate is shut again, and the same mileage is refused a second time.
  await assert.rejects(client.request(0x12, F30.uds.REGISTER_BATTERY, { intent: 'register-battery' }), { kind: 'policy' });
  assert.equal((await car.registerBattery({ settle: 1 })).outcome, 'blocked');
  assert.equal(registrations(sim).length, 1);
});

test('registration is not sent unless every check passes', async () => {
  const broken = {
    'engine running': [0x4807, [0x0c, 0x80]], 'engine speed unreadable': [0x4807, null],
    'battery flat': [0x460c, [0x01, 0xf0]], 'voltage unreadable': [0x460c, null],
    'history unreadable': [0x4022, null], 'history too short': [0x4022, [1, 2, 3]],
  };
  for (const [name, [did, bytes]] of Object.entries(broken)) {
    const sim = new F30.SimCar();
    const real = sim.dmeData.bind(sim);
    sim.dmeData = (d) => (d === did ? bytes : real(d));
    const result = await connect({ sim }).car.registerBattery({ settle: 1 });
    assert.equal(result.outcome, 'blocked', name);
    assert.equal(result.problems.length, 1, name);
    assert.equal(registrations(sim).length, 0, name);
  }
  const sim = new F30.SimCar();
  const real = sim.answer.bind(sim);
  sim.answer = (t, u) => (u[1] === 0xf1 && u[2] === 0x50 ? [[0x62, 0xf1, 0x50, 0x0f, 0x1d, 0x99]] : real(t, u));
  assert.equal((await connect({ sim }).car.registerBattery({ settle: 1 })).outcome, 'blocked');
  assert.equal(registrations(sim).length, 0);
});

test('a refused, silent or unrecorded registration is reported and never repeated', async () => {
  const replies = { refused: [[0x7f, 0x31, 0x22]], unknown: [], accepted: [[0x71, 0x01, 0xf0, 0x30]] };
  for (const [outcome, reply] of Object.entries({ ...replies, busy: [[0x7f, 0x31, 0x21]] })) {
    const sim = new F30.SimCar();
    const real = sim.answer.bind(sim);
    let sent = 0;
    sim.answer = (t, u) => { if (u[0] !== 0x31) return real(t, u); sent++; return reply; };
    const { car, client } = connect({ sim });
    const request = client.request.bind(client);
    client.request = (t, u, o) => request(t, u, u[0] === 0x31 ? { ...o, timeout: 30 } : o);
    assert.equal((await car.registerBattery({ settle: 1 })).outcome, outcome === 'busy' ? 'refused' : outcome);
    assert.equal(sent, 1, outcome);
    assert.equal(client.allowRegistration, false);
  }
});

test('no other module can be sent the registration', async () => {
  const { client, transport } = connect();
  client.allowRegistration = true;
  await assert.rejects(client.request(0x40, F30.uds.REGISTER_BATTERY, { intent: 'register-battery' }), { kind: 'policy' });
  assert.equal(transport.sent.length, 0);
});

test('an acknowledgement without addresses counts, as in EdiabasLib', async () => {
  const m = manual();
  const reply = m.client.request(0x12, [0x22, 1, 1]);
  await m.tick();
  m.transport.onData(F30.hsfz.encode(2, new Uint8Array(0)));
  await assert.rejects(reply, { kind: 'timeout' });
});

test('keep-alive from the gateway is answered, even mid-request', async () => {
  const { client, transport, tick, ack, say } = manual();
  const reply = client.request(0x12, [0x22, 0x43, 0x00]);
  await tick();
  transport.onData(F30.hsfz.encode(0x12, Uint8Array.from([])));
  assert.deepEqual(transport.sent.at(-1), [0, 0, 0, 2, 0, 0x13, 0, 0xf4]);
  ack(0x12);
  say(0x12, 0x62, 0x43, 0x00, 0xb8);
  assert.deepEqual(Array.from(await reply), [0xb8]);
});

test('replies from another module or an older request are ignored', async () => {
  const { client, tick, ack, say } = manual();
  const reply = client.request(0x12, [0x22, 0x43, 0x00]);
  await tick();
  ack(0x12);
  say(0x40, 0x62, 0x43, 0x00, 1);
  say(0x12, 0x62, 0x46, 0x0c, 2, 2);
  say(0x12, 0x62, 0x43, 0x00, 3);
  assert.deepEqual(Array.from(await reply), [3]);
});

test('silence, refusal, gateway errors and disconnects are told apart', async () => {
  const m = manual();
  await assert.rejects(m.client.request(0x12, [0x22, 1, 1]), { kind: 'no-ack' });
  let p = m.client.request(0x12, [0x22, 1, 1]); await m.tick(); m.ack(0x12);
  await assert.rejects(p, { kind: 'timeout' });
  p = m.client.request(0x12, [0x22, 1, 1]); await m.tick(); m.ack(0x12); m.say(0x12, 0x7f, 0x22, 0x31);
  await assert.rejects(p, { kind: 'negative', nrc: 0x31 });
  p = m.client.request(0x99, [0x22, 1, 1]); await m.tick(); m.transport.onData(F30.hsfz.encode(0x43, Uint8Array.from([])));
  await assert.rejects(p, { kind: 'gateway' });
  p = m.client.request(0x12, [0x22, 1, 1]); await m.tick(); m.transport.onClose('unplugged');
  await assert.rejects(p, { kind: 'closed' });
  await assert.rejects(m.client.request(0x12, [0x22, 1, 1]), { kind: 'closed' });
});

test('busy reads are retried, a busy clear is not', async () => {
  const sim = new F30.SimCar();
  const real = sim.answer.bind(sim);
  let busy = 2;
  sim.answer = (t, u) => (busy-- > 0 ? [[0x7f, u[0], 0x21]] : real(t, u));
  const { car, transport } = connect({ sim });
  await car.read(0x12, 0x4300);
  assert.equal(transport.sent.length, 3);
  busy = 1;
  await assert.rejects(car.clearFaults(0x12), { nrc: 0x21 });
  assert.equal(transport.sent.length, 4);
});

test('discovery reply is parsed', () => {
  assert.deepEqual(F30.hsfz.parseIdent('DIAGADR10BMWMAC001a37aabbccBMWVINWBA00000000000000'), { vin: 'WBA00000000000000', mac: '001A37AABBCC' });
  assert.equal(F30.hsfz.parseIdent('hello'), null);
});

test('a failed send counts as a lost connection and is reported once', async () => {
  const reasons = [];
  const transport = { send: async () => { throw new Error('Not connected'); } };
  const client = new UdsClient(transport, { timing: FAST });
  client.onClosed = (reason) => reasons.push(reason);
  await assert.rejects(client.request(0x12, [0x22, 1, 1]), { kind: 'closed' });
  transport.onClose('again');
  await assert.rejects(client.request(0x12, [0x22, 1, 1]), { kind: 'closed' });
  assert.equal(reasons.length, 1);
});

test('the battery condition record is read at its short and its full length', () => {
  const head = [58, 59, 59, 61, 62, 62, 80, 54, 55, 58, 56, 59, 60, 80, 20, 20, 21, 21, 22, 22, 80, 0, 0x12, 0x1a];
  for (const extra of [0, 1, 46]) {
    const b = F30.dme.decodeBze(Uint8Array.from([...head, ...new Array(extra).fill(7)]));
    assert.deepEqual([b.ok, b.active, b.condition, b.deepDischarged, b.waterLoss, b.replacements, b.wrongReplacement],
      [true, true, 'replace', true, false, 2, true]);
  }
});

test('a gateway nack repeats a read, never a clear', async () => {
  const m = manual();
  const nack = () => m.transport.onData(F30.hsfz.encode(0xff, new Uint8Array(0)));
  const read = m.client.request(0x12, [0x22, 0x43, 0x00]);
  await m.tick(); nack();
  await new Promise((r) => setTimeout(r, 15));
  m.ack(0x12); m.say(0x12, 0x62, 0x43, 0x00, 5);
  assert.deepEqual(Array.from(await read), [5]);
  assert.equal(m.transport.sent.length, 2);
  const clear = m.client.request(0x12, F30.uds.CLEAR_FAULTS, { intent: 'clear-faults' });
  await m.tick(); nack();
  await assert.rejects(clear, { kind: 'gateway' });
  assert.equal(m.transport.sent.length, 3);
});

test('a car that goes silent mid-session ends the connection', async () => {
  const m = manual();
  let closed = 0;
  m.transport.close = () => { closed++; };
  const first = m.client.request(0x12, [0x22, 0x43, 0x00]);
  await m.tick(); m.ack(0x12); m.say(0x12, 0x62, 0x43, 0x00, 5);
  await first;
  await assert.rejects(m.client.request(0x12, [0x22, 0x43, 0x00]), { kind: 'closed', message: /ignition/ });
  assert.equal(closed, 1);
});

test('failures are noted for the log, without identification content', async () => {
  const notes = [];
  const transport = { send: async () => {} };
  const client = new UdsClient(transport, { timing: FAST, note: (text) => notes.push(text) });
  const pending = client.request(0x12, [0x22, 1, 1]);
  await new Promise(setImmediate);
  transport.onData(F30.hsfz.encode(0x11, Buffer.from(`BMWVIN${F30.SIM_VIN}`)));
  await assert.rejects(pending, { kind: 'no-ack' });
  assert.deepEqual(notes, ['Ignored frame type 0x11, 23 bytes', '12  The car did not acknowledge the request']);
});

test('the registration sets the battery bit and no engine reset', () => {
  const [service, start, high, low, ...selection] = F30.uds.REGISTER_BATTERY;
  assert.deepEqual([service, start, high, low], [0x31, 0x01, 0xf0, 0x30]);
  assert.deepEqual(selection, [0x00, 0x10, 0x00]); // second byte, bit 4: battery
  for (let byte = 0; byte < 3; byte++) {
    for (let bit = 0; bit < 8; bit++) {
      if (byte === 1 && bit === 4) continue;
      const other = [...F30.uds.REGISTER_BATTERY];
      other[4 + byte] ^= 1 << bit; // any engine adaptation
      assert.throws(() => F30.uds.policyCheck(other, 'register-battery', true), { kind: 'policy' });
    }
  }
});

test('only the guarded path can open the registration', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const files = ['app', 'laptop', 'ios'].flatMap((dir) => fs.readdirSync(path.join(root, dir), { recursive: true })
    .filter((name) => /\.(js|swift|html)$/.test(name)).map((name) => path.join(dir, name)));
  assert.ok(files.length > 8);
  const having = (pattern) => files.filter((file) => pattern.test(fs.readFileSync(path.join(root, file), 'utf8'))).sort();
  assert.deepEqual(having(/allowRegistration = true/), ['app/core/car.js']);
  assert.deepEqual(having(/REGISTER_BATTERY/), ['app/core/car.js', 'app/core/uds.js', 'laptop/gate.js']);
});

// A car whose answer to the registration is scripted, and whose record does not follow.
function scripted(reply, options = {}) {
  const sim = new F30.SimCar();
  const real = sim.answer.bind(sim);
  sim.sent = 0;
  sim.answer = (t, u) => { if (u[0] !== 0x31) return real(t, u); sim.sent++; return reply; };
  return { ...connect({ sim, ...options }), sim };
}

const memory = (entries = {}) => ({ get: (vin) => entries[vin] || null, set: (entry, vin) => { entries[vin] = entry; } });

test('a second registration is refused, even if the car never updates its record', async () => {
  const { car, sim, client } = scripted([[0x71, 0x01, 0xf0, 0x30]]);
  assert.equal((await car.registerBattery({ settle: 1 })).outcome, 'accepted');
  assert.equal((await car.registerBattery({ settle: 1 })).outcome, 'blocked');
  client.allowRegistration = true;
  await assert.rejects(client.request(0x12, F30.uds.REGISTER_BATTERY, { intent: 'register-battery' }), { kind: 'policy' });
  assert.equal(sim.sent, 1);
});

test('a reconnect does not allow a second registration', async () => {
  for (const reply of [[[0x71, 0x01, 0xf0, 0x30]], [[0x7f, 0x31, 0x78], [0x7f, 0x31, 0x72]]]) {
    const journal = memory();
    await scripted(reply).car.registerBattery({ settle: 1, journal });
    const again = scripted(reply);
    const result = await again.car.registerBattery({ settle: 1, journal });
    assert.equal(result.outcome, 'blocked');
    assert.match(result.problems[0], /not sent again|no clear answer/);
    assert.equal(again.sim.sent, 0);
  }
  // After a plain no, nothing ran, so another try is allowed later.
  const journal = memory();
  assert.equal((await scripted([[0x7f, 0x31, 0x22]]).car.registerBattery({ settle: 1, journal })).outcome, 'refused');
  assert.equal(journal.get(F30.SIM_VIN), null);
  // A device that cannot remember does not send.
  const forgetful = scripted([[0x71, 0x01, 0xf0, 0x30]]);
  assert.equal((await forgetful.car.registerBattery({ settle: 1, journal: { get: () => null, set() {} } })).outcome, 'blocked');
  assert.equal(forgetful.sim.sent, 0);
});

test('only a plain no counts as refused', async () => {
  const later = await scripted([[0x7f, 0x31, 0x78], [0x7f, 0x31, 0x72]]).car.registerBattery({ settle: 1 });
  assert.equal(later.outcome, 'unknown');
  for (const event of ['gateway', 'closed']) {
    const { car, sim, transport } = scripted([]);
    const answer = sim.answer;
    sim.answer = (t, u) => {
      if (u[0] === 0x31) setImmediate(() => (event === 'closed' ? transport.onClose('cable out') : transport.onData(F30.hsfz.encode(0x43, Uint8Array.of(0xf4, 0x20)))));
      return answer(t, u);
    };
    assert.equal((await car.registerBattery({ settle: 1 })).outcome, 'unknown', event);
    assert.equal(sim.sent, 1);
  }
});

test('the engine is checked last, and an old check is not used', async () => {
  const { car, sim, client } = connect();
  await car.checkRegistration();
  assert.deepEqual(sim.requests.at(-1).uds, [0x22, 0x48, 0x07]);
  client.allowRegistration = true;
  await assert.rejects(client.request(0x12, F30.uds.REGISTER_BATTERY, { intent: 'register-battery', notAfter: Date.now() - 1 }), { kind: 'expired' });
  assert.equal(registrations(sim).length, 0);
  assert.equal(client.registrationSent, false);
  const check = car.checkRegistration.bind(car);
  car.checkRegistration = async (o) => ({ ...(await check(o)), checkedAt: Date.now() - 5000 });
  assert.equal((await car.registerBattery({ settle: 1 })).outcome, 'blocked');
  assert.equal(registrations(sim).length, 0);
});

test('the voltage limit is 12 V', async () => {
  for (const [volts, problems] of [[11.95, 1], [12.05, 0]]) {
    const sim = new F30.SimCar();
    const real = sim.dmeData.bind(sim);
    const raw = Math.round(volts / 0.023481);
    sim.dmeData = (did) => (did === 0x460c ? [raw >> 8, raw & 0xff] : real(did));
    assert.equal((await connect({ sim }).car.checkRegistration()).problems.length, problems, `${volts} V`);
  }
});

test('a disconnect drops everything still queued', async () => {
  const { client, transport, tick } = manual(); // this car never answers by itself
  client.allowRegistration = true;
  const waiting = [
    client.request(0x12, [0x22, 0xf1, 0x50]),
    client.request(0x12, F30.uds.REGISTER_BATTERY, { intent: 'register-battery' }),
  ];
  await tick();
  assert.equal(transport.sent.length, 1);
  client.close();
  await Promise.all(waiting.map((reply) => assert.rejects(reply, { kind: 'closed' })));
  await tick();
  assert.equal(transport.sent.length, 1);
  assert.equal(client.registrationSent, false);
});

// What follows came out of an outside audit on 2026-12-24.

const REGISTERED = [0x71, 0x01, 0xf0, 0x30, 0x00];
const history = (odometer, last, previous, length = 68) => {
  const bytes = new Uint8Array(length);
  [[12, odometer], [18, last], [19, previous]].forEach(([word, km]) => {
    const raw = km === null ? 0xffff : km / 10;
    bytes.set([raw >> 8, raw & 0xff], word * 2);
  });
  return Array.from(bytes);
};

// Registered at 50,000 km before. `after` is what the car lists once the command went out.
function answering(reply, after, options) {
  const made = scripted(reply, options);
  const real = made.sim.dmeData.bind(made.sim);
  made.sim.dmeData = (did) => (did !== 0x4022 ? real(did) : made.sim.sent ? after : history(84210, 50000, 28000));
  return made;
}

test('done is only said when the reply and the whole record agree', async () => {
  const good = history(84210, 84210, 50000);
  const cases = [
    ['verified', [REGISTERED], good],
    ['verified', [[0x7f, 0x31, 0x78], REGISTERED], good],
    ['accepted', [REGISTERED], history(84210, 50000, 28000)],
    ['accepted', [REGISTERED], null],
    ['accepted', [REGISTERED], history(0, 0, 0)],
    ['unknown', [REGISTERED], history(123450, 123450, 50000)],
    ['unknown', [REGISTERED], history(84210, 84210, 28000)],
    ['unknown', [REGISTERED], history(80000, 80000, 50000)],
    // BMW's own job takes any positive reply as OKAY, whatever follows the routine number.
    ['accepted', [[...REGISTERED.slice(0, 4), 0xff]], history(84210, 50000, 28000)],
    ['verified', [[...REGISTERED.slice(0, 4), 0xff]], good],
    // The record is the proof, so a lost answer does not hide a registration.
    ['verified', [], good],
    ['unknown', [], history(84210, 50000, 28000)],
    ['unknown', [], history(84210, 84210, 28000)],
    ['unknown', [[0x7f, 0x31, 0x22]], history(0, 0, 0)],
    ['unknown', [[0x7f, 0x31, 0x22]], good],
    ['unknown', [[0x7f, 0x31, 0x22]], null],
    ['unknown', [[0x7f, 0x31, 0x78], [0x7f, 0x31, 0x22]], history(84210, 50000, 28000)], // it had started
    ['refused', [[0x7f, 0x31, 0x22]], history(84210, 50000, 28000)],
  ];
  for (const [outcome, reply, after] of cases) {
    const journal = memory();
    const result = await answering(reply, after).car.registerBattery({ settle: 1, journal });
    assert.equal(result.outcome, outcome, `${JSON.stringify(reply)} ${after && after.slice(24, 40)}`);
    assert.equal(journal.get(F30.SIM_VIN) === null, outcome === 'refused'); // only a certain no unlocks
  }
});

test('an unclear refusal keeps the lock', async () => {
  const same = history(84210, 50000, 28000);
  for (const reply of [[0x7f, 0x31], [0x7f, 0x31, 0x22, 0x00], [0x7f, 0x31, 0x72], [0x7f, 0x31, 0x10], [0x7f, 0x31, 0x99]]) {
    const journal = memory();
    assert.equal((await answering([reply], same).car.registerBattery({ settle: 1, journal })).outcome, 'unknown');
    const again = answering([reply], same);
    assert.equal((await again.car.registerBattery({ settle: 1, journal })).outcome, 'blocked');
    assert.equal(again.sim.sent, 0);
  }
});

test('an earlier attempt is settled from the car’s own record', async () => {
  const attempt = async (record, earlier) => {
    const made = scripted([REGISTERED]);
    const real = made.sim.dmeData.bind(made.sim);
    made.sim.dmeData = (did) => (did === 0x4022 ? record : real(did));
    const { problems } = await made.car.checkRegistration({ journal: memory({ [F30.SIM_VIN]: { odometer: earlier, date: 'x' } }) });
    return problems.length;
  };
  assert.equal(await attempt(history(84210, 50000, 28000), 100000), 1); // odometer went backwards
  assert.equal(await attempt(history(84710, 50000, 28000), 84210), 1); // not listed, and too soon to be the next battery
  assert.equal(await attempt(history(84710, 84210, 50000), 84210), 1); // listed, but too soon
  assert.equal(await attempt(history(150000, 84210, 50000), 84210), 0); // listed, and the next battery
  assert.equal(await attempt(history(150000, 90000, 50000), 84210), 0); // registered with another tool since
  assert.equal(await attempt(history(150000, 50000, 28000), 84210), 0); // never listed, but 1,000 km on it is the next battery

  const at = 1000000;
  const minutes = (n) => at + n * 60000;
  const entry = { odometer: 84210, date: 'x', at, last: 50000, previous: 28000, tries: 1 };
  const read = (bytes) => F30.dme.decodeAep1(Uint8Array.from(bytes));
  const state = (e, record, now) => F30.earlierAttempt(e, record, now)?.state ?? null;
  const same = read(history(84210, 50000, 28000));
  assert.equal(state(null, same, at), null);
  assert.equal(state(entry, { ok: false }, minutes(60)), 'unread');
  assert.equal(state(entry, read(history(84210, 84210, 50000)), minutes(1)), 'done');
  assert.equal(state({ ...entry, answer: 'yes' }, same, minutes(60)), 'accepted'); // the car said yes: never repeated
  assert.equal(state(entry, same, minutes(9)), 'wait');
  assert.equal(state(entry, same, at - 1), 'wait'); // a clock that went backwards
  assert.equal(state(entry, same, minutes(10)), 'retry');
  assert.equal(state(entry, read(history(84300, 50000, 28000)), minutes(60)), 'retry'); // driven a little since
  assert.equal(state({ ...entry, tries: 2 }, same, minutes(60)), 'spent');
  assert.equal(state(entry, read(history(84210, 60000, 50000)), minutes(60)), 'changed');
  assert.equal(state(entry, read(history(84210, 50000, null)), minutes(60)), 'changed');
  assert.equal(state({ odometer: 84210, date: 'x' }, same, minutes(60)), 'changed'); // a note without the old record proves nothing
  for (const s of ['unread', 'done', 'accepted', 'wait', 'spent', 'changed']) {
    const e = { ...entry, tries: s === 'spent' ? 2 : 1, answer: s === 'accepted' ? 'yes' : undefined };
    const record = s === 'unread' ? { ok: false } : read(s === 'done' ? history(84210, 84210, 50000) : s === 'changed' ? history(84210, 60000, 50000) : history(84210, 50000, 28000));
    assert.equal(F30.earlierAttempt(e, record, s === 'wait' ? minutes(1) : minutes(60)).blocks, true, s);
  }
  assert.equal(F30.earlierAttempt(entry, same, minutes(10)).blocks, false);
});

test('an attempt with no answer can be repeated once, after a wait, when the record shows nothing happened', async () => {
  const journal = memory();
  const later = () => { journal.get(F30.SIM_VIN).at -= 11 * 60000; };
  const first = scripted([]);
  assert.equal((await first.car.registerBattery({ settle: 1, journal })).outcome, 'unknown');
  assert.equal(journal.get(F30.SIM_VIN).tries, 1);

  const soon = scripted([]);
  const waiting = await soon.car.registerBattery({ settle: 1, journal });
  assert.equal(waiting.outcome, 'blocked');
  assert.match(waiting.problems.join(), /ten minutes/);
  assert.equal(soon.sim.sent, 0);

  later();
  const noted = { ...journal.get(F30.SIM_VIN) };
  // A try that does not go out, or that the car plainly refuses, leaves the earlier note as it was.
  const slow = scripted([]);
  const check = slow.car.checkRegistration.bind(slow.car);
  slow.car.checkRegistration = async (o) => ({ ...(await check(o)), checkedAt: Date.now() - 5000 });
  assert.equal((await slow.car.registerBattery({ settle: 1, journal })).outcome, 'blocked');
  assert.equal(slow.sim.sent, 0);
  assert.deepEqual(journal.get(F30.SIM_VIN), noted);
  const no = await scripted([[0x7f, 0x31, 0x22]]).car.registerBattery({ settle: 1, journal });
  assert.deepEqual([no.outcome, no.nrc], ['refused', 0x22]);
  assert.deepEqual(journal.get(F30.SIM_VIN), noted);

  const second = scripted([]);
  const { notice } = await second.car.checkRegistration({ journal });
  assert.match(notice, /once more, for the last time/);
  assert.equal((await second.car.registerBattery({ settle: 1, journal })).outcome, 'unknown');
  assert.equal(second.sim.sent, 1);
  assert.equal(journal.get(F30.SIM_VIN).tries, 2);

  later();
  const third = scripted([]);
  const spent = await third.car.registerBattery({ settle: 1, journal });
  assert.equal(spent.outcome, 'blocked');
  assert.match(spent.problems.join(), /Two attempts/);
  assert.equal(third.sim.sent, 0);
});

test('a repeated attempt that works is done, and is not sent a third time', async () => {
  const journal = memory();
  assert.equal((await scripted([]).car.registerBattery({ settle: 1, journal })).outcome, 'unknown');
  journal.get(F30.SIM_VIN).at -= 11 * 60000;
  const { car, sim } = connect();
  assert.equal((await car.registerBattery({ settle: 1, journal })).outcome, 'verified');
  assert.equal(registrations(sim).length, 1);
  const again = connect({ sim }); // the same car, connected again
  const result = await again.car.registerBattery({ settle: 1, journal });
  assert.equal(result.outcome, 'blocked');
  assert.deepEqual(result.problems.map((p) => /the car lists it/.test(p)), [true]);
  assert.equal(registrations(sim).length, 1);
});

test('a note that cannot be read or written is a stop, never "no note"', async () => {
  const broken = () => { throw new Error('damaged'); };
  // Cannot be read: nothing is sent, and the page is told why.
  const unreadable = scripted([REGISTERED]);
  const blocked = await unreadable.car.registerBattery({ settle: 1, journal: { get: broken, set() {} } });
  assert.equal(blocked.outcome, 'blocked');
  assert.match(blocked.problems.join(), /cannot read its own note/);
  assert.equal(unreadable.sim.sent, 0);
  const status = F30.attemptStatus({ get: broken }, F30.SIM_VIN, { ok: true });
  assert.deepEqual([status.earlier.state, status.earlier.blocks], ['unreadable', true]);
  assert.deepEqual(F30.attemptStatus(memory(), F30.SIM_VIN, { ok: true }), { noted: null, earlier: null });

  // Cannot be written: nothing is sent.
  const unwritable = scripted([REGISTERED]);
  const refused = await unwritable.car.registerBattery({ settle: 1, journal: { get: () => null, set: broken } });
  assert.equal(refused.outcome, 'blocked');
  assert.match(refused.problems.join(), /could not save a note/);
  assert.equal(unwritable.sim.sent, 0);

  // Storage fails after the message went out: the outcome is still reported, not lost in an error.
  const entries = {};
  let writes = 0;
  const failing = { get: (vin) => entries[vin] || null, set: (entry, vin) => { if (writes++) broken(); entries[vin] = entry; } };
  const late = scripted([REGISTERED]);
  assert.equal((await late.car.registerBattery({ settle: 1, journal: failing })).outcome, 'accepted');
  assert.equal(late.sim.sent, 1);
  assert.equal(entries[F30.SIM_VIN].tries, 1); // the note written before sending is still there
});

test('the app never sends the user elsewhere', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const app = path.join(__dirname, '..', 'app');
  for (const name of fs.readdirSync(app, { recursive: true }).filter((n) => /\.(js|html)$/.test(n))) {
    assert.doesNotMatch(fs.readFileSync(path.join(app, name), 'utf8'), /\b(workshop|dealer|mechanic|specialist)s?\b/i, name);
  }
});

test('a missing reading, a short record or a missing VIN blocks the registration', async () => {
  const cut = { 0x4022: 40, 0x4023: 23, 0x402b: 6 };
  for (const did of [0x4022, 0x4023, 0x402b, 0x4606]) {
    for (const change of [() => null, (bytes) => bytes.slice(0, cut[did] ?? 1)]) {
      const { car, sim } = connect();
      const real = sim.dmeData.bind(sim);
      sim.dmeData = (d) => (d === did ? change(real(d)) : real(d));
      const { outcome, problems } = await car.registerBattery({ settle: 1 });
      assert.equal(outcome, 'blocked', did.toString(16));
      assert.match(problems.join(), /could not be read/);
      assert.equal(registrations(sim).length, 0);
    }
  }
  const { car, sim } = connect();
  const real = sim.answer.bind(sim);
  sim.answer = (t, u) => (u[1] === 0xf1 && u[2] === 0x90 ? [[0x7f, 0x22, 0x31]] : real(t, u));
  assert.match((await car.registerBattery({ settle: 1 })).problems.join(), /VIN/);
  assert.equal(registrations(sim).length, 0);
});

test('a late engine speed cannot pass for a new one', async () => {
  const { car, client, sim, transport } = connect();
  const real = sim.answer.bind(sim);
  let first = true;
  sim.answer = (t, u) => {
    if (u[1] !== 0x48 || u[2] !== 0x07) return real(t, u);
    if (first) { first = false; return []; } // answers too late, just before the next reply
    return [[0x62, 0x48, 0x07, 0, 0], [0x62, 0x48, 0x07, 0x0c, 0x80]];
  };
  assert.equal((await car.tryRead(0x12, 0x4807)).error.kind, 'timeout');
  assert.match((await car.registerBattery({ settle: 1 })).problems.join(), /went missing/);
  client.allowRegistration = true; // the client refuses by itself as well
  const sent = transport.sent.length;
  await assert.rejects(client.request(0x12, F30.uds.REGISTER_BATTERY, { intent: 'register-battery' }), { kind: 'policy' });
  assert.equal(transport.sent.length, sent);
  assert.equal(registrations(sim).length, 0);
});

test('a history that contradicts itself is refused', () => {
  const ok = (bytes) => F30.dme.decodeAep1(Uint8Array.from(bytes)).ok;
  assert.equal(ok(history(84210, 50000, 28000)), true);
  assert.equal(ok(history(84210, 50000, 28000, 70)), true);
  assert.equal(ok(history(84210, 50000, 230000)), false); // the older one is later
  const days = history(84210, 50000, 28000);
  days.splice(26, 2, 0x20, 0xe4); // 84,200 km yesterday
  assert.equal(ok(days), true);
  days.splice(28, 2, 0x20, 0xe6); // 84,220 km the day before
  assert.equal(ok(days), false);
});

test('voltage is read again right before sending', async () => {
  const { car, sim } = connect();
  await car.checkRegistration();
  assert.deepEqual(sim.requests.slice(-2).map((r) => F30.toHex(r.uds)), ['22 46 0C', '22 48 07']);
});

test('the simulated car takes only the exact battery message', () => {
  const sim = new F30.SimCar();
  for (const uds of [[0x31, 1, 0xf0, 0x30, 0, 0, 0], [0x31, 1, 0xf0, 0x30, 0xff, 0xff, 0xff], [0x31, 1, 0xf0, 0x30], [0x31, 1, 0xf0, 0x31, 0, 0x10, 0]]) {
    assert.equal(sim.answer(0x12, uds)[0][0], 0x7f);
  }
  assert.equal(sim.replacements, 0);
  assert.deepEqual(sim.answer(0x12, F30.uds.REGISTER_BATTERY), [REGISTERED]);
});
