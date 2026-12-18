# Changelog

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
