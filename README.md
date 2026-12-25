# F30 Diagnostics

A free, personal diagnostic app for a BMW F30 with the B46/B48 engine. It talks to the
car over an ENET cable, from a laptop browser or from an iPhone. MIT licensed. Not
affiliated with BMW or BimmerLink.

**It has only been tested against a simulated car.** Do the laptop check below before
trusting any number.

## Status

- Tested with a simulated car, on Mac and in the iPhone simulator: protocol, decoding, screens,
  laptop mode, lost connections.
- The iPhone app builds with Xcode 27.3 and is signed with a personal team.
- Not done: any test on a real car, including battery registration.

Next step: the first connection to the car, below.

## What it does

| | |
|---|---|
| Battery | Voltage, charge, state of health, usable capacity, the car's own verdict, past registrations |
| Faults | Scans every module, reads its codes, clears them one module at a time after a confirmation |
| Live | Voltage, currents, engine speed, temperatures, boost |
| Log | Every message exchanged, with the VIN left out |
| New battery | Registers a new battery of the same size and type, once, after checks and a question, then checks the car's own record to see that it took. **Not tried on a car yet.** See "Battery registration" in `docs/PROTOCOL.md` |
| Coding | Not included. A battery of another size or type needs it |

**Ask Claude about this** appears next to errors, fault codes and battery readings. It prepares a
question with the details and the log, without the VIN, for you to send. The app sends nothing itself.

Reads, clearing fault codes and registering a battery are the only messages that can leave the app. Anything
else is refused by `policyCheck()` in `app/core/uds.js`, and again by the part that holds the
connection (`laptop/gate.js` on the laptop, `EnetBridge.swift` on the iPhone).

**Battery registration** requires a matching reply and history change to show success.
If the outcome is uncertain, do not repeat it on another device or app version. Each
installation saves its own record. See [the decision rules](docs/PROTOCOL.md#how-results-are-resolved).

## 1. Check it on the car with the laptop

You need a laptop (Mac or Windows) with [Node.js](https://nodejs.org) and the ENET cable. A MacBook also
needs a USB-C Ethernet adapter. The same adapter is used for the iPhone later.

1. In this folder, run `node laptop/server.js` and open http://localhost:8630.
   To see it without a car, add `--demo`.
2. Turn Wi-Fi off on the laptop. The page keeps working without it.
3. Plug the cable into the port under the dash and into the laptop's Ethernet port.
   Ignition on, engine off. Wait about a minute, so that both sides have an address.
4. Press **Find the car's address**, then the address that appears. Write it down.
5. On the Battery tab, check that:
   - the odometer matches the dashboard. Compare the two prior registration mileages independently as well.
   - the note under "Battery sensor" says the two readings match.
6. If something is missing or wrong, copy the log. It holds what is needed to fix it. After a
   failed or lost connection, the button is on the first screen.

If no car is found: the computer may have asked about the firewall or local network access,
so allow Node.js (on a Mac, allow Terminal).

Keep the ignition on only as long as you need. It drains the battery.

## 2. Put it on the iPhone

You need a Mac with Xcode 16 or newer and a free Apple account.

1. Clone this repository on the Mac, or copy the whole folder. The Xcode project uses the `app` folder next to `ios`.
2. Open `ios/F30Diag.xcodeproj`.
3. Under Signing & Capabilities, check that your team is selected. The bundle identifier is
   already set. With another Apple account, change that too.
4. On the iPhone, turn on **Settings > Privacy & Security > Developer Mode**.
5. Connect the iPhone, select it at the top of Xcode and press Run. The first time, iOS
   asks you to trust the developer under **Settings > General > VPN & Device Management**.
6. Tap **Try it with a simulated car** to check the app itself.

With a free account the app stops opening after 7 days. Press Run in Xcode again to renew it.

## 3. Use the iPhone in the car

1. Plug a USB-C Ethernet adapter into the iPhone and the ENET cable into the adapter.
2. Turn on Airplane Mode and turn Wi-Fi off. Ignition on, wait about a minute, until
   **Settings > Ethernet** on the iPhone shows an address starting with 169.254.
3. Enter the address from step 1 and tap Connect. Allow local network access when asked.

The app cannot search for the car on the iPhone. iOS only allows that kind of search with
a permission Apple grants on request, reportedly not to free accounts. If the address
changes, find it again with the laptop.

## Working on it

    node --test                  run all tests
    node laptop/server.js --demo app plus simulated car
    node laptop/sim-server.js    simulated car on the home network, to test the iPhone over Wi-Fi
                                 (stop it afterwards, anyone on the network can reach it)

    app/core     protocol, decoding, safety policy, simulated car (no browser code)
    app          screens, shared by laptop and iPhone
    laptop       local server that connects the browser to the car
    ios          thin iPhone shell: a web view and a TCP connection
    tools        read_prg.py: reads a job out of a BMW .prg file, to check a message against it
