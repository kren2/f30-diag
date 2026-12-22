# What the app sends, and how sure we are

Confidence levels:

- **Documented**: identifier, size and scaling are stated in a source.
- **Derived**: the source gives field order, size and range. Byte positions follow from that order.
- **Inferred**: pieced together from several entries. Not confirmed.

Nothing here has been confirmed on a real car yet.

## Transport (documented)

HSFZ over TCP port 6801. Header: 4-byte length, 2-byte control word. Diagnostic frames then
carry source, target and the UDS message. The tester is `F4`. The gateway acknowledges each
request with control word 2 and echoes it. It sends an alive check (`0x12`), which the tester
answers with `0x13`. Discovery is a UDP broadcast to port 6811, answered with MAC and VIN.

As in EdiabasLib, the acknowledgement may take 5 seconds, and a read that gets control word `FF`
(nack) is sent again. If a module was acknowledged before and no longer is, the app treats the
connection as lost.

Sources: [Scapy HSFZ layer](https://github.com/secdev/scapy/blob/master/scapy/contrib/automotive/bmw/hsfz.py),
[EdiabasLib ENET interface](https://github.com/uholeschak/ediabaslib/blob/master/EdiabasLib/EdiabasLib/EdInterfaceEnet.cs).
No code was copied from either.

## Engine computer, address `12`

Source: the [`dme_bx8` ECU file listing](https://github.com/emdzej/ediabasx-docs-sgbd/blob/HEAD/docs/sgbd/dme_bx8.md).
It covers MEVD17.2.3 and DME 8.x, the two families used on this engine. All values are big endian.

| Identifier | Content | Confidence |
|---|---|---|
| `460C` | System voltage, × 0.023481 V | Documented |
| `4606` | Battery current, × 0.08 − 200 A | Documented |
| `4604`, `4807`, `4300`, `4402`, `4205` | Alternator current, rpm, coolant, oil, boost | Documented |
| `402B` | Battery sensor: temperature, voltage, current | Voltage confirmed by a second project, the rest derived. Cross-checked with `460C` and `4606` |
| `4023` | Byte 0 capacity, 1 health (byte − 128), 11 start limit, 17–22 charge today and 5 days back | Health and today's charge confirmed by a second project, the rest derived |
| `4022` | Words 0–1 charge totals, 12 odometer, 18–19 last two registrations (× 10 km) | Derived, check the odometer |
| `403B` | Usable capacity by month, replacement count, condition flags | Derived. Flag bits documented in the `mevd1725` and `DME8FF_L` listings. More fields follow the 24 bytes used here, so longer replies are accepted |
| `F150` | Variant index of the module. `0F 1D 20`, `22`, `24` and `26` mean `dme_bx8` applies | From a second project. The app warns on any other value |

`4001` is described in the listing as battery charge, but its internal name is `dfmonitor`,
an alternator load signal. The app does not use it.

Replies with an unexpected size or an impossible value are shown as "Not available".

## Compared with other projects (2026-12-21)

- [bmw-self-service](https://github.com/lennoncarvalho/bmw-self-service) (Mac app, ENET) reads `402B` and `4023`
  for `dme_bx8`. Its reply lengths, voltage formula, charge position, coolant and engine speed
  agree with ours. It showed that health is stored as byte − 128, which we had wrong.
  It also reports that the registration job sends "a specific payload" under `F030`, without giving it.
- [klartext](https://github.com/HadiCherkaoui/klartext) lists the registration job, not its bytes.
- [beemuu](https://github.com/ohgeeceee/beemuu) has a battery registration button using routine `0F01`. Its own
  source says that number was invented as a placeholder. Do not copy it.
- [OpenBimmer](https://github.com/openbimmer/openbimmer) (iPhone, Bluetooth adapter) uses standard OBD-II only.

bmw-self-service works from the same BMW file (`dme_bx8`) as our listing, so agreement checks our reading
of that file, not the file itself or this car. It says it also checked the `4023` length and charge position
against a separate diagnostic app. None of this is a test on our car.

## Faults

- Read: `19 02 0C`, the same request the ECU file uses.
- Clear: `14 FF FF FF`, sent to one module at a time, never repeated automatically.

## Battery registration (inferred, locked)

The listing has two jobs on the same routine, `31 01 F030`:

- `STEUERN_BATTERIETAUSCH_REGISTRIEREN` registers a battery replacement. It takes no
  arguments, and the bytes it sends are not shown.
- `ADAP_SELEKTIV_LOESCHEN` clears selected adaptations using three selection bytes. Bit 4 of
  the second byte is marked "battery replacement, only through its own job". Its neighbours
  reset throttle, idle, knock control, valvetrain, VANOS and fuel pump adaptations.

Together they suggest `31 01 F0 30 00 10 00`. That is a deduction, not a confirmed message.
If the byte order were different, the same message could reset an engine adaptation instead.

`registerBattery()` exists and is tested on the simulator. No screen offers it, and the app
never sets the option that would allow it.

To unlock it, get one independent confirmation of the exact bytes for this engine computer:

1. An EDIABAS or EdiabasLib trace of the job, which prints the request (`_REQUEST`). This
   can be made against a simulated ECU, with no car.
2. Or a network capture while another tool registers a battery on a B46/B48 car.

If the bytes match, first check on the car that `4022` reads back correctly, because that is
how a registration is verified: the last registration must become the current odometer.

Registration tells the car the battery is new. It does not change the stored capacity or
type. A different size or a change between AGM and standard also needs coding, which this
app does not do.
