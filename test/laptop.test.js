const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const F30 = require('../app/core/index.js');
const { createServer, isLocalAddress } = require('../laptop/server.js');
const { startSim } = require('../laptop/sim-server.js');
const { discover, broadcastOf } = require('../laptop/discover.js');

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
  const transport = { send: async (b) => { assert.equal((await post('send', { data: Buffer.from(b).toString('base64') })).status, 200); } };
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
  assert.equal((await post('connect', { host: '127.0.0.1' })).status, 200);
  const car = new F30.Car(client);
  assert.equal(await car.readVin(), F30.SIM_VIN);
  assert.equal((await car.readBattery()).ibsVerified, true);
  stop.abort();
});

test('discovery finds the simulated car', async (t) => {
  const { post } = await setup(t);
  const { result } = await (await post('discover')).json();
  assert.deepEqual(result, [{ address: '127.0.0.1', vin: F30.SIM_VIN, mac: '001A37000000' }]);
  assert.equal(broadcastOf('169.254.7.9', '255.255.0.0'), '169.254.255.255');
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
