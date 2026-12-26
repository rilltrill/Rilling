import { Capacitor } from '@capacitor/core';

/**
 * Whether this is the app from the App Store or TestFlight (the web app inside its native shell,
 * see capacitor.config.ts) rather than the site in a browser or installed from one.
 */
export function isNative(): boolean {
  if (!Capacitor.isNativePlatform()) return false;
  // The app serves its pages from an address of its own. Another app's built-in browser can
  // look like a native shell to the check above while showing the website; that is no app.
  // (localhost: the shell on Android, and pages served to the Simulator from the same Mac.
  // Pages served to a real iPhone from a development machine come from that machine's network
  // address and count as the website here: to try Apple Health on a phone, build the pages
  // into the app with `npx cap sync`.)
  return location.protocol === 'capacitor:' || location.hostname === 'localhost';
}

/** iPhones and iPads. (An iPad introduces itself as a Mac, but no Mac has a touch screen.) */
export function isIOS(): boolean {
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

/**
 * Whether the app runs as an installed app (opened from the home screen or dock) rather than in a
 * browser tab. iOS versions disagree about which of these signals they set, so any of them counts.
 */
export function isInstalled(): boolean {
  if (isNative()) return true;
  if ((navigator as Navigator & { standalone?: boolean }).standalone === true) return true;
  if (typeof matchMedia !== 'function') return false;
  return ['standalone', 'fullscreen', 'minimal-ui'].some(
    (mode) => matchMedia(`(display-mode: ${mode})`).matches,
  );
}

/**
 * Whether the cards sit in a column at the side of the map (tablets, phones held sideways,
 * computers) rather than over it. The same number is in src/app/app.css.
 */
export function isWideLayout(): boolean {
  return window.innerWidth >= 700;
}
