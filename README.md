# Rilling

**Your runs. Your ground.** Rilling draws a territory map from your own runs: wherever a run
closes a loop, the ground inside it becomes yours. There are no rivals, no leaderboard and no
account. Nobody can take territory from you, and a new run can only add to it.

It is a single web page with no server behind it. Your runs are read, stored and drawn on your own
device. There is also an [iPhone app](#the-iphone-app) built from the same code, which reads your
workouts straight from Apple Health.

## How territory works

- **A loop claims what it encloses.** A lap around the block, both halves of a figure of eight, the
  round part of a lollipop route: each closed shape in a run is filled in.
- **Nearly closed counts.** Finish within 200 m of where you started and the loop is closed for you
  with a straight line. Two parts of a route that pass within 25 m of each other count as touching,
  so running back on the other pavement, cutting a corner or a bit of GPS wobble does not cost you
  the loop.
- **But a shortcut is not a loop.** The straight line is only drawn when it stands in for a small
  part of the way round (a quarter at most). If the route itself already leads from finish to
  start by a short way (you started up a side street, or came back past your front door), a line
  between the two would cut across ground you never went round, so it is left out. A warm-up up
  the street and back is no part of the way round either. What can be joined when that line is
  not drawn, wherever you finished, is the last stretch straight on to a street you had already
  covered, when you stopped a little short of it (up to half the distance above, 100 m) and that
  stretch is a small part of the loop it closes. Where finish and start are too far apart for a
  line between them, you must also have been running straight at that street for at least twice
  as far as you stopped short of it: a few steps into a side street do not claim the block behind
  it. Never a line sideways to the next street.
- **Recordings are tidied first.** Positions the GPS made up (a jump across town, a fix that hangs
  where you were ten minutes ago) are dropped, and a stretch of a run covered by car or train is
  cut out, so that neither can close a loop for you.
- **Out-and-backs claim nothing.** Running up a street and back down it encloses a sliver, not
  ground. Ground has to be a little wider than the 25 m above to count (about 26 m), so a lap of a
  block narrower than that claims nothing either. Loops smaller than 1,000 m² (a lap of a traffic
  island) are left out as well.
- **Territory is everything you have ever enclosed, merged.** Overlaps count once. Loops that
  touch, or lie within 25 m of each other, fuse into one patch with the street between them
  included, so a neighbourhood you cover block by block becomes one solid area.
- **Every run tells you what it did.** Tap a run on the map or in the list to see the ground it
  enclosed, how much of that was new, and, when it claimed nothing, why. Where finish and start
  were left apart and a straight line between them would add ground, you can close the run by
  hand. Beyond the 200 m, and for a run that already has an end joined to a street, that is offered
  only for a loop with a piece missing, not for a run from A to B: the ground the line would add
  has to be at least two fifths of the square on the missing piece, which is the part of the line
  that does not run back along the route, however long the street it runs back along. A strip
  between the line and a loop the run already has does not count as added ground. You can also
  set a run aside or correct its activity type.

All of these numbers can be changed under **Settings → What counts as a loop**; the whole territory
is recalculated when you do. By default runs and trail runs claim territory; walks, hikes and rides
can be switched on under **Settings → What claims territory**.

The map button with two overlapping circles switches to a view that shades ground by how many
times you have circled it.

## Getting your runs in

Everything goes through **Add runs**. Importing the same run twice is harmless: it is recognised
and skipped, even when it arrives from two different sources. One exception works in your favour:
when an update to Rilling has improved how recordings are tidied, importing a file again replaces
the stored copy of that run with the better one. What you decided about the run (not counted,
closed by hand, its type) stays.

### Your Strava export (recommended)

This is free, carries every activity at full GPS detail, and stays in Rilling for good.

1. On strava.com open **Settings → My Account → Download or Delete Your Account → Get Started** and
   press **Request Your Archive**. Nothing is deleted.
2. Strava emails a download link, usually within a few hours.
3. In Rilling choose **Add runs → Choose files** and pick the `export_….zip` as it is. No need to
   unzip it.

Repeat whenever you want to catch up; only new runs are added.

### Apple Health and Fitness

The [iPhone app](#the-iphone-app) reads Apple Health directly: connect once, and every workout
with a route comes in, new ones each time you open the app.

Apple gives websites no way to do that, so on the website Apple Watch workouts come in through
Apple's own export:

1. On your iPhone open **Health**, tap your picture (top right), then **Export All Health Data**.
   This can take a few minutes.
2. Choose **Save to Files**, then pick that `export.zip` under **Add runs → Choose files**.

Only workout routes are read. The rest of the health archive is ignored.

If your watch workouts already go to Strava, the Strava export above contains them too, and you
can skip this.

### Connecting Strava

Rilling can also fetch runs straight from Strava and pick up new ones when you open it or come back
to it. Things to know first:

- **Strava requires a subscription for this.** Since June 2026 a personal API application can only
  read activities while the Strava account that owns it has an active subscription. The export file
  above needs none.
- **Synced runs are a cache, not a copy.** Strava's API terms allow data fetched this way to be kept
  for seven days. Rilling re-fetches at every sync and clears synced runs after a week without one,
  or when you disconnect. Runs imported from files are permanent and replace their synced copies.
  The routes Strava's API provides are also simplified previews, so edges are slightly approximate.
- **A run you delete stays deleted.** A sync does not fetch it again. Importing its file again
  brings it back; so does disconnecting and connecting again, for a run that was a synced copy
  when you deleted it. (One deleted as a file or as a workout from Apple Health stays away.)
- **A start or finish that Strava hides is left open.** With a privacy zone around your home,
  Strava's preview stops short of it, and Rilling does not guess the missing part. The two ends
  of the preview are joined to each other when they are near enough (the rules for a finish
  near the start, above) and a straight line can stand for what is missing between them. It
  cannot when the run itself stopped more than 200 m from where it began, when the preview is
  cut on a street it passes a second time (what is missing most likely goes on along that
  street), or when the distance Strava gives for the run leaves much more missing than the way
  from one end to the other needs. When either end is missing, neither end is joined to a
  street it seems to stop short of, because the stretch that would show what it stands on may
  be the missing one. A loop left open in one of these ways claims nothing unless **Close the
  loop**, where the run's card offers it, closes it, or you import the export, whose files hold
  the whole route. (Closing such a run by hand joins the two ends of the preview, and an end
  to a street it stops just short of as well, where a whole run would have been joined to it.)
  An end is taken as hidden when the preview stops 20 m or more from where Strava says the run
  began or ended; closer than that it counts as the run's own.
- **The title you gave a run on Strava goes with the synced copy.** When the same run also comes
  from a file or from Apple Health, that permanent copy takes its place under a plain name
  ("Morning run"), because nothing fetched from Strava may be kept beyond the week.
- **Not tried against the real Strava.** The sign-in and the sync are tested against a stand-in
  that behaves the way Strava documents its API; nobody has run them with a real account yet,
  neither on the website nor inside the iPhone app. If the first sign-in fails, the Strava card
  says what Strava answered.

Setup takes about five minutes, once, because Strava wants every personal app to register for its
own keys. **Add runs → Strava → Set up Strava** walks you through it: you create an API application
at [strava.com/settings/api](https://www.strava.com/settings/api) and paste its Client ID and
Client Secret into Rilling. If Strava asks for an app icon, any picture will do. The keys are stored
in your browser only and are sent to Strava and nowhere else. Rilling only ever reads; it never
writes to Strava.

If a sync fails, the Strava card says why. Rilling then waits a quarter of an hour before it tries
by itself again; **Sync now** tries at once.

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
a guess on the run's card, where you can correct it. The same goes for a recording that says it
was a run but is faster all the way than anyone runs for that long: it is filed as a ride, which
you can correct.

## The website on an iPhone: install it first

Open the site in Safari, tap **Share**, then **Add to Home Screen** (leave "Open as Web App"
switched on), and from then on open Rilling from its icon. On newer versions of iOS there is no
Share button on screen: tap **···** first, then **Share**, and look under **View More** if Add to
Home Screen is not in the list.

If you got to the site from another app (a link in Mail or Messages, say), the page may be showing
inside that app, where Add to Home Screen does not exist. Open the page in Safari first.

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

## The iPhone app

`ios/` holds an iPhone app: the same pages as the website inside a small native shell
([Capacitor](https://capacitorjs.com)). What the shell adds is the one thing a website cannot do:

- **Apple Health, read directly.** Tap **Connect Apple Health**, allow _Workouts_ and _Workout
  Routes_, and every run, walk, hike and ride with a route is read, whether an Apple Watch
  recorded it or an app that saves to Health. After that Rilling asks Health for what is new each
  time you open it, so a run is on the map moments after your watch has synced. (A watch hands
  over the workout first and its route a little later; Rilling keeps asking for the route for
  three days before it files the workout as one without. That holds for every sport, and for
  a route Health could not hand over just then.) Workouts are only read, never changed, and
  nothing leaves the phone. A run you delete in Rilling is not read again; **Read everything
  again** brings it back. A workout you delete in Health stays in Rilling until you delete it
  there too.
- Strava's sign-in returns to the app by itself, backups are handed to the iOS share sheet
  ("Save to Files"), and there is nothing to install or update from Safari.

iOS never tells an app whether it was allowed to read Health; a refusal looks like a Health app
without workouts. If nothing arrives, open the **Health** app, tap your picture, then **Apps →
Rilling**, and switch on Workouts and Workout Routes.

The app needs iOS 16 or later. Apple only lets an app onto an iPhone when it is signed with an
Apple account, so getting it onto yours takes one of three routes. (The website installed to the
Home Screen needs none of this, and gets Apple Health through the export file.)

### With a Mac

Needs Xcode 16 or newer (the cloud build below uses Xcode 26, the only version it has been
built with) and Node.js 24 or newer.

```sh
npm ci
npm run ios          # builds the pages, copies them into ios/, opens Xcode
```

In Xcode select the **App** target, open **Signing & Capabilities** and choose your team (a free
Apple ID works). If Xcode says the bundle identifier is taken, change it to one of your own.
Connect the iPhone, pick it at the top of the window and press Run. Two things iOS asks for the
first time: **Developer Mode** has to be switched on (Settings → Privacy & Security → Developer
Mode, then a restart), and with a free Apple ID the app only opens once you have trusted
yourself as its developer (Settings → General → VPN & Device Management). With a free Apple ID
the app stops opening after seven days and has to be run from Xcode again; with a paid
membership it lasts a year, or use TestFlight as below.

### Without a Mac: built in the cloud

The **iPhone app** workflow (`.github/workflows/iphone.yml`) builds the app on GitHub's Macs. It
compiles the app, starts it in the iOS Simulator and has a test tap through it: Connect Apple
Health, Apple's permission sheet, then territory from sample workouts read back out of Health.
It runs for every change to the app that reaches `main` or a `claude/…` working branch, so a
change is tried before it is merged.

Three limits of that check:

- **It covers everything but the map.** The Simulator on a cloud Mac has no graphics card, so
  the check builds the pages without the map. The build with the map is compiled for a real
  iPhone on every run, but nothing starts it: the map inside the app is untested until someone
  opens it on a phone. (The same map code runs on the website, where it is tested.)
- **GitHub does not always have a Mac free.** When no Apple-silicon Mac comes within about 15
  minutes, the check moves to one of GitHub's Intel Macs by itself. The first job then shows as
  cancelled and the run keeps a red mark for it: the job with "Intel Mac" in its name says how
  the check went. If none of those is free either, the run ends with "The job was not acquired
  by Runner of type hosted" having built nothing; open the run and press **Re-run failed jobs**.
- **A cloud Mac can be slow to answer.** When the Simulator does not start the app in time, or
  the first tap on Connect Apple Health brings no permission sheet within half a minute, the test
  tries once more and the run carries a warning saying so. A run that still fails failed in the
  app.

Given an Apple Developer Program membership it can also sign the app and send it to TestFlight,
from where it installs on your iPhone like any app. Two things to know first:

- The membership costs US$99 a year. When it lapses, builds already installed stop opening and
  no new ones can be made; the website keeps working either way.
- **This signing path has not been run yet**: it needs a paid account, which the build check
  does not have. It follows Apple's documented "cloud signing" flow, but expect to fix a detail
  at the first run. The Simulator part runs on every change.

1. In [App Store Connect](https://appstoreconnect.apple.com) open **Users and Access →
   Integrations → App Store Connect API** and create a team key with the **Admin** role (the
   build creates its own signing certificate with it). The first time, that page shows a
   **Request Access** button instead, which the account holder has to press once. Note the Key
   ID and the Issuer ID and download the `.p8` file; it can be downloaded only once.
2. Under [Identifiers](https://developer.apple.com/account/resources/identifiers/list) register
   an App ID with the bundle identifier `io.github.rilltrill.rilling` and tick **HealthKit**.
   An identifier belongs to whoever registers it first, across all of Apple's developers: if
   Apple says this one is not available, pick one of your own (for instance
   `io.github.yourname.rilling`) and change it in `appId` in `capacitor.config.ts`,
   `PRODUCT_BUNDLE_IDENTIFIER` (twice) in `ios/App/App.xcodeproj/project.pbxproj`, and, for the
   Simulator check, `BUNDLE_ID` in `.github/workflows/iphone.yml` and the identifier in
   `ios/SmokeTest/Sources/SmokeTest.swift`. Then in App Store Connect create the app (**Apps**,
   the **+** button, **New App**): platform iOS, any name that is still free (the name on the
   Home Screen stays "Rilling"), that bundle identifier, and anything for the SKU, for instance
   `rilling`.
3. In the repository's **Settings → Secrets and variables → Actions** add four secrets:
   `APPLE_TEAM_ID` (ten characters, shown under Membership details),
   `APP_STORE_CONNECT_API_KEY_ID`, `APP_STORE_CONNECT_API_ISSUER_ID` and
   `APP_STORE_CONNECT_API_KEY_BASE64`: the `.p8` file as one line of base64, which
   `base64 -w0 AuthKey_XXXX.p8` prints on Linux, `base64 -i AuthKey_XXXX.p8` on a Mac, and
   `[Convert]::ToBase64String([IO.File]::ReadAllBytes((Resolve-Path .\AuthKey_XXXX.p8)))` in
   Windows PowerShell, run in the folder the file is in.
4. Run the workflow: **Actions → iPhone app → Run workflow**. That button only appears once the
   workflow file is on the default branch (`main`); a push to `main` that touches the app starts
   it as well, and then uploads only a build that passed the Simulator check. (Run workflow
   uploads whatever the check says, after waiting for it: the way out when no Mac was free.)
   About a quarter of an hour after it finishes the build appears in App Store
   Connect under **TestFlight**. Create an internal testing group there, add yourself, and
   install the build with the TestFlight app on the iPhone. A TestFlight build works for 90
   days; run the workflow again for a fresh one.

Without the secrets the workflow only does the Simulator check, and says in its summary which
secrets are missing.

### Without a Mac and without the membership: sideloading

Every run of the workflow also builds the app for a real iPhone and keeps it with the run as
`Rilling-unsigned.ipa` (**Actions → iPhone app →** the latest run **→ Artifacts**; GitHub keeps
it for 30 days). Downloading it needs a GitHub sign-in, and if what arrives is a `.zip`, unpack
it once: the `.ipa` is inside. An iPhone will not open that file as it is: it has to be signed
first. Sideloading tools such as AltStore or Sideloadly do that from a Windows PC or a Mac with
a free Apple ID and put the app on the iPhone. Such an install lasts seven days, then the tool
has to sign it again, and you hand the tool your Apple ID to do it. The iPhone asks for
Developer Mode and for trusting the developer, as described under "With a Mac".

**Not tried.** In particular it depends on the tool whether the permission to read Apple Health
survives the signing. Without it, Connect Apple Health says that this copy of the app was put
together without that permission, and everything else (files, the Health export, Strava, the
map) works as on the website.

The app keeps its runs in its own storage, separate from Safari and from the website installed
to the Home Screen. To move over, save a backup there (**Settings → Save a backup**) and add
that file in the app.

There is no Android app. On Android, install the website from the browser's menu; it works
offline and reads the same files.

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
  own. A new address starts empty, though, so save a backup first (**Settings → Your data → Save a
  backup**) and restore it at the new address. On an iPhone, do it in this order: add Rilling to
  the Home Screen from the new address, open it from the new icon, restore the backup there, and
  only then remove the old icon (removing an icon deletes the runs kept behind it). If you use the
  Strava connection, also change the **Authorization Callback Domain** of your API application at
  [strava.com/settings/api](https://www.strava.com/settings/api) to the new domain and set up
  Strava again at the new address, where the setup steps show the value to enter (the keys are not
  part of a backup).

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
Rilling is ready" with an **Update** button. A new version is only taken once every one of its
files has arrived exactly as it was built; until then the copy on the device keeps working. If the
app ever stops with "Something went wrong", **Reload** first looks for a newer version and switches
to it.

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

For the iPhone app (Node.js 24 or newer): `npm run ios:sync` builds the pages and copies them into
`ios/`; `npm run ios` also opens Xcode. `e2e/iphone-app.spec.ts` runs the pages inside a stand-in
for the native shell, so most of the app's behaviour is tested without a Mac; the Swift side is
compiled and started in a simulator by the **iPhone app** workflow.

### Where things are

| Path                  | What it holds                                                                                                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/core/`           | The engine, free of any browser or UI code: cleaning GPS tracks, finding loops (`geo/loops.ts`), merging territory (`geo/territory.ts`), and reading files (`parse/`: GPX, TCX, FIT, ZIP, Strava export, Apple Health export). |
| `src/worker/`         | Runs the engine in a background thread so the map never stutters.                                                                                                                                                              |
| `src/data/`           | App state, storage (IndexedDB), settings, backup, offline support.                                                                                                                                                             |
| `src/sources/strava/` | The optional Strava connection.                                                                                                                                                                                                |
| `src/sources/health/` | Apple Health in the iPhone app: the reader, and the web side of the native plugin.                                                                                                                                             |
| `native/health/`      | The native plugin (Swift, HealthKit) that hands workouts and routes to the page.                                                                                                                                               |
| `ios/`                | The Xcode project of the iPhone app.                                                                                                                                                                                           |
| `src/map/`            | The map (MapLibre GL) and what is drawn on it.                                                                                                                                                                                 |
| `src/app/`            | The interface.                                                                                                                                                                                                                 |
| `src/sw/`             | The service worker that makes the app work offline.                                                                                                                                                                            |
| `e2e/`                | Browser tests.                                                                                                                                                                                                                 |

Background maps are configured at the top of `src/map/style.ts`.

## Notes

Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors. Rilling is an
independent project and is not affiliated with Strava, Apple or INTVL.
