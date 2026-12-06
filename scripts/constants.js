export const MODULE_ID = "multi-screen-table";
export const SOCKET = `module.${MODULE_ID}`;
/** Hook fired on every client whenever the stored table layout changes. */
export const LAYOUT_HOOK = "multiScreenTableLayoutChanged";

/** Localize a key of this module. */
export function t(key, data) {
  const k = `MST.${key}`;
  return data ? game.i18n.format(k, data) : game.i18n.localize(k);
}
