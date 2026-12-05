import { Component, type ErrorInfo, type ReactNode } from 'react';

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

/** Full-screen last resort, for a crash outside the map. */
export function Crashed({ error }: { error: Error }) {
  return (
    <main className="stranded">
      <div className="stranded-card glass">
        <h1>Something went wrong</h1>
        <p>
          Rilling ran into an error it could not recover from. Your runs are stored on this device
          and are not affected.
        </p>
        <div className="row">
          <button className="btn primary" onClick={() => location.reload()}>
            Reload
          </button>
        </div>
        <p className="fineprint">{error.message}</p>
      </div>
    </main>
  );
}
