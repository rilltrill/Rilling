import { useState } from 'react';
import { isNative } from '../data/platform';
import { useApp } from '../data/store';
import {
  beginConnect,
  disconnectStrava,
  dismissStrandedCode,
  forgetStrava,
  hiddenEndsNote,
  saveCredentials,
  setCustomApiBase,
  storedCredentials,
  stravaSetupInfo,
  submitPastedCode,
  syncStrava,
} from '../sources/strava';
import { relativeTimeText } from './format';
import { IconCheck, IconSync } from './icons';

function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard blocked: the text is on screen and can be selected by hand.
    }
  };
  return (
    <div className="copyfield">
      <span className="copyfield-label">{label}</span>
      <code>{value}</code>
      <button className="btn small" onClick={() => void copy()}>
        {copied ? <IconCheck size={15} /> : null}
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

/**
 * The way in for a sign-in that finished somewhere else. When Rilling is installed on an iPhone
 * home screen, Strava's page can end up in Safari, which shares nothing with the installed app:
 * that window shows a code (see StrandedCode below) and this is where it goes.
 */
function PasteCode({ waiting }: { waiting: boolean }) {
  const [code, setCode] = useState('');
  // In the iPhone app Strava's page opens in Safari and comes back by opening the app; no code
  // is shown anywhere. What can be pasted is the address Safari stopped on, should that fail.
  const native = isNative();
  const what = native ? 'Address of the page Safari stopped on' : 'Sign-in code or link';
  const form = (
    <form
      className="inline-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submitPastedCode(code).then(() => setCode(''));
      }}
    >
      <input
        type="text"
        value={code}
        onChange={(e) => setCode(e.target.value)}
        placeholder={native ? 'Address of that page' : what}
        aria-label={what}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
      />
      <button className="btn" type="submit" disabled={!code.trim()}>
        {native ? 'Use address' : 'Use code'}
      </button>
    </form>
  );
  if (waiting) {
    return (
      <div className="note">
        {native ? (
          <p>
            <strong>Waiting for Strava.</strong> When you have signed in, Strava&rsquo;s page brings
            you back here by itself. If Safari stops on a page it cannot open instead, copy that
            page&rsquo;s address and paste it here. It expires within minutes.
          </p>
        ) : (
          <p>
            <strong>Waiting for Strava.</strong> If the sign-in finished in Safari or another window
            and showed you a code, paste it here. It expires within minutes.
          </p>
        )}
        {form}
      </div>
    );
  }
  return (
    <details className="more">
      <summary>Signed in at Strava but still not connected?</summary>
      {native ? (
        <p>
          If Safari did not bring you back to Rilling after the sign-in, copy the address of the
          page it stopped on and paste it here.
        </p>
      ) : (
        <p>
          If Rilling is installed on your home screen, Strava&rsquo;s sign-in can open in the
          browser instead and show you a code. Paste it here.
        </p>
      )}
      {form}
    </details>
  );
}

function Setup({ onDone }: { onDone: () => void }) {
  const info = stravaSetupInfo();
  const stored = storedCredentials();
  const [clientId, setClientId] = useState(stored.clientId);
  const [clientSecret, setClientSecret] = useState(stored.clientSecret);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <div className="setup">
      <p className="note">
        Heads-up: since June 2026 Strava only lets a personal API application read activities while
        your Strava account has a subscription. Without one, use the Strava export file further
        down: it is free and more detailed.
      </p>
      <ol className="steps">
        <li>
          Open{' '}
          <a href="https://www.strava.com/settings/api" target="_blank" rel="noreferrer noopener">
            strava.com/settings/api
          </a>{' '}
          and create an application. Name and category are up to you (Strava asks you not to put
          &ldquo;Strava&rdquo; in the name). These two fields matter:
          <CopyField label="Website" value={info.website} />
          <CopyField label="Authorization Callback Domain" value={info.callbackDomain} />
        </li>
        <li>
          If Strava asks for an app icon, any picture will do. Then copy the two keys from the page
          Strava shows:
          <label className="field">
            <span>Client ID</span>
            <input
              inputMode="numeric"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              autoComplete="off"
              placeholder="e.g. 123456"
            />
          </label>
          <label className="field">
            <span>Client Secret</span>
            <input
              type="password"
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              autoComplete="off"
              placeholder="40 letters and digits"
            />
          </label>
        </li>
      </ol>
      {problem && <p className="error-text">{problem}</p>}
      <div className="row">
        <button
          className="btn strava"
          onClick={() => {
            const error = saveCredentials(clientId, clientSecret);
            setProblem(error);
            if (!error) {
              onDone();
              beginConnect();
            }
          }}
        >
          Connect with Strava
        </button>
        <button className="btn quiet" onClick={onDone}>
          Cancel
        </button>
      </div>
      <p className="fineprint">
        The keys are saved {isNative() ? 'on this iPhone' : 'in this browser'} only and are sent to
        Strava and nowhere else. They let this copy of Rilling read your activities; it never writes
        to Strava.
      </p>
    </div>
  );
}

function Advanced() {
  const [base, setBase] = useState(storedCredentials().customApiBase);
  const [problem, setProblem] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  return (
    <details className="more">
      <summary>Advanced</summary>
      <label className="field">
        <span>Strava API address (leave empty for the standard one)</span>
        <input
          type="url"
          value={base}
          placeholder="https://www.strava.com/api/v3"
          onChange={(e) => setBase(e.target.value)}
          onBlur={() => setProblem(setCustomApiBase(base))}
          aria-invalid={problem ? true : undefined}
        />
      </label>
      {problem && <p className="error-text">{problem}</p>}
      <p className="fineprint">
        Strava is moving its API to a new address during 2027. Rilling tries the new ones by itself;
        this box is for the day that is not enough. Your Strava sign-in is sent to whatever address
        is entered here, so only addresses on strava.com are accepted.
      </p>
      {confirm ? (
        <button className="btn danger" onClick={() => void forgetStrava()}>
          Really forget my Strava keys
        </button>
      ) : (
        <button className="btn quiet" onClick={() => setConfirm(true)}>
          Forget my Strava keys
        </button>
      )}
    </details>
  );
}

/**
 * Strava can leave the start and finish out of the route it hands over. Rilling takes the route as
 * it comes, so a loop that closes in the missing part stays open: say how many runs that was at
 * the last sync, and what can be done. Nothing to say once no synced run is left on the device.
 */
function HiddenEnds() {
  const synced = useApp((s) => s.activities.some((a) => a.cachedAt !== undefined));
  const note = synced ? hiddenEndsNote() : null;
  return note ? <p className="note">{note}</p> : null;
}

export function StravaSection() {
  const strava = useApp((s) => s.strava);
  const busy = useApp((s) => s.job !== null);
  const [setup, setSetup] = useState(false);

  return (
    <section className="card">
      <h3>Strava</h3>
      {setup ? (
        <Setup onDone={() => setSetup(false)} />
      ) : strava.connected ? (
        <>
          <p>
            Connected{strava.athleteName ? ` as ${strava.athleteName}` : ''}.{' '}
            {strava.lastSyncAt
              ? `Last sync ${relativeTimeText(strava.lastSyncAt, Date.now())}.`
              : 'Not synced yet.'}
          </p>
          {strava.error && <p className="error-text">{strava.error}</p>}
          <div className="row">
            <button
              className="btn primary"
              onClick={() => void syncStrava()}
              disabled={busy || strava.syncing}
            >
              <IconSync size={18} /> {strava.syncing ? 'Syncing…' : 'Sync now'}
            </button>
            {strava.errorKind === 'credentials' && (
              <button className="btn" onClick={() => setSetup(true)} disabled={strava.syncing}>
                Change keys
              </button>
            )}
            <button
              className="btn quiet"
              onClick={() => void disconnectStrava()}
              disabled={strava.syncing}
            >
              Disconnect
            </button>
          </div>
          <HiddenEnds />
          <p className="fineprint">
            New runs are fetched when you open Rilling or come back to it (at most every 15
            minutes), and when you press Sync now. Strava&rsquo;s rules let data fetched this way be
            kept for seven days, so synced runs are re-fetched at every sync and cleared after a
            week without one, or when you disconnect. Runs imported from files are kept for good and
            replace their synced copies. A run you delete is not fetched again. Importing its file
            again brings it back, and so does disconnecting and connecting again if it was a synced
            copy when you deleted it.
          </p>
          <Advanced />
        </>
      ) : strava.configured ? (
        <>
          <p>Your Strava keys are saved. Sign in to fetch your runs.</p>
          {strava.error && <p className="error-text">{strava.error}</p>}
          <div className="row">
            <button className="btn strava" onClick={beginConnect} disabled={strava.syncing}>
              {strava.syncing ? 'Connecting…' : 'Connect with Strava'}
            </button>
            <button className="btn quiet" onClick={() => setSetup(true)}>
              Change keys
            </button>
          </div>
          <PasteCode waiting={strava.awaitingCode} />
          <p className="fineprint">
            Disconnecting makes this device forget the sign-in. Strava&rsquo;s own list of apps with
            access to your account is at{' '}
            <a
              href="https://www.strava.com/settings/apps"
              target="_blank"
              rel="noreferrer noopener"
            >
              strava.com/settings/apps
            </a>
            , where access can be removed for certain.
          </p>
          <Advanced />
        </>
      ) : (
        <>
          <p>
            Fetch your runs straight from Strava and pick up new ones automatically. Takes about
            five minutes to set up, once: Strava wants every personal app to register for its own
            keys.
          </p>
          <div className="row">
            <button className="btn strava" onClick={() => setSetup(true)}>
              Set up Strava
            </button>
          </div>
        </>
      )}
      <p className="powered">Powered by Strava</p>
    </section>
  );
}

/**
 * Shown instead of the app when Strava sent the browser back to a window that did not start the
 * sign-in: the code has to be carried to the window (the installed app) that did.
 */
export function StrandedCode({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <main className="stranded">
      <div className="stranded-card glass">
        <h1>One more step</h1>
        <p>
          Strava signed you in, but in a different window from the one where you pressed
          &ldquo;Connect&rdquo;. This happens when Rilling is installed on your home screen.
        </p>
        <p>
          Copy this code, go back to the Rilling app (close Strava&rsquo;s page there if it is still
          showing), open <strong>Add runs</strong> and paste it into the box under{' '}
          <strong>Strava</strong>.
        </p>
        <code className="stranded-code">{code}</code>
        <div className="row">
          <button
            className="btn primary"
            onClick={() =>
              void navigator.clipboard.writeText(code).then(
                () => setCopied(true),
                () => undefined,
              )
            }
          >
            {copied ? 'Copied' : 'Copy code'}
          </button>
          <button className="btn quiet" onClick={dismissStrandedCode}>
            Stay in this window
          </button>
        </div>
        <p className="fineprint">The code works once and expires within minutes.</p>
      </div>
    </main>
  );
}
