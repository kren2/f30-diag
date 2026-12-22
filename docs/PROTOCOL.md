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
connection as lost. An acknowledgement without addresses is accepted, also as in EdiabasLib.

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

## Battery registration (not yet tried on a car with this app)

Message: `31 01 F0 30 00 10 00`, to the engine computer only.

BMW's descriptions, from the [ECU file listings](https://github.com/emdzej/ediabasx-docs-sgbd):

- `31 01 F030`: `dme_bx8` names this routine for `STEUERN_BATTERIETAUSCH_REGISTRIEREN`, which
  takes no arguments.
- Three selection bytes follow. `dme_bx8` lists every bit of them. The battery is bit 4 of the second
  byte, mask `0x10` ("only through its own job"). Each engine adaptation has its own bit, and all of
  those are 0 here. `00 10 00` is also the same in either byte order.
- 84 older engine files print the whole message for the same job, `31 30 00 10 00`.

Checked against other work:

- [Fake Car](https://github.com/kdrcoding/fake-car) expects exactly `3101F030 001000` at address `12` in
  `ServiceTests.cs`. Its author also makes E-Sys MAX, which registers batteries on F and G series cars.
  The test does not say whether the bytes were recorded or written by hand.
- [BimmerDis](https://github.com/radelbro/BimmerDis) includes the disassembled `mev9n46` file. The job sends
  exactly the bytes its description prints, so these descriptions can be trusted.
- [Klemme15](https://github.com/Expos-AI/Klemme15) registered a battery on a real E90 with the older form, and
  leaves out this same bit when it resets engine adaptations.

What is missing: a recording from a real B46/B48 car. The most likely surprise is a refusal.

Before sending, `registerBattery()` requires a known engine computer variant, at least 12 V, a readable
`4022` record, no registration at the current mileage, and engine speed 0. Engine speed is read last,
and the message is dropped if it cannot leave within 3 seconds of that. The screen also asks whether a
new battery was fitted, and does not start during a fault scan.

The message is sent once:

- `UdsClient` allows one registration per connection, whatever came back.
- The page saves the mileage before sending, and blocks another registration for 1,000 km. Only a plain
  refusal, or proof that nothing was sent, removes that note. Each device keeps its own note.
- A disconnect drops everything still queued, and an old connection cannot write to a newer one.

Then the record is read back. Only a changed record counts as done. Only a plain refusal counts as
refused: after "still working" (`78`), a gateway error or a lost connection, the result is unknown.

Registration does not change the stored capacity or type. A different size, or a change between
AGM and standard, also needs coding. This app does not code: that means rewriting the body
computer's configuration with data matched to its software version.
