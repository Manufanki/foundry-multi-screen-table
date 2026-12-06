import { MODULE_ID, LAYOUT_HOOK } from "./constants.js";
import * as L from "./layout.js";

/**
 * Gives table devices the ownership they need while they are on the table and restores their previous
 * ownership when they are taken off the table. Runs on the active GM client only.
 *
 * layout.rightsSource:
 *   "players"  (default) Owner of every actor that a (non-table) player owns
 *   "<userId>"           copy the ownership levels of that user (a "template" user)
 *   "none"               do not change ownership
 *
 * World setting "ownershipBackup": { [deviceUserId]: { [actorId]: previousLevel | null } }
 * (null = the device had no explicit level on that actor).
 */
export class OwnershipSync {
  #timer = null;
  #running = false;
  #again = false;

  install() {
    Hooks.on("createActor", () => this.schedule());
    Hooks.on("updateActor", (actor, change) => {
      if ( change && ("ownership" in change) ) this.schedule();
    });
    Hooks.on(LAYOUT_HOOK, () => this.schedule());
    Hooks.once("ready", () => this.schedule());
  }

  schedule() {
    if ( !game.user?.isActiveGM ) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.run(), 400);
  }

  #desiredLevel(actor, source, tableIds) {
    if ( source === "none" ) return undefined;
    if ( source === "players" ) {
      const OWNER = CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER;
      const ownedByPlayer = Object.entries(actor.ownership).some(([userId, level]) => {
        if ( (userId === "default") || tableIds.has(userId) || (level < OWNER) ) return false;
        const user = game.users.get(userId);
        return user && !user.isGM;
      });
      return ownedByPlayer ? OWNER : undefined;
    }
    const level = actor.ownership[source];
    return (level === undefined) || (level < 0) ? undefined : level;
  }

  async run() {
    if ( !game.user.isActiveGM ) return;
    if ( this.#running ) {
      this.#again = true;
      return;
    }
    this.#running = true;
    try {
      await this.#sync();
    } catch(err) {
      console.error(`${MODULE_ID} | Ownership sync failed`, err);
    } finally {
      this.#running = false;
      if ( this.#again ) {
        this.#again = false;
        this.schedule();
      }
    }
  }

  async #sync() {
    const layout = L.getLayout();
    const source = layout.rightsSource ?? "players";
    const original = game.settings.get(MODULE_ID, "ownershipBackup") ?? {};
    const backup = foundry.utils.deepClone(original);
    const onTable = new Set(Object.entries(layout.devices)
      .filter(([id, d]) => d?.enabled && game.users.get(id) && !game.users.get(id).isGM && (id !== source))
      .map(([id]) => id));
    const tableIds = new Set([...onTable, ...Object.keys(backup)]);

    const updates = new Map();
    const set = (actor, path, value) => {
      const update = updates.get(actor.id) ?? { _id: actor.id };
      update[path] = value;
      updates.set(actor.id, update);
    };
    const restore = (actor, userId, level) => {
      const current = actor.ownership[userId];
      if ( level === null ) {
        if ( current !== undefined ) set(actor, `ownership.-=${userId}`, null);
      }
      else if ( current !== level ) set(actor, `ownership.${userId}`, level);
    };

    // Devices that were taken off the table: restore what they had before.
    for ( const userId of Object.keys(backup) ) {
      if ( onTable.has(userId) ) continue;
      for ( const [actorId, level] of Object.entries(backup[userId]) ) {
        const actor = game.actors.get(actorId);
        if ( actor ) restore(actor, userId, level);
      }
      delete backup[userId];
    }

    // Devices on the table: grant the wanted level, remember the previous one.
    for ( const userId of onTable ) {
      const saved = backup[userId] ??= {};
      for ( const actor of game.actors ) {
        const want = this.#desiredLevel(actor, source, tableIds);
        const current = actor.ownership[userId];
        if ( want !== undefined ) {
          if ( !(actor.id in saved) ) saved[actor.id] = current ?? null;
          if ( current !== want ) set(actor, `ownership.${userId}`, want);
        }
        else if ( actor.id in saved ) {
          restore(actor, userId, saved[actor.id]);
          delete saved[actor.id];
        }
      }
    }

    if ( JSON.stringify(backup) !== JSON.stringify(original) ) {
      await game.settings.set(MODULE_ID, "ownershipBackup", backup);
    }
    if ( updates.size ) await Actor.implementation.updateDocuments([...updates.values()]);
  }
}
