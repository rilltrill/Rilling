import { dismissToast, useApp } from '../data/store';
import { IconClose } from './icons';

export function Toasts() {
  const toasts = useApp((s) => s.toasts);
  // The frame stays on the page even when empty: screen readers only announce what arrives
  // inside something they already know about, not a message that brings its own frame along.
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast glass ${t.kind}`}>
          <span>{t.text}</span>
          <button
            className="icon-btn small"
            onClick={() => dismissToast(t.id)}
            aria-label="Dismiss"
          >
            <IconClose size={16} />
          </button>
        </div>
      ))}
    </div>
  );
}
