# Reads an EDIABAS job file (.prg) as data. Nothing in it is run.
# Usage: read_prg.py FILE [JOBNAME ...]
import struct, sys

path = sys.argv[1]
raw = open(path, 'rb').read()
X = 0xF7
u32 = lambda b, o: struct.unpack_from('<I', b, o)[0]
dec = lambda o, n: bytes(c ^ X for c in raw[o:o + n])

assert raw[:15] == b'@EDIABAS OBJECT', 'not an EDIABAS object file'
job_list = u32(raw, 0x88)
count = u32(raw, job_list)
jobs = []
for i in range(count):
    e = dec(job_list + 4 + i * 0x44, 0x44)
    jobs.append((e[:0x40].split(b'\0')[0].decode('latin1'), u32(e, 0x40)))
order = sorted(o for _, o in jobs)

MODES = ['none', 'S', 'AB', 'I', 'L', 'imm8', 'imm16', 'imm32', 'str', 'idxImm', 'idxReg', 'idxRegImm',
         'idxImmLenImm', 'idxImmLenReg', 'idxRegLenImm', 'idxRegLenReg']
OPS = {0x00: 'move', 0x01: 'clear', 0x02: 'comp', 0x03: 'subb', 0x04: 'adds', 0x0B: 'jump', 0x0C: 'jtsr', 0x0D: 'ret',
       0x0E: 'jc', 0x0F: 'jae', 0x10: 'jz', 0x11: 'jnz', 0x1D: 'eoj', 0x1E: 'push', 0x1F: 'pop', 0x20: 'scmp',
       0x21: 'scat', 0x22: 'scut', 0x23: 'slen', 0x24: 'spaste', 0x25: 'serase', 0x26: 'xconnect', 0x27: 'xhangup',
       0x28: 'xsetpar', 0x29: 'xawlen', 0x2A: 'xsend', 0x34: 'ergb', 0x35: 'ergw', 0x36: 'ergd', 0x37: 'ergi',
       0x38: 'ergr', 0x39: 'ergs', 0x3F: 'ergy', 0x40: 'enewset', 0x41: 'etag'}

def operand(code, at, mode):
    m = MODES[mode]
    if m == 'none': return at, ''
    if m in ('S', 'AB', 'I', 'L'): return at + 1, f'{m}#{code[at]:02X}'
    if m == 'imm8': return at + 1, f'#${code[at]:02X}'
    if m == 'imm16': return at + 2, f'#${struct.unpack_from("<H", code, at)[0]:04X}'
    if m == 'imm32': return at + 4, f'#${u32(code, at):08X}'
    if m == 'str':
        n = struct.unpack_from('<H', code, at)[0]
        data = code[at + 2:at + 2 + n]
        text = data[:-1].decode('latin1') if n > 1 and data[-1] == 0 and all(32 <= c < 127 for c in data[:-1]) else None
        return at + 2 + n, (f'"{text}"' if text is not None else '{' + ' '.join(f'{c:02X}' for c in data) + '}')
    sizes = {'idxImm': 3, 'idxReg': 2, 'idxRegImm': 4, 'idxImmLenImm': 5, 'idxImmLenReg': 4, 'idxRegLenImm': 4, 'idxRegLenReg': 3}
    n = sizes[m]
    return at + n, f'{m}[' + ' '.join(f'{c:02X}' for c in code[at:at + n]) + ']'

def disassemble(start, end, stop_at_end=False):
    code = dec(start, end - start)
    at, out = 0, []
    while at < len(code):
        op, mode = code[at], code[at + 1]
        here = at
        at += 2
        at, a = operand(code, at, mode >> 4)     # first operand: high nibble
        at, b = operand(code, at, mode & 0x0F)
        out.append((start + here, OPS.get(op, f'op{op:02X}'), a, b))
        if op == 0x1D and stop_at_end: break
    return out

if len(sys.argv) == 2:
    print(len(jobs), 'jobs')
    for name, off in jobs: print(name)
else:
    for want in sys.argv[2:]:
        off = dict(jobs)[want]
        nxt = min([o for o in order if o > off] + [u32(raw, 0x84)])
        print(f'== {want} at 0x{off:X}, {nxt - off} bytes')
        for addr, op, a, b in disassemble(off, nxt):
            print(f'  {addr:07X}  {op:9s} {", ".join(x for x in (a, b) if x)}')
