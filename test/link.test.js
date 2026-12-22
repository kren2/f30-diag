// The page's side of the connection, as the iPhone runs it: a native bridge that only moves bytes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function page() {
  const calls = [];
  const F30 = { SimCar: class {} };
  const window = { F30, webkit: { messageHandlers: { enet: { postMessage: async (body) => { calls.push(body.action); return true; } } } } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/transport.js'), 'utf8'), { window, btoa, atob, Uint8Array, Error, Promise, String });
  return { link: F30.link, calls };
}

test('an old connection can neither write to nor close a newer one', async () => {
  const { link, calls } = page();
  const first = await link.connect('169.254.1.1');
  await first.send(Uint8Array.of(1));
  await first.close();
  const second = await link.connect('169.254.1.1');
  const before = calls.length;
  await assert.rejects(first.send(Uint8Array.of(2)), /Not connected/);
  await first.close();
  assert.equal(calls.length, before);
  await second.send(Uint8Array.of(3));
  assert.equal(calls.at(-1), 'send');
});
