// Exercise the actual screen callbacks and persistence with a tiny DOM and a synthetic ECU.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const F30 = require('../app/core/index.js');

async function screen(sim, saved, confirm) {
  const ids = new Map();
  function element(tag) {
    return {
      tag, children: [], value: '', textContent: '', events: {},
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = nodes; },
      querySelectorAll() { return []; }, scrollIntoView() {},
      addEventListener(name, fn) { this.events[name] = fn; },
      showModal() { this.returnValue = 'yes'; this.onclose(); },
    };
  }
  const get = id => {
    if (!ids.has(id)) ids.set(id, element(id));
    return ids.get(id);
  };
  const flatten = el => typeof el === 'object' ? [el, ...el.children.flatMap(flatten)] : [];
  const view = () => flatten(get('view-battery'));
  const button = () => view().find(el => el.textContent === 'Register a new battery');
  const transport = {};
  const send = sim.session(frame => setImmediate(() => transport.onData(frame)));
  transport.send = async bytes => send(bytes);
  const link = { connect: async () => transport };
  const window = { F30: { ...F30, link }, scrollTo() {} };
  const document = { getElementById: get, createElement: element, addEventListener() {}, querySelectorAll: () => [] };
  const localStorage = { getItem: k => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, v) };
  vm.runInNewContext(fs.readFileSync(require.resolve('../app/ui.js'), 'utf8'),
    { window, document, localStorage, navigator: { language: 'en-CA' }, setTimeout });
  get('host').value = '192.0.2.1';
  await get('connect-form').events.submit({ preventDefault() {} });
  for (let i = 0; !button() && i < 100; i++) await new Promise(setImmediate);
  if (confirm) {
    assert.equal(button().disabled, false);
    await button().events.click();
  }
  assert.equal(button().disabled, true);
  return view().filter(el => el.textContent).map(el => el.textContent).join('\n');
}

test('a refusal and a wrong history shift never show success, even after reload', async () => {
  const sim = new F30.SimCar();
  sim.lastRegistration = 5000;
  sim.previousRegistration = 2800;
  const normal = sim.answer.bind(sim);
  let writes = 0;
  sim.answer = (target, uds) => {
    if (uds[1] === 0xf1 && uds[2] === 0x90) return [[0x62, 0xf1, 0x90, ...Buffer.from('WBA12345678901234')]];
    if (uds[0] !== 0x31) return normal(target, uds);
    writes++;
    sim.lastRegistration = 8421; // previous slot incorrectly stayed at 28,000 km
    return [[0x7f, 0x31, 0x22]];
  };
  const saved = new Map();
  for (const confirm of [true, false]) {
    const message = await screen(sim, saved, confirm);
    assert.match(message, /refused registration.*Do not repeat/);
    assert.doesNotMatch(message, /Done\.|This app registered a battery/);
    assert.equal(writes, 1);
  }
});
