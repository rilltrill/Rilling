import {
  compareByStart,
  hashString,
  isSameRun,
  loopCacheKey,
  mergeDecision,
  toLite,
} from '../core/keys';
import { cutAtAntimeridian } from '../core/geo/antimeridian';
import type {
  Activity,
  ActivityContribution,
  ActivityLite,
  ActivityLoops,
  ParsedActivity,
  SourceKind,
  Sport,
  Territory,
} from '../core/types';
import { ALL_SPORTS, EMPTY_TERRITORY } from '../core/types';
import { EngineClient } from '../worker/client';
import type {
  ExistingActivity,
  ImportSummary,
  IngestedActivity,
  KeyedTerritoryInput,
  TerritoryInputRef,
  WorkerRequest,
} from '../worker/protocol';
import { MAX_SKIPS_KEPT, MISSING_INPUT, inputSignature, withNotes } from '../worker/protocol';
import {
  clearAll,
  kvGet,
  kvSet,
  kvUpdate,
  mend,
  resave,
  loadAll,
  requestPersistence,
  writeActivities,
  writeLoops,
  type TerritoryCache,
} from './db';
import { download } from './download';
import { isNative, isWideLayout } from './platform';
import {
  SETTINGS_KEY,
  loadSettings,
  sanitizeSettings,
  saveSettings,
  type Settings,
} from './settings';
import { getState, setState, toast, type AppState, type Focus, type Panel } from './store';

/**
 * Everything that changes app state goes through this module: the screens call these functions
 * and read the result back from the store.
 */

const engine = new EngineClient();

/** How long data fetched through the Strava API may be kept without being refreshed. */
export const STRAVA_CACHE_MS = 7 * 86_400_000;

/**
 * What the user decided about a run. Kept apart from the run itself so that the decision is still
 * there when a Strava-cached run is dropped and later fetched again.
 *
 * A note with nothing in it is a decision too: the user took a choice back ("Count this run").
 * It is kept so that an older backup, restored later, does not bring the choice back.
 */
interface Decision {
  excluded?: true;
  forceClose?: true;
  sport?: Sport;
  /**
   * The user deleted this run. Kept is just enough to know the run again when Strava lists it
   * (see `existing`): a deleted run must not come back with the next sync.
   */
  removed?: DeletedRun;
}

/**
 * What tells one run from another without its route: when, how far and whereabouts. `at` is when
 * it was deleted (notes written before that was kept have none).
 */
type DeletedRun = Pick<Activity, 'startTime' | 'distanceM' | 'bbox'> & {
  startApprox?: true;
  at?: number;
};

/** The memory of a deleted run, in the form in which runs are compared (see `isSameRun`). */
function deletedAsRun(id: string, note: DeletedRun): ActivityLite {
  const { at: _at, ...run } = note;
  return { id, ...run, trackDetail: 'full', importedAt: 0 };
}

/** The notes kept about runs, by run. */
type Notes = Record<string, Decision>;

let decisions: Notes = {};
let cancelCurrent: (() => void) | null = null;
let focusSeq = 1;

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

function sortActivities(list: Activity[]): Activity[] {
  return list.sort((a, b) => b.startTime - a.startTime || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Does this run claim territory under the current settings? */
export function isCounted(activity: Activity, settings: Settings): boolean {
  return !activity.excluded && settings.countedSports.includes(activity.sport);
}

/**
 * What storage is missing, or still wrongly holds, because a write to it failed. Kept run by run
 * and note by note: making it good writes these and nothing else, because whatever else the page
 * shows may be older than what another tab has stored since (a run deleted there, say).
 */
const unsaved = {
  any: false,
  /** Runs to store as the page has them; true for one to store only if storage still holds it. */
  runs: new Map<string, boolean>(),
  /** Runs whose loops are to be stored. */
  loops: new Set<string>(),
  /** Runs whose note is to be made what the page has (see `layNote` for the two marks). */
  notes: new Map<string, NoteMarks>(),
  /** Sources whose deleted runs are to be forgotten (see `forgetDeletedRuns`). */
  forgot: new Set<string>(),
  /** Runs that storage still holds and the page has deleted. */
  removed: new Set<string>(),
  /** "Delete all runs" was used and storage has not been emptied. */
  cleared: false,
};

/** How a note this tab writes stands to what storage holds about the same run. */
interface NoteMarks {
  /** It came with a backup file: whatever is stored about the run stays. */
  yields: boolean;
  /** This tab dropped the run's note (the run is back on purpose): a stored "deleted" goes. */
  back: boolean;
  /**
   * It is a choice about one of the user's own runs on this page, and is noted only where
   * storage still holds that run (see `layNote`).
   */
  withRun: boolean;
}

/** What one write to the database changes, so that it can be made good if it fails. */
interface Change {
  /** The runs it deletes ('all' for everything). */
  removes?: readonly string[] | 'all';
  /** The runs it takes out because a better copy of the same run is put in. */
  replaced?: readonly string[];
  /** The runs it stores: new ones, and better copies. */
  puts?: readonly string[];
  /** The runs it stores again as they now stand, where storage still holds them. */
  changed?: readonly string[];
  /** The runs whose loops it stores. */
  loops?: readonly string[];
  /** The runs whose notes it changes. */
  notes?: ReadonlyMap<string, NoteMarks>;
  /** The sources whose deleted runs it forgets. */
  forgot?: readonly string[];
}

/** Keep in mind what a write that failed should have changed. */
function owe(change: Change): void {
  unsaved.any = true;
  // Not everything is saved any more: see `sayOnceRead`.
  sayWhenRead = false;
  if (change.removes === 'all') {
    unsaved.cleared = true;
    unsaved.removed.clear();
  } else {
    for (const id of change.removes ?? []) unsaved.removed.add(id);
  }
  for (const id of change.replaced ?? []) unsaved.removed.add(id);
  for (const id of change.puts ?? []) unsaved.runs.set(id, false);
  for (const id of change.changed ?? []) if (!unsaved.runs.has(id)) unsaved.runs.set(id, true);
  for (const id of change.loops ?? []) unsaved.loops.add(id);
  for (const [id, marks] of change.notes ?? []) {
    const owed = unsaved.notes.get(id);
    unsaved.notes.set(id, {
      yields: marks.yields && (owed?.yields ?? true),
      back: marks.back || (owed?.back ?? false),
      withRun: marks.withRun && (owed?.withRun ?? true),
    });
  }
  for (const source of change.forgot ?? []) unsaved.forgot.add(source);
}

/**
 * True once what is stored has been read into the page. Until then (storage could not be opened
 * when the app started) the page knows nothing of the stored library, and must not write: its
 * own picture, put over runs it has never seen, would wipe what the user decided about them.
 */
let loaded = false;

/**
 * Goes up with every change this tab makes to what is stored (runs, loops, notes), whether or
 * not the write succeeds. Tells a read of the database that the page moved on while it ran.
 */
let changesHere = 0;

/** What the user decided about a run by hand; a field is absent when it was not touched. */
interface Choice {
  excluded?: boolean;
  forceClose?: boolean;
  sport?: Sport;
}

/**
 * What happened on the page while the stored library was unread. The page alone does not tell:
 * a choice on a run may be the user's own or have come with a backup file, and a run may be
 * there because the user added it or because a sync fetched it. Merging the page with what is
 * stored (see `adoptStored`) goes by the difference.
 */
const meanwhile = {
  /** Choices made by hand, by run: the newer word on a run that is stored as well. */
  choices: new Map<string, Choice>(),
  /** Runs a sync brought by itself. It could not know which runs had been deleted before. */
  unasked: new Set<string>(),
  /**
   * The sources whose deleted runs were forgotten (Strava, when it was disconnected): the stored
   * notes about their runs go as well.
   */
  forgotDeleted: new Set<string>(),
  /** "Delete all runs" was used while Strava was connected, so its runs come back. */
  syncedReturn: false,
  /**
   * Set when a backup was restored onto a page without runs: its settings are in use, as in an
   * empty app, but on trial. They are stored only once the app is known to have been empty, and
   * give way to the stored ones if it was not. `emptied` says that "Delete all runs" had been
   * used before the restore, so that the app was empty whatever is stored.
   */
  settingsOnTrial: null as { emptied: boolean } | null,
};

/**
 * Note how a run came onto the page while the stored library was unread: fetched by a sync
 * (`unasked`) or put there by the user, and in place of which run, if any.
 */
function arrivedMeanwhile(id: string, replaces: string | undefined, unasked: boolean): void {
  if (loaded) return;
  // A run the user put there stays one the user put there, whatever copy of it a sync brings.
  const onPurpose = replaces !== undefined && !meanwhile.unasked.has(replaces);
  if (replaces !== undefined && replaces !== id) {
    // What was chosen about the copy that gave way is now chosen about this one.
    const choice = meanwhile.choices.get(replaces);
    if (choice) meanwhile.choices.set(id, choice);
    meanwhile.choices.delete(replaces);
    meanwhile.unasked.delete(replaces);
  }
  if (unasked && !onPurpose) meanwhile.unasked.add(id);
  else meanwhile.unasked.delete(id);
}

/**
 * Write to the database, but never let a storage failure take the app down: the session carries on
 * in memory and the user is told that nothing is being saved. `change` says what the write
 * changes, so that exactly that can be made good later if it fails (see `catchUp`).
 */
async function persist(write: () => Promise<void>, change: Change): Promise<void> {
  changesHere++;
  if (!loaded) {
    // Nothing is written before the stored library has been read: this change stays owed, and
    // is saved with everything else once reading works (see `adoptStored`). Only what it
    // deletes is kept in mind, for the merge. A copy that gave way to a better one is not owed
    // as a deletion: what is stored under its name is the same run, and is merged with the copy
    // on the page like any other.
    owe({ removes: change.removes ?? [] });
    await catchUp();
    return;
  }
  const puts = change.puts ?? [];
  for (const id of puts) beingPut.set(id, (beingPut.get(id) ?? 0) + 1);
  try {
    await write();
  } catch (err) {
    console.error('Storage write failed', err);
    owe(change);
    warnStorage(
      err,
      isNative()
        ? 'Rilling could not save to this device (its storage may be full). Runs added now will be gone when the app closes.'
        : 'Your browser refused to save data (storage full or private browsing). Runs added now will be gone when this tab closes.',
    );
    return;
  } finally {
    for (const id of puts) {
      const left = (beingPut.get(id) ?? 1) - 1;
      if (left > 0) beingPut.set(id, left);
      else beingPut.delete(id);
    }
  }
  announceChange();
  if (unsaved.any) void catchUp();
}

let storageWarned = false;

/** Say once that nothing is being saved; a notice stays on screen for as long as that is so. */
function warnStorage(err: unknown, text: string): void {
  setState({ storageError: message(err) });
  if (storageWarned) return;
  storageWarned = true;
  toast(text, 'error', 20_000);
}

let catchingUp = false;
/** Settled when the pass of `catchUp` that is under way, if any, has ended. */
let passEnded: Promise<void> = Promise.resolve();
/** What the pass under way is writing: off the books, and not yet known to be stored. */
let settling: Pick<typeof unsaved, 'runs' | 'notes' | 'forgot'> | null = null;

/**
 * Whether this tab has itself dropped the "deleted" note about a run (the run was put back on
 * purpose, or its source's deleted runs were forgotten) and storage may not know yet.
 */
function droppedHere(id: string): boolean {
  const source = id.slice(0, id.indexOf(':'));
  return [unsaved, settling].some(
    (owed) => owed?.notes.get(id)?.back === true || owed?.forgot.has(source) === true,
  );
}

/** Runs that a write under way is storing for the first time, and how many writes are. */
const beingPut = new Map<string, number>();

/**
 * Whether a run on this page may not be in storage yet for a reason of this tab's own: its
 * first save is under way, or failed and is owed.
 */
function putOwed(id: string): boolean {
  return beingPut.has(id) || [unsaved, settling].some((owed) => owed?.runs.get(id) === false);
}

/**
 * After a failed write the database lacks things the page shows, and would go on lacking them even
 * once writes work again (space was freed, say): only what changes from then on would be saved,
 * and the rest would be gone at the next visit without a word. So the first write that succeeds
 * again is followed by saving what the failed ones should have.
 *
 * Only that, as a rule: this tab's picture of the rest may be out of date, and written whole it
 * would bring back a run that another tab has deleted since and wipe the note that it was. That
 * goes as well for a page that has just been merged with what is stored (the stored library was
 * read late): what the merge changed is owed, run by run (see `oweMerge`). The whole page is
 * written only after "Delete all runs", which goes for every tab.
 */
async function catchUp(): Promise<void> {
  if (catchingUp) return;
  if (!loaded && isBusy()) {
    // An import or a sync is under way against the page as it is. Its results are merged with
    // what is stored once it is done, not in the middle of it.
    adoptWhenIdle();
    return;
  }
  catchingUp = true;
  let ended = (): void => undefined;
  passEnded = new Promise<void>((resolve) => (ended = resolve));
  const adopting = !loaded;
  try {
    // Put off when a job began while storage was being read: it is done after the job.
    if (adopting && !(await adoptStored())) return;
    const s = getState();
    // What this pass covers is taken off the books now: a write that fails while it runs is
    // owed afresh, and is not settled by it.
    const owed = {
      cleared: unsaved.cleared,
      removed: unsaved.removed,
      runs: unsaved.runs,
      loops: unsaved.loops,
      notes: unsaved.notes,
      forgot: unsaved.forgot,
    };
    unsaved.cleared = false;
    unsaved.removed = new Set();
    unsaved.runs = new Map();
    unsaved.loops = new Set();
    unsaved.notes = new Map();
    unsaved.forgot = new Set();
    settling = owed;
    const whole = owed.cleared;
    try {
      if (whole) {
        await resave(
          { activities: s.activities, loops: [...s.loops.values()], kv: { decisions } },
          [...owed.removed],
          owed.cleared,
        );
      } else {
        const here = new Map(s.activities.map((a) => [a.id, a]));
        const runsOwed = [...owed.runs].flatMap(([id, ifStored]) => {
          const run = here.get(id);
          return run ? [{ run, ifStored }] : [];
        });
        const mine = decisions;
        const noted = new Map(
          [...owed.notes].map(([id, marks]) => [id, { marks, note: mine[id] }]),
        );
        await mend({
          // A run that is on the page again was put back since: its deletion is not owed.
          remove: [...owed.removed].filter((id) => !here.has(id)),
          put: runsOwed.filter((r) => !r.ifStored).map((r) => r.run),
          update: runsOwed.filter((r) => r.ifStored).map((r) => r.run),
          loops: [...owed.loops].flatMap((id) => {
            const found = here.has(id) ? s.loops.get(id) : undefined;
            return found ? [found] : [];
          }),
          // A choice about a run is noted only where the run is, once the runs above are in.
          ask: [...owed.notes].flatMap(([id, marks]) => (marks.withRun ? [id] : [])),
          kv:
            noted.size || owed.forgot.size
              ? {
                  decisions: (stored, held) => {
                    const notes = stored && typeof stored === 'object' ? (stored as Notes) : {};
                    const next = owed.forgot.size
                      ? withoutDeleted(notes, owed.forgot)
                      : { ...notes };
                    // A deletion this tab knows of was noted after it forgot the others.
                    for (const [id, d] of Object.entries(notes)) {
                      if (d.removed && mine[id]?.removed) next[id] = d;
                    }
                    for (const [id, { marks, note }] of noted)
                      layNote(next, id, note ?? null, marks, held);
                    return next;
                  },
                }
              : {},
        });
      }
    } catch (err) {
      // Nothing of it was stored (one transaction): all of it is owed still.
      unsaved.cleared ||= owed.cleared;
      owe({
        removes: [...owed.removed],
        puts: [...owed.runs].flatMap(([id, ifStored]) => (ifStored ? [] : [id])),
        changed: [...owed.runs].flatMap(([id, ifStored]) => (ifStored ? [id] : [])),
        loops: [...owed.loops],
        notes: owed.notes,
        forgot: [...owed.forgot],
      });
      throw err;
    } finally {
      settling = null;
    }
    if (
      !unsaved.cleared &&
      !unsaved.removed.size &&
      !unsaved.runs.size &&
      !unsaved.loops.size &&
      !unsaved.notes.size &&
      !unsaved.forgot.size
    ) {
      unsaved.any = false;
      storageWarned = false;
      setState({ storageError: null });
      announceChange();
      // The whole page was written just now: what it shows is what is stored. When only this
      // tab's own changes were written, the page may be behind: see `sayOnceRead`.
      if (whole) toast(STORAGE_WORKS, 'success');
      else await sayOnceRead();
    }
  } catch (err) {
    console.error('Storage is still not taking everything', err);
  } finally {
    catchingUp = false;
    ended();
    if (adopting && loaded) {
      // The stored runs are on the page now, whether or not saving worked just now: the map
      // has to show them, and from here on this tab is one of those that share the database.
      listenToOtherTabs();
      void refreshTerritory();
    }
  }
}

const STORAGE_WORKS = 'Storage is working again. Everything you see here is saved.';

/**
 * Set when saving works again and the sentence that says so is still owed: it speaks of what
 * the page shows, so it waits until the page has been read from storage again.
 */
let sayWhenRead = false;

/**
 * Saving works again, and what this tab owed is stored. If another tab stored something while
 * this one could not save (and so did not read), the page is behind: a run deleted there is
 * still shown here. So the page is read again first, now or as soon as this tab rests, and
 * "Everything you see here is saved" is said of the page as it is then (see `reloadFromStorage`).
 */
async function sayOnceRead(): Promise<void> {
  sayWhenRead = true;
  if (isBusy() || refreshing) {
    reloadWanted = true;
    scheduleReload(600);
  } else {
    await reloadFromStorage();
  }
}

let idleTimer: ReturnType<typeof setTimeout> | null = null;

function adoptWhenIdle(): void {
  if (idleTimer) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (!loaded) void catchUp();
  }, 1000);
}

/**
 * Storage could not be read when the app started and can be now: bring in what is stored, and
 * merge it with what was added to the page in the meantime, by the rules any import follows.
 *
 *  - Of two copies of a run the better one is kept, whichever side it is on.
 *  - What was decided about a stored run holds, whichever copy is kept; what the user chose by
 *    hand on the page since is the newer word and goes on top.
 *  - A run that was deleted stays deleted: one deleted before does not come back because a sync
 *    fetched it while the page knew nothing (only because the user imported it again), and one
 *    deleted on the page since goes from what is stored as well.
 *  - In the end the runs and the notes kept about them (`decisions`) say the same.
 *
 * False when it was put off because a job began in the meantime.
 */
async function adoptStored(): Promise<boolean> {
  const stored = await loadAll();
  const storedDecisions = (await kvGet<Record<string, Decision>>('decisions')) ?? {};
  if (isBusy()) {
    // An import or a sync began while storage was being read (which can take seconds). It goes
    // by the page as it was, without the stored runs: were they put on the page now, what the
    // job still delivers would be laid over them unmerged. So the merge waits for the job, and
    // reads again then. From here to the end nothing waits, so no job can begin in between.
    adoptWhenIdle();
    return false;
  }
  /** The backup's settings gave way to the stored ones just now, and what counts changed. */
  let countsAnew = false;
  let ownSettingsBack = false;
  if (meanwhile.settingsOnTrial) {
    // A backup's settings come along only into an empty app. Now it is known whether the app
    // was one when the backup was restored: if so they are stored, and if not the stored ones
    // are back in use, with whatever the user changed by hand since.
    if (meanwhile.settingsOnTrial.emptied || !stored.activities.length) {
      saveSettings(getState().settings);
    } else {
      const onTrial = JSON.stringify(getState().settings);
      countsAnew = adoptSettings();
      ownSettingsBack = JSON.stringify(getState().settings) !== onTrial;
    }
    meanwhile.settingsOnTrial = null;
  }
  const s = getState();
  const params = s.settings.loopParams;
  const byId = new Map<string, Activity>();
  const loops = new Map<string, ActivityLoops>();
  let notes: Record<string, Decision>;

  if (unsaved.cleared) {
    // "Delete all runs" was used in the meantime: that goes for what is stored as well. As after
    // any "Delete all", what was decided about synced runs holds for when a sync brings them
    // back (see `deleteEverything`), unless something else was decided here since.
    const returning = new Set(
      meanwhile.syncedReturn
        ? stored.activities.filter((a) => a.cachedAt !== undefined).map((a) => a.id)
        : [],
    );
    const kept = Object.fromEntries(
      Object.entries(storedDecisions).filter(([id, d]) => returning.has(id) && !d.removed),
    );
    notes = notesOver(kept);
    for (const mine of s.activities) {
      // A run that a sync has brought back already takes them, as it would have then.
      const d = kept[mine.id];
      const next = withChoice(d ? withChoices(mine, d) : mine, meanwhile.choices.get(mine.id));
      byId.set(next.id, next);
      const found = s.loops.get(mine.id);
      if (found && found.key === loopCacheKey(next, params)) loops.set(next.id, found);
    }
    // For a run that is still away, what the user chose by hand before "Delete all" goes on
    // top of the stored note: the page's own note knew nothing of what was stored.
    for (const [id, choice] of meanwhile.choices) {
      const d = kept[id];
      if (d && !byId.has(id)) notes[id] = noteWithChoice(d, choice);
    }
  } else {
    const before = meanwhile.forgotDeleted.size
      ? withoutDeleted(storedDecisions, meanwhile.forgotDeleted)
      : storedDecisions;
    notes = notesOver(before);
    const deletedBefore = Object.entries(before).flatMap(([id, d]) =>
      d.removed ? [deletedAsRun(id, d.removed)] : [],
    );
    // Runs the user deleted on the page since go from what is stored as well, under whichever
    // name they are stored there (the watch's file here, the same workout from Strava there).
    const deletedSince = [...unsaved.removed].flatMap((id) => {
      const note = decisions[id]?.removed;
      return note ? [deletedAsRun(id, note)] : [];
    });
    for (const a of stored.activities) {
      if (unsaved.removed.has(a.id)) continue;
      const lite = toLite(a);
      if (deletedSince.some((gone) => isSameRun(gone, lite))) {
        unsaved.removed.add(a.id);
        continue;
      }
      byId.set(a.id, a);
    }
    for (const l of stored.loops) if (byId.has(l.activityId)) loops.set(l.activityId, l);
    // A backup restored meanwhile noted its choices by run, also for runs the page did not
    // hold under that name: it held another copy of the run (the same workout as Apple Health
    // or the watch's file gave it), or none. As at any restore, such a note holds for the
    // stored run of that name when nothing was decided about it here (see `restoreBackup`).
    // What the user chose by hand since goes on top of it, further down.
    const given = new Set<string>();
    for (const [id, d] of Object.entries(decisions)) {
      if (d.removed || !Object.keys(d).length || id in before || meanwhile.choices.has(id))
        continue;
      const run = byId.get(id);
      if (!run || Object.keys(decisionOf(run)).length) continue;
      const chosen = withAdded(run, d);
      byId.set(id, chosen);
      given.add(id);
      if (loops.get(id)?.key !== loopCacheKey(chosen, params)) loops.delete(id);
    }
    const known = [...byId.values()].map(toLite);
    for (const mine of s.activities) {
      const lite = toLite(mine);
      const deleted = deletedBefore.filter((gone) => gone.id === mine.id || isSameRun(gone, lite));
      if (meanwhile.unasked.has(mine.id)) {
        // Fetched by a sync that could not know the run had been deleted: left out now, as a
        // sync leaves it out when the page knows.
        if (deleted.length) continue;
      } else {
        // Put here by the user, so no longer a deleted run: also not under the name it had when
        // it was deleted (its file then, the same workout from Apple Health now).
        for (const gone of deleted) if (notes[gone.id] === before[gone.id]) delete notes[gone.id];
      }
      const choice = meanwhile.choices.get(mine.id);
      const same = byId.get(mine.id);
      // What the page's copy carries and the user did not choose by hand came with a backup. A
      // backup gives its choices to a run about which nothing was decided here, and to no other
      // (see `restoreBackup`): so they hold for a stored run that has no note, under its own
      // name or the page copy's, and carries no choice itself (but for one given it just now).
      // They are the backup's notes: a choice that its copy of the run carries without a note
      // of it is not passed on to a run that is here, as at a restore with storage working.
      const noted = decisions[mine.id];
      const brought = noted && !noted.removed ? decisionOf(mine) : {};
      const undecided = (storedCopy: Activity) =>
        !(storedCopy.id in before) &&
        !(mine.id in before) &&
        (given.has(storedCopy.id) || !Object.keys(decisionOf(storedCopy)).length);
      let next: Activity;
      if (same && mine.cachedAt !== undefined && same.cachedAt !== undefined) {
        // A synced run fetched afresh: the new copy, as a sync would have refreshed it in place.
        next = { ...withChoicesOf(mine, same), importedAt: same.importedAt };
        if (undecided(same)) next = withAdded(next, brought);
      } else {
        const decision = mergeDecision(lite, known);
        if (decision.action === 'skip') {
          // The stored copy is as good and stays. Taken over from the page are what the user
          // chose about the run by hand, and what a backup says about a run nobody decided about.
          const kept = byId.get(decision.existingId);
          if (!kept) continue;
          const takes = kept.id === mine.id && Object.keys(brought).length > 0 && undecided(kept);
          if (!takes && !choice) continue;
          next = takes ? withAdded(kept, brought) : kept;
        } else if (decision.action === 'replace') {
          const old = byId.get(decision.existingId);
          if (!old) next = mine;
          else if (undecided(old)) next = withAdded(withChoicesOf(mine, old), brought);
          else {
            next = withChoicesOf(mine, old);
            // What was decided about the stored copy goes with the run to its new name, also
            // when it was to take a choice back (noted as that below, see `agreeing`).
            if (!(mine.id in notes)) notes[mine.id] = {};
          }
          if (old && old.id !== mine.id) {
            byId.delete(old.id);
            loops.delete(old.id);
            unsaved.removed.add(old.id);
          }
          const at = known.findIndex((k) => k.id === decision.existingId);
          if (at >= 0) known.splice(at, 1);
          known.push(lite);
        } else {
          // Not stored. What was decided about it before it was cleared away (a synced run, a
          // week old) still holds, as it does when a sync brings such a run back.
          const d = before[mine.id];
          next = d && !d.removed ? withChoices(mine, d) : mine;
          known.push(lite);
        }
      }
      next = withChoice(next, choice);
      byId.set(next.id, next);
      // Loops are kept only while they belong to the run as it now stands (closed by hand or not).
      const key = loopCacheKey(next, params);
      const fit = [next.id === mine.id ? s.loops.get(mine.id) : undefined, loops.get(next.id)].find(
        (l) => l?.key === key,
      );
      if (fit) loops.set(next.id, fit);
      else loops.delete(next.id);
    }
  }

  decisions = agreeing(notes, byId.values());
  /** Still here, and counting as it did on the page. */
  const asItWas = (mine: Activity): boolean => {
    const now = byId.get(mine.id);
    return (
      !!now &&
      !now.excluded === !mine.excluded &&
      !now.forceClose === !mine.forceClose &&
      now.sport === mine.sport
    );
  };
  setState({
    activities: sortActivities([...byId.values()]),
    loops,
    selectedId: s.selectedId !== null && byId.has(s.selectedId) ? s.selectedId : null,
    // "New ground" was said of a page that did not know the stored runs. It stays up only when
    // it is still true: nothing was stored, no run of the page was left out just now (one
    // deleted before) or counts differently (set aside before it was cleared, say), and the
    // settings it was worked out under are the ones still in use.
    gain:
      (unsaved.cleared || !stored.activities.length) && !countsAnew && s.activities.every(asItWas)
        ? s.gain
        : null,
  });
  if (ownSettingsBack) {
    // The map and the lists change under the user's eyes: say why.
    toast(
      'Runs were already stored on this device, so its own settings are in use again, not the backup’s.',
      'info',
      10_000,
    );
  }
  loaded = true;
  // The page is now the stored library with this session merged in, and none of that is saved.
  if (!unsaved.cleared) oweMerge(stored, storedDecisions);
  meanwhile.choices.clear();
  meanwhile.unasked.clear();
  meanwhile.forgotDeleted.clear();
  meanwhile.syncedReturn = false;
  return true;
}

/**
 * The page has just been merged with what was read from storage (see `adoptStored`): owe what
 * the merge changed against what was read, and nothing else. The rest of the page is what is
 * stored already, or was a moment ago: written again, it would undo whatever another tab stores
 * between the read and the save. That can be a long while when the first save fails.
 *
 * After "Delete all runs" there is nothing to compare with: the whole page is written then.
 */
function oweMerge(
  stored: { activities: readonly Activity[]; loops: readonly ActivityLoops[] },
  storedNotes: Readonly<Record<string, Decision>>,
): void {
  const s = getState();
  const was = new Map(stored.activities.map((a) => [a.id, a]));
  const here = new Map(s.activities.map((a) => [a.id, a]));
  const loopsWere = new Map(stored.loops.map((l) => [l.activityId, l]));
  // Told apart by identity: a stored run or its loops that the merge left alone is the very
  // object that was read.
  const fresh = s.activities.filter((a) => !was.has(a.id));
  const altered = s.activities.filter((a) => was.has(a.id) && was.get(a.id) !== a);
  const notes = new Map<string, NoteMarks>();
  for (const id of new Set([...Object.keys(storedNotes), ...Object.keys(decisions)])) {
    const before = storedNotes[id];
    const now = decisions[id];
    if (JSON.stringify(before) === JSON.stringify(now)) continue;
    // Where the merge took "deleted" off a run, the run is back on purpose (see `layNote`).
    notes.set(id, { yields: false, back: !!before?.removed && !now?.removed, withRun: false });
  }
  owe({
    removes: stored.activities.filter((a) => !here.has(a.id)).map((a) => a.id),
    puts: fresh.map((a) => a.id),
    changed: altered.map((a) => a.id),
    loops: [...s.loops].flatMap(([id, l]) => (loopsWere.get(id) !== l ? [id] : [])),
    notes,
    forgot: [...meanwhile.forgotDeleted],
  });
}

/**
 * The notes of this session laid over the stored ones. What the user decided here by hand is
 * the newer word. What merely came with a backup file gives way to what is stored, as at any
 * restore, and holds where nothing is stored about the run (for the run itself, see `brought`
 * in `adoptStored`). And a deletion noted before is not overruled by a choice: only by the run
 * itself, put back on the page on purpose (see `agreeing`).
 */
function notesOver(before: Readonly<Record<string, Decision>>): Record<string, Decision> {
  const out = { ...before };
  for (const [id, d] of Object.entries(decisions)) {
    const stored = before[id];
    const byHand = d.removed ? unsaved.removed.has(id) : meanwhile.choices.has(id);
    if (!stored || (byHand && (d.removed || !stored.removed))) out[id] = d;
  }
  return out;
}

/** Try once more to save everything, at the user's request. True when storage is whole again. */
export async function retrySaving(): Promise<boolean> {
  // Never read: what is stored is brought in first, and only then is anything written.
  if (!loaded) unsaved.any = true;
  if (!unsaved.any) {
    // Nothing failed to be written: see whether storage takes a write now. One that changes
    // nothing, since nothing is owed and this tab's picture may be older than what is stored.
    try {
      await kvUpdate<Notes>('decisions', (stored) =>
        stored && typeof stored === 'object' ? stored : {},
      );
      storageWarned = false;
      setState({ storageError: null });
      announceChange();
      await sayOnceRead();
      return true;
    } catch (err) {
      setState({ storageError: message(err) });
      toast('Still not able to save here. A backup file keeps your runs safe.', 'error');
      return false;
    }
  }
  // A pass that began before this press, while storage still refused perhaps, says nothing
  // about now: it is waited for, and if it left anything unsaved this press tries afresh.
  await passEnded;
  if (unsaved.any) await catchUp();
  const whole = !unsaved.any;
  if (whole) return true;
  if (!loaded && isBusy()) {
    // Not tried, or read and put off: the stored runs are taken in when the job is done.
    toast('Still busy with the last job. Rilling tries to save again as soon as it is done.');
  } else {
    toast('Still not able to save here. A backup file keeps your runs safe.', 'error');
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Other tabs
// ---------------------------------------------------------------------------------------------

/**
 * Two tabs of the app share one database but each has its own picture of it in memory. Without a
 * word between them, a tab left open would write runs back that the other has just deleted. So
 * every tab says when it has stored something, and the others read the database again.
 */
let channel: BroadcastChannel | null = null;
let announceTimer: ReturnType<typeof setTimeout> | null = null;
let reloadTimer: ReturnType<typeof setTimeout> | null = null;
let reloadWanted = false;

function announceChange(): void {
  if (!channel || announceTimer) return;
  // An import writes many times a second: one word for the lot.
  announceTimer = setTimeout(() => {
    announceTimer = null;
    try {
      channel?.postMessage({ type: 'changed' });
    } catch {
      // A closed channel: nobody to tell.
    }
  }, 250);
}

function listenToOtherTabs(): void {
  if (channel || typeof BroadcastChannel !== 'function') return;
  channel = new BroadcastChannel('rilling');
  channel.onmessage = () => {
    reloadWanted = true;
    scheduleReload(600);
  };
  // The browser tells every other tab when the settings are stored (never the tab that did it).
  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('storage', (event: Event) => {
      const key = (event as StorageEvent).key;
      if (key !== null && key !== SETTINGS_KEY) return;
      if (adoptSettings()) void refreshTerritory();
    });
  }
}

/**
 * Take over the settings as another tab stored them. Two tabs working to different loop rules
 * would each find the other's loops out of date and work them out again, in turns, without end.
 * True when the change calls for the territory to be worked out again.
 */
function adoptSettings(): boolean {
  const before = getState().settings;
  const settings = loadSettings();
  if (JSON.stringify(before) === JSON.stringify(settings)) return false;
  setState({ settings });
  const rulesChanged = JSON.stringify(before.loopParams) !== JSON.stringify(settings.loopParams);
  // A search under the old rules is void from here on.
  if (rulesChanged) loopsJob?.cancel();
  return rulesChanged || before.countedSports.join() !== settings.countedSports.join();
}

function scheduleReload(delayMs: number): void {
  if (reloadTimer) return;
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    if (!reloadWanted) return;
    // Not in the middle of this tab's own work: its results would be lost or written twice. And
    // not while this tab holds runs it could not save, which a reload from storage would drop.
    if (isBusy() || refreshing || unsaved.any) {
      scheduleReload(1500);
      return;
    }
    void reloadFromStorage();
  }, delayMs);
}

/** How long to wait before storage is read again after a read that failed: longer each time. */
let rereadMs = 1500;

/**
 * Put what is stored on the page in place of what the page holds. When it could not be done
 * (the read failed, or this tab was at work meanwhile) it is tried again by itself, later.
 */
async function reloadFromStorage(): Promise<void> {
  // This read answers every wish for one made up to now. One that comes while it runs (the
  // other tab stores something more) is for a later read.
  reloadWanted = false;
  // What the other tab stored was worked out under its settings: go by the same ones.
  adoptSettings();
  const before = changesHere;
  let stored: Stored;
  try {
    stored = await readStored();
  } catch (err) {
    console.error('Could not read what is stored', err);
    // The page stays as it is, perhaps behind what is stored: nothing is said about it, and
    // the read is tried again.
    reloadWanted = true;
    scheduleReload(rereadMs);
    rereadMs = Math.min(rereadMs * 2, 60_000);
    return;
  }
  rereadMs = 1500;
  if (changesHere !== before || isBusy() || refreshing || unsaved.any) {
    // Something was done in this tab while storage was being read (a run set aside, an import
    // begun). What was read may lack it, and put on the page it would undo it there. It is
    // thrown away, and storage is read again once this tab is at rest.
    reloadWanted = true;
    scheduleReload(1500);
    return;
  }
  showStored(stored);
  // Not waited for: with many runs it can take long, and no caller depends on it. The sentence
  // does: the map and the figures above it are part of what the user sees, and they show a run
  // that is gone until the territory has been worked out without it. If another read is wanted
  // by then, that one says it.
  void refreshTerritory().then(() => {
    if (!sayWhenRead || reloadWanted) return;
    if (signatureOf(territoryInputs()) !== territorySignature) return;
    sayWhenRead = false;
    toast(STORAGE_WORKS, 'success');
  });
}

function existing(
  s: AppState = getState(),
  withDeleted = false,
  deletedSince?: number,
): ExistingActivity[] {
  const list = s.activities.map((a) => {
    const e: ExistingActivity = toLite(a);
    if (a.cachedAt !== undefined) e.cachedAt = a.cachedAt;
    const loops = s.loops.get(a.id);
    if (loops) e.loopKey = loops.key;
    if (a.excluded) e.excluded = true;
    if (a.forceClose) e.forceClose = true;
    if (a.sportEdited) e.userSport = a.sport;
    // So that an import says when one of its files is a copy of such a run (see `runIngest`).
    if (meanwhile.unasked.has(a.id)) e.unasked = true;
    return e;
  });
  if (withDeleted) {
    // For a Strava sync, runs the user deleted count as still here: Strava's copy of such a run
    // is then recognised and left out, instead of coming back at every sync. (`removed` tells
    // the worker that nothing may replace the entry, however good the copy that arrives.)
    const here = new Set(s.activities.map((a) => a.id));
    for (const [id, decision] of Object.entries(decisions)) {
      if (!decision.removed || here.has(id)) continue;
      // See `IngestOptions.keepDeletedSince`: a deletion up to that moment does not count.
      if (deletedSince !== undefined && !((decision.removed.at ?? 0) > deletedSince)) continue;
      list.push({ ...deletedAsRun(id, decision.removed), removed: true });
    }
  }
  return list;
}

/**
 * These runs are here again because the user put them here (a file import, a restored backup):
 * they are no longer remembered as deleted.
 */
function unmarkDeleted(ids: readonly string[]): void {
  const back = ids.filter((id) => decisions[id]?.removed);
  if (back.length) noteDecisions(Object.fromEntries(back.map((id) => [id, null])));
}

/**
 * Note what was decided about runs, here and in storage: `changes` holds the new note for each
 * run, or null when nothing is noted about it any more. Storage is changed run by run, never
 * written whole from this tab's picture: another tab may have noted things this one has not
 * read yet (a run deleted there), and those must stay. `yielding` notes (from a backup file)
 * also leave alone whatever storage already holds about the same run.
 */
function noteDecisions(changes: Readonly<Record<string, Decision | null>>, yielding = false): void {
  const here = { ...decisions };
  for (const [id, d] of Object.entries(changes)) {
    if (d) here[id] = d;
    else delete here[id];
  }
  decisions = here;
  const marks = new Map(
    Object.entries(changes).map(([id, d]) => [
      id,
      { yields: yielding, back: d === null, withRun: false },
    ]),
  );
  void persist(
    () =>
      kvUpdate<Notes>('decisions', (stored) => {
        const next = { ...(stored && typeof stored === 'object' ? stored : {}) };
        for (const [id, d] of Object.entries(changes)) {
          // A note this tab dropped earlier and could not store yet counts with this one.
          const back = d === null || droppedHere(id);
          layNote(next, id, d, { yields: yielding, back, withRun: false }, NO_RUNS);
        }
        return next;
      }),
    { notes: marks },
  );
}

/**
 * Put one note of this tab into the stored notes (`note` null: nothing is noted any more), by
 * the rules that keep two tabs from undoing each other.
 *
 *  - A note that came with a backup leaves alone whatever is stored about the run.
 *  - A choice does not overrule "deleted". This tab's picture has no run that it knows to be
 *    deleted, so a stored "deleted" under a run it makes a choice about was noted by another
 *    tab since this one last read: the run is gone, and stays gone. Only when this tab itself
 *    dropped the note, because the run was put back on purpose, does its word count.
 *  - A choice about one of the user's own runs (`withRun`) is noted only where storage holds
 *    the run: `held` names the runs it does. Where it does not, another tab has deleted the
 *    run since this one last read, perhaps with "Delete all runs", which leaves no note that
 *    says so. A note left behind would set the run aside again when its file is imported
 *    afresh. (A synced run is another matter: what is decided about it is noted for its
 *    return, also while it is cleared for being a week old.)
 */
function layNote(
  stored: Notes,
  id: string,
  note: Decision | null,
  marks: NoteMarks,
  held: ReadonlySet<string>,
): void {
  if (marks.yields && id in stored) return;
  if (note && !note.removed && stored[id]?.removed && !marks.back) return;
  if (marks.withRun && note && !note.removed && !held.has(id)) return;
  if (note) stored[id] = note;
  else delete stored[id];
}

const NO_RUNS: ReadonlySet<string> = new Set();

/** The notes, less those that say "deleted" about a run of one of these sources. */
function withoutDeleted(
  notes: Readonly<Record<string, Decision>>,
  sources: ReadonlySet<string>,
): Record<string, Decision> {
  const forgotten = (id: string) => sources.has(id.slice(0, id.indexOf(':')));
  return Object.fromEntries(
    Object.entries(notes).filter(([id, d]) => !(d.removed && forgotten(id))),
  );
}

/**
 * Forget which runs of a source were deleted. Called when Strava is disconnected: connecting
 * again starts from scratch, with everything Strava lists.
 *
 * Only the runs that were that source's own when they were deleted: a run deleted as a workout
 * from Apple Health or as a file is a decision about a run that was here for good, and it holds
 * when Strava, connected again, lists the same run.
 */
export function forgetDeletedRuns(source: Activity['source']): void {
  const sources = new Set<string>([source]);
  const known = Object.keys(withoutDeleted(decisions, sources)).length;
  const had = Object.keys(decisions).length !== known;
  decisions = withoutDeleted(decisions, sources);
  if (!loaded) {
    // The notes in storage are not known yet: they are dropped when it is read.
    meanwhile.forgotDeleted.add(source);
    if (!had) return;
  }
  // Every such note goes, also one that another tab wrote and this one has not read yet.
  void persist(
    () =>
      kvUpdate<Notes>('decisions', (stored) =>
        withoutDeleted(stored && typeof stored === 'object' ? stored : {}, sources),
      ),
    { forgot: [source] },
  );
}

/** The user's choices as a run carries them, in the form in which they are kept apart from it. */
function decisionOf(activity: Activity): Decision {
  const d: Decision = {};
  if (activity.excluded) d.excluded = true;
  if (activity.forceClose) d.forceClose = true;
  if (activity.sportEdited) d.sport = activity.sport;
  return d;
}

/**
 * The notes kept about runs, made to say what the runs that are here say themselves: a run that
 * is here carries its choices, and is not a deleted one.
 */
function agreeing(
  notes: Readonly<Record<string, Decision>>,
  activities: Iterable<Activity>,
): Record<string, Decision> {
  const out = { ...notes };
  for (const a of activities) {
    const d = decisionOf(a);
    const noted = out[a.id];
    // A choice that was taken back stays noted as that (see `Decision`).
    if (Object.keys(d).length || (noted && !noted.removed)) out[a.id] = d;
    else delete out[a.id];
  }
  return out;
}

function withDecision(activity: Activity): Activity {
  return withAdded(activity, decisions[activity.id]);
}

/** `activity` with these choices added to those it carries itself. */
function withAdded(activity: Activity, d: Decision | undefined): Activity {
  if (!d) return activity;
  const next = { ...activity };
  if (d.excluded) next.excluded = true;
  if (d.forceClose) next.forceClose = true;
  if (d.sport) {
    next.sport = d.sport;
    next.sportGuessed = false;
    next.sportEdited = true;
  }
  return next;
}

// ---------------------------------------------------------------------------------------------
// Jobs (one long-running thing at a time, with a progress bar)
// ---------------------------------------------------------------------------------------------

export function isBusy(): boolean {
  return getState().job !== null;
}

export function beginJob(label: string, cancel?: () => void): void {
  cancelCurrent = cancel ?? null;
  setState({ job: { label, done: 0, total: 0, cancellable: !!cancel } });
}

export function updateJob(label: string, done: number, total: number): void {
  const job = getState().job;
  if (job) setState({ job: { ...job, label, done, total } });
}

export function endJob(): void {
  cancelCurrent = null;
  setState({ job: null });
}

export function cancelJob(): void {
  cancelCurrent?.();
}

/**
 * Goes up whenever stored runs are wiped while a job may still be delivering: whatever a job
 * started before that still sends is dropped, and it reports nothing.
 */
let ingestEpoch = 0;

/** Stop the running job, if any, and discard what it has not delivered yet. */
export function abandonJob(): void {
  ingestEpoch++;
  cancelJob();
}

// ---------------------------------------------------------------------------------------------
// Start-up
// ---------------------------------------------------------------------------------------------

export async function init(): Promise<void> {
  try {
    await loadStored();
  } catch (err) {
    console.error('Could not open storage', err);
    setState({ ready: true });
    warnStorage(
      err,
      isNative()
        ? 'Rilling cannot store anything on this device right now (its storage may be full). You can look around, but runs added now will be gone when the app closes.'
        : 'Your browser is not letting Rilling store anything (private browsing, or storage is blocked or full). You can look around, but runs added now will be gone when this tab closes.',
    );
    // Often it is only slow (a phone waking up, another tab letting go): look again by itself.
    unsaved.any = true;
    for (const wait of [4000, 15_000, 45_000]) {
      setTimeout(() => {
        if (!loaded) void catchUp();
      }, wait);
    }
    return;
  }
  setState({ ready: true });
  listenToOtherTabs();
  // Not waited for: with many runs and changed loop rules this takes minutes, and the rest of the
  // start-up (the Strava connection, a sign-in on its way back) has no reason to wait behind it.
  void refreshTerritory().then(async () => {
    if (getState().activities.length) setState({ persistent: await requestPersistence() });
  });
}

/** Everything the database holds that the page shows or goes by. */
interface Stored {
  activities: Activity[];
  loops: ActivityLoops[];
  decisions: Record<string, Decision>;
  cache: TerritoryCache | undefined;
}

async function readStored(): Promise<Stored> {
  const stored = await loadAll();
  const notes = (await kvGet<Record<string, Decision>>('decisions')) ?? {};
  const cache = await kvGet<TerritoryCache>('territory');
  return { ...stored, decisions: notes, cache };
}

/** Read everything from the database into the store, at start-up. */
async function loadStored(): Promise<void> {
  showStored(await readStored());
}

/** Put what was read from the database on the page, in place of what the page held. */
function showStored(stored: Stored): void {
  const { cache } = stored;
  decisions = stored.decisions;

  const activities = sortActivities(stored.activities);
  const ids = new Set(activities.map((a) => a.id));
  const loops = new Map<string, ActivityLoops>();
  for (const l of stored.loops) if (ids.has(l.activityId)) loops.set(l.activityId, l);
  const selectedId = getState().selectedId;
  setState({
    activities,
    loops,
    selectedId: selectedId !== null && ids.has(selectedId) ? selectedId : null,
  });

  loaded = true;

  // Show the stored territory straight away when it still matches what is on disk.
  const signature = signatureOf(territoryInputs());
  if (cache && cache.signature === signature && isTerritory(cache.territory)) {
    territorySignature = signature;
    territoryOrder = Array.isArray(cache.order) ? cache.order : null;
    applyTerritory(cache.territory);
  } else if (
    cache &&
    isTerritory(cache.territory) &&
    !getState().territory.contributions.length &&
    activities.some((a) => loops.get(a.id)?.key !== loopCacheKey(a, getState().settings.loopParams))
  ) {
    // The stored loops were found by an earlier version of the loop finder (or under other
    // rules) and are about to be found again, which takes a while with many runs. Until then
    // the territory as it was last worked out is a far better picture than none at all. It is
    // shown without being taken for current: the refresh that follows replaces it, whatever it
    // finds (no loops at all included), and does not build on it.
    territorySignature = STALE_SIGNATURE;
    territoryOrder = null;
    applyTerritory(cache.territory);
  }
}

/** Resolves once loops and territory are up to date with what is stored (at once if they are). */
export function territorySettled(): Promise<void> {
  return refreshing ?? Promise.resolve();
}

/**
 * Strava's API terms: data fetched through the API may not be kept for more than seven days
 * unless it is refreshed. Anything older goes; the next sync brings it back.
 *
 * Called by the Strava plugin after it has had its chance to refresh the cache (a sync renews
 * every run Strava still lists), so that opening the app after a week away does not empty the map
 * only to fill it again a moment later. Returns how many runs were cleared.
 */
export async function purgeExpiredStrava(): Promise<number> {
  if (isBusy()) return 0;
  const now = Date.now();
  const expired = getState()
    .activities.filter((a) => a.cachedAt !== undefined && now - a.cachedAt > STRAVA_CACHE_MS)
    .map((a) => a.id);
  if (!expired.length) return 0;
  // The user's decisions about these runs are kept for when they come back.
  await removeActivities(expired, false);
  toast(
    `${expired.length.toLocaleString()} run${expired.length === 1 ? '' : 's'} fetched from Strava more than a week ago ${expired.length === 1 ? 'was' : 'were'} cleared (Strava's caching rule). Syncing brings them back.`,
    'info',
    10_000,
  );
  return expired.length;
}

function isTerritory(t: unknown): t is Territory {
  const c = t as Territory | undefined;
  return (
    !!c &&
    Array.isArray(c.polygons) &&
    Array.isArray(c.contributions) &&
    typeof c.areaM2 === 'number'
  );
}

// ---------------------------------------------------------------------------------------------
// Territory
// ---------------------------------------------------------------------------------------------

let territorySignature = signatureOf([]);
/** Stands for "what is on screen was not built from the current loops": equal to no signature. */
const STALE_SIGNATURE = 'stale';
/** The inputs the territory on screen was built from, oldest first; null when not known. */
let territoryOrder: string[] | null = [];
/** The engine worker that built (and so remembers) the territory on screen. */
let primedWorker = -1;
let refreshing: Promise<void> | null = null;
let dirty = false;
/** The loop search of the refresh in hand, so a change of rules can stop it. */
let loopsJob: { cancel(): void } | null = null;
/** Which loops the engine worker has been sent and still remembers (see TerritoryInputRef). */
let sentToWorker: { worker: number; signatures: Set<string> } = {
  worker: -1,
  signatures: new Set(),
};

function territoryInputs(s: AppState = getState()): KeyedTerritoryInput[] {
  const params = s.settings.loopParams;
  const out: KeyedTerritoryInput[] = [];
  for (const a of s.activities) {
    if (!isCounted(a, s.settings)) continue;
    const l = s.loops.get(a.id);
    if (!l || !l.polygons.length || l.key !== loopCacheKey(a, params)) continue;
    out.push({ activityId: a.id, startTime: a.startTime, polygons: l.polygons, key: l.key });
  }
  return out.sort(compareByStart);
}

function signatureOf(inputs: readonly KeyedTerritoryInput[]): string {
  const list = inputs.map((i) => `${i.activityId}|${i.key}|${i.startTime}`).join('\n');
  // Two independent hashes: a collision would show a stale territory, so make it implausible.
  return `${inputs.length}:${hashString(list)}:${hashString(`~${list}`)}`;
}

function applyTerritory(territory: Territory): void {
  const contributions = new Map<string, ActivityContribution>();
  for (const c of territory.contributions) contributions.set(c.activityId, c);
  setState({ territory, contributions });
}

/**
 * Bring loops and territory up to date with the current runs and settings. Safe to call at any
 * time and as often as you like: calls made while a refresh is running fold into one more pass.
 */
export function refreshTerritory(): Promise<void> {
  dirty = true;
  if (!refreshing) {
    refreshing = (async () => {
      try {
        while (dirty) {
          dirty = false;
          await refreshOnce();
        }
      } catch (err) {
        console.error('Territory refresh failed', err);
        toast(`Could not update the territory: ${message(err)}`, 'error');
      } finally {
        refreshing = null;
      }
    })();
  }
  return refreshing;
}

async function refreshOnce(): Promise<void> {
  const s = getState();
  const params = s.settings.loopParams;
  const stale = s.activities.filter((a) => s.loops.get(a.id)?.key !== loopCacheKey(a, params));
  if (stale.length) {
    // Only take over the progress bar when nothing else is using it.
    const showJob = stale.length > 12 && !isBusy();
    if (showJob)
      setState({
        job: { label: 'Finding loops', done: 0, total: stale.length, cancellable: false },
      });
    const job = engine.computeLoops(
      { kind: 'computeLoops', activities: stale, params },
      {
        onProgress: (label, done, total) => {
          if (showJob) setState({ job: { label, done, total, cancellable: false } });
        },
        onLoops: applyLoops,
      },
    );
    loopsJob = job;
    try {
      await job.promise;
    } finally {
      loopsJob = null;
      if (showJob) setState({ job: null });
    }
    // The rules changed, or runs came or went, while that was going on. A territory built now
    // would be built from loops that are partly void (after a change of rules: from none at
    // all, which would show as "no territory"). Leave what is on screen and go round again.
    if (dirty) return;
  }

  const inputs = territoryInputs();
  const signature = signatureOf(inputs);
  if (signature === territorySignature) return;
  const order = inputs.map(inputSignature);
  let territory = EMPTY_TERRITORY;
  if (inputs.length) {
    territory = await buildTerritory(inputs, s.settings.loopParams.gapM);
    // Out of date before it arrived: keep what is on screen until the next pass has the real one.
    if (dirty && signatureOf(territoryInputs()) !== signature) return;
  }
  territorySignature = signature;
  territoryOrder = order;
  applyTerritory(territory);
  // Only there to make the next start quick, and by far the largest thing stored: if it does not
  // fit, nothing is lost, so that is no reason to tell the user their runs are not being saved.
  void kvSet('territory', { signature, territory, order } satisfies TerritoryCache).catch((err) =>
    console.error('The territory could not be kept for a quick start', err),
  );
}

/** How long a territory build may take before the progress bar says what is going on. */
const QUIET_BUILD_MS = 500;

async function buildTerritory(inputs: KeyedTerritoryInput[], gapM: number): Promise<Territory> {
  // A worker that has just started knows nothing: hand it the territory on screen, so that when
  // only newer runs were added it can carry on from there instead of replaying every run.
  const worker = engine.ready();
  const current = getState().territory;
  const base =
    worker !== primedWorker &&
    territoryOrder &&
    territoryOrder.length &&
    current.contributions.length
      ? { territory: current, order: territoryOrder }
      : undefined;
  if (sentToWorker.worker !== worker) sentToWorker = { worker, signatures: new Set() };

  // Taking one run out can mean replaying many: say so when it takes long enough to wonder,
  // whatever the cause, but only if nothing else is using the progress bar.
  let shown = false;
  const timer = setTimeout(() => {
    if (isBusy()) return;
    shown = true;
    setState({ job: { label: 'Updating territory', done: 0, total: 0, cancellable: false } });
  }, QUIET_BUILD_MS);
  const run = (refs: TerritoryInputRef[]) =>
    engine.buildTerritory(
      { kind: 'buildTerritory', inputs: refs, gapM, ...(base ? { base } : {}) },
      {
        onProgress: (label, done, total) => {
          if (shown) setState({ job: { label, done, total, cancellable: false } });
        },
      },
    ).promise;
  try {
    let territory: Territory;
    try {
      // Loops the worker already holds are not copied across again.
      territory = await run(
        inputs.map((input) =>
          sentToWorker.signatures.has(inputSignature(input))
            ? { activityId: input.activityId, startTime: input.startTime, key: input.key }
            : input,
        ),
      );
    } catch (err) {
      if (message(err) !== MISSING_INPUT) throw err;
      territory = await run(inputs);
    }
    primedWorker = worker;
    if (engine.ready() === worker) {
      sentToWorker = { worker, signatures: new Set(inputs.map(inputSignature)) };
    }
    return territory;
  } finally {
    clearTimeout(timer);
    if (shown) setState({ job: null });
  }
}

async function applyLoops(items: ActivityLoops[]): Promise<void> {
  const s = getState();
  const params = s.settings.loopParams;
  const byId = new Map(s.activities.map((a) => [a.id, a]));
  const loops = new Map(s.loops);
  const fresh: ActivityLoops[] = [];
  for (const item of items) {
    const activity = byId.get(item.activityId);
    // The run may have been deleted, or the rules changed, while the worker was busy.
    if (!activity || item.key !== loopCacheKey(activity, params)) continue;
    loops.set(item.activityId, item);
    fresh.push(item);
  }
  if (!fresh.length) return;
  setState({ loops });
  await persist(() => writeLoops(fresh), { loops: fresh.map((l) => l.activityId) });
}

// ---------------------------------------------------------------------------------------------
// Adding runs
// ---------------------------------------------------------------------------------------------

/**
 * The user's choices about `from` (not counted, closed by hand, type corrected), put on a newer
 * copy of the same run.
 */
function withChoicesOf(activity: Activity, from: Activity): Activity {
  return withChoices(activity, decisionOf(from));
}

/** `activity` with these choices in place of any it carried itself. */
function withChoices(activity: Activity, d: Decision): Activity {
  const next = { ...activity };
  delete next.excluded;
  delete next.forceClose;
  if (d.excluded) next.excluded = true;
  if (d.forceClose) next.forceClose = true;
  if (d.sport) {
    next.sport = d.sport;
    next.sportGuessed = false;
    next.sportEdited = true;
  }
  return next;
}

/** `activity` with what the user chose by hand put on top of what it carries. */
function withChoice(activity: Activity, choice: Choice | undefined): Activity {
  if (!choice) return activity;
  const next = { ...activity };
  if (choice.excluded === true) next.excluded = true;
  else if (choice.excluded === false) delete next.excluded;
  if (choice.forceClose === true) next.forceClose = true;
  else if (choice.forceClose === false) delete next.forceClose;
  if (choice.sport !== undefined) {
    next.sport = choice.sport;
    next.sportGuessed = false;
    next.sportEdited = true;
  }
  return next;
}

/** A note about a run with what the user chose by hand put on top of what it says. */
function noteWithChoice(note: Decision, choice: Choice): Decision {
  const next = { ...note };
  if (choice.excluded === true) next.excluded = true;
  else if (choice.excluded === false) delete next.excluded;
  if (choice.forceClose === true) next.forceClose = true;
  else if (choice.forceClose === false) delete next.forceClose;
  if (choice.sport !== undefined) next.sport = choice.sport;
  return next;
}

async function applyIngested(items: IngestedActivity[], unasked: boolean): Promise<void> {
  const s = getState();
  const params = s.settings.loopParams;
  const byId = new Map(s.activities.map((a) => [a.id, a]));
  const loops = new Map(s.loops);
  const put: Activity[] = [];
  const remove: string[] = [];
  const putLoops: ActivityLoops[] = [];
  const carried: Record<string, Decision> = {};
  for (const item of items) {
    let activity = item.activity;
    // The copy of this run the page holds right now. The worker went by a list made when the job
    // started; what the user has decided about the run since then must not be undone by it.
    const held = byId.get(activity.id) ?? byId.get(item.replaces ?? '');
    if (item.replaces !== undefined && item.replaces !== activity.id) {
      byId.delete(item.replaces);
      loops.delete(item.replaces);
      remove.push(item.replaces);
    }
    // A run we have no copy of may still carry an earlier decision (see `Decision`).
    activity = held ? withChoicesOf(activity, held) : withDecision(activity);
    if (
      held &&
      held.id !== activity.id &&
      (held.id in decisions || Object.keys(decisionOf(held)).length)
    ) {
      // Something was decided about the copy that gives way (a choice, or one taken back). It
      // is noted under the new name as well, so that a backup restored later knows that the
      // run was decided about here (see `restoreBackup`).
      carried[activity.id] = decisionOf(activity);
    }
    arrivedMeanwhile(activity.id, item.replaces, unasked);
    byId.set(activity.id, activity);
    put.push(activity);
    if (item.loops) {
      if (item.loops.key === loopCacheKey(activity, params)) {
        loops.set(activity.id, item.loops);
        putLoops.push(item.loops);
      } else {
        // Worked out for other choices or rules than now hold: the refresh does them again.
        loops.delete(activity.id);
      }
    }
  }
  setState({ activities: sortActivities([...byId.values()]), loops });
  // A deleted run that arrives from a file again was imported on purpose: it is wanted again.
  unmarkDeleted(put.filter((a) => a.cachedAt === undefined).map((a) => a.id));
  if (Object.keys(carried).length) noteDecisions(carried);
  await persist(() => writeActivities(put, remove, putLoops), {
    puts: put.map((a) => a.id),
    loops: putLoops.map((l) => l.activityId),
    replaced: remove,
  });
}

type IngestRequest = Extract<WorkerRequest, { kind: 'importFiles' | 'ingest' | 'demo' }>;

interface IngestOptions {
  /** Heading for the report, e.g. "Import" or "Strava sync". */
  title: string;
  label: string;
  /** True when the caller already put up the progress bar and will take it down. */
  ownsJob?: boolean;
  /**
   * For a Strava sync after synced runs were cleared for being a week old: the runs that were
   * cleared, and how much ground the map showed before. Fetching those again is not new ground,
   * so only what goes beyond it is announced.
   */
  heldBefore?: { ids: ReadonlySet<string>; areaM2: number };
  /**
   * For a job that hands its runs over in several parts (a long history read from Apple Health,
   * page by page): the parts are added up here, and reported once, with `reportIngest`, when the
   * last one is in.
   */
  tally?: IngestTally;
  /**
   * True for a source that reads by itself (Apple Health in the iPhone app): runs the user
   * deleted count as still here, so that the next automatic read does not bring them back.
   */
  keepDeleted?: boolean;
  /**
   * For such a source while it reads everything again at the user's request, which is the way to
   * get deleted runs back: only runs deleted after this moment (when the request was made) count
   * as still here. A run deleted while that read is still unfinished stays deleted.
   */
  keepDeletedSince?: number;
  /**
   * For a job in several parts: do not work the territory out again after this part. The caller
   * does it once, with `refreshTerritory`, when the last part is in. (Each refresh replays every
   * run that comes after the new ones; a long history a page at a time would do that per page.)
   */
  deferTerritory?: boolean;
}

/** What one job brought in, added up over its parts. See `IngestOptions.tally`. */
export interface IngestTally {
  /** How much ground the map showed before the first part. */
  areaBefore: number;
  hadRuns: boolean;
  /** What each run that was here before the first part had added to the map. */
  before: ReadonlyMap<string, ActivityContribution>;
  /**
   * The runs the job brought in, to say afterwards which of them added ground: new runs, and
   * better copies of runs that were here. A synced run that was only looked at again and found
   * unchanged is not one of them.
   */
  brought: Set<string>;
  /** For a better copy among them: the run that was here before the job and gave way to it. */
  tookPlaceOf: Map<string, string>;
  summary: ImportSummary;
}

export function beginTally(): IngestTally {
  return {
    areaBefore: getState().territory.areaM2,
    hadRuns: getState().activities.length > 0,
    before: getState().contributions,
    brought: new Set(),
    tookPlaceOf: new Map(),
    summary: {
      added: 0,
      replaced: 0,
      duplicates: 0,
      skipped: [],
      skippedCount: 0,
      withoutRoute: 0,
      cancelled: false,
    },
  };
}

function addToTally(tally: IngestTally, part: ImportSummary): void {
  const sum = tally.summary;
  sum.added += part.added;
  sum.replaced += part.replaced;
  sum.duplicates += part.duplicates;
  if (part.deleted) sum.deleted = (sum.deleted ?? 0) + part.deleted;
  sum.skipped = [...sum.skipped, ...part.skipped].slice(0, MAX_SKIPS_KEPT);
  sum.skippedCount += part.skippedCount;
  const notes = withNotes(sum.notes, part.notes);
  if (notes) sum.notes = notes;
  sum.withoutRoute += part.withoutRoute;
  sum.cancelled ||= part.cancelled;
}

/** Keep in mind what a job delivered, for the banner (see `IngestTally.brought`). */
function noteBrought(tally: IngestTally, item: IngestedActivity): void {
  const { id } = item.activity;
  const { replaces } = item;
  // A synced run refreshed in place, its loops as they were: the sync brought nothing with it.
  if (replaces !== undefined && !item.loops) return;
  if (replaces !== undefined) {
    // A copy that this job brought itself and then bettered does not count as having been here.
    const here = tally.tookPlaceOf.get(replaces) ?? (tally.brought.has(replaces) ? null : replaces);
    if (replaces !== id) {
      tally.brought.delete(replaces);
      tally.tookPlaceOf.delete(replaces);
    }
    if (here !== null) tally.tookPlaceOf.set(id, here);
  }
  tally.brought.add(id);
}

const sumOf = <T>(items: readonly T[], value: (item: T) => number): number =>
  items.reduce((sum, item) => sum + value(item), 0);

/**
 * After a sync that also brought cleared runs back: whether the ground the `named` runs are
 * credited with is ground that nothing else on the map covers, so that it is what they added.
 *
 * Runs are credited oldest first, each with the ground no older run had. A named run's credit
 * can therefore hold ground that a younger run covers as well, one that was here all along or
 * is back now, and that ground is not new. It shows in the younger run: it encloses more than
 * it is credited with. When no run after a named one does that lies within reach of it, apart
 * from those this job brought new (`fresh`), the credit of the named runs is their own. (Two
 * regular routes that overlap each other at the other end of town say nothing about a new run
 * here.)
 *
 * Not said of a better copy (its gain is measured against the copy it took the place of), nor
 * while a cleared run is still missing: it may have held the same ground and come back later.
 */
function claimsAlone(
  named: readonly string[],
  fresh: readonly string[],
  cleared: ReadonlySet<string>,
  tally: IngestTally,
): boolean {
  if (!named.length || named.some((id) => tally.tookPlaceOf.has(id))) return false;
  if (!allHere(cleared)) return false;
  const s = getState();
  const runs = new Map(s.activities.map((a) => [a.id, a]));
  // Ground is sealed across gaps of up to `gapM` between loops, so that is how far one run's
  // ground can have to do with another's beyond where they went.
  const reachM = 2 * s.settings.loopParams.gapM + 10;
  const older: Activity[] = [];
  let shared = 0;
  for (const c of s.territory.contributions) {
    const run = runs.get(c.activityId);
    if (named.includes(c.activityId)) {
      if (!run) return false;
      older.push(run);
    } else if (older.length && !fresh.includes(c.activityId)) {
      const uncredited = Math.max(0, c.loopAreaM2 - c.gainedM2);
      if (uncredited > 0 && (!run || older.some((n) => within(n.bbox, run.bbox, reachM)))) {
        shared += uncredited;
      }
    }
  }
  return older.length > 0 && shared <= 1;
}

function allHere(ids: ReadonlySet<string>): boolean {
  const here = new Set(getState().activities.map((a) => a.id));
  for (const id of ids) if (!here.has(id)) return false;
  return true;
}

/** Whether two runs' bounding boxes come within `reachM` metres of each other. */
function within(a: Activity['bbox'], b: Activity['bbox'], reachM: number): boolean {
  if (![...a, ...b].every(Number.isFinite) || a[0] > a[2] || b[0] > b[2]) return true;
  const latitude = Math.min(89, Math.max(...[a[1], a[3], b[1], b[3]].map(Math.abs)));
  const northM = Math.max(b[1] - a[3], a[1] - b[3]) * 111_320;
  // The shorter way round the globe: runs on either side of the date line are neighbours.
  const apart = Math.max(b[0] - a[2], a[0] - b[2]);
  const round = 360 - (Math.max(a[2], b[2]) - Math.min(a[0], b[0]));
  const eastM = Math.min(apart, round) * 111_320 * Math.cos((latitude * Math.PI) / 180);
  return northM <= reachM && eastM <= reachM;
}

/**
 * How much ground the map would show without these runs: the territory of the others, built
 * once more by the engine. Null when that cannot be said (the build failed, or runs or rules
 * changed in the meantime).
 *
 * The build takes a refresh's turn, so that the engine never works on two territories at once;
 * the territory on screen and everything stored stay as they are.
 */
async function areaWithout(without: ReadonlySet<string>): Promise<number | null> {
  while (refreshing) await refreshing;
  const s = getState();
  const inputs = territoryInputs(s);
  if (dirty || signatureOf(inputs) !== territorySignature) return null;
  const rest = inputs.filter((input) => !without.has(input.activityId));
  if (rest.length === inputs.length) return s.territory.areaM2;
  if (!rest.length) return 0;
  let area: number | null = null;
  const build = buildTerritory(rest, s.settings.loopParams.gapM).then(
    (territory) => {
      area = territory.areaM2;
    },
    (err: unknown) => console.error('The territory without the new runs could not be built', err),
  );
  const turn: Promise<void> = build.then(async () => {
    if (refreshing === turn) refreshing = null;
    // Whatever asked for a refresh meanwhile gets it now.
    if (dirty) await refreshTerritory();
  });
  refreshing = turn;
  await build;
  return dirty || signatureOf(territoryInputs()) !== territorySignature ? null : area;
}

/**
 * Of the runs a job brought, those that were not merely cleared and fetched again (`fresh`), and
 * those of them that are credited with more ground now than they, or the copy they took the
 * place of, were before the job (`named`, by `adds`).
 */
function creditedNew(
  tally: IngestTally,
  held: IngestOptions['heldBefore'],
): { adds(id: string): number; fresh: string[]; named: string[] } {
  const { contributions } = getState();
  const adds = (id: string) =>
    (contributions.get(id)?.gainedM2 ?? 0) -
    (tally.before.get(tally.tookPlaceOf.get(id) ?? id)?.gainedM2 ?? 0);
  const fresh = [...tally.brought].filter((id) => !held?.ids.has(id));
  return { adds, fresh, named: fresh.filter((id) => adds(id) > 0.5) };
}

/**
 * Put up the report of what a job did and, when it added ground, the banner that says so. Called
 * by `runIngest` for a job in one part; a job in several parts calls it itself at the end.
 */
export function reportIngest(
  title: string,
  tally: IngestTally,
  held?: IngestOptions['heldBefore'],
  /**
   * With `held`: the ground the map would show without the runs this job brought new, where the
   * banner needs it (see `withoutNewRuns`); null when it was needed and could not be found out.
   */
  withoutNew?: number | null,
): void {
  const { summary, brought } = tally;
  setState({ importReport: { title, at: Date.now(), summary: { ...summary } } });
  const territory = getState().territory;
  // Runs that were only cleared for a while and are fetched again give back ground the map
  // already showed: the banner is for what goes beyond that, and for the other runs.
  const again = held ? [...brought].filter((id) => held.ids.has(id)).length : 0;
  const grew = territory.areaM2 - Math.max(tally.areaBefore, held?.areaM2 ?? 0);
  if (summary.added + summary.replaced > 0) {
    // Only some of the runs that came in went round anything new: the banner names those. A
    // run is one of them when it adds more to the map now than it, or the copy it took the
    // place of, did before the job (see `creditedNew`).
    const { adds, fresh, named } = creditedNew(tally, held);
    // With cleared runs coming back, how much the map grew cannot tell their ground from what
    // was added while they were away (a file imported in between, announced then), and it says
    // nothing at all when a run was deleted in that time. The named runs' own share is the
    // most this job can have added. Where it is theirs alone it is exactly that; where a run
    // that was here already shares it, the engine was asked what the map would show without
    // the new runs (see `runIngest`), and the difference is what they added. Where that could
    // not be found out, nothing is announced: a figure that may be wrong is worse than none.
    const alone = held !== undefined && claimsAlone(named, fresh, held.ids, tally);
    const ids = alone || withoutNew !== undefined || grew > 0.5 ? named : [];
    const gained = !held
      ? grew
      : alone
        ? sumOf(ids, adds)
        : withoutNew === null
          ? 0
          : withoutNew !== undefined
            ? territory.areaM2 - withoutNew
            : Math.min(grew, sumOf(ids, adds));
    if (gained > 0.5 && (ids.length || !held)) {
      // "from 2 of 5 new runs" is said of new runs only: with a better copy among the named
      // ones, the banner leaves the count of new runs out.
      const allNew = !ids.some((id) => tally.tookPlaceOf.has(id));
      setState({
        gain: {
          areaM2: gained,
          runs: ids.length,
          imported: allNew ? Math.max(ids.length, summary.added - again) : ids.length,
          ids,
        },
      });
    }
    if (!tally.hadRuns) focus(territory.bbox ? 'territory' : 'everything');
    if (getState().persistent === null)
      void requestPersistence().then((persistent) => setState({ persistent }));
  }
}

/**
 * For the banner after a sync that brought cleared runs back: the ground the map would show
 * without the runs the sync brought new. Asked of the engine only where the banner needs it:
 * new runs are credited with ground, and a run that was here already shares it (see
 * `claimsAlone`).
 *
 * Not asked with a better copy among them: without it the map would lack the copy it took the
 * place of as well, which says nothing about what the better one added. Nor while a cleared
 * run is still missing: its ground was on the map before, and would be taken for new.
 */
async function withoutNewRuns(
  tally: IngestTally,
  held: NonNullable<IngestOptions['heldBefore']>,
): Promise<number | null | undefined> {
  const { fresh, named } = creditedNew(tally, held);
  if (!named.length || fresh.some((id) => tally.tookPlaceOf.has(id))) return undefined;
  if (!allHere(held.ids) || claimsAlone(named, fresh, held.ids, tally)) return undefined;
  return areaWithout(new Set(fresh));
}

/** Run one ingest job in the worker. Returns null when it failed (the user has been told). */
async function runIngest(
  request: IngestRequest,
  options: IngestOptions,
): Promise<ImportSummary | null> {
  const tally = options.tally ?? beginTally();
  const epoch = ingestEpoch;
  // A source that reads by itself (see `ingestParsed`), as against runs the user added.
  const unasked =
    request.kind === 'ingest' && (request.cachedAt !== undefined || options.keepDeleted === true);
  const job = engine.ingest(request, {
    onProgress: updateJob,
    onActivities: (items) => {
      // After "Delete all runs" or a Strava sign-out, what this job still delivers is not wanted.
      if (epoch !== ingestEpoch) return undefined;
      for (const item of items) noteBrought(tally, item);
      return applyIngested(items, unasked);
    },
  });
  if (options.ownsJob) {
    const outer = cancelCurrent;
    cancelCurrent = () => {
      outer?.();
      job.cancel();
    };
  } else {
    beginJob(options.label, job.cancel);
  }
  let summary: ImportSummary | null = null;
  try {
    summary = await job.promise;
    if (!options.deferTerritory) {
      // Nothing left that "Cancel" could stop.
      cancelCurrent = null;
      if (getState().job) {
        setState({ job: { label: 'Merging territory', done: 0, total: 0, cancellable: false } });
      }
      await refreshTerritory();
    }
  } catch (err) {
    console.error(`${options.title} failed`, err);
    toast(`${options.title} failed: ${message(err)}`, 'error');
    // Keep whatever arrived before the failure consistent.
    void refreshTerritory();
  } finally {
    if (!options.ownsJob) endJob();
  }
  // Abandoned: the runs it brought were dropped, so there is nothing to report.
  if (!summary || epoch !== ingestEpoch) return null;

  // A file the user imported was a copy of a run that a sync had fetched by itself while the
  // stored library was unread. Nothing arrived, the copy that is here stays: but from now on
  // the run is here because the user wants it, whatever was deleted before.
  if (!unasked) for (const id of summary.met ?? []) meanwhile.unasked.delete(id);

  addToTally(tally, summary);
  // A job in several parts reports once, at its end.
  if (!options.tally) {
    const held = options.heldBefore;
    const withoutNew = held && (await withoutNewRuns(tally, held));
    // Thrown away while that was found out ("Delete all runs"): nothing to report, as above.
    if (epoch !== ingestEpoch) return null;
    reportIngest(options.title, tally, held, withoutNew);
  }
  return summary;
}

/** One line saying what an import did. */
export function summaryText(summary: ImportSummary): string {
  const parts: string[] = [];
  const runs = (n: number) => `${n.toLocaleString()} run${n === 1 ? '' : 's'}`;
  if (summary.added) parts.push(`${runs(summary.added)} added`);
  if (summary.replaced) parts.push(`${summary.replaced.toLocaleString()} updated`);
  if (summary.duplicates) parts.push(`${summary.duplicates.toLocaleString()} already here`);
  if (summary.deleted) parts.push(`${summary.deleted.toLocaleString()} you deleted left out`);
  if (summary.withoutRoute)
    parts.push(`${summary.withoutRoute.toLocaleString()} without a GPS route`);
  if (summary.skippedCount) {
    parts.push(
      `${summary.skippedCount.toLocaleString()} file${summary.skippedCount === 1 ? '' : 's'} skipped`,
    );
  }
  if (summary.cancelled) parts.push('stopped early');
  return parts.length ? parts.join(' · ') : 'Nothing new found';
}

/** `summaryText`, and a word about notes: they say what was left out, which a toast has no room for. */
function toastText(summary: ImportSummary): string {
  const notes = summary.notes?.length ?? 0;
  if (!notes) return summaryText(summary);
  return `${summaryText(summary)}. ${notes === 1 ? 'A note' : `${notes} notes`} on what was left out ${notes === 1 ? 'is' : 'are'} under Add runs.`;
}

export async function importFiles(files: readonly File[]): Promise<void> {
  if (!files.length) return;
  if (isBusy()) {
    toast('Still busy with the last job. Try again when the progress bar is gone.');
    return;
  }
  const backups = files.filter((f) => /\.json$/i.test(f.name));
  const rest = files.filter((f) => !/\.json$/i.test(f.name));
  for (const file of backups) await restoreBackup(file);
  if (!rest.length) return;

  const gainBefore = getState().gain;
  const summary = await runIngest(
    {
      kind: 'importFiles',
      files: rest.map((f) => ({ name: f.name, blob: f })),
      existing: existing(),
      params: getState().settings.loopParams,
    },
    { title: 'Import', label: 'Reading files' },
  );
  if (!summary) return;
  const nothing = summary.added + summary.replaced === 0;
  toast(
    toastText(summary),
    nothing && (summary.skippedCount || summary.withoutRoute || summary.notes?.length)
      ? 'error'
      : 'success',
    summary.notes?.length ? 9000 : undefined,
  );
  // On a phone the Add sheet covers most of the map. When these files added ground (not: when a
  // banner from an earlier import is still up), step aside and show it; the report of what was
  // read stays under Add runs.
  const now = getState();
  const gain = now.gain !== gainBefore ? now.gain : null;
  if (gain?.ids.length && now.panel === 'add' && !now.selectedId && !isWideLayout()) {
    closePanel();
    focus('runs', undefined, gain.ids);
  }
}

/** Used by source plugins (Strava, Apple Health in the iPhone app) that fetch activities themselves. */
export function ingestParsed(
  items: ParsedActivity[],
  source: SourceKind,
  options: IngestOptions & { cachedAt?: number },
): Promise<ImportSummary | null> {
  const request: IngestRequest = {
    kind: 'ingest',
    items,
    source,
    // Only a source that reads by itself treats deleted runs as still here; a file is imported
    // on purpose.
    existing: existing(
      getState(),
      options.cachedAt !== undefined ||
        options.keepDeleted === true ||
        options.keepDeletedSince !== undefined,
      options.keepDeletedSince,
    ),
    params: getState().settings.loopParams,
    ...(options.cachedAt !== undefined ? { cachedAt: options.cachedAt } : {}),
  };
  return runIngest(request, options);
}

export async function loadDemo(): Promise<void> {
  if (isBusy()) return;
  const summary = await runIngest(
    { kind: 'demo', existing: existing(), params: getState().settings.loopParams },
    { title: 'Demo', label: 'Loading demo runs' },
  );
  if (!summary) return;
  focus(getState().territory.bbox ? 'territory' : 'everything');
  toast(
    summary.added
      ? 'Demo runs loaded: a made-up runner in Manhattan. Remove them any time under Add runs.'
      : 'The demo runs are already loaded.',
    'success',
  );
}

export function hasDemo(s: AppState = getState()): boolean {
  return s.activities.some((a) => a.source === 'demo');
}

export async function removeDemo(): Promise<void> {
  await removeActivities(
    getState()
      .activities.filter((a) => a.source === 'demo')
      .map((a) => a.id),
  );
  toast('Demo runs removed.');
}

// ---------------------------------------------------------------------------------------------
// Changing and removing runs
// ---------------------------------------------------------------------------------------------

export async function removeActivities(ids: readonly string[], forget = true): Promise<void> {
  if (!ids.length) return;
  const gone = new Set(ids);
  const s = getState();
  const loops = new Map(s.loops);
  for (const id of gone) {
    loops.delete(id);
    meanwhile.unasked.delete(id);
    // Whatever was decided about a run the user deletes goes with it.
    if (forget) meanwhile.choices.delete(id);
  }
  setState({
    activities: s.activities.filter((a) => !gone.has(a.id)),
    loops,
    selectedId: s.selectedId && gone.has(s.selectedId) ? null : s.selectedId,
  });
  if (forget) {
    const changes: Record<string, Decision | null> = {};
    const byId = new Map(s.activities.map((a) => [a.id, a]));
    for (const id of gone) {
      const a = byId.get(id);
      if (a && a.source !== 'demo' && a.cachedAt === undefined) {
        // One of the user's own runs, deleted on purpose: remembered as deleted, so that a
        // Strava sync does not bring it back (see `existing`). Whatever else was decided about
        // it goes with it.
        changes[id] = {
          removed: {
            startTime: a.startTime,
            distanceM: a.distanceM,
            bbox: a.bbox,
            ...(a.startApprox ? { startApprox: true as const } : {}),
            at: Date.now(),
          },
        };
      } else if (id in decisions) {
        changes[id] = null;
      }
    }
    if (Object.keys(changes).length) noteDecisions(changes);
  }
  await persist(() => writeActivities([], [...gone]), { removes: [...gone] });
  await refreshTerritory();
}

export async function updateActivity(
  id: string,
  patch: { excluded?: boolean; forceClose?: boolean; sport?: Sport },
): Promise<void> {
  const s = getState();
  const current = s.activities.find((a) => a.id === id);
  if (!current) return;
  const next: Activity = { ...current };
  if (patch.excluded !== undefined) {
    if (patch.excluded) next.excluded = true;
    else delete next.excluded;
  }
  if (patch.forceClose !== undefined) {
    if (patch.forceClose) next.forceClose = true;
    else delete next.forceClose;
  }
  if (
    patch.sport !== undefined &&
    patch.sport !== current.sport &&
    ALL_SPORTS.includes(patch.sport)
  ) {
    next.sport = patch.sport;
    next.sportGuessed = false;
    next.sportEdited = true;
  }
  if (!loaded) {
    // Chosen by hand while what is stored about the run is unknown: see `adoptStored`.
    const choice: Choice = { ...meanwhile.choices.get(id) };
    if (patch.excluded !== undefined) choice.excluded = patch.excluded;
    if (patch.forceClose !== undefined) choice.forceClose = patch.forceClose;
    if (next.sport !== current.sport) choice.sport = next.sport;
    meanwhile.choices.set(id, choice);
  }
  setState({ activities: s.activities.map((a) => (a.id === id ? next : a)) });
  // Noted is what the run now carries: also that nothing is chosen any more.
  const note = decisionOf(next);
  decisions = { ...decisions, [id]: note };
  // The run and the note about it are stored together, and only where the run still is: if
  // another tab has deleted it since this one last read, a choice made here about the copy
  // that is still on screen does not bring it back, and leaves no note behind either. Not so
  // for a run this tab has yet to store for the first time, nor for a synced one.
  const marks: NoteMarks = {
    yields: false,
    back: false,
    withRun: next.cachedAt === undefined && !putOwed(id),
  };
  await persist(
    () =>
      mend({
        remove: [],
        put: [],
        update: [next],
        loops: [],
        ask: [id],
        kv: {
          decisions: (stored, held) => {
            const notes = { ...(stored && typeof stored === 'object' ? (stored as Notes) : {}) };
            // A note this tab dropped earlier and could not store yet counts with this one.
            layNote(notes, id, note, { ...marks, back: droppedHere(id) }, held);
            return notes;
          },
        },
      }),
    { changed: [id], notes: new Map([[id, marks]]) },
  );
  await refreshTerritory();
}

// ---------------------------------------------------------------------------------------------
// Settings and navigation
// ---------------------------------------------------------------------------------------------

export function updateSettings(patch: Partial<Settings>): void {
  const before = getState().settings;
  const settings = sanitizeSettings({ ...before, ...patch });
  setState({ settings });
  // While a backup's settings are on trial (see `meanwhile.settingsOnTrial`) they are not
  // stored: only this change is, on top of the settings stored before.
  saveSettings(
    meanwhile.settingsOnTrial ? sanitizeSettings({ ...loadSettings(), ...patch }) : settings,
  );
  const loopRulesChanged =
    JSON.stringify(before.loopParams) !== JSON.stringify(settings.loopParams);
  // A search under the old rules is void from here on: stop it rather than let it run out.
  if (loopRulesChanged) loopsJob?.cancel();
  if (loopRulesChanged || before.countedSports.join() !== settings.countedSports.join()) {
    void refreshTerritory();
  }
}

export function openPanel(panel: Panel): void {
  // Pressing the tab of the open section closes it. Under a run's card the section is not on
  // screen, so there the same press brings it back instead.
  setState((s) => ({
    panel: s.panel === panel && !s.selectedId ? 'none' : panel,
    selectedId: null,
  }));
}

export function closePanel(): void {
  setState({ panel: 'none' });
}

/**
 * Show one run's card. The map moves to the run unless `move` is false (the user tapped the run on
 * the map, so they are already looking at it). The section the card was opened from stays open
 * underneath, so closing the card goes back to the list or the statistics as they were left.
 */
export function selectRun(id: string | null, move = true): void {
  if (id === null) {
    setState({ selectedId: null });
    return;
  }
  setState({ selectedId: id, gain: null });
  if (move) focus('run', id);
}

export function focus(target: Focus['target'], id?: string, ids?: readonly string[]): void {
  setState({
    focus: {
      target,
      seq: focusSeq++,
      ...(id !== undefined ? { id } : {}),
      ...(ids !== undefined ? { ids } : {}),
    },
  });
}

export function dismissGain(): void {
  setState({ gain: null });
}

/** Show the ground the last import added: a single run gets its card, several are shown together. */
export function showGain(): void {
  const gain = getState().gain;
  if (!gain?.ids.length) return;
  // On a phone an open sheet would cover the very thing being shown.
  if (!isWideLayout()) closePanel();
  if (gain.ids.length === 1) selectRun(gain.ids[0]!);
  else focus('runs', undefined, gain.ids);
}

export function dismissImportReport(): void {
  setState({ importReport: null });
}

// ---------------------------------------------------------------------------------------------
// Backup, export, reset
// ---------------------------------------------------------------------------------------------

/** The format of backup files this version writes, and the newest it can read. */
const BACKUP_VERSION = 1;

interface Backup {
  app: 'rilling';
  version: number;
  exportedAt: string;
  settings: Settings;
  decisions: Record<string, Decision>;
  activities: Activity[];
}

/** Today's date for a file name, as the user's calendar has it (not Greenwich's). */
function stamp(): string {
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

/**
 * Save everything that is the user's own to a file. Runs fetched through the Strava API are left
 * out on purpose (they may only be cached for a week); a sync restores them.
 */
export async function exportBackup(): Promise<void> {
  const s = getState();
  const activities = s.activities.filter((a) => a.cachedAt === undefined && a.source !== 'demo');
  const backup: Backup = {
    app: 'rilling',
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    settings: s.settings,
    decisions,
    activities,
  };
  const how = await download(
    `rilling-backup-${stamp()}.json`,
    JSON.stringify(backup),
    'application/json',
  );
  if (how === 'cancelled') {
    // Saying "saved" here would be the worst kind of wrong: the next step may be "Delete all".
    toast(
      'No backup was saved: the share sheet was closed before choosing where to put it.',
      'error',
    );
    return;
  }
  if (how === 'failed') {
    toast('No backup was saved: the file could not be handed to the share sheet.', 'error');
    return;
  }
  if (how === 'unsure') {
    // The share sheet could not be used and the ordinary download was tried, which an installed
    // iPhone app may quietly not carry out: no "saved" without knowing.
    toast(
      'The backup could not be handed to the share sheet, so it may not have been saved. Look for the file in the Files app; if it is not there, try again.',
      'error',
      14_000,
    );
    return;
  }
  const count = `${activities.length.toLocaleString()} run${activities.length === 1 ? '' : 's'}`;
  const left = s.activities.filter((a) => a.cachedAt !== undefined).length;
  toast(
    (how === 'shared'
      ? `Backup with ${count} handed over. With “Save to Files” it is in the folder you chose.`
      : `Backup saved: ${count}.`) +
      (left
        ? ` ${left.toLocaleString()} Strava-synced run${left === 1 ? ' is' : 's are'} not in it; syncing restores those.`
        : ''),
    'success',
    left || how === 'shared' ? 10_000 : undefined,
  );
}

function isBBox(v: unknown): v is Activity['bbox'] {
  return (
    Array.isArray(v) &&
    v.length === 4 &&
    v.every((n) => typeof n === 'number' && Number.isFinite(n))
  );
}

/** Accept a run from a backup file only if every field the app relies on is sound. */
function sanitizeActivity(raw: unknown): Activity | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const source = r.source;
  if (source !== 'file' && source !== 'apple-health' && source !== 'strava') return null;
  if (typeof r.sourceId !== 'string' || !r.sourceId) return null;
  if (!Array.isArray(r.track) || !r.track.length || !r.track.every((t) => typeof t === 'string'))
    return null;
  // Finite is not enough: beyond ±8.64e15 ms no calendar date exists, and one would be shown.
  if (typeof r.startTime !== 'number' || Number.isNaN(new Date(r.startTime).getTime())) return null;
  if (typeof r.distanceM !== 'number' || !Number.isFinite(r.distanceM) || r.distanceM < 0)
    return null;
  if (!isBBox(r.bbox)) return null;
  const sport = ALL_SPORTS.includes(r.sport as Sport) ? (r.sport as Sport) : 'run';
  const activity: Activity = {
    // Runs from a Strava export archive are the user's own files and are stored as 'strava' for
    // good. They come back as what they were; no cache stamp is ever taken from a backup, so
    // nothing restored is mistaken for (or kept as) data fetched through Strava's API.
    id: `${source}:${r.sourceId}`,
    source,
    sourceId: r.sourceId,
    name: typeof r.name === 'string' && r.name.trim() ? r.name.slice(0, 200) : 'Run',
    sport,
    sportGuessed: r.sportGuessed === true,
    startTime: r.startTime,
    distanceM: r.distanceM,
    durationS: typeof r.durationS === 'number' && Number.isFinite(r.durationS) ? r.durationS : null,
    track: r.track as string[],
    trackDetail: r.trackDetail === 'summary' ? 'summary' : 'full',
    pointCount:
      typeof r.pointCount === 'number' && Number.isFinite(r.pointCount) ? r.pointCount : 0,
    bbox: r.bbox,
    importedAt:
      typeof r.importedAt === 'number' && Number.isFinite(r.importedAt) ? r.importedAt : Date.now(),
  };
  if (
    typeof r.externalUrl === 'string' &&
    (source === 'strava'
      ? /^https:\/\/www\.strava\.com\/activities\/\d+$/.test(r.externalUrl)
      : /^https:\/\//.test(r.externalUrl))
  )
    activity.externalUrl = r.externalUrl;
  if (r.excluded === true) activity.excluded = true;
  if (r.forceClose === true) activity.forceClose = true;
  if (r.sportEdited === true) activity.sportEdited = true;
  if (r.startApprox === true) activity.startApprox = true;
  // Which cleaner made the route: without it, a restored run would count as made by the first
  // one, and importing its file again would replace it for nothing.
  if (typeof r.cleaner === 'number' && Number.isInteger(r.cleaner) && r.cleaner >= 1)
    activity.cleaner = r.cleaner;
  // How much of the recording was cut out as driven: a twin of the run is told by it.
  if (typeof r.drivenM === 'number' && Number.isFinite(r.drivenM) && r.drivenM > 0)
    activity.drivenM = r.drivenM;
  // Which ends of the route are missing: the loop finder reads such a run differently, and the
  // run must come back as the same one it was.
  if (r.hiddenEnds === 'start' || r.hiddenEnds === 'finish' || r.hiddenEnds === 'both') {
    activity.hiddenEnds = r.hiddenEnds;
    // What is known of the missing part goes with it, or not at all: two whole numbers of metres.
    const part = r.hiddenPart as Record<string, unknown> | null | undefined;
    const metres = (v: unknown): v is number =>
      typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
    if (part && typeof part === 'object' && metres(part.endsApartM) && metres(part.wandersM))
      activity.hiddenPart = { endsApartM: part.endsApartM, wandersM: part.wandersM };
  }
  return activity;
}

/** The choices in a backup file, keeping only what a choice can be. */
function sanitizeDecisions(raw: unknown): Record<string, Decision> {
  const out: Record<string, Decision> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || !/^[a-z-]+:./.test(id)) continue;
    const v = value as Record<string, unknown>;
    const d: Decision = {};
    if (v.excluded === true) d.excluded = true;
    if (v.forceClose === true) d.forceClose = true;
    if (ALL_SPORTS.includes(v.sport as Sport)) d.sport = v.sport as Sport;
    const removed = sanitizeDeleted(v.removed);
    if (removed) d.removed = removed;
    if (Object.keys(d).length) out[id] = d;
  }
  return out;
}

/** The note that a run was deleted, as a backup carries it; null when it is not a usable one. */
function sanitizeDeleted(raw: unknown): DeletedRun | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  if (!finite(r.startTime) || !finite(r.distanceM) || !isBBox(r.bbox)) return null;
  return {
    startTime: r.startTime,
    distanceM: r.distanceM,
    bbox: [...r.bbox],
    ...(r.startApprox === true ? { startApprox: true as const } : {}),
    ...(finite(r.at) && r.at > 0 ? { at: r.at } : {}),
  };
}

export async function restoreBackup(file: File): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    toast(`${file.name} is not a Rilling backup (it is not valid JSON).`, 'error');
    return;
  }
  const b = parsed as Partial<Backup> | null;
  if (!b || b.app !== 'rilling' || !Array.isArray(b.activities)) {
    toast(`${file.name} is not a Rilling backup.`, 'error');
    return;
  }
  if (typeof b.version === 'number' && b.version > BACKUP_VERSION) {
    toast(
      `${file.name} was saved by a newer version of Rilling than this one. Reload the app while online to update it, then restore again.`,
      'error',
      12_000,
    );
    return;
  }
  const known = existing();
  const here = new Map(getState().activities.map((a) => [a.id, a]));
  const put: Activity[] = [];
  const remove: string[] = [];
  /** Copies from the backup that took the place of a run about which something was decided here. */
  const decidedHere: string[] = [];
  let duplicates = 0;
  let broken = 0;
  for (const raw of b.activities) {
    let activity = sanitizeActivity(raw);
    if (!activity) {
      broken++;
      continue;
    }
    const lite = toLite(activity);
    const decision = mergeDecision(lite, known);
    if (decision.action === 'skip') {
      duplicates++;
      // Here already, but perhaps only because a sync fetched it: now the user wants it too.
      meanwhile.unasked.delete(decision.existingId);
      continue;
    }
    if (decision.action === 'replace') {
      // The copy in the backup is the better one (the recorded route instead of a preview, or a
      // route cleaned by a newer version). What the user has since decided about the run here
      // (not counted, closed by hand, another type) is newer than the backup, and stays.
      const current = here.get(decision.existingId);
      if (current) activity = withChoicesOf(activity, current);
      if (current && (current.id in decisions || Object.keys(decisionOf(current)).length)) {
        decidedHere.push(activity.id);
      }
      remove.push(decision.existingId);
      const at = known.findIndex((k) => k.id === decision.existingId);
      if (at >= 0) known.splice(at, 1);
    } else {
      // Not here just now, but something may have been decided here about a run of this name:
      // a synced run, cleared since for being a week old, whose note is kept for its return.
      // That is newer than the backup as well, and stands over what the backup's copy carries.
      const noted = decisions[activity.id];
      if (noted && !noted.removed) activity = withChoices(activity, noted);
    }
    arrivedMeanwhile(
      activity.id,
      decision.action === 'replace' ? decision.existingId : undefined,
      false,
    );
    known.push(lite);
    put.push(activity);
  }

  const s = getState();
  const gone = new Set(remove);
  const byId = new Map(s.activities.filter((a) => !gone.has(a.id)).map((a) => [a.id, a]));
  for (const a of put) byId.set(a.id, a);
  const loops = new Map(s.loops);
  for (const id of gone) loops.delete(id);
  const hadRuns = s.activities.length > 0;
  // Settings come along only into an empty app; otherwise the current ones stay. An app whose
  // stored runs have not been read yet is not known to be empty. With no runs on the page the
  // backup's settings are put to use all the same, so that its runs count as they did where it
  // was made, but nothing is stored until it is known (see `meanwhile.settingsOnTrial`).
  if (!hadRuns && b.settings) {
    setState({ settings: sanitizeSettings(b.settings) });
    if (loaded) saveSettings(getState().settings);
    else meanwhile.settingsOnTrial = { emptied: unsaved.cleared };
  }
  setState({ activities: sortActivities([...byId.values()]), loops });
  // A deleted run that is restored was put back on purpose: it is wanted again.
  unmarkDeleted(put.map((a) => a.id));
  await persist(() => writeActivities(put, remove), {
    puts: put.map((a) => a.id),
    replaced: remove,
  });

  const restored = sanitizeDecisions(b.decisions);
  // The backup may remember a run as deleted that is here now (imported again since, or in the
  // backup itself): a run that is here is not a deleted one.
  for (const [id, decision] of Object.entries(restored)) {
    if (decision.removed && byId.has(id)) delete restored[id];
  }
  // What was decided here is newer than the backup, and that includes taking a choice back. It
  // goes with the run when the backup's copy takes its place under another name (the watch's
  // file for the preview from a sync): noted under that name too, it is not undone by what the
  // backup says about the run, now or when an older backup is restored later.
  const carried: Record<string, Decision> = {};
  for (const id of decidedHere) {
    const run = byId.get(id);
    if (run && !(id in decisions)) carried[id] = decisionOf(run);
  }
  if (Object.keys(carried).length) noteDecisions(carried);
  const fresh = new Set(Object.keys(restored).filter((id) => !(id in decisions)));
  if (fresh.size) {
    noteDecisions(Object.fromEntries([...fresh].map((id) => [id, restored[id]!])), true);
    // Runs that are already here and that nothing was decided about take the restored choices
    // as well: a Strava sync before the restore must give the same result as one after it.
    const changed: Activity[] = [];
    const next = getState().activities.map((a) => {
      if (!fresh.has(a.id)) return a;
      const chosen = withDecision(a);
      changed.push(chosen);
      return chosen;
    });
    if (changed.length) {
      setState({ activities: next });
      await persist(() => writeActivities([], [], [], changed), {
        changed: changed.map((a) => a.id),
      });
    }
  }
  await refreshTerritory();
  if (!hadRuns && put.length) focus(getState().territory.bbox ? 'territory' : 'everything');
  const bits = [`${put.length.toLocaleString()} run${put.length === 1 ? '' : 's'} restored`];
  if (duplicates) bits.push(`${duplicates.toLocaleString()} already here`);
  if (broken) bits.push(`${broken.toLocaleString()} unreadable`);
  toast(bits.join(' · '), put.length || !broken ? 'success' : 'error');
}

/** The territory and every counted loop as GeoJSON, for use in other map tools. */
export async function exportGeoJSON(): Promise<void> {
  const s = getState();
  const features: unknown[] = [];
  if (s.territory.polygons.length) {
    features.push({
      type: 'Feature',
      properties: {
        kind: 'territory',
        areaM2: Math.round(s.territory.areaM2),
        loops: s.territory.loopCount,
        runs: s.territory.contributions.length,
      },
      geometry: { type: 'MultiPolygon', coordinates: cutAtAntimeridian(s.territory.polygons) },
    });
  }
  let synced = 0;
  for (const a of s.activities) {
    const contribution = s.contributions.get(a.id);
    const loops = s.loops.get(a.id);
    if (!contribution || !loops || !loops.polygons.length) continue;
    // Like the backup: what came through Strava's API is a seven-day cache, not for keeping.
    if (a.cachedAt !== undefined) {
      synced++;
      continue;
    }
    features.push({
      type: 'Feature',
      properties: {
        kind: 'loops',
        name: a.name,
        date: new Date(a.startTime).toISOString(),
        sport: a.sport,
        areaM2: Math.round(loops.areaM2),
        gainedM2: Math.round(contribution.gainedM2),
      },
      geometry: { type: 'MultiPolygon', coordinates: cutAtAntimeridian(loops.polygons) },
    });
  }
  const how = await download(
    `rilling-territory-${stamp()}.geojson`,
    JSON.stringify({ type: 'FeatureCollection', features }),
    'application/geo+json',
  );
  if (how === 'cancelled') return;
  if (how === 'failed') {
    toast('The file could not be handed to the share sheet.', 'error');
    return;
  }
  if (synced) {
    toast(
      `The file lists your territory and the runs imported from files. ${synced.toLocaleString()} run${synced === 1 ? '' : 's'} synced from Strava ${synced === 1 ? 'is' : 'are'} not listed one by one (Strava's caching rule).`,
      'info',
      10_000,
    );
  }
}

/** Delete every run and everything derived from it. Settings stay. */
const wipeListeners: (() => void)[] = [];

/**
 * For a source that keeps a place of its own (Apple Health's bookmark): called when "Delete all
 * runs" empties the app, before anything is removed, so that the source can start over.
 */
export function onDeleteEverything(listener: () => void): void {
  wipeListeners.push(listener);
}

export async function deleteEverything(): Promise<void> {
  // An import or sync that is still running must not put runs back after this.
  abandonJob();
  loopsJob?.cancel();
  for (const listener of wipeListeners) listener();
  // While Strava stays connected its runs come back at the next sync. What was decided about
  // them (not counted, closed by hand, type corrected) must still hold then.
  const s = getState();
  const returning = new Set(
    s.strava.connected ? s.activities.filter((a) => a.cachedAt !== undefined).map((a) => a.id) : [],
  );
  decisions = Object.fromEntries(Object.entries(decisions).filter(([id]) => returning.has(id)));
  // The same goes for the stored runs when they have not been read yet (see `adoptStored`), and
  // there what the user chose by hand about a run that will return is the newer word.
  for (const id of [...meanwhile.choices.keys()]) {
    if (!returning.has(id)) meanwhile.choices.delete(id);
  }
  meanwhile.unasked.clear();
  meanwhile.forgotDeleted.clear();
  meanwhile.syncedReturn = s.strava.connected;
  setState({
    activities: [],
    loops: new Map(),
    selectedId: null,
    gain: null,
    importReport: null,
  });
  await persist(() => clearAll(), { removes: 'all' });
  if (Object.keys(decisions).length) {
    await persist(() => kvSet('decisions', decisions), {
      notes: new Map(
        Object.keys(decisions).map((id) => [id, { yields: false, back: false, withRun: false }]),
      ),
    });
  }
  await refreshTerritory();
  toast('All runs deleted from this device.');
}

export interface StorageUse {
  usedBytes: number | null;
  quotaBytes: number | null;
}

export async function storageUse(): Promise<StorageUse> {
  try {
    const estimate = await navigator.storage?.estimate?.();
    return { usedBytes: estimate?.usage ?? null, quotaBytes: estimate?.quota ?? null };
  } catch {
    return { usedBytes: null, quotaBytes: null };
  }
}
