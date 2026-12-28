# Changelog

## 1.3.0 - 2026-12-27

- Spools are drawn as reels whose wound filament shrinks as it is used up, in the CFS and Spoolman blocks and on the start sheet.
- Start sheet: pick the CFS slot by tapping its reel (type and grams left under each) instead of a drop-down.

## 1.2.0 - 2026-12-27

- Resume locks while a resume is under way, whether it was started here or elsewhere, and reads "Resuming…". Repeated taps used to queue several resumes; on the K2 the second run sets the nozzle target to 0 and purges again.

## 1.1.0 - 2026-12-25

- A pop-up asks before anything that cannot be taken back or that moves the printer: pause, cancel, emergency stop, firmware restart, exclude object, delete file or mesh, clear or measure the mesh, a console command during a print, and running a macro (macros that only read run at once). It replaces the old "tap again"; taps in its first 450 ms are ignored, so a double tap cannot confirm it. Resetting the machine limits still takes two taps.
- Files tab: delete several files at once (the select button, or Ctrl/Cmd + click). The file printing now is kept.
- Starting a print from the external spool asks first.
- After a print from the external spool, the next CFS print reminds you to pull that filament out of the tube. The card keeps the last source in Moonraker's database, so it only knows about prints started from the card (or a CFS that is still off).

## 1.0.0 - 2026-12-18

First public release.

- One card, `custom:k2-printer-card`, with three optional modules: K2 printer, CFS and Spoolman.
- Visual editor: printer address, modules, printer panels, temperature entities, favorite macros, padlock. The editor finds the temperature entities of the Moonraker integration by itself.
- Talks straight to Moonraker over a WebSocket, only while the card is on screen. Shows "Not reachable" when an https dashboard points at a plain `ws://` address.
- Printer panels: Print (current print, files, queue, history), Temperatures (targets and a graph from Home Assistant history), Toolhead, Extruder, Machine, Heightmap (3D bed mesh), Macros, Console, Timelapse.
- CFS: every unit and slot with colour, material, what is left and the unit's humidity and temperature, with a humidity warning.
- Spoolman: the active spool and all spools, linked to CFS slots by their Location (`Slot 1` … `Slot 16`, `Ext`).
- Padlock: during a print, live changes (Z offset, speed, flow, console, macros) need a tap first, for `unlock_minutes`.
- Optional extras that switch on by themselves when the printer has them: `MAP_SLOT` (pick the CFS slot per filament when starting a print), `BED_LEVELING`, `CXSAVE_CONFIG`.
