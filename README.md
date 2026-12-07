# Multi-Screen Table

A Foundry VTT (v13) module that turns several touch devices lying on a table (iPads, Android tablets, phones) into **one large, continuous game board**.

* Every device logs into Foundry in its browser as its own user and reports its screen (viewport in CSS pixels, device pixel ratio, physical pixels, aspect ratio).
* The GM opens the **layout editor**, sees each device as a rectangle at its physical size and drags them to match how they lie on the table.
* Each device then renders only its own slice of the map, at the correct physical scale, so the screens form one board.
* Pan/zoom is shared: a pinch or pan on any device (e.g. via Touch VTT), or a view change the GM makes with Lock View, moves the whole board.
* Tokens can be dragged across the border between two devices.

Works alongside [Touch VTT](https://github.com/Oromis/touch-vtt) and [Lock View](https://github.com/MaterialFoundry/LockView); it does not replace them.

## Installation

Manifest URL:

```
https://github.com/Manufanki/foundry-multi-screen-table/releases/latest/download/module.json
```

## Setup

1. Create one Foundry user per device (for example `Table 1`, `Table 2`, …) or use the players' own users. Foundry allows each user to be logged in only once, so each device needs its own user.
2. Open Foundry on every device and log in. Fullscreen / "Add to Home Screen" gives the biggest board; lock the screen orientation and place all devices with the same side up.
3. As GM, open the editor: Token controls → **Multi-Screen Table layout** (table icon), or *Module Settings → Multi-Screen Table → Open layout editor*.
4. Click **Identify all** to show a big number on each device. Tick **On table** for the devices that belong to the board.
5. Get the physical size right for each device: type the **screen diagonal** in inches, or click the ruler button (**Calibrate**). That shows a box on the device; hold a credit or ID card against the screen and adjust until they match. The first value is only a guess from the browser data.
6. Enter the **bezel** width (mm) of each device and drag the rectangles until they match the real arrangement. Edges snap together and leave room for both bezels.
7. Use **Fit scene to table**, **Center on my view** or **Apply size** (for example 25.4 mm = 1 inch per grid square for miniatures) to set the board view. Tick **Hide UI** to give a device a clean board without the Foundry interface.

## Rights of table devices

When you tick **On table**, the module gives that device's user the rights it needs. It remembers the user's previous rights and restores them when you untick the box. Choose the rights in the editor under **Rights of table devices**:

* **Owner of all player characters** (default): the device owns every actor that a player owns, so it can move the party's tokens and sees through their eyes.
* **Same as user: …**: copy the ownership of one "template" user. Set the rights on that user once, and every table device follows, including later changes.
* **Don't change**: manage rights yourself.

The rights are kept in sync while a device is on the table (for example when you create a new character). GM users are never changed.

## How it works

* The shared state is a *table view* `{x, y, k}`: the scene point at table position (0 mm, 0 mm) and the number of scene pixels per millimetre. Each device turns it into its own `canvas.pan()` using its position and calibration from the layout. Devices on the table are not clamped to the scene bounds, so the slices never drift apart.
* Any pan/zoom on a table device (Touch VTT gestures, mouse wheel, Lock View "set view", pings) is converted back into a table view and broadcast. If several devices change the view at the same moment, the GM wins, then the device closest to the top-left of the table.
* **Lock View**: locks still stop players from panning or zooming on the devices. Views that come from the table (another device or the GM) are applied even while a device is locked. When the GM changes one device's view with Lock View (set view, viewbox), the whole board follows.
* **Token across devices**: touchscreens cannot follow a finger across the bezel, so the drag is handed over. When you release a token near the edge of device A, the movement is **not applied yet**: the drag is held, with its preview and ruler. Touch device B near that spot within the handoff time (default 2.5 s) and the same drag continues there. The ruler keeps the whole path from the start and is shown on all devices. The movement is applied once, as one Foundry movement with waypoints, when you finally release the token away from an edge. If nobody continues in time, the held movement is applied where it stopped. You can chain this across several devices. A player who does not own the token can still finish a handover; the GM client makes the move, so a GM must be connected.

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| Physical grid size (mm) | 25.4 | Size used by "Apply size" |
| Token handoff time (ms) | 2500 | Time to continue a drag on the next device |
| Token handoff distance (mm) | 60 | Maximum distance between where the token left device A and the touch on device B |
| Scroll map at the screen edge while dragging | off on table devices | Stops the map scrolling when a token is dragged to an edge |

## Known limitations

* All devices must show the same scene and face the same direction; rotated devices (for example one turned 180°) are not supported yet.
* A handed-over drag on the second device uses a simple preview and a direct move, not Foundry's ruler and waypoints.
* Physical size from browser data is only an estimate; calibrate each device once (it is stored per user).

## License

MIT
