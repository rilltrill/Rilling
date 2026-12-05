# Rilling

**Your runs. Your ground.** Rilling draws a territory map from your own runs: wherever a run
closes a loop, the ground inside it becomes yours. There are no rivals, no leaderboard and no
account. Nobody can take territory from you, and it only ever grows.

It is a single web page with no server behind it. Your runs are read, stored and drawn on your own
device.

## How territory works

- **A loop claims what it encloses.** A lap around the block, both halves of a figure of eight, the
  round part of a lollipop route: each closed shape in a run is filled in.
- **Nearly closed counts.** Finish within 200 m of where you started and the loop is closed for you
  with a straight line. Two parts of a route that pass within 25 m of each other count as touching,
  so running back on the other pavement, cutting a corner or a bit of GPS wobble does not cost you
  the loop.
- **Out-and-backs claim nothing.** Running up a street and back down it encloses a sliver, not
  ground. Anything narrower than a street is ignored, as are loops smaller than 1,000 m² (a lap of
  a traffic island).
- **Territory is everything you have ever enclosed, merged.** Overlaps count once. Loops that
  touch, or lie within 25 m of each other, fuse into one patch with the street between them
  included, so a neighbourhood you cover block by block becomes one solid area.
- **Every run tells you what it did.** Tap a run on the map or in the list to see the ground it
  enclosed, how much of that was new, and, when it claimed nothing, why. You can close a
  nearly-loop by hand, set a run aside, or correct its activity type.

All of these numbers can be changed under **Settings → What counts as a loop**; the whole territory
is recalculated when you do. By default runs and trail runs claim territory; walks, hikes and rides
can be switched on under **Settings → What claims territory**.

The map button with two overlapping circles switches to a view that shades ground by how many
times you have circled it.

## Getting your runs in

Everything goes through **Add runs**. Importing the same run twice is harmless: it is recognised
and skipped, even when it arrives from two different sources.

### Your Strava export (recommended)

This is free, carries every activity at full GPS detail, and stays in Rilling for good.

1. On strava.com open **Settings → My Account → Download or Delete Your Account → Get Started** and
   press **Request Your Archive**. Nothing is deleted.
2. Strava emails a download link, usually within a few hours.
3. In Rilling choose **Add runs → Choose files** and pick the `export_….zip` as it is. No need to
   unzip it.

Repeat whenever you want to catch up; only new runs are added.

### Apple Health and Fitness

Apple gives websites no way to read Fitness data directly, so Apple Watch workouts come in through
Apple's own export:

1. On your iPhone open **Health**, tap your picture (top right), then **Export All Health Data**.
   This can take a few minutes.
2. Choose **Save to Files**, then pick that `export.zip` under **Add runs → Choose files**.

Only workout routes are read. The rest of the health archive is ignored.

If your watch workouts already go to Strava, the Strava export above contains them too, and you
can skip this.

### Connecting Strava

Rilling can also fetch runs straight from Strava and pick up new ones when you open it or come back
to it. Two things to know first:

- **Strava requires a subscription for this.** Since June 2026 a personal API application can only
  read activities while the Strava account that owns it has an active subscription. The export file
  above needs none.
- **Synced runs are a cache, not a copy.** Strava's API terms allow data fetched this way to be kept
  for seven days. Rilling re-fetches at every sync and clears synced runs after a week without one,
  or when you disconnect. Runs imported from files are permanent and replace their synced copies.
  The routes Strava's API provides are also simplified previews, so edges are slightly approximate.

Setup takes about five minutes, once, because Strava wants every personal app to register for its
own keys. **Add runs → Strava → Set up Strava** walks you through it: you create an API application
at [strava.com/settings/api](https://www.strava.com/settings/api) and paste its Client ID and
Client Secret into Rilling. The keys are stored in your browser only and are sent to Strava and
nowhere else. Rilling only ever reads; it never writes to Strava.

**Disconnect** makes the device forget the sign-in and removes the synced runs. Strava keeps its
own list of apps with access to your account at
[strava.com/settings/apps](https://www.strava.com/settings/apps); removing Rilling there is the
way to be certain the access is gone.

### Single files

GPX, TCX and FIT files (also gzipped, also zipped together) from Garmin, COROS, Suunto, Polar,
Wahoo and most other watches and apps work too. On a computer you can drop them anywhere on the
page.

A file that carries no times (a route drawn in a planner, say) is added as an undated route. If a
file does not say what kind of activity it holds, the type is guessed from the pace and marked as
a guess on the run's card, where you can correct it.

## On an iPhone: install it first

Open the site in Safari, tap **Share**, then **Add to Home Screen** (leave "Open as Web App"
switched on), and from then on open Rilling from its icon.

Do this **before** adding runs. An installed web app on iOS keeps its data completely apart from
Safari: runs added in a Safari tab do not come along when you install afterwards, and Safari may
clear a site's data after a week or so without a visit. The installed app does not have that
problem.

If you connect Strava from the installed app and Strava's sign-in ends up in Safari instead, that
window shows a code. Copy it, switch back to Rilling and paste it into the box under **Add runs →
Strava**.

On Android and on a computer, use the browser's own "Install" option if you like; it is optional
there. Once visited, Rilling opens without a connection (the background map needs one; your
territory is drawn either way).

## Your data

- Runs, territory and settings live in this browser's storage on this device, and nowhere else.
- The only things fetched from the internet are the background map (from
  [OpenFreeMap](https://openfreemap.org), with [VersaTiles](https://versatiles.org) as a fallback;
  like any map, the server sees which area you look at) and, if you connect it, your own activities
  from Strava.
- **Make a backup now and then**: **Settings → Your data → Save a backup**. Clearing browser data,
  deleting the home-screen icon on an iPhone, or losing the phone removes everything, and a backup
  file (or re-importing your exports) is the only way back. **Restore** reads a backup on any
  device.
- **Territory as GeoJSON** exports the merged area for use in other map tools.
- If the site is published on GitHub Pages under `<user>.github.io`, it shares that address with
  every other project site of the same GitHub account. Browser storage is per address, so another
  site published by the same account could read what Rilling stores. That only matters if you
  publish other sites there that you do not trust; a custom domain gives Rilling an address of its
  own.

## Publishing your own copy

The repository deploys itself to GitHub Pages.

1. On github.com open the repository, then **Settings → Pages**, and under **Build and deployment**
   set **Source** to **GitHub Actions**. This is needed once.
2. Merge to `main`. The **Deploy to GitHub Pages** workflow tests, builds and publishes the site;
   its address (`https://<user>.github.io/<repository>/`) appears on the workflow run and under
   **Settings → Pages**.

If the first run happened before step 1, start it again from **Actions → Deploy to GitHub Pages →
Run workflow**.

When a new version is published, an open or installed copy of the app shows "A new version of
Rilling is ready" with an **Update** button.

## Development

Needs Node.js 22.12 or newer.

```sh
npm install
npm run dev          # http://localhost:5173, add ?map=blank to skip the background map
npm test             # unit tests
npm run typecheck
npm run build        # type-checks, then writes the site to dist/
npm run preview      # serves dist/ like the published site
npm run e2e          # browser tests against the built site (build first)
```

The browser tests need Chromium once: `npx playwright install chromium`.

### Where things are

| Path                  | What it holds                                                                                                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/core/`           | The engine, free of any browser or UI code: cleaning GPS tracks, finding loops (`geo/loops.ts`), merging territory (`geo/territory.ts`), and reading files (`parse/`: GPX, TCX, FIT, ZIP, Strava export, Apple Health export). |
| `src/worker/`         | Runs the engine in a background thread so the map never stutters.                                                                                                                                                              |
| `src/data/`           | App state, storage (IndexedDB), settings, backup, offline support.                                                                                                                                                             |
| `src/sources/strava/` | The optional Strava connection.                                                                                                                                                                                                |
| `src/map/`            | The map (MapLibre GL) and what is drawn on it.                                                                                                                                                                                 |
| `src/app/`            | The interface.                                                                                                                                                                                                                 |
| `src/sw/`             | The service worker that makes the app work offline.                                                                                                                                                                            |
| `e2e/`                | Browser tests.                                                                                                                                                                                                                 |

Background maps are configured at the top of `src/map/style.ts`.

## Notes

Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors. Rilling is an
independent project and is not affiliated with Strava, Apple or INTVL.
