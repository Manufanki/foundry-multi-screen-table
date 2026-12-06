import { MODULE_ID } from "./constants.js";

/**
 * Layout model (world setting "layout"):
 * {
 *   devices: {
 *     [userId]: {
 *       enabled: boolean,   // device is part of the table
 *       x, y: number,       // top-left corner of the visible screen area on the table, in mm
 *       ppmm: number,       // CSS pixels per millimetre (physical calibration)
 *       bezel: number,      // bezel width around the screen in mm (used for snapping)
 *       hideUI: boolean,    // hide the Foundry interface on this device
 *       name, vw, vh, sw, sh, dpr, touch, ua, orientation, ppmmGuess   // last reported device info
 *     }
 *   }
 * }
 *
 * Table view (synchronised over the socket, per scene):
 *   { x, y, k }  -> the scene coordinate that lies at table position (0 mm, 0 mm) is (x, y),
 *                   and k is the number of scene pixels per table millimetre.
 */

export function getLayout() {
  const v = game.settings.get(MODULE_ID, "layout");
  const layout = (v && typeof v === "object") ? foundry.utils.deepClone(v) : {};
  layout.devices ??= {};
  return layout;
}

export function ppmmOf(d) {
  return d?.ppmm || d?.ppmmGuess || 96 / 25.4;
}

/** Rectangle (mm) of a device's visible screen area on the table, based on its stored viewport. */
export function rectOf(d) {
  const ppmm = ppmmOf(d);
  return { x: d?.x ?? 0, y: d?.y ?? 0, w: (d?.vw || 1024) / ppmm, h: (d?.vh || 768) / ppmm };
}

/** Devices that are placed on the table, in a deterministic order (top to bottom, left to right). */
export function placedDevices(layout) {
  return Object.entries(layout?.devices ?? {})
    .filter(([, d]) => d?.enabled)
    .map(([id, d]) => ({ id, d, r: rectOf(d) }))
    .sort((a, b) => (a.r.y - b.r.y) || (a.r.x - b.r.x) || a.id.localeCompare(b.id));
}

export function deviceOrder(layout, userId) {
  const i = placedDevices(layout).findIndex(p => p.id === userId);
  return i < 0 ? 999 : i;
}

/** Bounding box (mm) of all placed devices, or null. */
export function boundingBox(layout) {
  const placed = placedDevices(layout);
  if ( !placed.length ) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for ( const { r } of placed ) {
    x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Physical screen diagonal in inches derived from the calibration. */
export function diagonalInches(d) {
  if ( !d?.sw || !d?.sh ) return null;
  return Math.hypot(d.sw, d.sh) / ppmmOf(d) / 25.4;
}

/** Calibration (CSS px per mm) from a screen diagonal in inches. */
export function ppmmFromDiagonal(d, inches) {
  if ( !d?.sw || !d?.sh || !(inches > 0) ) return null;
  return Math.hypot(d.sw, d.sh) / (inches * 25.4);
}

const KNOWN_RATIOS = [["4:3", 4 / 3], ["10:7", 1.43], ["3:2", 1.5], ["16:10", 1.6], ["16:9", 16 / 9], ["19.5:9", 19.5 / 9], ["20:9", 20 / 9]];

export function aspectLabel(w, h) {
  if ( !w || !h ) return "?";
  const r = Math.max(w, h) / Math.min(w, h);
  const known = KNOWN_RATIOS.find(([, v]) => Math.abs(v - r) < 0.03);
  return `${r.toFixed(2)}:1${known ? ` (≈${known[0]})` : ""}`;
}

/** Rough estimate of CSS px per mm from the browser data. The GM can correct it. */
export function guessPpmm() {
  const ua = navigator.userAgent;
  const touch = (navigator.maxTouchPoints || 0) > 1;
  const sw = screen.width, sh = screen.height;
  const long = Math.max(sw, sh), short = Math.min(sw, sh);
  const isIPad = /iPad/.test(ua) || (/Macintosh/.test(ua) && touch);
  const isIPhone = /iPhone|iPod/.test(ua);
  let ppi;
  if ( isIPad ) ppi = (long === 1133 && short === 744) ? 163 : 132;   // iPad mini 6+ vs. all other iPads
  else if ( isIPhone ) ppi = 155;
  else if ( /Android/.test(ua) ) ppi = 160;                             // Android dp are nominally 1/160 inch
  else ppi = 96;
  return ppi / 25.4;
}

export function gatherInfo() {
  return {
    name: game.user.name,
    vw: window.innerWidth,
    vh: window.innerHeight,
    sw: screen.width,
    sh: screen.height,
    dpr: window.devicePixelRatio || 1,
    touch: navigator.maxTouchPoints || 0,
    ua: navigator.userAgent,
    orientation: screen.orientation?.type ?? (window.innerWidth >= window.innerHeight ? "landscape" : "portrait"),
    ppmmGuess: guessPpmm()
  };
}
