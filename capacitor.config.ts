import type { CapacitorConfig } from '@capacitor/cli';

/**
 * The iPhone app is the same web app as the site, carried inside a native shell (Capacitor) that
 * adds what a web page cannot have: reading workouts straight from Apple Health. `npm run ios`
 * builds the web app, copies it into ios/ and opens Xcode.
 */
const config: CapacitorConfig = {
  appId: 'io.github.rilltrill.rilling',
  appName: 'Rilling',
  webDir: 'dist',
  // The colour behind the page while it loads and where it is pulled past its edge.
  backgroundColor: '#0b0d10',
  ios: {
    // The page handles the notch and the home bar itself (viewport-fit=cover and safe-area insets).
    contentInset: 'never',
  },
};

export default config;
