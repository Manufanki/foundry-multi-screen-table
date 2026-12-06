import { MODULE_ID, LAYOUT_HOOK, t } from "./constants.js";
import * as L from "./layout.js";

const { ApplicationV2 } = foundry.applications.api;
const SNAP_MM = 10;

function device() {
  return game.modules.get(MODULE_ID)?.api?.device;
}

function esc(value) {
  return foundry.utils.escapeHTML(String(value ?? ""));
}

function colorOf(user) {
  return user?.color?.css ?? String(user?.color ?? "#888");
}

/**
 * GM window: shows every device that reported in, lets the GM arrange them like they lie on the table
 * and calibrate their physical size.
 */
export class LayoutEditor extends ApplicationV2 {
  static instance = null;

  static DEFAULT_OPTIONS = {
    id: "mst-layout-editor",
    classes: ["mst-editor"],
    tag: "div",
    window: { title: "MST.Editor.Title", icon: "fa-solid fa-table-cells-large", resizable: true },
    position: { width: 980, height: 780 }
  };

  static open() {
    if ( !game.user.isGM ) return ui.notifications.warn(t("Notify.GMOnly"));
    const app = this.instance ?? new this();
    app.render({ force: true });
    return app;
  }

  constructor(options = {}) {
    super(options);
    LayoutEditor.instance = this;
    this.zoom = null;
    this.work = null;
    this.dragging = null;
    this._hooks = [
      [LAYOUT_HOOK, Hooks.on(LAYOUT_HOOK, () => this.#refresh())],
      ["userConnected", Hooks.on("userConnected", () => this.#refresh())]
    ];
  }

  #refresh() {
    if ( this.rendered && !this.dragging ) this.render();
  }

  async close(options) {
    for ( const [hook, id] of this._hooks ) Hooks.off(hook, id);
    if ( LayoutEditor.instance === this ) LayoutEditor.instance = null;
    return super.close(options);
  }

  /* -------------------------------------------- */

  async _renderHTML() {
    this.work = L.getLayout();
    const root = document.createElement("div");
    root.className = "mst-root";

    const entries = Object.entries(this.work.devices)
      .map(([id, d]) => ({ id, d, user: game.users.get(id), r: L.rectOf(d) }))
      .filter(e => e.user)
      .sort((a, b) => (Number(b.d.enabled) - Number(a.d.enabled)) || (Number(!!a.user.isGM) - Number(!!b.user.isGM))
        || a.user.name.localeCompare(b.user.name));
    const placed = entries.filter(e => e.d.enabled);

    // Table area size and zoom
    let maxX = 600, maxY = 400;
    for ( const { r, d } of placed ) {
      maxX = Math.max(maxX, r.x + r.w + (d.bezel || 0) + 150);
      maxY = Math.max(maxY, r.y + r.h + (d.bezel || 0) + 100);
    }
    const areaWidth = (this.position.width || 980) - 40;
    const zoom = this.zoom ?? Math.clamp(areaWidth / maxX, 0.25, 3);
    this.currentZoom = zoom;

    const dev = device();
    const scene = game.scenes.get(dev?.tableSceneId());
    const gridMm = dev?.currentGridMm();
    const mmPerGrid = game.settings.get(MODULE_ID, "mmPerGrid");

    root.innerHTML = `
      <p class="mst-hint">${t("Editor.Hint")}</p>
      <div class="mst-toolbar">
        <button type="button" data-action="refresh"><i class="fa-solid fa-rotate"></i> ${t("Editor.Refresh")}</button>
        <button type="button" data-action="identifyAll"><i class="fa-solid fa-hashtag"></i> ${t("Editor.IdentifyAll")}</button>
        <label>${t("Editor.Rights")}
          <select name="rightsSource">${this.#rightsOptions(entries)}</select>
        </label>
        <span class="mst-sep"></span>
        <button type="button" data-action="zoomOut" title="${t("Editor.ZoomOut")}"><i class="fa-solid fa-magnifying-glass-minus"></i></button>
        <button type="button" data-action="zoomIn" title="${t("Editor.ZoomIn")}"><i class="fa-solid fa-magnifying-glass-plus"></i></button>
      </div>
      <div class="mst-toolbar">
        <span class="mst-scene"><i class="fa-solid fa-map"></i> ${esc(scene?.name ?? "–")}${gridMm ? ` · ${t("Editor.GridNow", { mm: gridMm.toFixed(1) })}` : ""}</span>
        <button type="button" data-action="fit"><i class="fa-solid fa-expand"></i> ${t("Editor.Fit")}</button>
        <button type="button" data-action="center"><i class="fa-solid fa-crosshairs"></i> ${t("Editor.Center")}</button>
        <label>${t("Editor.GridSize")} <input type="number" name="gridMm" min="1" step="0.1" value="${mmPerGrid}"> mm</label>
        <button type="button" data-action="grid"><i class="fa-solid fa-ruler-combined"></i> ${t("Editor.ApplyGrid")}</button>
      </div>
      <div class="mst-area"><div class="mst-table"></div></div>
      <div class="mst-list-wrap">
        <table class="mst-list">
          <thead><tr>
            <th>${t("Editor.Col.Device")}</th><th>${t("Editor.Col.Screen")}</th><th>${t("Editor.Col.Aspect")}</th>
            <th>${t("Editor.Col.Size")}</th><th>${t("Editor.Col.Diagonal")}</th><th>${t("Editor.Col.Ppmm")}</th>
            <th>${t("Editor.Col.Bezel")}</th><th>${t("Editor.Col.OnTable")}</th><th>${t("Editor.Col.HideUI")}</th><th></th>
          </tr></thead>
          <tbody></tbody>
        </table>
        ${entries.length ? "" : `<p class="mst-empty">${t("Editor.NoDevices")}</p>`}
      </div>`;

    // Table area
    const table = root.querySelector(".mst-table");
    table.style.width = `${maxX * zoom}px`;
    table.style.height = `${maxY * zoom}px`;
    table.style.backgroundSize = `${100 * zoom}px ${100 * zoom}px`;
    placed.forEach(e => table.appendChild(this.#deviceElement(e, zoom, L.deviceOrder(this.work, e.id) + 1)));

    // Device list
    const tbody = root.querySelector("tbody");
    for ( const e of entries ) tbody.appendChild(this.#rowElement(e));

    this.#activate(root);
    return root;
  }

  _replaceHTML(result, content) {
    const area = content.querySelector(".mst-area");
    const scroll = area ? { left: area.scrollLeft, top: area.scrollTop } : null;
    content.replaceChildren(result);
    if ( scroll ) Object.assign(result.querySelector(".mst-area"), { scrollLeft: scroll.left, scrollTop: scroll.top });
  }

  /** Choices for the rights table devices get: all player characters, a template user, or nothing. */
  #rightsOptions(entries) {
    const current = this.work.rightsSource ?? "players";
    const onTable = new Set(entries.filter(e => e.d.enabled).map(e => e.id));
    const option = (value, label) => `<option value="${esc(value)}" ${value === current ? "selected" : ""}>${esc(label)}</option>`;
    const users = game.users.filter(u => !u.isGM && (!onTable.has(u.id) || u.id === current));
    return [
      option("players", t("Editor.RightsPlayers")),
      ...users.map(u => option(u.id, t("Editor.RightsCopy", { name: u.name }))),
      option("none", t("Editor.RightsNone"))
    ].join("");
  }

  #deviceElement({ id, d, user, r }, zoom, number) {
    const el = document.createElement("div");
    el.className = "mst-device";
    if ( !user.active ) el.classList.add("offline");
    el.dataset.id = id;
    const bezel = (d.bezel || 0) * zoom;
    Object.assign(el.style, {
      left: `${r.x * zoom}px`, top: `${r.y * zoom}px`, width: `${r.w * zoom}px`, height: `${r.h * zoom}px`,
      borderColor: colorOf(user), boxShadow: bezel ? `0 0 0 ${bezel}px rgba(0,0,0,0.75)` : ""
    });
    el.innerHTML = `
      <div class="mst-device-num">${number}</div>
      <div class="mst-device-name">${esc(user.name)}</div>
      <div class="mst-device-meta">${Math.round(r.w)} × ${Math.round(r.h)} mm</div>
      <div class="mst-device-meta">${d.vw ?? "?"} × ${d.vh ?? "?"} px</div>`;
    return el;
  }

  #rowElement({ id, d, user, r }) {
    const tr = document.createElement("tr");
    tr.dataset.id = id;
    if ( !user.active ) tr.classList.add("offline");
    const dpr = d.dpr ?? 1;
    const diag = L.diagonalInches(d);
    const status = user.active ? t("Editor.Online") : t("Editor.Offline");
    tr.innerHTML = `
      <td><span class="mst-dot" style="background:${colorOf(user)}"></span> <strong>${esc(user.name)}</strong>
        ${user.isGM ? " (GM)" : ""}<br><small>${status}</small></td>
      <td>${d.vw ?? "?"} × ${d.vh ?? "?"} CSS px<br><small>DPR ${dpr} · ${Math.round((d.vw ?? 0) * dpr)} × ${Math.round((d.vh ?? 0) * dpr)} px</small></td>
      <td>${L.aspectLabel(d.vw, d.vh)}<br><small>${esc(d.orientation ?? "")}</small></td>
      <td>${Math.round(r.w)} × ${Math.round(r.h)} mm</td>
      <td><input type="number" name="diagonal" min="1" step="0.1" value="${diag ? diag.toFixed(1) : ""}"> ″</td>
      <td><input type="number" name="ppmm" min="0.5" step="0.001" value="${L.ppmmOf(d).toFixed(3)}"></td>
      <td><input type="number" name="bezel" min="0" step="0.5" value="${d.bezel ?? 0}"></td>
      <td><input type="checkbox" name="enabled" ${d.enabled ? "checked" : ""}></td>
      <td><input type="checkbox" name="hideUI" ${d.hideUI ? "checked" : ""}></td>
      <td class="mst-row-buttons">
        <button type="button" data-action="identify" title="${t("Editor.Identify")}"><i class="fa-solid fa-hashtag"></i></button>
        <button type="button" data-action="calibrate" title="${t("Editor.Calibrate")}"><i class="fa-solid fa-ruler"></i></button>
        <button type="button" data-action="remove" title="${t("Editor.Remove")}"><i class="fa-solid fa-trash"></i></button>
      </td>`;
    return tr;
  }

  /* -------------------------------------------- */

  #activate(root) {
    const dev = device();
    root.addEventListener("click", event => {
      const button = event.target.closest("button[data-action]");
      if ( !button ) return;
      const id = button.closest("tr")?.dataset.id;
      switch ( button.dataset.action ) {
        case "refresh": return dev.requestInfo();
        case "identifyAll": return dev.requestIdentify("all");
        case "zoomIn": this.zoom = Math.min(4, this.currentZoom * 1.25); return this.render();
        case "zoomOut": this.zoom = Math.max(0.1, this.currentZoom / 1.25); return this.render();
        case "fit": return dev.fitSceneToTable();
        case "center": return dev.centerOnMyView();
        case "grid": {
          const mm = Number(root.querySelector("input[name=gridMm]").value);
          if ( mm > 0 ) game.settings.set(MODULE_ID, "mmPerGrid", mm);
          return dev.setGridSize(mm);
        }
        case "identify": return dev.requestIdentify(id);
        case "calibrate": return dev.requestCalibrate(id);
        case "remove":
          delete this.work.devices[id];
          return this.#save();
      }
    });

    root.addEventListener("change", event => {
      const input = event.target;
      if ( input.name === "rightsSource" ) {
        this.work.rightsSource = input.value;
        return this.#save();
      }
      const id = input.closest("tr")?.dataset.id;
      const d = id && this.work.devices[id];
      if ( !d ) return;
      switch ( input.name ) {
        case "diagonal": {
          const ppmm = L.ppmmFromDiagonal(d, Number(input.value));
          if ( ppmm ) d.ppmm = ppmm;
          break;
        }
        case "ppmm":
          if ( Number(input.value) > 0 ) d.ppmm = Number(input.value);
          break;
        case "bezel":
          d.bezel = Math.max(0, Number(input.value) || 0);
          break;
        case "hideUI":
          d.hideUI = input.checked;
          break;
        case "enabled":
          d.enabled = input.checked;
          if ( d.enabled ) this.#placeNewDevice(id);
          break;
        default:
          return;
      }
      this.#save();
    });

    const table = root.querySelector(".mst-table");
    table.addEventListener("pointerdown", event => this.#onDragStart(event, table));
  }

  /** Put a device that was just added to the table right of the existing ones. */
  #placeNewDevice(id) {
    const d = this.work.devices[id];
    const others = L.placedDevices(this.work).filter(p => p.id !== id);
    if ( !others.length ) {
      d.x = 0;
      d.y = 0;
      return;
    }
    const right = Math.max(...others.map(p => p.r.x + p.r.w + (p.d.bezel || 0)));
    d.x = right + (d.bezel || 0) + 20;
    d.y = Math.min(...others.map(p => p.r.y));
  }

  #onDragStart(event, table) {
    const el = event.target.closest(".mst-device");
    if ( !el || event.button !== 0 ) return;
    event.preventDefault();
    const id = el.dataset.id;
    const d = this.work.devices[id];
    const zoom = this.currentZoom;
    const box = table.getBoundingClientRect();
    const start = L.rectOf(d);
    const grab = { x: (event.clientX - box.left) / zoom - start.x, y: (event.clientY - box.top) / zoom - start.y };
    this.dragging = id;
    el.classList.add("dragging");
    el.setPointerCapture(event.pointerId);

    const move = ev => {
      let x = (ev.clientX - box.left) / zoom - grab.x;
      let y = (ev.clientY - box.top) / zoom - grab.y;
      ({ x, y } = this.#snap(id, x, y));
      d.x = Math.max(0, Math.round(x * 10) / 10);
      d.y = Math.max(0, Math.round(y * 10) / 10);
      el.style.left = `${d.x * zoom}px`;
      el.style.top = `${d.y * zoom}px`;
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      el.classList.remove("dragging");
      this.dragging = null;
      this.#save();
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  }

  /** Snap the edges of a dragged device to its neighbours, leaving room for both bezels. */
  #snap(id, x, y) {
    const d = this.work.devices[id];
    const { w, h } = L.rectOf(d);
    const bezel = d.bezel || 0;
    let bestX = null, bestY = null;
    for ( const o of L.placedDevices(this.work) ) {
      if ( o.id === id ) continue;
      const gap = bezel + (o.d.bezel || 0);
      const xs = [o.r.x + o.r.w + gap, o.r.x - w - gap, o.r.x, o.r.x + o.r.w - w];
      const ys = [o.r.y + o.r.h + gap, o.r.y - h - gap, o.r.y, o.r.y + o.r.h - h];
      for ( const c of xs ) if ( Math.abs(c - x) < SNAP_MM && (bestX === null || Math.abs(c - x) < Math.abs(bestX - x)) ) bestX = c;
      for ( const c of ys ) if ( Math.abs(c - y) < SNAP_MM && (bestY === null || Math.abs(c - y) < Math.abs(bestY - y)) ) bestY = c;
    }
    return { x: bestX ?? x, y: bestY ?? y };
  }

  async #save() {
    await device().saveLayout(this.work);
  }
}
