(function () {
  const F30 = window.F30;
  const $ = (id) => document.getElementById(id);

  const state = { car: null, client: null, demo: false, tab: 'battery', vin: null, variant: null, log: [], live: false, scanning: false, modules: null };

  // ---- small helpers -------------------------------------------------------

  // Text always goes in as text, never as HTML: some of it comes from the car.
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (key === 'onclick') node.addEventListener('click', value);
      else if (key === 'class') node.className = value;
      else node[key] = value;
    }
    node.append(...children.filter((c) => c !== null && c !== undefined));
    return node;
  }

  const store = {
    get: (key) => { try { return localStorage.getItem(key); } catch { return null; } },
    set: (key, value) => { try { localStorage.setItem(key, value); } catch { /* private mode */ } },
  };

  const useMiles = () => (store.get('units') || (navigator.language === 'en-US' ? 'mi' : 'km')) === 'mi';
  const distance = (km) => (useMiles() ? `${Math.round(km * 0.621371).toLocaleString()} mi` : `${km.toLocaleString()} km`);

  const row = (label, value) =>
    el('div', {}, el('dt', { textContent: label }), value === null || value === undefined
      ? el('dd', { class: 'none', textContent: 'Not available' })
      : el('dd', {}, value));

  const card = (title, ...children) => el('div', { class: 'card' }, title ? el('h2', { textContent: title }) : null, ...children);

  function showError(message) {
    $('connect-error').textContent = message || '';
    $('connect-error').hidden = !message;
  }

  // ---- connection ----------------------------------------------------------

  function log(direction, address, bytes) {
    const time = new Date().toTimeString().slice(0, 8);
    const module = address.toString(16).padStart(2, '0').toUpperCase();
    let hex = F30.toHex(bytes);
    if (hex.startsWith('62 F1 90')) hex = '62 F1 90 (VIN hidden)';
    state.log.push(`${time} ${direction === 'tx' ? '>' : '<'} ${module}  ${hex}`);
    if (state.log.length > 2000) state.log.splice(0, 500);
  }

  function attach(transport, demo) {
    const client = new F30.uds.UdsClient(transport, { log });
    client.onClosed = (reason) => { if (state.client === client) leave(reason || 'The connection to the car was lost'); };
    Object.assign(state, { client, car: new F30.Car(client), demo, modules: null, scanning: false, live: false, log: [] });
  }

  async function enter() {
    const car = state.car;
    state.vin = await car.readVin();
    state.variant = await car.readDmeVariant();
    if (state.car !== car) return;
    if (!state.vin && !state.variant) {
      throw new Error('Connected, but no module answered. Is the ignition on?');
    }
    if (state.vin === F30.SIM_VIN) state.demo = true; // the simulator over a real socket
    $('status').textContent = state.demo ? 'Simulated car, invented values' : `Connected${state.vin ? `, VIN ${state.vin}` : ''}`;
    $('connect').hidden = true;
    $('tabs').hidden = false;
    $('disconnect').hidden = false;
    showTab('battery');
  }

  function leave(message) {
    Object.assign(state, { car: null, client: null, live: false, scanning: false });
    document.querySelectorAll('.view').forEach((view) => { view.hidden = true; view.replaceChildren(); });
    $('tabs').hidden = true;
    $('disconnect').hidden = true;
    $('connect').hidden = false;
    $('status').textContent = 'Not connected';
    showError(message);
  }

  async function open(makeTransport, demo) {
    showError('');
    const buttons = $('connect').querySelectorAll('button');
    buttons.forEach((b) => { b.disabled = true; });
    $('status').textContent = 'Connecting…';
    let transport = null;
    try {
      transport = await makeTransport();
      attach(transport, demo);
      await enter();
    } catch (error) {
      if (transport) transport.close();
      leave(error.message);
    } finally {
      buttons.forEach((b) => { b.disabled = false; });
    }
  }

  $('connect-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const host = $('host').value.trim();
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return showError('Enter an address like 169.254.10.20');
    store.set('host', host);
    return open(() => F30.link.connect(host), false);
  });

  $('demo').addEventListener('click', () => open(async () => F30.link.connectDemo(), true));

  $('disconnect').addEventListener('click', () => {
    const client = state.client;
    leave('');
    if (client) client.transport.close();
  });

  $('find').addEventListener('click', async () => {
    showError('');
    $('find').disabled = true;
    $('find').textContent = 'Searching…';
    try {
      const cars = await F30.link.find();
      $('found').replaceChildren(...cars.map((found) => el('li', {}, el('button', {
        textContent: `${found.address}${found.vin ? `  (VIN ${found.vin})` : ''}`,
        onclick: () => { $('host').value = found.address; $('connect-form').requestSubmit(); },
      }))));
      if (!cars.length) showError('No car answered. Check the cable and that the ignition is on, then wait 20 seconds and try again.');
    } catch (error) {
      showError(error.message);
    } finally {
      $('find').disabled = false;
      $('find').textContent = 'Find the car’s address';
    }
  });

  // ---- battery -------------------------------------------------------------

  const CONDITIONS = { ok: ['Good', 'good'], check: ['Needs checking', 'warn'], replace: ['Replace the battery', 'bad'] };

  async function showBattery() {
    const view = $('view-battery');
    const car = state.car;
    view.replaceChildren(el('p', { class: 'note', textContent: 'Reading the battery data…' }));
    const b = await car.readBattery();
    if (state.car !== car) return;
    const { voltage, ibs, ibsVerified, state: health, history, detection } = b;

    const condition = detection.ok && detection.active ? CONDITIONS[detection.condition] : null;
    const summary = card('Battery',
      el('div', { class: 'big' }, ...(voltage.ok
        ? [voltage.value.toFixed(1), el('small', { textContent: ' V' })]
        : [el('small', { textContent: 'Voltage not available' })])),
      el('dl', {},
        row('Car’s own verdict', condition ? el('span', { class: condition[1], textContent: condition[0] }) : null),
        row('Charge', health.ok ? `${health.charge} %` : null),
        row('State of health', health.ok && health.health !== null ? `${health.health} %` : null),
        row('Usable capacity', detection.ok && detection.active ? `${detection.usableAh} Ah` : null),
        row('Capacity the car expects', health.ok ? `${health.capacityAh} Ah` : null)));

    const sensor = card('Battery sensor',
      el('dl', {},
        row('Voltage', ibs.ok ? `${ibs.voltage.toFixed(2)} V` : null),
        row('Current', ibs.ok ? `${ibs.current.toFixed(1)} A` : null),
        row('Temperature', ibs.ok ? `${ibs.temperature.toFixed(0)} °C` : null)),
      ibs.ok ? el('p', { class: `note ${ibsVerified ? '' : 'warn'}`, textContent: ibsVerified
        ? 'Voltage and current match a second reading from the engine computer.'
        : 'These do not match a second reading from the engine computer, so do not rely on them.' }) : null);

    const charge = health.ok ? health.chargeHistory.map((v) => (v === null ? '?' : `${v}`)).join(', ') : null;
    const never = 'None recorded';
    const past = card('History',
      el('dl', {},
        row('Charge, last 5 days (%)', charge),
        row('Odometer', history.ok ? distance(history.odometer) : null),
        row('Last battery registered at', history.ok ? (history.lastRegistration === null ? never : distance(history.lastRegistration)) : null),
        row('One before that', history.ok ? (history.previousRegistration === null ? never : distance(history.previousRegistration)) : null),
        row('Batteries replaced', detection.ok ? `${detection.replacements}` : null),
        row('Deeply discharged', detection.ok && detection.active ? (detection.deepDischarged ? 'Yes' : 'No') : null)),
      history.ok ? el('p', { class: 'note', textContent: 'Check the odometer against your dashboard. If it matches, this data is being read correctly.' }) : null);

    const register = card('Register a new battery',
      el('p', { textContent: 'Not available yet. The same command can also erase engine adaptations, so it stays locked until the exact message is confirmed for this car.' }));

    const known = F30.dme.KNOWN_VARIANTS.includes(state.variant);
    view.replaceChildren(
      known ? '' : el('p', { class: 'warn', textContent: 'This engine computer is a variant the app has not been matched to. Treat the values below as unconfirmed, and check the Log tab for its number.' }),
      el('div', { class: 'toolbar' },
        el('button', { textContent: 'Refresh', onclick: () => run(showBattery) }),
        el('button', { class: 'quiet', textContent: useMiles() ? 'Show km' : 'Show miles', onclick: () => { store.set('units', useMiles() ? 'km' : 'mi'); run(showBattery); } })),
      summary, sensor, past, register);
  }

  // ---- faults --------------------------------------------------------------

  function confirmClear(module) {
    $('confirm-title').textContent = `Clear codes in ${module.name}?`;
    $('confirm-text').textContent = 'Save or screenshot the codes first, because clearing cannot be undone. Codes whose cause is still there will come back. Clearing the engine computer also resets emissions readiness.';
    const dialog = $('confirm');
    return new Promise((resolve) => {
      $('confirm-yes').onclick = () => dialog.close('yes');
      $('confirm-no').onclick = () => dialog.close('no');
      dialog.returnValue = 'no';
      dialog.onclose = () => resolve(dialog.returnValue === 'yes');
      dialog.showModal();
    });
  }

  async function clearModule(module) {
    if (!(await confirmClear(module))) return;
    const car = state.car;
    try {
      await car.clearFaults(module.address);
      module.faults = await car.readFaults(module.address);
      module.error = null;
    } catch (error) {
      if (error.kind === 'closed') throw error;
      module.error = `Clearing may not have worked: ${error.message}`;
    }
    if (state.car === car) drawFaults();
  }

  function faultCard(module) {
    const title = `${module.name}`;
    const items = (module.faults || []).map((fault) => el('li', {},
      el('div', {}, el('span', { class: 'code', textContent: fault.code }), fault.text ? `  ${fault.text}` : ''),
      el('div', { class: `fault-state ${fault.present ? 'bad' : 'note'}`, textContent:
        `${fault.present ? 'Present now' : fault.confirmed ? 'Stored, not present now' : 'Pending, not confirmed'}${fault.warningLight ? ', warning light on' : ''}` })));
    return card(title,
      module.error ? el('p', { class: 'error', textContent: module.error }) : null,
      items.length ? el('ul', { class: 'list' }, ...items) : null,
      items.length ? el('button', { class: 'danger', textContent: 'Clear codes', onclick: () => run(() => clearModule(module)) }) : null);
  }

  function drawFaults(progress) {
    const view = $('view-faults');
    const modules = state.modules || [];
    const withFaults = modules.filter((m) => m.error || (m.faults && m.faults.length));
    const clean = modules.filter((m) => !withFaults.includes(m));
    const count = modules.reduce((sum, m) => sum + (m.faults ? m.faults.length : 0), 0);
    view.replaceChildren(
      el('div', { class: 'toolbar' }, state.scanning
        ? el('button', { textContent: 'Stop', onclick: () => { state.scanning = false; } })
        : el('button', { class: 'primary', textContent: state.modules ? 'Scan again' : 'Scan all modules', onclick: () => run(scan) })),
      progress ? el('progress', { max: progress[1], value: progress[0], ariaLabel: 'Scan progress' }) : null || '',
      state.modules
        ? el('p', { textContent: `${count} ${count === 1 ? 'code' : 'codes'} in ${modules.length} modules${state.scanning ? ' so far' : ''}.` })
        : el('p', { class: 'note', textContent: 'Reads the fault memory of every module. This changes nothing in the car and takes about half a minute.' }),
      ...withFaults.map(faultCard),
      clean.length ? card('No codes', el('p', { class: 'note', textContent: clean.map((m) => m.name).join(', ') })) : '');
  }

  async function scan() {
    const car = state.car;
    state.modules = [];
    state.scanning = true;
    drawFaults([0, 1]);
    try {
      await car.scan((module, done, total) => {
        if (state.car !== car) return;
        if (module) state.modules.push(module);
        if (state.tab === 'faults') drawFaults([done, total]);
      }, () => !state.scanning || state.car !== car);
    } finally {
      if (state.car === car) { state.scanning = false; drawFaults(); }
    }
  }

  // ---- live ----------------------------------------------------------------

  async function showLive() {
    const view = $('view-live');
    const car = state.car;
    if (state.live) return;
    state.live = true;
    view.replaceChildren(el('p', { class: 'note', textContent: 'Reading…' }));
    try {
      while (state.car === car && state.tab === 'live' && !document.hidden) {
        const values = await car.readLive();
        if (state.car !== car || state.tab !== 'live') break;
        view.replaceChildren(card('Live values', el('dl', {}, ...values.map(({ item, ok, value }) =>
          row(item.label, ok ? `${value.toFixed(item.digits)} ${item.unit}` : null)))));
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    } finally {
      if (state.car === car) state.live = false;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.car && state.tab === 'live') run(showLive);
  });

  // ---- log -----------------------------------------------------------------

  function showLog() {
    const text = [`Engine computer variant: ${state.variant || 'not reported'}${F30.dme.KNOWN_VARIANTS.includes(state.variant) ? ' (matches dme_bx8)' : ''}`, ...state.log].join('\n');
    const copied = el('span', { class: 'note', role: 'status' });
    const copy = async () => {
      if (F30.link.share) return F30.link.share(text);
      await navigator.clipboard.writeText(text);
      copied.textContent = 'Copied';
      return undefined;
    };
    $('view-log').replaceChildren(
      el('p', { class: 'note', textContent: 'Every message exchanged with the car, with the VIN left out. Share this when a value looks wrong.' }),
      el('div', { class: 'toolbar' },
        el('button', { textContent: F30.link.share ? 'Share log' : 'Copy log', onclick: () => run(copy) }),
        el('button', { class: 'quiet', textContent: 'Refresh', onclick: showLog }), copied),
      card(null, el('pre', { textContent: text })));
  }

  // ---- tabs ----------------------------------------------------------------

  // Losing the connection already returns to the first screen with a message.
  async function run(task) {
    try {
      await task();
    } catch (error) {
      if (error.kind !== 'closed' && state.car) {
        $(`view-${state.tab}`).replaceChildren(el('p', { class: 'error', role: 'alert', textContent: error.message }));
      }
    }
  }

  function showTab(tab) {
    state.tab = tab;
    document.querySelectorAll('.view').forEach((view) => { view.hidden = view.id !== `view-${tab}`; });
    document.querySelectorAll('#tabs button').forEach((button) => {
      if (button.dataset.tab === tab) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
    window.scrollTo(0, 0);
    if (tab === 'battery') run(showBattery);
    if (tab === 'faults') drawFaults();
    if (tab === 'live') run(showLive);
    if (tab === 'log') showLog();
  }

  $('tabs').addEventListener('click', (event) => {
    const tab = event.target.dataset.tab;
    if (tab) showTab(tab);
  });

  // ---- start ---------------------------------------------------------------

  $('host').value = window.savedHost || store.get('host') || '';
  if (F30.link.isPhone) {
    $('step-adapter').textContent = 'Connect the other end to the USB-C Ethernet adapter in this iPhone.';
    $('find-area').hidden = true;
    $('phone-hint').hidden = false;
  }
})();
