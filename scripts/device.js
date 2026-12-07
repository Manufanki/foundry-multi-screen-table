import { MODULE_ID, SOCKET, LAYOUT_HOOK, t } from "./constants.js";
import * as L from "./layout.js";
import { showIdentify, showCalibrate } from "./overlays.js";

/** Within this window (ms) a view from a lower-priority device is ignored after a higher-priority one. */
const CONFLICT_MS = 400;
/** Minimum time between two view broadcasts of one device (ms). */
const BROADCAST_MS = 40;
/** How far from the screen edge (mm) a token drop counts as "leaving the device". */
const EDGE_MM = 15;
/** Priority of views set by the GM (lower wins). */
const GM_ORDER = -1;

/**
 * Runs on every client. On clients whose user is placed on the table ("table devices") it renders the
 * device's slice of the shared board, keeps pan/zoom in sync and hands dragged tokens over to neighbours.
 * On GM clients it also stores device info and executes requests that need GM rights.
 */
export class TableDevice {
  layout = { devices: {} };
  /** Last known table view per scene id. */
  views = new Map();
  lastTableSceneId = null;
  lastAccept = { time: 0, order: Infinity };
  applying = false;
  syncing = false;
  handoff = null;
  drag = null;
  recentHandoffs = new Map();
  #ready = false;
  #lastSent = 0;
  #sendTimer = null;
  #queuedScene = null;
  #rafId = null;
  #pendingApply = null;
  #syncTimer = null;
  #resizeTimer = null;
  #saveTimer = null;
  #pendingInfo = new Map();

  /* -------------------------------------------- */
  /*  State                                       */
  /* -------------------------------------------- */

  get record() {
    return this.layout.devices?.[game.user.id];
  }

  isEnabled() {
    return !!this.record?.enabled;
  }

  isActive() {
    return this.isEnabled() && !!canvas?.ready && !!canvas.scene;
  }

  /** Whether Foundry's automatic panning at the screen edge (while dragging) is switched off here. */
  edgePanDisabled() {
    const mode = game.settings.get(MODULE_ID, "edgePan");
    if ( mode === "foundry" ) return false;
    if ( mode === "touch" && (navigator.maxTouchPoints || 0) > 0 ) return true;
    return this.isEnabled();
  }

  myOrder() {
    return L.deviceOrder(this.layout, game.user.id);
  }

  /** This device's screen on the table, using the live viewport size. */
  myRect() {
    const r = this.record;
    const ppmm = L.ppmmOf(r) || L.guessPpmm();
    return { x: r?.x ?? 0, y: r?.y ?? 0, w: window.innerWidth / ppmm, h: window.innerHeight / ppmm, ppmm };
  }

  /** Derive the table view from this device's current canvas position. */
  viewFromStage() {
    const r = this.myRect();
    const scale = canvas.stage.scale.x;
    const k = r.ppmm / scale;
    return {
      x: canvas.stage.pivot.x - (r.x + r.w / 2) * k,
      y: canvas.stage.pivot.y - (r.y + r.h / 2) * k,
      k
    };
  }

  /** The canvas position this device needs to show its slice of a table view. */
  stageFromView(view) {
    const r = this.myRect();
    return {
      x: view.x + (r.x + r.w / 2) * view.k,
      y: view.y + (r.y + r.h / 2) * view.k,
      scale: r.ppmm / view.k
    };
  }

  /* -------------------------------------------- */
  /*  Setup                                       */
  /* -------------------------------------------- */

  /** Called in the init hook. */
  install() {
    const self = this;
    const proto = foundry.canvas.Canvas.prototype;

    // On table devices the view must not be clamped to the scene, otherwise devices at the border of
    // the table could not show their part of the board and the slices would drift apart.
    const constrain = proto._constrainView;
    proto._constrainView = function(view) {
      if ( !self.isActive() ) return constrain.call(this, view);
      let { x, y, scale } = view ?? {};
      if ( !Number.isNumeric(x) ) x = this.stage.pivot.x;
      if ( !Number.isNumeric(y) ) y = this.stage.pivot.y;
      if ( !Number.isNumeric(scale) ) scale = this.stage.scale.x;
      return { x, y, scale: Math.clamp(scale, 0.01, 20) };
    };

    // Disable the automatic panning when a token is dragged near the edge of the screen.
    const edgePan = proto._onDragCanvasPan;
    proto._onDragCanvasPan = function(event) {
      if ( self.edgePanDisabled() ) return;
      return edgePan.call(this, event);
    };

    // Foundry pans to a controlled token when it moves off-screen. On the table the token simply moved to
    // another device, so this jump would drag the whole board along.
    const tokenProto = foundry.canvas.placeables.Token.prototype;
    const onUpdate = tokenProto._onUpdate;
    tokenProto._onUpdate = function(changed, options, userId) {
      if ( self.isActive() && changed && (("x" in changed) || ("y" in changed)) ) options = { ...options, pan: false };
      return onUpdate.call(this, changed, options, userId);
    };

    Hooks.on("canvasPan", () => this.onLocalPan());
    Hooks.on("canvasReady", () => this.onCanvasReady());
    Hooks.on("canvasTearDown", () => this.cancelDrag());

    window.addEventListener("resize", () => this.onResize());
    const opts = { capture: true, passive: false };
    window.addEventListener("pointerdown", e => this.onPointerDown(e), opts);
    window.addEventListener("pointermove", e => this.onPointerMove(e), opts);
    window.addEventListener("pointerup", e => this.onPointerUp(e, false), opts);
    window.addEventListener("pointercancel", e => this.onPointerUp(e, true), opts);
    for ( const type of ["touchstart", "touchmove", "touchend", "touchcancel"] ) {
      window.addEventListener(type, e => {
        if ( !this.drag ) return;
        e.stopImmediatePropagation();
        if ( e.cancelable ) e.preventDefault();
      }, opts);
    }
  }

  /** Called in the ready hook. */
  onReady() {
    this.layout = L.getLayout();
    game.socket.on(SOCKET, msg => this.onSocket(msg));
    this.#ready = true;
    this.applyBodyClass();
    this.sendInfo();
    if ( game.user.isGM ) this.emit({ type: "requestInfo" });
    if ( canvas?.ready ) this.onCanvasReady();
  }

  emit(msg) {
    game.socket.emit(SOCKET, { ...msg, from: game.user.id });
  }

  applyBodyClass() {
    document.body.classList.toggle("mst-device", this.isEnabled());
    document.body.classList.toggle("mst-hide-ui", this.isEnabled() && !!this.record?.hideUI);
  }

  /* -------------------------------------------- */
  /*  Layout and device info                      */
  /* -------------------------------------------- */

  onLayoutChange() {
    this.layout = L.getLayout();
    this.applyBodyClass();
    Hooks.callAll(LAYOUT_HOOK, this.layout);
    if ( !this.#ready || !this.isActive() ) return;
    const view = this.views.get(canvas.scene.id);
    if ( view ) this.scheduleApply(view);
    else this.startSync();
  }

  sendInfo() {
    const info = L.gatherInfo();
    if ( game.user.isGM ) this.storeInfo(game.user.id, info);
    else this.emit({ type: "info", info });
  }

  /** GM only: remember reported device info in the layout (batched). */
  storeInfo(userId, info) {
    if ( !game.user.isGM || !info ) return;
    if ( (userId !== game.user.id) && !game.user.isActiveGM ) return;
    this.#pendingInfo.set(userId, info);
    clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => this.#flushInfo(), 500);
  }

  async #flushInfo() {
    const layout = L.getLayout();
    const before = JSON.stringify(layout);
    for ( const [userId, info] of this.#pendingInfo ) {
      const d = layout.devices[userId] ?? { enabled: false, x: 0, y: 0, bezel: 0, hideUI: false };
      Object.assign(d, {
        name: info.name, vw: info.vw, vh: info.vh, sw: info.sw, sh: info.sh, dpr: info.dpr,
        touch: info.touch, ua: info.ua, orientation: info.orientation, ppmmGuess: info.ppmmGuess
      });
      d.ppmm ??= info.ppmmGuess;
      layout.devices[userId] = d;
    }
    this.#pendingInfo.clear();
    if ( JSON.stringify(layout) !== before ) await this.saveLayout(layout);
  }

  async saveLayout(layout) {
    if ( !game.user.isGM ) return;
    return game.settings.set(MODULE_ID, "layout", layout);
  }

  /** Store a new calibration for this device (from the calibration overlay). */
  async savePpmm(ppmm) {
    if ( game.user.isGM ) return this.setDeviceValues(game.user.id, { ppmm });
    this.emit({ type: "setPpmm", ppmm });
  }

  async setDeviceValues(userId, values) {
    if ( !game.user.isGM ) return;
    const layout = L.getLayout();
    if ( !layout.devices[userId] ) return;
    Object.assign(layout.devices[userId], values);
    return this.saveLayout(layout);
  }

  /* -------------------------------------------- */
  /*  View synchronisation                        */
  /* -------------------------------------------- */

  onCanvasReady() {
    if ( !this.#ready ) return;
    this.cancelDrag();
    this.handoff = null;
    this.lastAccept = { time: 0, order: Infinity };
    if ( this.isActive() ) this.startSync();
  }

  /** Ask the others for the current table view of this scene; fall back to our own view. */
  startSync() {
    const sceneId = canvas.scene.id;
    this.syncing = true;
    clearTimeout(this.#syncTimer);
    this.emit({ type: "requestView", sceneId });
    this.#syncTimer = setTimeout(() => {
      this.syncing = false;
      if ( !this.isActive() || (canvas.scene.id !== sceneId) ) return;
      const view = this.views.get(sceneId);
      if ( view ) this.applyView(view);
      else this.onLocalPan(true);
    }, 700);
  }

  /** canvasPan hook: a pan/zoom that did not come from this module -> broadcast the new table view. */
  onLocalPan(force = false) {
    if ( !force && (this.applying || this.syncing) ) return;
    if ( !this.isActive() ) return;
    const sceneId = canvas.scene.id;
    const view = this.viewFromStage();
    const previous = this.views.get(sceneId);
    this.views.set(sceneId, view);
    this.lastTableSceneId = sceneId;
    if ( !force && previous && sameView(previous, view) ) return;
    this.lastAccept = { time: performance.now(), order: this.myOrder() };
    this.#queueBroadcast(sceneId);
  }

  #queueBroadcast(sceneId) {
    this.#queuedScene = sceneId;
    const wait = BROADCAST_MS - (performance.now() - this.#lastSent);
    if ( wait <= 0 ) return this.#flushBroadcast();
    this.#sendTimer ??= setTimeout(() => {
      this.#sendTimer = null;
      this.#flushBroadcast();
    }, wait);
  }

  #flushBroadcast() {
    const sceneId = this.#queuedScene;
    if ( !sceneId ) return;
    this.#queuedScene = null;
    this.#lastSent = performance.now();
    this.emit({ type: "view", sceneId, view: this.views.get(sceneId), order: this.myOrder() });
  }

  onRemoteView({ sceneId, view, order }) {
    if ( !view || !(view.k > 0) || !Number.isFinite(view.x) || !Number.isFinite(view.y) ) return;
    const now = performance.now();
    order ??= 999;
    const accept = ((now - this.lastAccept.time) > CONFLICT_MS) || (order <= this.lastAccept.order);
    if ( !accept ) return;
    this.lastAccept = { time: now, order };
    this.views.set(sceneId, view);
    this.lastTableSceneId = sceneId;
    if ( !this.isActive() || (canvas.scene.id !== sceneId) ) return;
    if ( this.syncing ) {
      this.syncing = false;
      clearTimeout(this.#syncTimer);
    }
    this.scheduleApply(view);
  }

  scheduleApply(view) {
    this.#pendingApply = view;
    this.#rafId ??= requestAnimationFrame(() => {
      this.#rafId = null;
      const v = this.#pendingApply;
      this.#pendingApply = null;
      if ( v ) this.applyView(v);
    });
  }

  applyView(view) {
    if ( !this.isActive() ) return;
    const position = this.stageFromView(view);
    const locks = globalThis.lockView?.locks;
    const hadLocks = locks?.applyLocks;
    this.applying = true;
    if ( locks ) locks.applyLocks = false;     // Lock View must not block views coming from the table
    try {
      canvas.pan(position);
    } catch(err) {
      console.error(`${MODULE_ID} | Failed to apply table view`, err);
    } finally {
      if ( locks ) locks.applyLocks = hadLocks;
      this.applying = false;
    }
  }

  onResize() {
    if ( !this.#ready ) return;
    clearTimeout(this.#resizeTimer);
    const active = this.isActive();
    if ( active ) this.syncing = true;          // ignore the pan Foundry does while resizing
    this.#resizeTimer = setTimeout(() => {
      if ( active ) this.syncing = false;
      this.sendInfo();
      if ( !this.isActive() ) return;
      const view = this.views.get(canvas.scene.id);
      if ( view ) this.applyView(view);
    }, 300);
  }

  /* -------------------------------------------- */
  /*  GM view commands                            */
  /* -------------------------------------------- */

  tableSceneId() {
    return this.lastTableSceneId ?? game.scenes.active?.id ?? canvas.scene?.id ?? null;
  }

  /** GM: push a table view to all devices (the GM always wins conflicts). */
  setTableView(sceneId, view) {
    this.views.set(sceneId, view);
    this.lastTableSceneId = sceneId;
    this.lastAccept = { time: performance.now(), order: GM_ORDER };
    this.emit({ type: "view", sceneId, view, order: GM_ORDER });
    if ( this.isActive() && (canvas.scene.id === sceneId) ) this.applyView(view);
  }

  #tableContext() {
    const sceneId = this.tableSceneId();
    const scene = game.scenes.get(sceneId);
    const bb = L.boundingBox(this.layout);
    if ( !scene || !bb ) {
      ui.notifications.warn(t("Notify.NoTable"));
      return null;
    }
    return { sceneId, scene, bb, center: { x: bb.x + bb.w / 2, y: bb.y + bb.h / 2 } };
  }

  /** The scene point currently shown at the centre of the table. */
  #currentTableCenter(ctx) {
    const view = this.views.get(ctx.sceneId);
    if ( view ) return { x: view.x + ctx.center.x * view.k, y: view.y + ctx.center.y * view.k, k: view.k };
    const d = ctx.scene.dimensions;
    return { x: d.sceneX + d.sceneWidth / 2, y: d.sceneY + d.sceneHeight / 2, k: null };
  }

  #viewAround(ctx, point, k) {
    return { x: point.x - ctx.center.x * k, y: point.y - ctx.center.y * k, k };
  }

  /** Show the whole scene on the table. */
  fitSceneToTable() {
    const ctx = this.#tableContext();
    if ( !ctx ) return;
    const d = ctx.scene.dimensions;
    const k = Math.max(d.sceneWidth / ctx.bb.w, d.sceneHeight / ctx.bb.h);
    this.setTableView(ctx.sceneId, this.#viewAround(ctx, { x: d.sceneX + d.sceneWidth / 2, y: d.sceneY + d.sceneHeight / 2 }, k));
  }

  /** Zoom so that one grid square has the given physical size in mm (keeps the current centre). */
  setGridSize(mm) {
    const ctx = this.#tableContext();
    if ( !ctx || !(mm > 0) ) return;
    const k = ctx.scene.grid.size / mm;
    this.setTableView(ctx.sceneId, this.#viewAround(ctx, this.#currentTableCenter(ctx), k));
  }

  /** Centre the table on the GM's current view (keeps the current zoom). */
  centerOnMyView() {
    const ctx = this.#tableContext();
    if ( !ctx ) return;
    if ( canvas.scene?.id !== ctx.sceneId ) return ui.notifications.warn(t("Notify.OtherScene"));
    const k = this.#currentTableCenter(ctx).k ?? (ctx.scene.grid.size / game.settings.get(MODULE_ID, "mmPerGrid"));
    this.setTableView(ctx.sceneId, this.#viewAround(ctx, { x: canvas.stage.pivot.x, y: canvas.stage.pivot.y }, k));
  }

  /** Physical size (mm) of one grid square in the current table view, or null. */
  currentGridMm() {
    const sceneId = this.tableSceneId();
    const view = this.views.get(sceneId);
    const scene = game.scenes.get(sceneId);
    if ( !view || !scene ) return null;
    return scene.grid.size / view.k;
  }

  /* -------------------------------------------- */
  /*  Token handoff between devices               */
  /* -------------------------------------------- */

  /** If the pointer was released close to the screen edge, offer the token to the neighbouring devices. */
  maybeHandoff(event, tokenId) {
    const r = this.myRect();
    const margin = Math.max(24, EDGE_MM * r.ppmm);
    const { clientX: cx, clientY: cy } = event;
    const nearEdge = (cx < margin) || (cy < margin) || (cx > window.innerWidth - margin) || (cy > window.innerHeight - margin);
    if ( !nearEdge ) return false;
    const point = canvas.canvasCoordinatesFromClient({ x: cx, y: cy });
    this.emit({ type: "handoff", sceneId: canvas.scene.id, tokenId, point: { x: point.x, y: point.y } });
    return true;
  }

  onHandoff(msg) {
    if ( game.user.isGM && this.layout.devices?.[msg.from]?.enabled ) this.recentHandoffs.set(msg.tokenId, performance.now());
    if ( !this.isActive() || (canvas.scene.id !== msg.sceneId) ) return;
    const windowMs = game.settings.get(MODULE_ID, "handoffWindow");
    this.handoff = { tokenId: msg.tokenId, point: msg.point, expires: performance.now() + windowMs };
  }

  onPointerDown(event) {
    if ( this.drag || !this.handoff ) return;
    if ( performance.now() > this.handoff.expires ) {
      this.handoff = null;
      return;
    }
    if ( !this.isActive() || (event.button !== 0) || !(event.target instanceof HTMLCanvasElement) ) return;
    const token = canvas.tokens?.get(this.handoff.tokenId);
    if ( !token ) return;
    const p = canvas.canvasCoordinatesFromClient({ x: event.clientX, y: event.clientY });
    const k = this.myRect().ppmm / canvas.stage.scale.x;
    const distMm = Math.hypot(p.x - this.handoff.point.x, p.y - this.handoff.point.y) / k;
    if ( distMm > game.settings.get(MODULE_ID, "handoffRadius") ) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    this.startDrag(token, event.pointerId, p);
  }

  onPointerMove(event) {
    if ( !this.drag || (event.pointerId !== this.drag.pointerId) ) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const p = canvas.canvasCoordinatesFromClient({ x: event.clientX, y: event.clientY });
    this.drag.point = p;
    this.drag.ghost.position.set(p.x, p.y);
  }

  onPointerUp(event, cancelled) {
    if ( this.drag ) {
      if ( event.pointerId !== this.drag.pointerId ) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      return this.finishDrag(event, cancelled);
    }
    // A normal Foundry token drag on this device ends near the edge -> hand it over.
    if ( cancelled || !this.isActive() ) return;
    const dragged = canvas.tokens?._draggedToken;
    if ( dragged?.document ) this.maybeHandoff(event, dragged.document.id);
  }

  /** Continue a handed-over token drag on this device with a lightweight preview. */
  startDrag(token, pointerId, point) {
    this.handoff = null;
    const ghost = new PIXI.Container();
    const w = token.w, h = token.h;
    const texture = token.texture ?? token.mesh?.texture;
    if ( texture ) {
      const sprite = new PIXI.Sprite(texture);
      sprite.anchor.set(0.5);
      sprite.width = w;
      sprite.height = h;
      ghost.addChild(sprite);
    }
    const ring = new PIXI.Graphics();
    ring.lineStyle(Math.max(2, w / 30), foundry.utils.Color.from(game.user.color).valueOf(), 1);
    ring.drawRoundedRect(-w / 2, -h / 2, w, h, Math.min(w, h) / 8);
    ghost.addChild(ring);
    ghost.alpha = 0.8;
    ghost.position.set(point.x, point.y);
    canvas.controls.addChild(ghost);
    this.drag = { token, ghost, pointerId, point };
  }

  finishDrag(event, cancelled) {
    const { token, ghost, point } = this.drag;
    this.drag = null;
    ghost.destroy({ children: true });
    if ( cancelled || !token?.document || token.destroyed ) return;
    let position = { x: point.x - token.w / 2, y: point.y - token.h / 2 };
    if ( !event.shiftKey ) {
      try {
        position = token.getSnappedPosition(position);
      } catch(err) {
        console.warn(`${MODULE_ID} | Could not snap token position`, err);
      }
    }
    this.maybeHandoff(event, token.document.id);
    this.commitMove(token.document, position);
  }

  cancelDrag() {
    if ( !this.drag ) return;
    try {
      this.drag.ghost.destroy({ children: true });
    } catch(err) { /* canvas already gone */ }
    this.drag = null;
  }

  async commitMove(doc, position) {
    const update = { x: Math.round(position.x), y: Math.round(position.y) };
    if ( doc.canUserModify(game.user, "update") ) return doc.update(update);
    if ( !game.users.activeGM ) return ui.notifications.warn(t("Notify.NoGM"));
    this.emit({ type: "moveToken", sceneId: doc.parent.id, tokenId: doc.id, ...update });
  }

  /** GM: move a token for a table device that does not own it (only right after a handoff). */
  onMoveToken(msg) {
    if ( !game.user.isActiveGM ) return;
    if ( !this.layout.devices?.[msg.from]?.enabled ) return;
    const handedOver = this.recentHandoffs.get(msg.tokenId);
    if ( !handedOver || (performance.now() - handedOver > 60000) ) return;
    const doc = game.scenes.get(msg.sceneId)?.tokens.get(msg.tokenId);
    if ( doc && Number.isFinite(msg.x) && Number.isFinite(msg.y) ) doc.update({ x: msg.x, y: msg.y });
  }

  /* -------------------------------------------- */
  /*  Socket                                      */
  /* -------------------------------------------- */

  onSocket(msg) {
    if ( !msg?.type || (msg.from === game.user.id) ) return;
    switch ( msg.type ) {
      case "info":
        return this.storeInfo(msg.from, msg.info);
      case "requestInfo":
        return this.sendInfo();
      case "view":
        return this.onRemoteView(msg);
      case "requestView": {
        const view = this.views.get(msg.sceneId);
        if ( !view || !(game.user.isGM || this.isActive()) ) return;
        return this.emit({ type: "view", sceneId: msg.sceneId, view, order: game.user.isGM ? GM_ORDER : this.myOrder() });
      }
      case "identify":
        if ( (msg.target === game.user.id) || (msg.target === "all" && this.isEnabled()) ) this.identify();
        return;
      case "calibrate":
        if ( msg.target === game.user.id ) showCalibrate(this);
        return;
      case "setPpmm":
        if ( game.user.isActiveGM && (msg.ppmm > 0) ) this.setDeviceValues(msg.from, { ppmm: msg.ppmm });
        return;
      case "handoff":
        return this.onHandoff(msg);
      case "moveToken":
        return this.onMoveToken(msg);
    }
  }

  identify() {
    const order = this.isEnabled() ? this.myOrder() + 1 : null;
    showIdentify(game.user.name, game.user.color?.css ?? String(game.user.color), order, this.myRect());
  }

  /** GM: show the identification overlay on one device or on all devices. */
  requestIdentify(target = "all") {
    if ( target === game.user.id || (target === "all" && this.isEnabled()) ) this.identify();
    this.emit({ type: "identify", target });
  }

  requestCalibrate(target) {
    if ( target === game.user.id ) return showCalibrate(this);
    this.emit({ type: "calibrate", target });
  }

  requestInfo() {
    this.sendInfo();
    this.emit({ type: "requestInfo" });
  }
}

function sameView(a, b) {
  return Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01 && Math.abs(a.k - b.k) < 1e-6 * b.k;
}
