import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import type { Plugin, ResolvedConfig } from 'vite';
import { defineConfig } from 'vitest/config';

/**
 * What the built page is allowed to do, enforced by the browser. Scripts may only come from the
 * app's own files, so even if something hostile got onto the page (a run name in a doctored file,
 * say) it could not run code and reach the Strava keys or the runs stored on the device.
 *
 * The host (GitHub Pages) cannot send this as a header, hence a <meta> tag. It is added to the
 * build only: the development server relies on inline scripts for live reloading.
 *
 *  - connect-src: map servers and Strava; any https address because both can be changed (the map
 *    addresses in src/map/style.ts, Strava's under Add runs → Strava → Advanced).
 *  - worker-src / child-src blob: and img-src data: blob: are what the map library needs.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' https: data: blob:",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
].join('; ');

const PRECACHE_PLACEHOLDER = '__RILLING_PRECACHE__';

async function listFiles(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = prefix + entry.name;
    if (entry.isDirectory()) out.push(...(await listFiles(join(dir, entry.name), `${path}/`)));
    else out.push(path);
  }
  return out;
}

/**
 * Offline support for the built app: compiles the service worker (src/sw/sw.ts) to sw.js next to
 * index.html, and, once everything is written, tells it which files make up this build.
 *
 * sw.js must sit in the app's top folder and keep its name: a service worker can only look after
 * the folder it is served from, and browsers find updates by re-reading that one address.
 */
function offline(): Plugin {
  let config: ResolvedConfig;
  return {
    name: 'rilling-offline',
    apply: 'build',
    configResolved(resolved) {
      config = resolved;
    },
    buildStart() {
      this.emitFile({ type: 'chunk', id: 'src/sw/sw.ts', fileName: 'sw.js' });
    },
    transformIndexHtml(html) {
      const marker = '<!-- content-security-policy -->';
      if (!html.includes(marker)) throw new Error(`index.html lost its ${marker} marker.`);
      return html.replace(
        marker,
        `<meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}" />`,
      );
    },
    async closeBundle() {
      const outDir = resolve(config.root, config.build.outDir);
      const workerPath = join(outDir, 'sw.js');
      let worker: string;
      try {
        worker = await readFile(workerPath, 'utf8');
      } catch {
        return; // the build failed before writing anything; the real error is already on screen
      }
      // Source maps are for debugging and never requested by the app; the worker is not its own cargo.
      const files = (await listFiles(outDir))
        .filter((f) => f !== 'sw.js' && !f.endsWith('.map'))
        .sort();
      // Each file with the SHA-256 of its contents: the worker refuses to store a file that
      // arrives as anything else (a copy of the previous version from one of the host's caches,
      // say), so a new version is taken whole or not at all.
      const hashes: Record<string, string> = {};
      const hash = createHash('sha256');
      for (const file of files) {
        const contents = await readFile(join(outDir, file));
        hashes[file] = createHash('sha256').update(contents).digest('hex');
        hash.update(file).update('\0').update(contents).update('\0');
      }
      // The worker's own code counts towards the version too: a change to it alone must not have
      // the new worker share the old one's stored files.
      hash.update(worker);
      const precache = { version: hash.digest('hex').slice(0, 16), files: hashes };
      const parts = worker.split(PRECACHE_PLACEHOLDER);
      if (parts.length !== 2) {
        throw new Error(
          `sw.js should contain ${PRECACHE_PLACEHOLDER} exactly once (found ${parts.length - 1}).`,
        );
      }
      if (/^\s*(import|export)\s/m.test(worker)) {
        throw new Error(
          'sw.js must be one self-contained script: src/sw/sw.ts may not import anything.',
        );
      }
      const encoded = Buffer.from(JSON.stringify(precache)).toString('base64');
      await writeFile(workerPath, parts.join(encoded));
      config.logger.info(`offline: sw.js lists ${files.length} files, version ${precache.version}`);
    },
  };
}

// A relative base lets the same build run from any path: https://<user>.github.io/<repo>/,
// a custom domain, or `vite preview` on localhost.
export default defineConfig({
  base: './',
  plugins: [react(), offline()],
  build: {
    target: 'es2022',
    sourcemap: true,
    // The map library is about 1.1 MB on its own. It is split off and loaded after the app shows.
    chunkSizeWarningLimit: 1200,
  },
  worker: {
    format: 'es',
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
