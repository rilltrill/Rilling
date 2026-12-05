import { isIOS, isInstalled } from '../data/platform';

/**
 * iPhones keep a web app installed on the home screen completely apart from the same page in
 * Safari: separate storage, separate Strava sign-in. Whatever is added in Safari does not come
 * along when the app is installed afterwards, and Safari may clear a site's data after a week
 * without a visit. So on iOS the advice is: install first, then add runs.
 */
export function InstallHint() {
  if (!isIOS() || isInstalled()) return null;
  return (
    <p className="note install-hint">
      <strong>On iPhone or iPad, install Rilling first.</strong> Tap the Share button, choose{' '}
      <strong>Add to Home Screen</strong> (leave &ldquo;Open as Web App&rdquo; switched on) and open
      Rilling from its new icon before adding runs. The installed app keeps its own data: runs added
      here in the browser stay in the browser, which may clear them after a week or so without a
      visit.
    </p>
  );
}
