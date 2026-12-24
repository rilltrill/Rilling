import { Component, useState, type ErrorInfo, type ReactNode } from 'react';
import { reloadToNewest } from '../data/offline';
import { isNative } from '../data/platform';

interface Props {
  children: ReactNode;
  /** What to show in place of the children once one of them has thrown. */
  fallback: (error: Error) => ReactNode;
}

/**
 * Catches a crash in part of the screen so the rest keeps working. Without one, any error while
 * drawing (or a part of the app that could not be downloaded) leaves a blank page.
 */
export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: Error } {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Part of Rilling stopped working', error, info.componentStack);
  }

  override render(): ReactNode {
    return this.state.error ? this.props.fallback(this.state.error) : this.props.children;
  }
}

/**
 * Full-screen last resort, for a crash outside the map.
 *
 * Its Reload looks for a newer version of the app before reloading: if the fault is in the version
 * kept on this device, reloading that same version would only crash again, and nothing else on
 * this screen offers the update that fixes it.
 */
export function Crashed({ error }: { error: Error }) {
  const [looking, setLooking] = useState(false);
  // The iPhone app carries its pages with it: there is no newer version to fetch.
  const app = isNative();
  return (
    <main className="stranded">
      <div className="stranded-card glass">
        <h1>Something went wrong</h1>
        <p>
          Rilling ran into an error it could not recover from. Your runs are stored on this device
          and are not affected.
        </p>
        <div className="row">
          <button
            className="btn primary"
            disabled={looking}
            onClick={() => {
              setLooking(true);
              void reloadToNewest();
            }}
          >
            {looking ? (app ? 'Reloading…' : 'Looking for a newer version…') : 'Reload'}
          </button>
        </div>
        <p className="fineprint">
          {app
            ? 'If the error keeps coming back, close Rilling and open it again. A newer build of the app may have fixed it.'
            : 'Reload first looks for a newer version of Rilling, in case this has been fixed. If the error keeps coming back, try again later while connected to the internet.'}
        </p>
        <p className="fineprint">{error.message}</p>
      </div>
    </main>
  );
}
