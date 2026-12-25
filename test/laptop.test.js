const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const F30 = require('../app/core/index.js');
const { createServer, isLocalAddress, findCar } = require('../laptop/server.js');
const { startSim } = require('../laptop/sim-server.js');
const { discover, broadcastOf, localAddressFor } = require('../laptop/discover.js');

async function setup(t) {
  const sim = await startSim({ tcpPort: 0, udpPort: 0 });
  const server = createServer({
    carPort: sim.tcpPort,
    find: () => discover({ targets: [{ bind: '127.0.0.1', to: '127.0.0.1' }], port: sim.udpPort, waitMs: 200 }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => { server.closeAllConnections(); server.close(); sim.close(); });
  const post = (action, body, headers = {}) => fetch(`http://127.0.0.1:${port}/api/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body || {}),
  });
  return { port, post, sim };
}

function raw(port, headers, path = '/') {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject);
  });
}

test('full path: page bridge, TCP, simulated car, decoded battery', async (t) => {
  const { port, post } = await setup(t);
  const stop = new AbortController();
  const stream = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: stop.signal });
  let session;
  const transport = { send: async (b) => { assert.equal((await post('send', { session, data: Buffer.from(b).toString('base64') })).status, 200); } };
  const client = new F30.uds.UdsClient(transport);
  (async () => {
    let text = '';
    for await (const chunk of stream.body) {
      text += Buffer.from(chunk).toString();
      const parts = text.split('\n\n');
      text = parts.pop();
      for (const part of parts) {
        const event = JSON.parse(part.slice(6));
        if (event.type === 'data') transport.onData(Uint8Array.from(Buffer.from(event.data, 'base64')));
      }
    }
  })().catch(() => {});
  session = (await (await post('connect', { host: '127.0.0.1' })).json()).result;
  const car = new F30.Car(client);
  assert.equal(await car.readVin(), F30.SIM_VIN);
  assert.equal((await car.readBattery()).ibsVerified, true);
  stop.abort();
});

test('discovery finds the simulated car', async (t) => {
  const { post } = await setup(t);
  const { result } = await (await post('discover')).json();
  assert.deepEqual(result, [{ address: '127.0.0.1', via: '127.0.0.1', vin: F30.SIM_VIN, mac: '001A37000000' }]);
  assert.equal(broadcastOf('169.254.7.9', '255.255.0.0'), '169.254.255.255');
});

test('a car that answers without a readable VIN is still found', async (t) => {
  const dgram = require('node:dgram');
  const car = dgram.createSocket('udp4');
  car.on('message', (_, from) => car.send(F30.hsfz.encode(0x11, Buffer.from('DIAGADR10')), from.port, from.address));
  await new Promise((resolve) => car.bind(0, '127.0.0.1', resolve));
  t.after(() => car.close());
  const found = await discover({ targets: [{ bind: '127.0.0.1', to: '127.0.0.1' }], port: car.address().port, waitMs: 200 });
  assert.deepEqual(found, [{ address: '127.0.0.1', via: '127.0.0.1', vin: null, mac: null }]);
});

test('other websites and remote targets are refused', async (t) => {
  const { port, post } = await setup(t);
  assert.equal((await post('close', {}, { Origin: 'https://evil.example' })).status, 403);
  assert.equal(await raw(port, { Host: 'evil.example' }), 403);
  assert.equal(await raw(port, { 'Sec-Fetch-Site': 'cross-site' }, '/api/events'), 403);
  assert.equal(await raw(port, {}, '/..%2fpackage.json'), 404);
  assert.equal((await post('connect', { host: '8.8.8.8' })).status, 400);
  assert.equal((await post('constructor')).status, 404);
  for (const host of ['169.254.1.2', '192.168.1.5', '172.20.1.1']) assert.ok(isLocalAddress(host));
  for (const host of ['172.32.0.1', 'example.com', '169.1.1.1', '']) assert.ok(!isLocalAddress(host));
});

test('the car connection is tied to the Ethernet adapter, not Wi-Fi', () => {
  const v4 = (address, netmask, internal = false) => ({ family: 'IPv4', address, netmask, internal });
  const mac = { lo0: [v4('127.0.0.1', '255.0.0.0', true)], en0: [v4('192.168.1.20', '255.255.255.0')], en7: [v4('169.254.7.9', '255.255.0.0')] };
  assert.equal(localAddressFor('169.254.10.20', mac), '169.254.7.9');
  assert.equal(localAddressFor('192.168.1.5', mac), '192.168.1.20');
  assert.equal(localAddressFor('127.0.0.1', mac), undefined);
});

test('an adapter without an address is named as the reason', async () => {
  const wired = { en7: [{ family: 'IPv4', address: '169.254.7.9' }] };
  await assert.rejects(findCar(async () => [], {}), /no address yet/);
  assert.deepEqual(await findCar(async () => [], wired), []);
});

test('the laptop refuses anything not on its own list, whatever the page asks', async (t) => {
  const { port, post, sim } = await setup(t);
  const stop = new AbortController();
  const stream = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: stop.signal });
  const reading = (async () => { for await (const chunk of stream.body) void chunk; })().catch(() => {});
  const connected = await post('connect', { host: '127.0.0.1' });
  assert.equal(connected.status, 200);
  const { result: session } = await connected.json();
  const push = async (data, extra = {}) => {
    const response = await post('send', { session, notAfter: Date.now() + 3000, ...extra, data: Buffer.from(data).toString('base64') });
    const { result, error } = await response.json();
    return error || result?.notSent || response.status;
  };
  const send = (target, ...uds) => push(F30.hsfz.encodeDiag(0xf4, target, uds));
  const BLOCKED = 'Blocked: not on the allowed list';
  const battery = [0x31, 0x01, 0xf0, 0x30, 0x00, 0x10, 0x00];
  for (let byte = 0; byte < battery.length; byte++) {
    for (let bit = 0; bit < 8; bit++) {
      const other = [...battery];
      other[byte] ^= 1 << bit;
      assert.equal(await send(0x12, ...other), BLOCKED);
    }
  }
  assert.equal(await send(0x40, ...battery), BLOCKED);
  assert.equal(await send(0x12, ...battery, 0), BLOCKED);
  assert.equal(await send(0x12, 0x2e, 0x40, 0x22, 0), BLOCKED);
  assert.equal(await send(0x12, 0x11, 0x01), BLOCKED);
  assert.equal(await send(0x12, 0x14, 0xff, 0xff, 0x00), BLOCKED);
  // Two messages glued together, a wrong length, and no data at all.
  const read = Buffer.from(F30.hsfz.encodeDiag(0xf4, 0x12, [0x22, 0x40, 0x22]));
  const wrongLength = Buffer.from(read);
  wrongLength[3]++;
  for (const data of [wrongLength, Buffer.concat([read, read]), read.subarray(0, 10), Buffer.alloc(0)]) {
    assert.equal(await push(data), BLOCKED);
  }
  assert.equal(await send(0x12, 0x22, 0x40, 0x22), 200);
  assert.equal(await send(0x12, 0x19, 0x02, 0x0c), 200);
  assert.equal(await send(0x12, 0x14, 0xff, 0xff, 0xff), 200);
  const frame = F30.hsfz.encodeDiag(0xf4, 0x12, battery);
  for (const notAfter of [undefined, null, Date.now() - 1, Date.now() + 60000, '3000']) {
    assert.match(await push(frame, { notAfter }), /expired/);
  }
  assert.match(await push(frame, { session: 'previous' }), /Connection changed/);
  assert.equal(await send(0x12, ...battery), 200);
  assert.equal(await send(0x12, ...battery), BLOCKED); // once per connection
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(sim.sim.requests.filter((r) => r.uds[0] === 0x31).length, 1);
  assert.equal(sim.sim.requests.length, 4);
  stop.abort();
  await reading;
});
