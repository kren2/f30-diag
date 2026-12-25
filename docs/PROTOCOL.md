# What the app sends, and how sure we are

Confidence levels:

- **Documented**: identifier, size and scaling are stated in a source.
- **Derived**: the source gives field order, size and range. Byte positions follow from that order.
- **Inferred**: pieced together from several entries. Not confirmed.
- **Read from BMW's file**: taken from the instructions inside `dme_bx8.prg` itself. See "Read from BMW's own file".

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
| `402B` | Battery sensor, 28 bytes: temperature, voltage, current | Voltage confirmed by a second project, the rest derived. Cross-checked with `460C` and `4606` |
| `4023` | 29 bytes. Byte 0 capacity, 1 health (byte − 128), 11 start limit, 17–22 charge today and 5 days back | Health and today's charge confirmed by a second project, the rest derived |
| `4022` | 70 bytes supported. Words 0–1 charge totals, 12 odometer, 13–17 odometer on the last five days, 18–19 last two registrations (× 10 km) | Words 0, 12, 13, 18 and 19 read from BMW's file. The rest derived |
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

## Battery registration (bytes read from BMW's file, not yet tried on a car)

Message: `31 01 F0 30 00 10 00`, to the engine computer only.

BMW's descriptions, from the [ECU file listings](https://github.com/emdzej/ediabasx-docs-sgbd):

- `31 01 F030`: `dme_bx8` names this routine for `STEUERN_BATTERIETAUSCH_REGISTRIEREN`, which
  takes no arguments.
- Three selection bytes follow. `dme_bx8` lists every bit of them. The battery is bit 4 of the second
  byte, mask `0x10` ("only through its own job"). Each engine adaptation has its own bit, and all of
  those are 0 here. `00 10 00` is also the same in either byte order.
- 84 older engine files print the whole message for the same job, `31 30 00 10 00`.
- Checked again on 2026-12-24 across 21 listings. The older-protocol files of the same Bosch family
  (`mevd174k`, `mevd176k`, `mevd17kw`) print "KWP 2000 $31 30 00 10 00 Bit setzen" for this job, and their
  selection job is the same one under `31 30`. The newer-protocol siblings (`mevd172`, `mevd1725`, `DME8FF_L`)
  name the same bit plainly: "Registrierung Batterietausch". `msd80` and `msd85` add the conditions:
  ignition on and engine speed 0. The app can measure the latter.
- No listing prints the three bytes for the newer protocol. BMW's file does: see below.

Checked against other work:

- [Fake Car](https://github.com/kdrcoding/fake-car) sends exactly `3101F030 001000` to address `12` in
  `ServiceTests.cs`. Its author also makes E-Sys MAX, which registers batteries on F and G series cars.
  The test does not say whether the bytes were recorded or written by hand, and Fake Car itself answers
  any routine start with status `00`, so it does not check them.
- [BimmerDis](https://github.com/radelbro/BimmerDis) includes the disassembled `mev9n46` file. The job sends
  exactly the bytes its description prints, so these descriptions can be trusted.
- [Klemme15](https://github.com/Expos-AI/Klemme15) registered a battery on a real E90 with the older form, and
  leaves out this same bit when it resets engine adaptations.

### Read from BMW's own file (2026-12-24)

The owner supplied a copy of `dme_bx8.prg` (revision 22.002, package 1.983, 4,141,953 bytes, SHA-256
`18ffb9da…0765a`, from an ISTA-D 4.12 archive). `tools/read_prg.py` reads the instructions of a job
without running anything: `python3 tools/read_prg.py dme_bx8.prg STEUERN_BATTERIETAUSCH_REGISTRIEREN`.
The file is not in this repository. Its 163 job names are the public listing's 165, in the same order,
less two OBD test jobs added in the later revision the listing was made from.

- The battery job loads the literal `31 01 F0 30 00 10 00`, addresses it to `12` and has a busy-response branch. The app sends it at most once per connection.
  These are the app's bytes exactly. No other message goes out before it: the start-up job only sets
  connection timing, so the default session is enough.
- The selective-clear job starts from `31 01 F0 30 00 00 00`, fills in the caller's three bytes, and
  masks the second one with `EF`. BMW's own code removes the battery bit there, and sets it here.
- The job reports `OKAY` for any positive reply (`71`) from `12`. It looks at nothing after that byte,
  while the app requires the matching `71 01 F0 30` echo. A positive reply alone means acceptance.
- The history job sends `22 40 22` and reads big-endian words times 10 km: the odometer from data bytes
  24–25, the last registration from 36–37, the one before from 38–39. This is how the app reads them.

The other tool used on this file, the EdiabasX parser, gave the same bytes and positions. Its copy of
BMW's assignment table lists variants `0F 1D 20`, `22` and `24` for this file, with `22` as the B48.
`26` comes from a second project only.

What is still missing: a run on a real B46/B48 car. The file shows what BMW's tool sends, not how this
car answers or when its history updates.

### What the app checks

The driver confirms a newly fitted battery of the same capacity and type. The app compares
the VIN, variant, capacity, odometer and two prior registration mileages before and after
confirmation. Engine speed must be zero. The driver checks ignition and battery chemistry.
Only variants `0F 1D 20`, `22` and `24` are eligible for registration. The history decoder
accepts the 70-byte layout because the inspected job reads through data index 69.
This is a supported layout, not a claim about every car's reply length.

Both voltage readings must be at least 12 V, an app threshold. Sensor readings can move
within the existing cross-check tolerances. The three-second deadline starts at the final
sensor checks. JavaScript and both socket bridges enforce it. Each bridge associates
requests with the connection that produced the readings. The deadline applies to socket
submission. Network delivery and ECU processing can take longer.

Before sending, the app saves a per-VIN record and reads it back. It checks the saved
reply and final result as well. If dispatch expires before the bridge submits the frame,
the previous record is restored. A lost connection alone cannot establish that nothing
was sent. Records are local to the installation or browser origin. Clearing storage or
switching devices loses this protection.

### How results are resolved

The immediate result, refresh and reconnect use the same rules in `app/core/car.js`.

| Evidence | Result |
|---|---|
| Positive reply, new entry within 20 km of the original mileage, prior entry moved down | Verified. The immediate odometer may advance up to 20 km. |
| Positive reply without a confirming record | Accepted. A subsequent matching history can verify it. |
| Explicit pre-start refusal with unchanged history throughout readback | Refused. Resolve the cause and reconnect before another confirmed attempt. |
| Conflicting history, incomplete attempt, ambiguous failure or lost reply | Unconfirmed. Do not repeat. Check the vehicle's replacement history independently. |

A contradictory reading is retained. Waiting and driving cannot unlock an unresolved
attempt. The existing 1,000 km guard for a later replacement only expires if a previously
verified record still matches. There is no automatic resend or manual override.

Complete any investigation of an unexplained discharge first. Registration erases stored
energy history. [BMW SI 61 13 05](https://static.nhtsa.gov/odi/tsbs/2024/MC-10249027-0001.pdf#page=2)

Registration does not change the stored capacity or type. A different size, or a change between
AGM and standard, also needs coding. This app does not code: that means rewriting the body
computer's configuration with data matched to its software version.
