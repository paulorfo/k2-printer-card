# K2 Printer Card

A Home Assistant dashboard card for the **Creality K2** (Pro, Plus, Max) with three optional modules:

- **K2 printer**: current print, files (also deleting several at once), queue and history, temperatures, toolhead, extruder, machine limits, bed mesh in 3D, macros, console and timelapse.
- **CFS**: the four slots of each CFS unit with colour, material, what is left, and the unit's humidity and temperature.
- **Spoolman**: the spool in use and all your spools, linked to the CFS slots.

The card talks straight to the printer's **Moonraker** (the same channel Fluidd and Mainsail use), only while it is on screen. Temperature history comes from Home Assistant.

[![hacs_badge](https://img.shields.io/badge/HACS-Custom-41BDF5.svg)](https://hacs.xyz/docs/faq/custom_repositories)
![version](https://img.shields.io/github/v/release/paulorfo/k2-printer-card)

> [!WARNING]
> **Use at your own risk.** This card sends commands straight to your printer: it can heat the nozzle and bed, move the toolhead, extrude filament, run macros, start, pause and cancel prints, delete files and save the printer config. A wrong tap or a bug can ruin a print, waste filament or damage the printer. Never leave a printer you control from here unattended.
>
> - It is a personal project shared **as is**, with **no warranty and no support**. Questions, issues and requests may never get an answer.
> - It was made and tested on **one K2 Pro** with custom macros. Other K2 models, firmware versions and setups were not tested, and some features only work with extra macros (see [Good to know](#good-to-know)).
> - It is **not affiliated with or endorsed by Creality**, Moonraker, Klipper or Spoolman.
> - If you are not comfortable with what Moonraker and G-code can do to your printer, do not install it.

| Printer, CFS and Spoolman | Starting a print |
| --- | --- |
| <img src="images/overview.png" width="380" alt="Card with the print, CFS and Spoolman sections open"> | <img src="images/print-dialog.png" width="380" alt="Print dialog with the CFS slot picker"> |

| Temperatures | Toolhead | Heightmap |
| --- | --- | --- |
| <img src="images/temperatures.png" width="260" alt="Temperature targets and graph"> | <img src="images/toolhead.png" width="260" alt="Toolhead jog pad"> | <img src="images/heightmap.png" width="260" alt="Bed mesh in 3D"> |

## What you need

- A Creality K2 with Moonraker reachable on your network (port `7125` by default).
- Home Assistant 2024.8 or newer.
- Optional: the [Moonraker integration](https://github.com/marcolivierarsenault/moonraker-home-assistant) for the temperature entities. The editor finds them for you.
- Optional: [Spoolman](https://github.com/Donkie/Spoolman), with a `[spoolman]` section in `moonraker.conf`.

## Install

### HACS (custom repository)

1. Open **HACS**, then the three-dot menu, **Custom repositories**.
2. Repository: `https://github.com/paulorfo/k2-printer-card`, type **Dashboard**, then **Add**.
3. Search for **K2 Printer Card**, open it and **Download**.
4. Reload the browser (HACS adds the dashboard resource for you).

### Manual

1. Download `k2-printer-card.js` from the [latest release](https://github.com/paulorfo/k2-printer-card/releases/latest).
2. Copy it to `/config/www/k2-printer-card/k2-printer-card.js`.
3. **Settings → Dashboards → three-dot menu → Resources → Add resource**:
   - URL: `/local/k2-printer-card/k2-printer-card.js?v=1.1.0`
   - Type: **JavaScript module**
4. Reload the browser. Change `?v=` whenever you update the file, so browsers fetch the new one.

## Set up

1. Edit a dashboard, **Add card**, search for **K2 Printer Card**.
2. The editor fills in the temperature entities it finds. Check them.
3. Type the **printer address**, for example `192.168.1.50` (port `7125` is added for you).
4. Turn the three modules on or off, and pick the printer panels you want.

Each panel is a foldable section. The card remembers which sections are open, per browser.

### YAML

Everything the editor does, as YAML:

```yaml
type: custom:k2-printer-card
name: K2 Pro
host: 192.168.1.50:7125
# K2 printer module
show_printer: true
panels: [print, temperatures, toolhead, extruder, machine, heightmap, macros, console, timelapse]
nozzle: sensor.k2_extruder_temperature
nozzle_target: number.k2_extruder_target
bed: sensor.k2_bed_temperature
bed_target: number.k2_bed_target
chamber: sensor.k2_chamber_temp
chamber_target: number.k2_chamber_heater_target
mcu: sensor.k2_mcu_temp
macros:
  - "LOAD_FILAMENT: Load"
  - "UNLOAD_FILAMENT: Unload"
  - PID_BED
lock: true
unlock_minutes: 5
# CFS module
show_cfs: true
cfs_humidity: sensor.cfs_humidity        # optional
cfs_temperature: sensor.cfs_temperature  # optional
humidity_warning: 40
# Spoolman module
show_spoolman: true
```

### Options

| Option | Default | What it does |
| --- | --- | --- |
| `name` | `K2` | Title in the card header. |
| `host` | none | Moonraker address: `ip`, `ip:port`, `http://…`, `ws://…` or `wss://…`. Without it the card shows only the temperatures. |
| `show_printer` | `true` | The K2 printer module. |
| `panels` | `print, temperatures, toolhead, extruder, heightmap, macros, console` | Printer panels to show: `print`, `temperatures`, `toolhead`, `extruder`, `machine`, `heightmap`, `macros`, `console`, `timelapse`. |
| `nozzle`, `bed`, `chamber`, `mcu` | found by the editor | Temperature sensors for the graph. |
| `nozzle_target`, `bed_target`, `chamber_target` | found by the editor | Target entities. A `number` or `input_number` adds a slider row above the graph. |
| `macros` | none | Favorite macros, shown first. `NAME` or `NAME: Label`. All other macros are listed under them. |
| `lock` | `true` | During a print, Z offset, speed, flow, console and macros need a tap on the padlock first. |
| `unlock_minutes` | `5` | How long the padlock stays open. |
| `show_cfs` | `true` | The CFS module. |
| `cfs_humidity`, `cfs_temperature` | none | Your own CFS sensors. Leave empty to use what the CFS reports through Moonraker. |
| `humidity_warning` | `40` | Humidity, in %, shown in orange above this value. |
| `show_spoolman` | `false` | The Spoolman module. |
| `order` | `print, cfs, spoolman, temperatures, …` | Order of the sections. |
| `open` | `print, cfs, spoolman` | Sections open the first time. |

## Spoolman and the CFS

Turn on the Spoolman module once Moonraker knows your Spoolman server:

```ini
# moonraker.conf
[spoolman]
server: http://192.168.1.10:7912
sync_rate: 5
```

To link a spool to a CFS slot, set its **Location** in Spoolman to `Slot 1` … `Slot 4` (`Slot 5` … `Slot 8` for a second CFS, and so on), or `Ext` for the external spool holder. The CFS slots then show the spool's name and what is left. The Spoolman panel shows the spool Moonraker has as active (it follows Moonraker, it does not change it) and lists all your spools with their slot.

## If the card cannot connect

- **"Offline"**: the printer is off, or the address is wrong. Check that `http://<printer>:7125/server/info` opens in the same browser.
- **"Not reachable" on an https dashboard** (for example Nabu Casa or a reverse proxy): browsers block a plain `ws://` connection from an https page. Put Moonraker behind your https proxy and set `host` to the `wss://` address.
- **Moonraker refuses the connection**: add your Home Assistant address to `cors_domains`, and your home network to `trusted_clients`, in the `[authorization]` section of `moonraker.conf`, then restart Moonraker.

```ini
[authorization]
cors_domains:
  http://homeassistant.local:8123
  http://192.168.1.20:8123
trusted_clients:
  192.168.1.0/24
```

## Good to know

- Anything that cannot be taken back, or that moves or heats the printer from a list, asks in a pop-up first.
- The card only keeps a connection open while it is on screen, and closes it when you leave the page.
- Commands go to the printer as G-code, exactly as if you typed them in Fluidd. Panels that move the printer are locked while it prints.
- **Level the bed** shows only when the printer has a `BED_LEVELING` macro (Creality firmware). **Save** uses `CXSAVE_CONFIG` when it exists, otherwise `SAVE_CONFIG`.
- When the printer has a `MAP_SLOT` macro, the print dialog lets you pick the CFS slot for each filament of the file.
- The **Timelapse** panel lists the videos in Moonraker's `timelapse` folder.
- To lay several cards out in draggable columns, see [Drag Blocks Card](https://github.com/paulorfo/drag-blocks-card).

## Licence

[MIT](LICENSE), including its "no warranty" and "no liability" terms: the authors are not responsible for any damage to your printer, your prints or anything else.
