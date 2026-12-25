// The last lock before the car. It does not trust the page: whatever the page asks for,
// only these frames pass. EnetBridge.swift has the same list.
const REGISTER_BATTERY = '3101f030001000';

// Returns 'read', 'clear' or 'register', or null for anything that must not be sent.
function frameKind(data) {
  if (data.length < 8 || data.readUInt32BE(0) !== data.length - 6) return null;
  const control = data.readUInt16BE(4);
  if (control === 0x13 && data.length === 8) return 'read'; // keep-alive answer
  if (control !== 1) return null;
  const uds = data.subarray(8).toString('hex');
  if (/^22.{4}$/.test(uds) || /^1902..$/.test(uds)) return 'read';
  if (uds === '14ffffff') return 'clear';
  if (uds === REGISTER_BATTERY && data[7] === 0x12) return 'register';
  return null;
}

module.exports = { frameKind };
