// Three ways to reach a car, one shape: { send, close, onData, onClose }.
(function () {
  const F30 = window.F30;
  const toBase64 = (bytes) => btoa(String.fromCharCode(...bytes));
  const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

  let active = null;
  const deliver = (event) => {
    if (!active || (event.session && event.session !== active.session)) return;
    if (event.type === 'data') active.onData(fromBase64(event.data));
    if (event.type === 'close') { const old = active; active = null; old.onClose(event.reason); }
  };

  const nativeHandler = window.webkit?.messageHandlers?.enet;

  // iPhone: Swift owns the socket and calls window.enetEvent().
  const native = nativeHandler && {
    call: (action, body) => nativeHandler.postMessage({ action, ...body }).catch((error) => {
      throw new Error(typeof error === 'string' ? error : error.message);
    }),
    ready: async () => {},
  };
  window.enetEvent = deliver;

  // Laptop: the local Node server owns the socket.
  const laptop = {
    call: async (action, body = {}) => {
      const response = await fetch(`/api/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }).catch(() => { throw new Error('The laptop server is not running'); });
      const reply = await response.json();
      if (!response.ok) throw new Error(reply.error);
      return reply.result;
    },
    ready: () => {
      laptop.listening ??= new Promise((resolve, reject) => {
        const source = new EventSource('/api/events');
        source.onmessage = (message) => {
          const event = JSON.parse(message.data);
          if (event.type === 'ready') resolve();
          else deliver(event);
        };
        source.onerror = () => {
          source.close();
          laptop.listening = null;
          deliver({ type: 'close', reason: 'The laptop server stopped' });
          reject(new Error('The laptop server is not running'));
        };
      });
      return laptop.listening;
    },
  };

  const bridge = native || laptop;

  async function connect(host) {
    await bridge.ready();
    if (active) await disconnect();
    const transport = {
      // An old transport must never write to, or close, a newer connection.
      send: async (bytes, notAfter) => {
        if (active !== transport) throw new Error('Not connected');
        return bridge.call('send', { data: toBase64(bytes), session: transport.session, ...(notAfter === undefined ? {} : { notAfter }) });
      },
      close: async () => {
        if (active !== transport) return;
        active = null;
        await bridge.call('close').catch(() => {});
      },
      onData() {},
      onClose() {},
    };
    active = transport; // the car may speak as soon as the socket opens
    try {
      transport.session = await bridge.call('connect', { host });
    } catch (error) {
      if (active === transport) active = null;
      throw error;
    }
    return transport;
  }

  async function disconnect() {
    if (active) await active.close();
  }

  function connectDemo() {
    const transport = { onData() {}, onClose() {}, close: async () => {} };
    const toCar = new F30.SimCar().session((frame) => setTimeout(() => transport.onData(frame), 15));
    transport.send = async (bytes) => toCar(bytes);
    return transport;
  }

  F30.link = {
    isPhone: Boolean(native),
    connect,
    connectDemo,
    find: async () => { await bridge.ready(); return bridge.call('discover'); },
    share: native ? (text) => native.call('share', { text }) : null,
  };
})();
