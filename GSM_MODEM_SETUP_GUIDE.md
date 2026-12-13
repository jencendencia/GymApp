# SMS through a SIM card (SIMCom A7670E)

REPCHECK sends member text alerts through a GSM modem with a SIM card.
There is no cloud provider, no API key and no internet connection to set up.
The SIM's text load pays for each message.

Supported modem: **SIMCom A7670E** (A7670E / A7670E-LASE USB module).
Other SIMCom modems that accept the same AT commands also work.

## 1. Prepare the hardware

1. Put an active SIM card with text load into the modem.
2. Connect the antenna to the modem.
3. Plug the modem into a USB port of the kiosk PC.
4. Wait about 15 seconds for the modem to start.

## 2. Install the USB driver (first time only)

Windows 10/11 usually installs the USB serial driver by itself.
If the modem does not appear in Device Manager:

1. Open **Device Manager** → **Ports (COM & LPT)**.
2. If you see an unknown device, install the SIMCom USB driver for A7670E.
3. The modem shows several ports. Use the **AT port** (usually the first one,
   for example `COM3`). The others are for data and diagnostics.

Note the port name. Example: `COM3`.

## 3. Set it up in REPCHECK

1. Open **Settings → SMS (Text Alerts)**.
2. Set **Delivery Channel** to **GSM modem (SIM card)**.
3. Keep **Modem Port** on **Auto-detect (recommended)**.
   The app finds the modem by itself when you plug it in, even when Windows
   gives it a different COM port. Pick a port only when you want to force one.
4. Keep **Baud Rate** at **115200** (the A7670E default).
5. Press **Save**.

## 4. Check the modem

1. Press **Check Modem** (Modem Status row).
2. A good result looks like: `A7670E ready on COM3 — signal 70% (22/31)`.
3. Type your own mobile number in **Send Test SMS** and press **Send Test**.
   The test message arrives in a few seconds.

The app checks the modem on start and every 60 seconds. The kiosk header shows
the result.

## 5. What the status messages mean

| Message | What to do |
| --- | --- |
| `No SMS modem found` | Plug in the modem, wait 15 seconds, then press Check Modem. |
| `No native build was found` on startup, or `The modem driver is missing` | The install is incomplete or antivirus removed the serial driver. Uninstall REPCHECK, then install 1.5.19 or newer. If it comes back, add the REPCHECK install folder to the antivirus exceptions. |
| `COM port COM3 not found` | You picked a fixed port that is gone. Set Modem Port back to Auto-detect. |
| `COM port COM3 is busy` | Close the other program that uses the port (modem tools, terminal apps). |
| `The modem ... did not answer AT commands` | Wrong port or wrong baud rate. Try the other SIMCom port, or 9600/57600/38400. |
| `No SIM card detected` | Insert the SIM and power-cycle the modem. |
| `The SIM has a PIN lock` | Put the SIM in a phone, remove the PIN lock, then put it back. |
| `The SIM is not registered on the network` | Check the antenna, the SIM load and that the SIM is not expired. |
| `No cell signal` | Move the modem or the antenna to a place with signal (near a window). |

## 6. Notes

- Keep the modem plugged in. Auto-detect also works when Windows gives the
  modem a different COM port after you move it to another USB socket.
- One SMS is limited to 160 characters. Longer messages are split into parts by
  the modem.
- Characters outside the GSM alphabet (for example `ñ` or `₱`) are sent as UCS2.
  Those messages cost more text load.
- Messages that fail are kept in **Recent Messages** in Settings. Fix the modem,
  then press **Retry**.
- Sending rate: about one message every few seconds. The queue sends them in
  order.
