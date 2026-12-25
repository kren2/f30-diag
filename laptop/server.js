// Runs the app in a browser on the laptop and bridges it to the car's TCP port.
// Listens on this computer only.
const http = require('node:http');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { discover, localAddressFor } = require('./discover.js');
const { startSim } = require('./sim-server.js');
const { frameKind } = require('./gate.js');

const APP = path.join(__dirname, '..', 'app');
const TYPES = { '.png': 'image/png', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

// Never let a page point the bridge at anything but a directly attached network.
function isLocalAddress(host) {
  if (net.isIPv4(host) === false) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 127 || a === 10 || (a === 169 && b === 254) || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

function createServer({ carPort = 6801, find = discover } = {}) {
  let socket = null;
  let session = null;
  let registered = false; // one registration per connection, whatever the page asks
  let events = null;
  const seenVia = new Map(); // car address -> our adapter that found it

  const emit = (event) => { if (events) events.write(`data: ${JSON.stringify(event)}\n\n`); };

  const drop = () => {
    session = null;
    const old = socket;
    socket = null;
    // After a registration, bytes the car has not taken yet must not arrive later.
    if (old && registered) old.resetAndDestroy();
    else if (old) old.destroy();
  };

  const connect = (host) => new Promise((resolve, reject) => {
    drop();
    const id = randomUUID();
    session = id;
    // The adapter gets a new address when it is plugged in again, so an old one is dropped.
    const mine = Object.values(os.networkInterfaces()).flat().map((a) => a.address);
    const via = mine.includes(seenVia.get(host)) ? seenVia.get(host) : localAddressFor(host);
    const next = net.createConnection({ host, port: carPort, localAddress: via });
    const timer = setTimeout(() => next.destroy(new Error('No answer at this address')), 5000);
    next.setNoDelay(true);
    next.once('connect', () => {
      clearTimeout(timer);
      if (id !== session) {
        next.destroy();
        return reject(new Error('Connection replaced'));
      }
      socket = next;
      registered = false;
      resolve(id);
    });
    next.on('data', (chunk) => { if (socket === next) emit({ type: 'data', session: id, data: chunk.toString('base64') }); });
    next.on('error', (error) => {
      clearTimeout(timer);
      reject(error.code ? new Error(`No car answered at ${host}. Check the address, the cable and the ignition. (${error.code})`) : error);
    });
    next.on('close', () => {
      if (socket !== next) return;
      socket = null;
      emit({ type: 'close', session: id, reason: 'The car closed the connection' });
    });
  });

  const actions = {
    connect: async ({ host }) => {
      if (!isLocalAddress(String(host))) throw new Error('Enter the car’s local IP address, such as 169.254.10.20');
      if (!events) throw new Error('The page is not listening yet, reload it');
      return connect(host);
    },
    send: async ({ data, session: id, notAfter }) => {
      if (!socket) throw new Error('Not connected');
      const frame = Buffer.from(String(data), 'base64');
      const kind = frameKind(frame);
      if (!kind || (kind === 'register' && registered)) throw new Error('Blocked: not on the allowed list');
      if (id !== session) throw new Error('Connection changed');
      if (kind === 'register') {
        const remaining = notAfter - Date.now();
        if (!Number.isSafeInteger(notAfter) || remaining <= 0 || remaining > 3000) {
          return { notSent: 'expired' };
        }
        registered = true;
      }
      socket.write(frame);
    },
    close: async () => drop(),
    discover: async () => {
      const cars = await find();
      cars.forEach((car) => seenVia.set(car.address, car.via));
      return cars;
    },
  };

  const readBody = async (request) => {
    let body = '';
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 100000) throw new Error('Request too large');
    }
    return body ? JSON.parse(body) : {};
  };

  return http.createServer(async (request, response) => {
    const send = (status, body, type = 'application/json') => {
      response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      response.end(body);
    };
    // Other websites open in the same browser must not be able to talk to the car.
    const host = request.headers.host || '';
    const origin = request.headers.origin;
    const site = request.headers['sec-fetch-site'];
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host) || (origin && origin !== `http://${host}`) || (site && !['same-origin', 'none'].includes(site))) {
      return send(403, '{"error":"forbidden"}');
    }
    const url = new URL(request.url, `http://${host}`);

    if (url.pathname === '/api/events' && request.method === 'GET') {
      if (events) events.end();
      drop();
      events = response;
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      emit({ type: 'ready' });
      request.on('close', () => { if (events === response) { events = null; drop(); } });
      return undefined;
    }
    if (url.pathname.startsWith('/api/')) {
      const action = actions[url.pathname.slice(5)];
      if (!action || !Object.hasOwn(actions, url.pathname.slice(5))) return send(404, '{"error":"not found"}');
      if (request.method !== 'POST' || request.headers['content-type'] !== 'application/json') return send(405, '{"error":"not allowed"}');
      try {
        return send(200, JSON.stringify({ result: (await action(await readBody(request))) ?? null }));
      } catch (error) {
        return send(400, JSON.stringify({ error: error.message }));
      }
    }

    const file = path.normalize(path.join(APP, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
    if (!file.startsWith(APP + path.sep) || !TYPES[path.extname(file)] || !fs.existsSync(file)) return send(404, 'Not found', 'text/plain');
    return send(200, fs.readFileSync(file), TYPES[path.extname(file)]);
  });
}

// Discovery, plus the most likely reason when nothing answers.
async function findCar(search = discover, interfaces = os.networkInterfaces()) {
  const cars = await search();
  const linked = Object.values(interfaces).flat().some((a) => a.family === 'IPv4' && a.address.startsWith('169.254.'));
  if (!cars.length && !linked) {
    throw new Error('This computer’s Ethernet adapter has no address yet. Check that the adapter and cable are plugged in and the ignition is on, wait a minute, then try again.');
  }
  return cars;
}

module.exports = { createServer, isLocalAddress, findCar };

if (require.main === module) {
  const port = Number(process.env.PORT) || 8630;
  const demo = process.argv.includes('--demo');
  (async () => {
    if (demo) await startSim();
    const find = demo ? () => discover({ targets: [{ bind: '127.0.0.1', to: '127.0.0.1' }], waitMs: 500 }) : () => findCar();
    const server = createServer({ find });
    server.on('error', (error) => { console.error(error.message); process.exit(1); });
    server.listen(port, '127.0.0.1', () => {
      console.log(`F30 Diagnostics${demo ? ' (simulated car)' : ''}: open http://localhost:${port}`);
      console.log('Press Ctrl+C to stop.');
    });
  })().catch((error) => { console.error(error.message); process.exit(1); });
}
