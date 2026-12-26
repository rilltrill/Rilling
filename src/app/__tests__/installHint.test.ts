import { describe, expect, it } from 'vitest';
import { isInsideAnotherApp } from '../InstallHint';

/*
 * "Add to Home Screen" exists in Safari (and in the other iPhone browsers), not in the little
 * browser windows inside other apps. The install hint says "open this page in Safari first" only
 * when the page is clearly in such a window; telling a Safari user to go to Safari would be noise.
 */

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';

describe('telling a browser from a window inside another app, on an iPhone or iPad', () => {
  const browsers: [string, string][] = [
    ['Safari on an iPhone', `${IPHONE} Version/18.6 Mobile/15E148 Safari/604.1`],
    // From iOS 26 the "OS 18_6" part no longer changes; the version is in "Version/".
    ['Safari on iOS 27', `${IPHONE} Version/27.2 Mobile/15E148 Safari/604.1`],
    [
      'Safari on an iPad, which introduces itself as a Mac',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15',
    ],
    ['Chrome on an iPhone', `${IPHONE} CriOS/141.0.7390.41 Mobile/15E148 Safari/604.1`],
    ['Firefox on an iPhone', `${IPHONE} FxiOS/143.0 Mobile/15E148 Safari/605.1.15`],
    ['Edge on an iPhone', `${IPHONE} Version/18.0 EdgiOS/140.0.3485.81 Mobile/15E148 Safari/604.1`],
  ];
  for (const [label, userAgent] of browsers) {
    it(`takes ${label} for a browser`, () => {
      expect(isInsideAnotherApp(userAgent)).toBe(false);
    });
  }

  const insideApps: [string, string][] = [
    ['a plain window inside an app', `${IPHONE} Mobile/15E148`],
    [
      'Instagram',
      `${IPHONE} Mobile/15E148 Instagram 400.0.0.20.80 (iPhone15,2; iOS 18_6; en_GB; en; scale=3.00; 1179x2556; 780000000)`,
    ],
    [
      'Facebook',
      `${IPHONE} Mobile/15E148 [FBAN/FBIOS;FBAV/530.0.0.40.110;FBBV/790000000;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/18.6;FBSS/3;FBID/phone;FBLC/en_GB;FBOP/5]`,
    ],
    ['the Google app', `${IPHONE} GSA/390.0.800000000 Mobile/15E148 Safari/604.1`],
    ['LINE', `${IPHONE} Mobile/15E148 Safari Line/15.14.0`],
    [
      'WeChat',
      `${IPHONE} Mobile/15E148 MicroMessenger/8.0.60(0x18003c2f) NetType/WIFI Language/en`,
    ],
    [
      'a window inside an app on an iPad',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
    ],
  ];
  for (const [label, userAgent] of insideApps) {
    it(`recognises ${label} as a window inside another app`, () => {
      expect(isInsideAnotherApp(userAgent)).toBe(true);
    });
  }
});
