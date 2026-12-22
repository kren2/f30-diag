// Finds the car on the ENET cable: a UDP broadcast on port 6811, answered with MAC and VIN.
const dgram = require('node:dgram');
const os = require('node:os');
const F30 = require('../app/core/index.js');

function broadcastOf(address, netmask) {
  const ip = address.split('.').map(Number);
  const mask = netmask.split('.').map(Number);
  return ip.map((octet, i) => (octet & mask[i]) | (~mask[i] & 255)).join('.');
}

function localTargets() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((a) => a.family === 'IPv4' && !a.internal)
    .map((a) => ({ bind: a.address, to: broadcastOf(a.address, a.netmask) }));
}

// With Wi-Fi on, macOS sends 169.254.x.x to Wi-Fi unless the connection is tied to
// the adapter the car is on. Returns that adapter's own address.
function localAddressFor(host, interfaces = os.networkInterfaces()) {
  const match = Object.values(interfaces).flat().find((a) => a.family === 'IPv4' && !a.internal &&
    broadcastOf(host, a.netmask) === broadcastOf(a.address, a.netmask));
  return match ? match.address : undefined;
}

async function discover({ targets = localTargets(), port = 6811, waitMs = 2500 } = {}) {
  const found = new Map();
  let blocked = false;
  await Promise.all(targets.map(({ bind, to }) => new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const timers = [];
    const finish = () => {
      timers.forEach(clearTimeout);
      try { socket.close(); } catch { /* already closed */ }
      resolve();
    };
    socket.on('error', finish);
    socket.on('message', (message, from) => {
      if (message.length <= 6 || message[5] !== F30.hsfz.CONTROL.IDENT) return;
      // The address is what matters, so a reply without a readable VIN still counts.
      const ident = F30.hsfz.parseIdent(message.subarray(6).toString('latin1')) || { vin: null, mac: null };
      found.set(from.address, { address: from.address, via: bind, ...ident });
    });
    socket.bind(0, bind, () => {
      socket.setBroadcast(true);
      const ask = () => socket.send(F30.hsfz.encode(F30.hsfz.CONTROL.IDENT, []), port, to, (error) => {
        if (error && ['EHOSTUNREACH', 'EPERM', 'EACCES'].includes(error.code) && bind.startsWith('169.254.')) blocked = true;
      });
      ask();
      timers.push(setTimeout(ask, waitMs / 3), setTimeout(finish, waitMs));
    });
  })));
  if (!found.size && blocked) {
    throw new Error('This computer did not allow the search. On a Mac, open System Settings > Privacy & Security > Local Network, allow the app this was started from, turn Wi-Fi off and try again.');
  }
  return [...found.values()];
}

module.exports = { discover, broadcastOf, localAddressFor };
