# F30 Diagnostics

A free, personal diagnostic app for a BMW F30 with the B46/B48 engine. It talks to the
car over an ENET cable, from a laptop browser or from an iPhone. MIT licensed. Not
affiliated with BMW or BimmerLink.

**It has only been tested against a simulated car.** Do the laptop check below before
trusting any number.

## Status

- Done and tested on Windows with the simulated car: protocol, decoding, screens, laptop mode.
- Written but **never compiled**: everything in `ios`. It was made on a PC without Xcode, so
  the first build may need small fixes. If the project file does not open, create a new iOS
  App project named F30Diag, add the three Swift files, add the `app` folder as a folder
  reference (not a group), and set "Privacy - Local Network Usage Description" in Info.
- Not done: any test on a real car, and battery registration.

Next step on the Mac: build `ios/F30Diag.xcodeproj` and try the simulated car on the iPhone.

## What it does

| | |
|---|---|
| Battery | Voltage, charge, state of health, usable capacity, the car's own verdict, past registrations |
| Faults | Scans every module, reads its codes, clears them one module at a time after a confirmation |
| Live | Voltage, currents, engine speed, temperatures, boost |
| Log | Every message exchanged, with the VIN left out |
| Battery registration | **Locked.** See "Battery registration" in `docs/PROTOCOL.md` |

Reads and clearing fault codes are the only messages that can leave the app. Anything
else is refused in one place, `policyCheck()` in `app/core/uds.js`.

## 1. Check it on the car with the laptop

You need a laptop (Mac or Windows) with [Node.js](https://nodejs.org) and the ENET cable. A MacBook also
needs a USB-C Ethernet adapter. The same adapter is used for the iPhone later.

1. In this folder, run `node laptop/server.js` and open http://localhost:8630.
   To see it without a car, add `--demo`.
2. Plug the cable into the port under the dash and into the laptop's Ethernet port.
3. Ignition on, engine off. Wait about 20 seconds.
4. Press **Find the car's address**, then the address that appears. Write it down.
5. On the Battery tab, check that:
   - the odometer matches the dashboard. This confirms the history record is read correctly.
   - the note under "Battery sensor" says the two readings match.
6. If something is missing or wrong, copy the log. It holds what is needed to fix it.

If no car is found: the computer may have asked about the firewall or local network access,
so allow Node.js (on a Mac, allow Terminal). Turning Wi-Fi off also helps.

Keep the ignition on only as long as you need. It drains the battery.

## 2. Put it on the iPhone

You need a Mac with Xcode 16 or newer and a free Apple account.

1. Clone this repository on the Mac, or copy the whole folder. The Xcode project uses the `app` folder next to `ios`.
2. Open `ios/F30Diag.xcodeproj`.
3. Select the F30Diag target, then **Signing & Capabilities**. Choose your personal team
   and change the bundle identifier to something unique.
4. On the iPhone, turn on **Settings > Privacy & Security > Developer Mode**.
5. Connect the iPhone, select it at the top of Xcode and press Run. The first time, iOS
   asks you to trust the developer under **Settings > General > VPN & Device Management**.
6. Tap **Try it with a simulated car** to check the app itself.

With a free account the app stops opening after 7 days. Press Run in Xcode again to renew it.

## 3. Use the iPhone in the car

1. Plug a USB-C Ethernet adapter into the iPhone and the ENET cable into the adapter.
2. Ignition on, wait about 20 seconds.
3. Enter the address from step 1 and tap Connect. Allow local network access when asked.

The app cannot search for the car on the iPhone. iOS only allows that kind of search with
a permission Apple grants on request, reportedly not to free accounts. If the address
changes, find it again with the laptop.

## Working on it

    node --test                  run all tests
    node laptop/server.js --demo app plus simulated car
    node laptop/sim-server.js    simulated car on the home network, to test the iPhone over Wi-Fi

    app/core     protocol, decoding, safety policy, simulated car (no browser code)
    app          screens, shared by laptop and iPhone
    laptop       local server that connects the browser to the car
    ios          thin iPhone shell: a web view and a TCP connection
