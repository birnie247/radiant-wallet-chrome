// The theme chosen in Settings, before the first paint. The setting itself is
// in extension storage, which cannot be read this early; src/lib/display.ts
// keeps this copy of it in the popup's own localStorage.
//
// A file, not an inline script: extension pages refuse inline scripts.
(function () {
  try {
    var theme = localStorage.getItem("rxd.display.theme");
    if (theme === "dark" || theme === "light") {
      document.documentElement.setAttribute("data-theme", theme);
    }
  } catch (e) {
    /* no storage: the browser's own setting holds */
  }
})();
