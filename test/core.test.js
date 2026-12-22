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
  await assert.rejects(car.registerBattery(), { kind: 'policy' });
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

test('registration verifies itself by reading back (simulator only)', async () => {
  const { car } = connect({ allowRegistration: true });
  const result = await car.registerBattery();
  assert.equal(result.verified, true);
  assert.equal(result.after.lastRegistration, 84210);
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
