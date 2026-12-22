// The simulated car on real sockets: TCP diagnostics plus UDP discovery.
const net = require('node:net');
const dgram = require('node:dgram');
const F30 = require('../app/core/index.js');

function startSim({ host = '127.0.0.1', tcpPort = 6801, udpPort = 6811 } = {}) {
  const sim = new F30.SimCar();
  const tcp = net.createServer((socket) => {
    socket.setNoDelay(true);
    const onData = sim.session((frame) => socket.write(frame));
    socket.on('data', (chunk) => {
      try { onData(chunk); } catch { socket.destroy(); }
    });
    socket.on('error', () => {});
  });
  const udp = dgram.createSocket('udp4');
  udp.on('message', (message, from) => {
    if (message.length === 6 && message[5] === F30.hsfz.CONTROL.IDENT) {
      const text = `DIAGADR10BMWMAC001A37000000BMWVIN${F30.SIM_VIN}`;
      udp.send(F30.hsfz.encode(F30.hsfz.CONTROL.IDENT, Buffer.from(text)), from.port, from.address);
    }
  });
  return new Promise((resolve, reject) => {
    tcp.once('error', reject);
    udp.once('error', reject);
    tcp.listen(tcpPort, host, () => udp.bind(udpPort, host, () => resolve({
      sim,
      tcpPort: tcp.address().port,
      udpPort: udp.address().port,
      close: () => { tcp.close(); udp.close(); },
    })));
  });
}

module.exports = { startSim };

// `node laptop/sim-server.js` opens it to the local network, to test the iPhone app over Wi-Fi.
if (require.main === module) {
  startSim({ host: '0.0.0.0' }).then(() => {
    const addresses = Object.values(require('node:os').networkInterfaces()).flat()
      .filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address);
    console.log(`Simulated car is running. In the iPhone app, enter one of: ${addresses.join(', ')}`);
  }, (error) => { console.error(error.message); process.exit(1); });
}
