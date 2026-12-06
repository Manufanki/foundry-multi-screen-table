import { t } from "./constants.js";
import * as L from "./layout.js";

const CARD_W = 85.6;   // ISO/IEC 7810 ID-1 (credit card, ID card) in mm
const CARD_H = 53.98;

function overlay(className) {
  document.querySelector(`.mst-overlay.${className}`)?.remove();
  const el = document.createElement("div");
  el.className = `mst-overlay ${className}`;
  document.body.appendChild(el);
  return el;
}

/** Big label so the GM can see which physical device is which. */
export function showIdentify(name, color, order, rect) {
  const el = overlay("mst-identify");
  el.style.setProperty("--mst-color", color || "#ff6400");
  const size = rect ? `${Math.round(rect.w)} × ${Math.round(rect.h)} mm` : "";
  el.innerHTML = `
    <div class="mst-identify-number">${order ?? "–"}</div>
    <div class="mst-identify-name">${foundry.utils.escapeHTML(name)}</div>
    <div class="mst-identify-size">${window.innerWidth} × ${window.innerHeight} px · ${size}</div>
    <div class="mst-identify-hint">${t("Overlay.TapToClose")}</div>`;
  const close = () => el.remove();
  el.addEventListener("pointerdown", close);
  setTimeout(close, 6000);
}

/** Calibration: the user adjusts a box until it matches a real credit/ID card held against the screen. */
export function showCalibrate(device) {
  let ppmm = L.ppmmOf(device.record) || L.guessPpmm();
  const el = overlay("mst-calibrate");
  el.innerHTML = `
    <div class="mst-cal-text">${t("Overlay.CalibrateHint")}</div>
    <div class="mst-cal-card"></div>
    <div class="mst-cal-ruler"><span>100 mm</span></div>
    <div class="mst-cal-value"></div>
    <div class="mst-cal-buttons">
      <button type="button" data-f="0.98">−−</button>
      <button type="button" data-f="0.998">−</button>
      <button type="button" data-f="1.002">+</button>
      <button type="button" data-f="1.02">++</button>
    </div>
    <div class="mst-cal-buttons">
      <button type="button" data-act="cancel">${t("Overlay.Cancel")}</button>
      <button type="button" data-act="save">${t("Overlay.Save")}</button>
    </div>`;
  const card = el.querySelector(".mst-cal-card");
  const ruler = el.querySelector(".mst-cal-ruler");
  const value = el.querySelector(".mst-cal-value");
  const update = () => {
    card.style.width = `${CARD_W * ppmm}px`;
    card.style.height = `${CARD_H * ppmm}px`;
    ruler.style.width = `${100 * ppmm}px`;
    const diag = L.diagonalInches({ sw: screen.width, sh: screen.height, ppmm });
    value.textContent = `${ppmm.toFixed(3)} px/mm · ${(ppmm * 25.4).toFixed(1)} CSS-ppi · ${diag?.toFixed(1) ?? "?"}″`;
  };
  el.addEventListener("click", event => {
    const button = event.target.closest("button");
    if ( !button ) return;
    if ( button.dataset.f ) {
      ppmm *= Number(button.dataset.f);
      return update();
    }
    if ( button.dataset.act === "save" ) device.savePpmm(ppmm);
    el.remove();
  });
  update();
}
