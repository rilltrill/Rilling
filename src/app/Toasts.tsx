import { dismissToast, useApp } from '../data/store';
import { IconClose } from './icons';

export function Toasts() {
  const toasts = useApp((s) => s.toasts);
  if (!toasts.length) return null;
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
