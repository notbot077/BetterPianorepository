// Better Piano — hide settings that currently do nothing
//
// Two things happen here:
//
// 1) "Detail" toggles: a few panels have one on/off checkbox followed by a
//    bunch of settings that only matter while that checkbox is in a given
//    state (e.g. "Particles -> Disable", "Saber -> Enable saber",
//    "Watermark -> Enable"). While the feature is off, those follow-up rows
//    are hidden instead of just sitting there doing nothing.
//
// 2) Sheet music mode: drawWaterfall() in script.js returns immediately
//    after drawSheetMusicView() when sheetMusicMode is on, so the piano,
//    particles, saber, wind/magnet/collision physics and the "Effects"/
//    "Physics" panels never get drawn at all in that mode. Their whole
//    panels are hidden while sheet music mode is active.
//
// This only touches display:none/"" on existing elements — it never reads
// or writes any of script.js's state, so it can't get out of sync with
// what's actually being rendered, and it's safe to load before or after
// script.js.
//
// Checkboxes here can change in three ways: the user clicks them (fires
// "change"), a saved-settings/preset restore sets `.checked` directly
// (script.js's setChecked helper — no event), or "Reset to Defaults"
// reloads the page entirely. To stay correct in all three cases without
// hooking into script.js, state is polled on rAF (cheap: a handful of
// boolean reads, and a style write only happens when something actually
// changed).

(function () {
  function $(id) {
    return document.getElementById(id);
  }

  function setVisible(el, visible) {
    if (!el) return;
    const want = visible ? "" : "none";
    if (el.style.display !== want) el.style.display = want;
  }

  // Rows to hide/show together: everything that is a SIBLING of the toggle's
  // row at any nesting level between the toggle and the panel (except the
  // panel title). The toggle's own row — and every wrapper that contains it —
  // always stays visible. (Walking up matters: in "Instrument" the checkbox
  // sits inside a wrapper <div>, and hiding that whole wrapper made the
  // panel empty so the SoundFont could never be turned on.)
  function detailRows(panelId, toggleId) {
    const panel = $(panelId);
    const toggle = $(toggleId);
    if (!panel || !toggle || !panel.contains(toggle)) return null;
    const rows = [];
    let node = toggle.closest("label") || toggle;
    while (node && node !== panel) {
      const parent = node.parentElement;
      if (!parent) break;
      Array.from(parent.children).forEach((el) => {
        if (el !== node && !el.classList.contains("panel-title")) rows.push(el);
      });
      node = parent;
    }
    return { toggle, rows };
  }

  // invertLogic: true for checkboxes phrased as "Disable" (rows show while
  // UNCHECKED); false for checkboxes phrased as "Enable" (rows show while
  // CHECKED).
  function makeDetailWatcher(panelId, toggleId, invertLogic) {
    const found = detailRows(panelId, toggleId);
    if (!found) return () => {};
    const { toggle, rows } = found;
    let last = null;
    return function tick() {
      const on = invertLogic ? !toggle.checked : toggle.checked;
      if (on === last) return;
      last = on;
      rows.forEach((row) => setVisible(row, on));
    };
  }

  const watchers = [
    makeDetailWatcher("particlePanel", "disableParticles", true),
    makeDetailWatcher("saberPanel", "saberEnabled", false),
    makeDetailWatcher("watermarkPanel", "watermarkEnabled", false),
    makeDetailWatcher("instrumentPanel", "useSoundFont", false),
    makeDetailWatcher("handsPanel", "handsEnabled", false),
  ];

  // Whole panels that only matter outside sheet music mode, because
  // drawWaterfall() skips straight past all of them while it's on.
  const SHEET_MUSIC_HIDDEN_PANELS = [
    "particlePanel",
    "pianoPanel",
    "effectsPanel",
    "physicsPanel",
    "windPanel",
    "magnetPanel",
    "collisionPanel",
    "saberPanel",
    "handsPanel",
  ];

  function makeSheetMusicWatcher() {
    const toggle = $("sheetMusicMode");
    const panels = SHEET_MUSIC_HIDDEN_PANELS.map($).filter(Boolean);
    if (!toggle || !panels.length) return () => {};
    let last = null;
    return function tick() {
      const hide = toggle.checked;
      if (hide === last) return;
      last = hide;
      panels.forEach((panel) => setVisible(panel, !hide));
    };
  }

  watchers.push(makeSheetMusicWatcher());

  function tickAll() {
    for (const w of watchers) w();
    requestAnimationFrame(tickAll);
  }

  function init() {
    tickAll();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();