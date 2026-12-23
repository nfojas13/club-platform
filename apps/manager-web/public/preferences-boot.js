// Runs before the first paint, so a dark or Filipino screen does not start light or marked English.
// A classic script cannot import the app, so it repeats the rules of src/preferences (theme.ts,
// language.ts). test/boot.test.ts checks that they agree.
/* global document, localStorage, matchMedia, navigator */
(function () {
  var theme, language;
  try {
    theme = localStorage.getItem('club.theme');
    language = localStorage.getItem('club.language');
  } catch {
    // Storage is switched off: follow the device.
  }

  var deviceDark =
    typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
  var dark = theme === 'dark' || (theme !== 'light' && deviceDark);
  document.documentElement.classList.toggle('dark', dark);

  var base = (language || navigator.language || '').split(/[-_]/)[0].toLowerCase();
  document.documentElement.lang = base === 'fil' || base === 'tl' ? 'fil' : 'en';
})();
