import { MODULE_ID } from "./constants.js";
import { LayoutEditor } from "./editor.js";

export function registerSettings(getDevice) {
  game.settings.register(MODULE_ID, "layout", {
    scope: "world",
    config: false,
    type: Object,
    default: { devices: {} },
    onChange: () => getDevice()?.onLayoutChange()
  });

  game.settings.registerMenu(MODULE_ID, "layoutEditor", {
    name: "MST.Settings.Editor.Name",
    label: "MST.Settings.Editor.Label",
    hint: "MST.Settings.Editor.Hint",
    icon: "fa-solid fa-table-cells-large",
    type: LayoutEditor,
    restricted: true
  });

  game.settings.register(MODULE_ID, "mmPerGrid", {
    name: "MST.Settings.MmPerGrid.Name",
    hint: "MST.Settings.MmPerGrid.Hint",
    scope: "world",
    config: true,
    type: Number,
    default: 25.4
  });

  game.settings.register(MODULE_ID, "handoffWindow", {
    name: "MST.Settings.HandoffWindow.Name",
    hint: "MST.Settings.HandoffWindow.Hint",
    scope: "world",
    config: true,
    type: Number,
    default: 2500
  });

  game.settings.register(MODULE_ID, "handoffRadius", {
    name: "MST.Settings.HandoffRadius.Name",
    hint: "MST.Settings.HandoffRadius.Hint",
    scope: "world",
    config: true,
    type: Number,
    default: 60
  });

  game.settings.register(MODULE_ID, "disableEdgePan", {
    name: "MST.Settings.DisableEdgePan.Name",
    hint: "MST.Settings.DisableEdgePan.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });
}
