import { isIOS, isInstalled } from '../data/platform';

/**
 * Whether this iPhone or iPad page is clearly showing inside another app (a link tapped in a
 * social or chat app) rather than in a browser. Those views cannot add anything to the Home
 * Screen. Safari and the other browsers all say "Safari/" in how they introduce themselves; the
 * views inside apps either leave that out or add the app's own name.
 *
 * Apps that borrow Safari's own view cannot be told apart this way, so the hint carries a general
 * sentence for them as well.
 */
export function isInsideAnotherApp(userAgent: string): boolean {
  return (
    !/Safari\//.test(userAgent) ||
    /FBAN|FBAV|FB_IAB|Instagram|Line\/|MicroMessenger|Snapchat|Twitter|LinkedInApp|Pinterest|TikTok|musical_ly|WhatsApp|GSA\//.test(
      userAgent,
    )
  );
}

/**
 * iPhones keep a web app installed on the home screen completely apart from the same page in
 * Safari: separate storage, separate Strava sign-in. Whatever is added in Safari does not come
 * along when the app is installed afterwards, and Safari may clear a site's data after a week
 * without a visit. So on iOS the advice is: install first, then add runs.
 *
 * The steps are worded to be right on every iOS version: up to iOS 18 the Share button is on
 * screen; from iOS 26 it sits behind the "···" button, and "Add to Home Screen" may be further
 * down the list under "View More".
 */
export function InstallHint() {
  if (!isIOS() || isInstalled()) return null;
  const elsewhere = isInsideAnotherApp(navigator.userAgent);
  return (
    <p className="note install-hint">
      <strong>On iPhone or iPad, install Rilling first{elsewhere ? '.' : ':'}</strong>{' '}
      {elsewhere && (
        <>
          This page is open inside another app, which cannot do that.{' '}
          <strong>Open this page in Safari first</strong>, then{' '}
        </>
      )}
      tap <strong>Share</strong> (if you see no Share button, tap <strong>···</strong> first), then{' '}
      <strong>Add to Home Screen</strong> (under &ldquo;View More&rdquo; if it is not in the list),
      and open Rilling from its new icon.{' '}
      {!elsewhere && 'If you got here from another app, open this page in Safari first. '}
      Runs added here in the browser do not carry over, and the browser may clear them after a week
      without a visit.
    </p>
  );
}
