// Better Piano — theme (dark / light / auto), shared by every page.
// Load it in <head> right after style.css so the theme is applied before the first paint.
// Choice is stored in localStorage ("dark" | "light" | "auto"); BP_THEME.set(choice) changes it.
(function () {
  var KEY = "betterPiano.theme.v1";
  var mq = window.matchMedia ? window.matchMedia("(prefers-color-scheme: light)") : null;

  var CSS = [
    // Dark is the original look; these variables are only used by the new menu settings block.
    ':root{--bp-field-bg:#000;--bp-field-fg:#fff;--bp-page-bg:#0a0b0d}',
    'html[data-theme="dark"]{color-scheme:dark}',

    'html[data-theme="light"]{color-scheme:light;',
    '  --text:#15171c;--text-dim:#4b5262;--text-faint:#7b8394;',
    '  --panel:#ffffff;--panel-line:rgba(21,23,28,.14);--panel-hover:rgba(21,23,28,.06);',
    '  --navy:#2f5fd0;--navy-soft:rgba(47,95,208,.12);',
    '  --bp-field-bg:#ffffff;--bp-field-fg:#15171c;--bp-page-bg:#f2f3f7}',

    'html[data-theme="light"] body{background:var(--bp-page-bg)!important;color:var(--text)!important}',
    'html[data-theme="light"] h1,html[data-theme="light"] h2,html[data-theme="light"] h3{color:var(--text)}',
    'html[data-theme="light"] h1 span{color:var(--navy)}',
    'html[data-theme="light"] .menu-hero p,html[data-theme="light"] .lib-intro,html[data-theme="light"] .menu-card-desc{color:var(--text-dim)!important}',

    // cards (menu, library, FAQ)
    'html[data-theme="light"] .menu-card,html[data-theme="light"] .midi-card,html[data-theme="light"] .faq-item,html[data-theme="light"] .faq-cta{',
    '  background:#fff!important;border-color:var(--panel-line)!important;color:var(--text)!important}',
    'html[data-theme="light"] .faq-a code,html[data-theme="light"] .faq-chan{background:rgba(21,23,28,.08)!important}',
    'html[data-theme="light"] .nav-link,html[data-theme="light"] button.ghost,html[data-theme="light"] a.ghost{color:var(--text-dim)!important}',

    // player menu
    'html[data-theme="light"] #ui{background:#fff!important;color:var(--text)!important;border-color:var(--panel-line)!important}',
    'html[data-theme="light"] #ui .panel{background:#f7f8fb!important;border-color:var(--panel-line)!important;color:var(--text)!important}',
    'html[data-theme="light"] #ui .panel-title,html[data-theme="light"] #ui .label{color:var(--text-dim)!important}',
    'html[data-theme="light"] #panelSearch{background:#fff!important;border-color:rgba(21,23,28,.25)!important}',

    // form fields (not sliders / checkboxes / colors)
    'html[data-theme="light"] select,',
    'html[data-theme="light"] textarea,',
    'html[data-theme="light"] input:not([type=range]):not([type=checkbox]):not([type=radio]):not([type=color]):not([type=file]){',
    '  background:#fff!important;color:#15171c!important;border:1px solid rgba(21,23,28,.25)!important}',
  ].join("\n");

  function stored() {
    try { var v = localStorage.getItem(KEY); if (v === "dark" || v === "light" || v === "auto") return v; } catch (e) {}
    return "dark"; // the site was dark before themes existed
  }
  function resolve(choice) {
    if (choice === "auto") return (mq && mq.matches) ? "light" : "dark";
    return choice;
  }
  function apply(choice) {
    var theme = resolve(choice);
    var root = document.documentElement;
    root.setAttribute("data-theme", theme);
    root.setAttribute("data-theme-choice", choice);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "light" ? "#f2f3f7" : "#0a0b0d");
  }

  var style = document.createElement("style");
  style.id = "bpThemeStyle";
  style.textContent = CSS;
  (document.head || document.documentElement).appendChild(style);

  apply(stored());
  document.addEventListener("DOMContentLoaded", function () { apply(stored()); });
  if (mq && mq.addEventListener) mq.addEventListener("change", function () { if (stored() === "auto") apply("auto"); });
  window.addEventListener("storage", function (e) { if (e.key === KEY) apply(stored()); }); // other tab changed it

  window.BP_THEME = {
    get: stored,
    set: function (choice) {
      if (choice !== "dark" && choice !== "light" && choice !== "auto") return;
      try { localStorage.setItem(KEY, choice); } catch (e) {}
      apply(choice);
    },
  };
})();
