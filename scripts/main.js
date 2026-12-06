import { MODULE_ID, t } from "./constants.js";
import { registerSettings } from "./settings.js";
import { TableDevice } from "./device.js";
import { LayoutEditor } from "./editor.js";
import { OwnershipSync } from "./ownership.js";

let device = null;

Hooks.once("init", () => {
  device = new TableDevice();
  registerSettings(() => device);
  device.install();
  const ownership = new OwnershipSync();
  ownership.install();
  game.modules.get(MODULE_ID).api = {
    device,
    ownership,
    openEditor: () => LayoutEditor.open(),
    LayoutEditor
  };
});

Hooks.once("ready", () => device.onReady());

Hooks.on("getSceneControlButtons", controls => {
  if ( !game.user.isGM ) return;
  const tokens = controls.tokens ?? controls.token;
  if ( !tokens?.tools ) return;
  tokens.tools.multiScreenTable = {
    name: "multiScreenTable",
    title: t("Controls.Editor"),
    icon: "fa-solid fa-table-cells-large",
    order: Object.keys(tokens.tools).length,
    button: true,
    visible: true,
    onChange: () => LayoutEditor.open()
  };
});
