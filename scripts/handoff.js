import { MODULE_ID, t } from "./constants.js";

/** How far from the screen edge (mm) a release counts as "leaving the device". */
const EDGE_MM = 15;
/** Waypoint fields that are sent to TokenDocument#move. */
const WAYPOINT_FIELDS = ["x", "y", "elevation", "width", "height", "shape", "action", "snapped", "explicit", "checkpoint"];

function cleanWaypoint(w) {
  const out = {};
  for ( const key of WAYPOINT_FIELDS ) if ( w[key] !== undefined ) out[key] = foundry.utils.deepClone(w[key]);
  return out;
}

/**
 * Carries a token drag across device borders.
 *
 * A drag that is released near the edge of a table device is not dropped. It is "held": the token keeps its
 * drag preview and ruler, and the planned path is offered to the other devices. If a neighbouring device is
 * touched near that point within the handoff time, it takes over the drag and continues the same path (with
 * Foundry's ruler shown on all clients). The movement is only applied once the token is finally released away
 * from an edge, or when nobody continued in time.
 *
 * Terms: the "holder" is the device that currently owns a held drag; "pending" is an offer received from another
 * device; "drag" is a continued drag running on this device.
 */
export class TokenHandoff {
  carry = null;
  pending = null;
  drag = null;
  lastPointer = null;
  recentHandoffs = new Map();
  #broadcastPlanned = foundry.utils.throttle((tokenId, pm) => {
    game.user.broadcastActivity({ plannedMovements: { [tokenId]: pm } });
  }, 100);

  constructor(device) {
    this.device = device;
  }

  get windowMs() {
    return game.settings.get(MODULE_ID, "handoffWindow");
  }

  /* -------------------------------------------- */
  /*  Setup                                       */
  /* -------------------------------------------- */

  install() {
    const self = this;
    const proto = foundry.canvas.placeables.Token.prototype;

    // Keep Foundry's own drag alive ("released" state) when it ends at the screen edge.
    const shouldPrevent = proto._shouldPreventDragLeftDrop;
    proto._shouldPreventDragLeftDrop = function(event) {
      if ( self.holdNativeDrag(this, event) ) return true;
      return shouldPrevent.call(this, event);
    };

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
    Hooks.on("canvasTearDown", () => this.reset());
  }

  reset() {
    clearTimeout(this.carry?.timer);
    this.#destroyGhost(this.carry?.ghost);
    this.#destroyGhost(this.drag?.ghost);
    this.carry = null;
    this.pending = null;
    this.drag = null;
  }

  /* -------------------------------------------- */
  /*  Helpers                                     */
  /* -------------------------------------------- */

  nearEdge(x, y) {
    if ( !Number.isFinite(x) || !Number.isFinite(y) ) return false;
    const margin = Math.max(24, EDGE_MM * this.device.myRect().ppmm);
    return (x < margin) || (y < margin) || (x > window.innerWidth - margin) || (y > window.innerHeight - margin);
  }

  #toScene(x, y) {
    const p = canvas.canvasCoordinatesFromClient({ x, y });
    return { x: p.x, y: p.y };
  }

  /** A waypoint for the token with its centre at the given scene point. */
  #waypointAt(token, point, previous, snap = true) {
    const doc = token.document;
    const base = {
      x: point.x - token.w / 2, y: point.y - token.h / 2,
      elevation: previous?.elevation ?? doc.elevation,
      width: previous?.width ?? doc.width, height: previous?.height ?? doc.height,
      shape: previous?.shape ?? doc.shape
    };
    let snapped = false;
    if ( snap && !canvas.grid.isGridless ) {
      try {
        const s = doc.getSnappedPosition(base);
        base.x = s.x;
        base.y = s.y;
        snapped = true;
      } catch(err) { /* keep unsnapped */ }
    }
    base.x = Math.round(base.x);
    base.y = Math.round(base.y);
    return { ...base, action: previous?.action ?? doc.movementAction, snapped, explicit: true, checkpoint: true };
  }

  /** Show the ruler for a planned path on this client and on all other clients. */
  #showPlanned(token, path) {
    try {
      const doc = token.document;
      const foundPath = doc.getCompleteMovementPath(token.createTerrainMovementPath(path.map(cleanWaypoint), { preview: true }));
      const history = doc.movementHistory;
      const combined = [...history, ...foundPath];
      const measurement = token.measureMovementPath(combined, { preview: true });
      for ( let i = history.length; i < combined.length; i++ ) {
        combined[i].cost = measurement.waypoints[i]?.backward?.cost ?? 0;
      }
      const origin = foundPath[0];
      origin.action = history.at(-1)?.action ?? origin.action;
      Object.assign(origin, { terrain: null, snapped: false, explicit: false, checkpoint: true, cost: 0 });
      const pm = { foundPath, unreachableWaypoints: [], history, hidden: false, searching: false };
      token._plannedMovement[game.user.id] = pm;
      token.renderFlags.set({ refreshRuler: true, refreshState: true });
      if ( game.user.hasPermission("SHOW_RULER") ) this.#broadcastPlanned(doc.id, pm);
    } catch(err) {
      console.warn(`${MODULE_ID} | Could not show the movement ruler`, err);
    }
  }

  #clearPlanned(token) {
    if ( !token || token.destroyed ) return;
    if ( game.user.id in (token._plannedMovement ?? {}) ) {
      delete token._plannedMovement[game.user.id];
      token.renderFlags.set({ refreshRuler: true, refreshState: true });
    }
    this.#broadcastPlanned(token.document.id, null);
  }

  #createGhost(token, point) {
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
    return ghost;
  }

  #destroyGhost(ghost) {
    try {
      ghost?.destroy({ children: true });
    } catch(err) { /* canvas already gone */ }
  }

  /* -------------------------------------------- */
  /*  Holding a drag at the edge                  */
  /* -------------------------------------------- */

  /** Patched Token#_shouldPreventDragLeftDrop: hold a native Foundry drag released at the screen edge. */
  holdNativeDrag(token, event) {
    if ( !this.device.isActive() || event.interactionData?.dropped ) return false;
    const contexts = event.interactionData?.contexts ?? {};
    const context = contexts[token.document.id];
    if ( !context || (Object.keys(contexts).length !== 1) ) return false;
    const x = event.clientX ?? event.client?.x;
    const y = event.clientY ?? event.client?.y;
    if ( !this.nearEdge(x, y) ) return false;
    this.#hold({ token, native: true, path: context.foundPath.map(cleanWaypoint), point: this.#toScene(x, y) });
    return true;
  }

  /** Start holding a drag on this device and offer it to the others. */
  #hold({ token, native, path, point, ghost = null }) {
    if ( this.carry ) this.#releaseCarry(false);
    const carry = { tokenId: token.document.id, sceneId: canvas.scene.id, native, path, point, ghost };
    carry.timer = setTimeout(() => this.#commitCarry(carry), this.windowMs);
    this.carry = carry;
    this.device.emit({ type: "handoff", sceneId: carry.sceneId, tokenId: carry.tokenId, point, path });
  }

  /** Nobody continued: apply the held movement. */
  #commitCarry(carry) {
    if ( this.carry !== carry ) return;
    this.carry = null;
    this.device.emit({ type: "carryEnd", tokenId: carry.tokenId });
    const token = canvas.tokens?.get(carry.tokenId);
    if ( !token ) return this.#destroyGhost(carry.ghost);
    if ( carry.native ) {
      const mim = token.mouseInteractionManager;
      if ( (canvas.tokens._draggedToken === token) && mim?.interactionData?.released ) token._triggerDragLeftDrop();
      return;
    }
    this.#destroyGhost(carry.ghost);
    this.#commitPath(token, carry.path);
  }

  /** Stop holding without moving (another device took over, or the drag was resumed here). */
  #releaseCarry(cancelNative) {
    const carry = this.carry;
    if ( !carry ) return;
    this.carry = null;
    clearTimeout(carry.timer);
    const token = canvas.tokens?.get(carry.tokenId);
    if ( carry.native ) {
      if ( cancelNative && token && (canvas.tokens._draggedToken === token) ) {
        const mim = token.mouseInteractionManager;
        mim.interactionData.cancelled = true;
        mim.cancel();
      }
    }
    else {
      this.#destroyGhost(carry.ghost);
      if ( cancelNative ) this.#clearPlanned(token);
    }
  }

  /* -------------------------------------------- */
  /*  Socket                                      */
  /* -------------------------------------------- */

  onHandoff(msg) {
    if ( game.user.isGM && this.device.layout.devices?.[msg.from]?.enabled ) {
      this.recentHandoffs.set(msg.tokenId, performance.now());
    }
    // Another device holds this token now; drop an older hold of our own.
    if ( this.carry?.tokenId === msg.tokenId ) this.#releaseCarry(false);
    if ( !this.device.isActive() || (canvas.scene.id !== msg.sceneId) ) return;
    this.pending = { ...msg, holder: msg.from, expires: performance.now() + this.windowMs };
  }

  /** Another device continued a drag that we are holding. */
  onCarryTake(msg) {
    if ( game.user.isGM ) this.recentHandoffs.set(msg.tokenId, performance.now());
    if ( this.pending?.tokenId === msg.tokenId ) this.pending = null;
    if ( this.carry?.tokenId === msg.tokenId ) this.#releaseCarry(true);
  }

  onCarryEnd(msg) {
    if ( this.pending?.tokenId === msg.tokenId ) this.pending = null;
  }

  /* -------------------------------------------- */
  /*  Pointer handling                            */
  /* -------------------------------------------- */

  onPointerDown(event) {
    if ( this.drag || !this.device.isActive() ) return;
    if ( !(event.target instanceof HTMLCanvasElement) || (event.button !== 0) ) return;

    // Touching this device again while it holds a native drag: let Foundry continue it here.
    if ( this.carry?.native ) {
      this.device.emit({ type: "carryEnd", tokenId: this.carry.tokenId });
      clearTimeout(this.carry.timer);
      this.carry = null;
      return;
    }

    // Touching a held custom drag of our own: pick it up again.
    if ( this.carry ) {
      const carry = this.carry;
      const token = canvas.tokens?.get(carry.tokenId);
      const p = this.#toScene(event.clientX, event.clientY);
      if ( token && this.#withinRadius(p, carry.point) ) {
        clearTimeout(carry.timer);
        this.carry = null;
        this.device.emit({ type: "carryEnd", tokenId: carry.tokenId });
        event.preventDefault();
        event.stopImmediatePropagation();
        return this.#startDrag(token, event.pointerId, p, carry.path, carry.ghost);
      }
      return;
    }

    // A neighbour offered a drag: continue it here.
    const pending = this.pending;
    if ( !pending ) return;
    if ( performance.now() > pending.expires ) {
      this.pending = null;
      return;
    }
    const token = canvas.tokens?.get(pending.tokenId);
    if ( !token ) return;
    const p = this.#toScene(event.clientX, event.clientY);
    if ( !this.#withinRadius(p, pending.point) ) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    this.pending = null;
    this.device.emit({ type: "carryTake", sceneId: pending.sceneId, tokenId: pending.tokenId });
    this.#startDrag(token, event.pointerId, p, pending.path);
  }

  #withinRadius(p, q) {
    const k = this.device.myRect().ppmm / canvas.stage.scale.x;   // scene px per mm
    return (Math.hypot(p.x - q.x, p.y - q.y) / k) <= game.settings.get(MODULE_ID, "handoffRadius");
  }

  onPointerMove(event) {
    this.lastPointer = { x: event.clientX, y: event.clientY };
    if ( !this.drag || (event.pointerId !== this.drag.pointerId) ) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const drag = this.drag;
    drag.point = this.#toScene(event.clientX, event.clientY);
    drag.ghost.position.set(drag.point.x, drag.point.y);
    drag.path = this.#pathTo(drag, drag.point);
    this.#showPlanned(drag.token, drag.path);
  }

  onPointerUp(event, cancelled) {
    if ( this.drag ) {
      if ( event.pointerId !== this.drag.pointerId ) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      return this.#finishDrag(event, cancelled);
    }

    // iOS may report a finger that slides off the screen as "cancelled". Treat it like a release at the edge.
    if ( !cancelled || !this.device.isActive() ) return;
    const token = canvas.tokens?._draggedToken;
    const last = this.lastPointer;
    if ( !token || !last || !this.nearEdge(last.x, last.y) ) return;
    const mim = token.mouseInteractionManager;
    const context = mim?.interactionData?.contexts?.[token.document.id];
    if ( !context ) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    mim.interactionData.released = true;
    this.#hold({ token, native: true, path: context.foundPath.map(cleanWaypoint), point: this.#toScene(last.x, last.y) });
  }

  /* -------------------------------------------- */
  /*  Continued drag on this device               */
  /* -------------------------------------------- */

  #startDrag(token, pointerId, point, basePath, ghost = null) {
    // The last waypoint of the offered path is just where the finger left the other screen.
    const base = basePath.length > 1 ? basePath.slice(0, -1) : basePath.slice();
    const drag = { token, pointerId, point, base, ghost: ghost ?? this.#createGhost(token, point) };
    drag.ghost.position.set(point.x, point.y);
    drag.path = this.#pathTo(drag, point);
    this.drag = drag;
    this.#showPlanned(token, drag.path);
  }

  #pathTo(drag, point) {
    const previous = drag.base.at(-1);
    return [...drag.base, this.#waypointAt(drag.token, point, previous)];
  }

  #finishDrag(event, cancelled) {
    const drag = this.drag;
    this.drag = null;
    const { token } = drag;
    if ( !token?.document || token.destroyed ) return this.#destroyGhost(drag.ghost);
    if ( cancelled && !this.nearEdge(this.lastPointer?.x, this.lastPointer?.y) ) {
      this.#destroyGhost(drag.ghost);
      return this.#clearPlanned(token);
    }
    const x = cancelled ? this.lastPointer.x : event.clientX;
    const y = cancelled ? this.lastPointer.y : event.clientY;
    const point = this.#toScene(x, y);
    const path = this.#pathTo(drag, point);

    // Released at the edge again: hold it and offer it to the next device.
    if ( this.nearEdge(x, y) ) {
      drag.ghost.position.set(point.x, point.y);
      this.#showPlanned(token, path);
      return this.#hold({ token, native: false, path, point, ghost: drag.ghost });
    }

    this.#destroyGhost(drag.ghost);
    this.#commitPath(token, path);
  }

  /** Apply a planned path as one Foundry movement (with ruler, walls and movement history). */
  async #commitPath(token, path) {
    this.#clearPlanned(token);
    const doc = token.document;
    const waypoints = path.slice(1).map(cleanWaypoint);
    if ( !waypoints.length ) return;
    if ( doc.canUserModify(game.user, "update") ) {
      const constrainOptions = token._getDragConstrainOptions?.() ?? {};
      return doc.move(waypoints, { method: "dragging", constrainOptions });
    }
    if ( !game.users.activeGM ) return ui.notifications.warn(t("Notify.NoGM"));
    this.device.emit({ type: "moveToken", sceneId: doc.parent.id, tokenId: doc.id, waypoints });
  }

  /** GM: move a token for a table device that does not own it (only right after a handoff). */
  onMoveToken(msg) {
    if ( !game.user.isActiveGM ) return;
    if ( !this.device.layout.devices?.[msg.from]?.enabled ) return;
    const handedOver = this.recentHandoffs.get(msg.tokenId);
    if ( !handedOver || (performance.now() - handedOver > 60000) ) return;
    const doc = game.scenes.get(msg.sceneId)?.tokens.get(msg.tokenId);
    if ( !doc || !Array.isArray(msg.waypoints) || !msg.waypoints.length ) return;
    doc.move(msg.waypoints.map(cleanWaypoint), { method: "dragging" });
  }
}
