# Printer Setup

The client prints by sending ESC/POS commands straight to the printer
(`PRINT_MODE=escpos`, the default), so a message looks the same on every
printer and every OS. Most receipt printers accept ESC/POS as they come. Some
need a setting changed first: this page collects what that took for the
printers we've set up, and the Windows settings that can get in the way.

`PRINT_MODE=driver` prints through the operating system's printer driver
instead. It works with any printer that has a driver, but the output depends on
that driver, so keep it as a last resort for printers that can't do ESC/POS.

## Every printer

1. **Connect it and point the client at it.** On Windows, follow the
   [Quick Start](../README.md#4-set-up-the-print-client). For Linux, macOS or a
   Raspberry Pi, see [linux-setup.md](linux-setup.md).
2. **Print a test page** from the **My Printer** page. The last number on the
   first ruler line is how many characters fit (40 means 42, 45 means 48). Set
   **Characters per line** to match, then check that both thick edge bars print.
3. **Give a network printer a fixed address.** `PRINTER_HOST` and Windows
   printer ports point at an IP address, so set a DHCP reservation for the
   printer in your router. Otherwise it stops printing when its address changes.

## Windows: network printers

Simplest: skip the Windows print queue. Set `PRINTER_HOST` to the printer's IP
address in the client's `.env` and the client sends each receipt straight to
it (raw TCP port 9100), natively or in Docker Desktop. The rest of this
section is only for printing through a Windows queue (`PRINTER_NAME`).

Through a queue, the client sends each receipt to it as a raw job. Two queue
settings that only report the printer's status can stop raw jobs from printing.
Turning them off doesn't affect printing.

| What you see | Turn off |
|--------------|----------|
| The queue says **Offline** and jobs wait, but the printer is fine | SNMP status on the printer's port |
| Jobs stay in the queue as **Printing** or **Deleting** and never finish (common with Star drivers) | Bidirectional support on the queue |

**SNMP status:** open the printer's **Printer properties → Ports**, select the
printer's port, click **Configure Port…** and untick **SNMP Status Enabled**.
Or, in an administrator PowerShell (the port name is the one ticked on the
Ports tab):

```powershell
cscript C:\Windows\System32\Printing_Admin_Scripts\en-US\prnport.vbs -t -r "PORT NAME" -md
```

**Bidirectional support:** on the same **Ports** tab, untick **Enable
bidirectional support**. Or, in PowerShell (run it as administrator if it's
refused):

```powershell
Get-CimInstance Win32_Printer -Filter "Name='QUEUE NAME'" | Set-CimInstance -Property @{ EnableBIDI = $false }
```

If a job is already stuck, cancel it, then restart the print spooler from an
administrator PowerShell: `Restart-Service Spooler -Force`.

## Star TSP650II (TSP654II)

Set up in December 2026: a TSP654II with firmware 7.0 on Ethernet, printing
from Windows. Out of the box it's in **Star Line mode**, Star's own command
set, and ESC/POS receipts print as random symbols with no cut. To print
ESC/POS at the full paper width:

### 1. Switch it to ESC/POS mode

Switch the printer off, set **DIP switch 1-1 to OFF** (ON is Star Line mode,
the factory setting) and switch it back on. The
[hardware manual](https://www.starmicronics.com/support/Mannualfolder/tsp650ii_hm_en.pdf)
shows where the DIP switches are.

To check, print a self-test: hold **FEED** while switching the printer on.
Under **Dip Switch 1 Detail** it should say `1 = Emulation : ESC/POS`.

### 2. Use the full 72 mm: 48 characters (optional)

In ESC/POS mode the printer copies an Epson printer's 42-character line by
default: 512 dots, about 64 mm, centred on the paper. The test page ruler shows
40. Either set **Characters per line** to 42 and skip this step, or switch the
printer to its full width: 48 characters, 576 dots, 72 mm.

The full width is **memory switch 4, bit 4** ("Printing Digits"): 0 is *ESC/POS
Mode Compatible* (42 characters), 1 is *Max Printing Digits* (48). The
self-test lists it as `<4>4 = Character/Line`. Star's Printer Utility couldn't
connect to our printer, so `client/scripts/star-memory-switch.js` sends Star's
memory-switch command straight to it:

1. On a self-test, read row `<4>` under **Memory Switch**. The new value is
   that value with bit 4 set. From the factory default `0000`, that's `0010`.
2. Make sure the printer is in ESC/POS mode (step 1). Star Line mode ignores
   this bit without saying so.
3. From the `client` folder, using the printer's IP address:
   ```
   node scripts/star-memory-switch.js 192.168.1.50 4 0010
   ```
4. The printer saves the setting, resets and prints a self-test. Row `<4>`
   should end in `0010`.
5. **Switch the printer off and on.** Until you do, it prints commands as text:
   `!` and `B` at the start of lines, rows of `ä`, and no cut.
6. On **My Printer**, set **Characters per line** to 48 and print a test page.
   The first ruler line should end at 45, and both edge bars should print.

To go back to 42 characters, do the same with `0000`, then set Characters per
line to 42.

### 3. Set up the Windows queue

Turn off SNMP status and bidirectional support for the printer's queue, as in
[Windows: network printers](#windows-network-printers). Star's driver monitors
the printer's status over the same connection the raw jobs use, which holds
them up.

In `client/.env`, set `PRINTER_NAME` to the queue name. `PRINT_MODE` can stay
unset, since `escpos` is the default. Don't use `driver` with this printer in
ESC/POS mode: Star's Windows driver is made for Star Line mode.

## Star TSP100 series

TSP100 printers accept only Star's own graphics format and ignore ESC/POS. Set
`PRINT_MODE=driver` in `client/.env`, and on Linux or macOS see
[Option C in linux-setup.md](linux-setup.md#option-c--driver-mode-printers-that-ignore-escpos).

## Troubleshooting

| What prints | Likely cause | Fix |
|-------------|--------------|-----|
| Random symbols, no cut | The printer is in its own command mode, not ESC/POS | Switch it to ESC/POS (Star TSP650II: DIP 1-1 OFF), or use driver mode |
| Nothing; the Windows queue says Offline | SNMP status | [Turn it off](#windows-network-printers) |
| Nothing; jobs stay in the Windows queue | Bidirectional support | [Turn it off](#windows-network-printers) |
| `!`, `B` and rows of `ä` as text, no cut, after changing a memory switch | The printer hasn't been power cycled | Switch it off and on |
| Lines wrap early, or the right edge bar is missing | Characters per line is set too high | Set it to what the test page ruler shows |
| Wide margins, and the ruler shows 40 on 80 mm paper | The printer is in 42-character compatible mode | Set Characters per line to 42, or switch to 48 (Star TSP650II: step 2 above) |

## Sources

- [Star Line Mode Command Specifications](https://www.starmicronics.com/support/Mannualfolder/starline_cm_en.pdf):
  "Set memory switch" (ESC GS #), and the per-model command table.
- [Star ESC/POS Mode Command Specifications](https://www.starmicronics.com/support/Mannualfolder/escpos_cm_en.pdf):
  the same command in ESC/POS mode, and the TSP650II's print area in
  "ESC/POS Compatible" and "Max" modes.
- Star Printer Utility for the TSP650II: names memory switch 4, bit 4
  "Printing Digits", with the options "ESC/POS Mode Compatible" and "Max Printing
  Digits".
