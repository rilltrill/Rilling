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
      <strong>On iPhone or iPad, install Rilling first:</strong> tap Share, then{' '}
      <strong>Add to Home Screen</strong>, and open it from its new icon. Runs added here in the
      browser do not carry over, and the browser may clear them after a week without a visit.
    </p>
  );
}
