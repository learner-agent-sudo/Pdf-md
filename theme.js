// Light / dark theme.
//
// Loaded as a classic, non-deferred script in <head> so the saved choice is
// applied before the first paint (no flash of the wrong theme). It must stay
// a separate file: the page's CSP forbids inline scripts.
//
// With no saved choice the page follows the operating system setting; the
// header button stores an explicit "light" or "dark" in localStorage.
(function () {
  "use strict";
  var KEY = "theme";
  var root = document.documentElement;
  var media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

  function saved() {
    try {
      var v = localStorage.getItem(KEY);
      return v === "light" || v === "dark" ? v : null;
    } catch (e) {
      return null; // storage blocked (private mode, file://, etc.)
    }
  }

  function effective() {
    return saved() || (media && media.matches ? "dark" : "light");
  }

  function apply() {
    var theme = effective();
    root.setAttribute("data-theme", theme);
    var btn = document.getElementById("theme-toggle");
    if (btn) {
      var next = theme === "dark" ? "light" : "dark";
      btn.setAttribute("aria-label", "Switch to " + next + " mode");
      btn.setAttribute("title", "Switch to " + next + " mode");
    }
  }

  apply();

  // Follow the OS setting live, unless the user picked a theme explicitly.
  if (media) {
    var onChange = function () { if (!saved()) apply(); };
    if (media.addEventListener) media.addEventListener("change", onChange);
    else if (media.addListener) media.addListener(onChange);
  }

  document.addEventListener("DOMContentLoaded", function () {
    var btn = document.getElementById("theme-toggle");
    if (!btn) return;
    apply();
    btn.addEventListener("click", function () {
      var next = effective() === "dark" ? "light" : "dark";
      try { localStorage.setItem(KEY, next); } catch (e) { /* not persisted */ }
      apply();
    });
  });
})();
