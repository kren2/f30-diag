(function () {
  const F30 = window.F30;
  const $ = (id) => document.getElementById(id);

  const state = { car: null, client: null, demo: false, tab: 'battery', vin: null, variant: null, log: [], registration: { busy: false, sent: false, nodes: [] }, live: false, liveLogged: false, scanning: false, modules: null };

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
    $('connect-ask').replaceChildren(message ? askClaude(() => askText(
      'Help me get the app connected. Tell me what to check first, one step at a time.',
      `The app says: ${message}`)) : '');
  }

  // ---- asking Claude -------------------------------------------------------

  // A ready-written question. The user sends it, the app never does.
  function askText(question, details) {
    return [
      'I am new to cars. I am using a diagnostic app on my BMW F30 with the B46/B48 engine, over an ENET cable.',
      question,
      ...(state.demo ? ['', 'Note: this came from the app\u2019s simulated car, so the values are invented.'] : []),
      '', details, '',
      variantLine(),
      'Latest messages between the app and the car (VIN left out):',
      ...state.log.slice(-300),
    ].join('\n');
  }

  function askClaude(text) {
    const status = el('span', { class: 'note', role: 'status' });
    return el('div', { class: 'ask' }, el('button', {
      textContent: 'Ask Claude about this',
      onclick: async () => {
        try {
          await sendText(text());
          status.textContent = F30.link.share
            ? 'Pick Claude, or Copy and paste it into a chat.'
            : 'Copied. Paste it into a chat with Claude.';
        } catch (error) {
          status.textContent = error.message;
        }
      },
    }), status);
  }

  async function sendText(text) {
    if (F30.link.share) return F30.link.share(text);
    return navigator.clipboard.writeText(text);
  }

  const EXPLAIN = 'Explain in plain language what this means, how urgent it is, whether it is safe to drive, and what to do first.';

  // ---- connection ----------------------------------------------------------

  function addToLog(line) {
    state.log.push(`${new Date().toTimeString().slice(0, 8)} ${line}`);
    if (state.log.length > 4000) state.log.splice(0, 1000);
  }
  const note = (text) => addToLog(`! ${text}`);

  const LIVE_DIDS = new Set(F30.dme.LIVE.map((item) => item.did));

  function log(direction, address, bytes) {
    // One round of live values is enough. The rest would push out everything else.
    if (state.liveLogged && LIVE_DIDS.has((bytes[1] << 8) | bytes[2])) return;
    const module = address.toString(16).padStart(2, '0').toUpperCase();
    let hex = F30.toHex(bytes);
    if (hex.startsWith('62 F1 90')) hex = '62 F1 90 (VIN hidden)';
    addToLog(`${direction === 'tx' ? '>' : '<'} ${module}  ${hex}`);
  }

  function attach(transport, demo) {
    const client = new F30.uds.UdsClient(transport, { log, note });
    client.onClosed = (reason) => { if (state.client === client) leave(reason || 'The connection to the car was lost'); };
    Object.assign(state, { client, car: new F30.Car(client), demo, modules: null, scanning: false, live: false, liveLogged: false });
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
    Object.assign(state, { car: null, client: null, live: false, liveLogged: false, scanning: false });
    if ($('confirm').open) $('confirm').close('no');
    if (message) note(message);
    $('last-log').hidden = !state.log.length;
    $('last-log-note').textContent = '';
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
    Object.assign(state, { demo, vin: null, variant: null, registration: newRegistration() }); // nothing carried over from the last car
    $('status').textContent = 'Connecting…';
    addToLog(`--- ${new Date().toDateString()}, ${demo ? 'simulated car' : `connecting to ${$('host').value.trim()}`}, ${F30.link.isPhone ? 'iPhone' : 'laptop'} ---`);
    let client = null;
    try {
      attach(await makeTransport(), demo);
      client = state.client;
      await enter();
    } catch (error) {
      leave(error.message);
      if (client) client.close();
    } finally {
      buttons.forEach((b) => { b.disabled = false; });
    }
  }

  $('connect-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const host = $('host').value.trim().replaceAll(',', '.'); // some number pads only have a comma
    $('host').value = host;
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return showError('Enter an address like 169.254.10.20');
    store.set('host', host);
    return open(() => F30.link.connect(host), false);
  });

  $('demo').addEventListener('click', () => open(async () => F30.link.connectDemo(), true));

  $('disconnect').addEventListener('click', () => {
    const client = state.client;
    leave('');
    if (client) client.close();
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
        ? 'Voltage and current are close to a second reading from the engine computer.'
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

    const register = newBatteryCard(health, state.demo ? null : F30.attemptStatus(journal, state.vin, history).earlier);

    const known = F30.dme.KNOWN_VARIANTS.includes(state.variant);
    view.replaceChildren(
      known ? '' : el('p', { class: 'warn', textContent: 'This engine computer is a variant the app has not been matched to. Treat the values below as unconfirmed, and check the Log tab for its number.' }),
      el('div', { class: 'toolbar' },
        el('button', { textContent: 'Refresh', onclick: () => run(showBattery) }),
        el('button', { class: 'quiet', textContent: useMiles() ? 'Show km' : 'Show miles', onclick: () => { store.set('units', useMiles() ? 'km' : 'mi'); run(showBattery); } })),
      summary, sensor, past,
      askClaude(() => askText(`These are my battery readings. ${EXPLAIN} Say so if a reading looks wrong or is missing.`,
        [summary, sensor, past].flatMap((c) => Array.from(c.querySelectorAll('dl > div'), (r) => `${r.children[0].textContent}: ${r.children[1].textContent}`))
          .concat(voltage.ok ? `System voltage: ${voltage.value.toFixed(2)} V` : 'System voltage: Not available').join('\n'))),
      register);
  }

  // ---- new battery ---------------------------------------------------------

  const LATER = 'Switch the ignition off, wait ten minutes, switch it on and connect again.';
  const OUTCOMES = {
    verified: ['Done. The car now lists a new battery at the current mileage.', 'good'],
    accepted: [`The car accepted the registration. Its history does not show it yet, which can take until the engine computer has been off. ${LATER} The New battery card then says whether the car lists it. It is not sent again.`, 'warn'],
    unknown: [`No clear answer came back, so it is not known yet whether the battery was registered. ${LATER} The New battery card then says whether the car lists it, and offers one more try if it does not.`, 'warn'],
  };

  // A refusal changes nothing in the car. What to do next depends on the reason it gave.
  const AGAIN = [0x21, 0x22, 0x24, 0x83]; // busy, conditions, sequence, engine running
  const refusedText = (nrc) => `The car refused, and nothing was changed. ${AGAIN.includes(nrc)
    ? 'This reason can pass: check that the ignition is fully on and the engine is off, then disconnect, connect again and retry.'
    : 'With this reason, trying again gives the same answer: this engine computer does not take the command in the form this app sends. Use Ask Claude below. The log shows exactly what the car said, and the app can be changed to match.'}`;

  // Survives a reconnect and an app restart. The simulated car has none.
  // It throws when the note cannot be read or written: "no note" must mean that none was ever saved.
  const journal = {
    all: () => {
      const raw = localStorage.getItem('battery-registration');
      if (raw === null) return {};
      const notes = JSON.parse(raw);
      if (!notes || typeof notes !== 'object' || Array.isArray(notes)) throw new Error('The saved note is damaged');
      return notes;
    },
    // An entry from before notes were kept per car counts for any car.
    get: (vin) => (journal.all().odometer ? journal.all() : journal.all()[vin] || null),
    set: (entry, vin) => localStorage.setItem('battery-registration', JSON.stringify({ ...journal.all(), [vin]: entry })),
  };

  // The card is redrawn on Refresh and on a tab change, so its state lives outside it.
  const newRegistration = () => ({ busy: false, sent: false, nodes: [] });
  let batteryCard = null;

  function paintRegistration() {
    if (!batteryCard) return;
    const { busy, sent, nodes } = state.registration;
    batteryCard.button.disabled = busy || sent;
    batteryCard.status.replaceChildren(...nodes);
  }

  async function registerBattery() {
    const car = state.car;
    const mine = state.registration;
    if (!car || mine.busy || mine.sent) return;
    const show = (...nodes) => {
      mine.nodes = nodes;
      paintRegistration();
      // Below the tab bar on a phone, and it may say not to try again.
      if (nodes.length && mine === state.registration) batteryCard.status.scrollIntoView({ block: 'center' });
    };
    const blocked = (start, problems) => show(el('p', { class: 'warn', textContent: `${start} ${problems.join(' ')}` }),
      askClaude(() => askText('Explain what this means and what to do first.', `Battery registration is blocked: ${problems.join(' ')}`)));
    const scan = ['A fault scan is running. Stop it on the Faults page first.'];
    const options = { journal: state.demo ? undefined : journal };
    mine.busy = true;
    try {
      if (state.scanning) return blocked('Not possible now.', scan);
      show(el('p', { class: 'note', textContent: 'Checking the car. Nothing is sent yet\u2026' }));
      const { problems, record, capacityAh, notice } = await car.checkRegistration(options);
      if (state.car !== car) return;
      if (problems.length) return blocked('Not possible now.', problems);
      const yes = await confirmAction('Did you fit a new battery?',
        `${notice ? `${notice} ` : ''}Continue only if a new battery is in the car, its label says ${capacityAh} Ah and the same type as the old one, and your dashboard shows about ${distance(record.odometer)}. If any of these is different, cancel. Use only this device, and do not repeat it if another tool already registered this battery. This cannot be undone. This app has not registered a battery on a real car yet.`,
        'Yes, register it');
      if (!yes || state.car !== car) return show();
      if (state.scanning) return blocked('Not sent.', scan);
      show(el('p', { class: 'note', textContent: 'Registering. Leave the ignition on and the engine off\u2026' }));
      mine.sent = true; // until it is certain that nothing went out
      const result = await car.registerBattery(options);
      mine.sent = result.outcome !== 'blocked';
      note(`Battery registration: ${result.outcome}`);
      if (result.outcome === 'blocked') return blocked('Not sent.', result.problems);
      const [text, tone] = result.outcome === 'refused' ? [refusedText(result.nrc), 'bad'] : OUTCOMES[result.outcome];
      const message = `${text}${result.why ? ` (${result.why})` : ''}`;
      if (state.car !== car) return showError(message);
      show(el('p', { class: tone, textContent: message }),
        askClaude(() => askText('I just registered a new battery. Tell me if it worked and what to do next.', `The app says: ${message}`)));
      // The cards above now show what the car lists, next to what the app just said.
      await showBattery();
      if (state.car === car) batteryCard.status.scrollIntoView({ block: 'center' });
    } finally {
      mine.busy = false;
      paintRegistration();
    }
  }

  // earlier: what a registration this device sent before means now, from F30.earlierAttempt().
  function newBatteryCard(health, earlier) {
    batteryCard = {
      status: el('div', { role: 'status' }),
      button: el('button', { textContent: 'Register a new battery', onclick: () => run(registerBattery) }),
    };
    paintRegistration();
    return card('New battery',
      el('p', { textContent: `Only after a new battery has been fitted. This tells the car, so that it charges the new one correctly. Buy the size and type printed on the old one (AGM or not).${health.ok ? ` The car is set up for ${health.capacityAh} Ah, so a battery of that size and the same type needs nothing else.` : ''}` }),
      el('p', { class: 'note', textContent: 'A different size or type also needs coding, which this app cannot do.' }),
      earlier ? el('p', { class: earlier.state === 'done' ? 'good' : 'warn', textContent: earlier.text }) : null,
      batteryCard.button, batteryCard.status);
  }

  // ---- faults --------------------------------------------------------------

  function confirmAction(title, text, yes) {
    $('confirm-title').textContent = title;
    $('confirm-text').textContent = text;
    $('confirm-yes').textContent = yes;
    const dialog = $('confirm');
    return new Promise((resolve) => {
      $('confirm-yes').onclick = () => dialog.close('yes');
      $('confirm-no').onclick = () => dialog.close('no');
      dialog.returnValue = 'no';
      dialog.onclose = () => resolve(dialog.returnValue === 'yes');
      dialog.showModal();
    });
  }

  const confirmClear = (module) => confirmAction(`Clear codes in ${module.name}?`,
    'Save or screenshot the codes first, because clearing cannot be undone. Codes whose cause is still there will come back. Clearing the engine computer also resets emissions readiness.',
    'Clear codes');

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

  const faultState = (fault) =>
    `${fault.present ? 'Present now' : fault.confirmed ? 'Stored, not present now' : 'Pending, not confirmed'}${fault.warningLight ? ', warning light on' : ''}`;

  function faultCard(module) {
    const title = `${module.name}`;
    const details = () => [`Module: ${module.name}`, ...(module.error ? [`The app says: ${module.error}`] : []),
      ...(module.faults || []).map((fault) => `Fault code ${fault.code}: ${faultState(fault)}${fault.text ? ` (${fault.text})` : ''}`)].join('\n');
    const items = (module.faults || []).map((fault) => el('li', {},
      el('div', {}, el('span', { class: 'code', textContent: fault.code }), fault.text ? `  ${fault.text}` : ''),
      el('div', { class: `fault-state ${fault.present ? 'bad' : 'note'}`, textContent: faultState(fault) })));
    return card(title,
      module.error ? el('p', { class: 'error', textContent: module.error }) : null,
      items.length ? el('ul', { class: 'list' }, ...items) : null,
      askClaude(() => askText(EXPLAIN, details())),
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
        state.liveLogged = true;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    } finally {
      if (state.car === car) Object.assign(state, { live: false, liveLogged: false });
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.car && state.tab === 'live') run(showLive);
  });

  // ---- log -----------------------------------------------------------------

  const variantLine = () => 'Engine computer variant: ' + (!state.variant ? 'not reported'
    : `${state.variant} (${F30.dme.KNOWN_VARIANTS.includes(state.variant) ? 'matches' : 'not matched to'} dme_bx8)`);
  const logText = () => [variantLine(), ...state.log].join('\n');
  const logButton = F30.link.share ? 'Share log' : 'Copy log';

  async function sendLog(status) {
    await sendText(logText());
    if (!F30.link.share) status.textContent = 'Copied';
  }

  // A failed connection is when the log matters most, so offer it there too.
  $('last-log').textContent = logButton;
  $('last-log').addEventListener('click', () => sendLog($('last-log-note')).catch((error) => showError(error.message)));

  function showLog() {
    const copied = el('span', { class: 'note', role: 'status' });
    $('view-log').replaceChildren(
      el('p', { class: 'note', textContent: 'Every message exchanged with the car, with the VIN left out. Share this when a value looks wrong.' }),
      el('div', { class: 'toolbar' },
        el('button', { textContent: logButton, onclick: () => run(() => sendLog(copied)) }),
        el('button', { class: 'quiet', textContent: 'Refresh', onclick: showLog }), copied),
      card(null, el('pre', { textContent: logText() })));
  }

  // ---- tabs ----------------------------------------------------------------

  // Losing the connection already returns to the first screen with a message.
  async function run(task) {
    try {
      await task();
    } catch (error) {
      if (error.kind !== 'closed' && state.car) {
        $(`view-${state.tab}`).replaceChildren(
          el('p', { class: 'error', role: 'alert', textContent: error.message }),
          askClaude(() => askText(EXPLAIN, `The app says: ${error.message}`)));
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
