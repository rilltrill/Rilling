import { applyUpdate, dismissUpdate } from '../data/offline';
import { useApp } from '../data/store';
import { IconClose } from './icons';

/** Offers a downloaded new version. Never shown mid-import: updating reloads the page. */
export function UpdateBanner() {
  const update = useApp((s) => s.update);
  const busy = useApp((s) => s.job !== null);
  if (update === 'none' || busy) return null;
  const ready = update === 'ready';
  return (
    <div className="update glass" role="status">
      <span>
        {ready ? 'A new version of Rilling is ready.' : 'Rilling was updated. Reload to finish.'}
      </span>
      <button className="btn small primary" onClick={applyUpdate}>
        {ready ? 'Update' : 'Reload'}
      </button>
      {ready && (
        <button className="icon-btn small" onClick={dismissUpdate} aria-label="Later">
          <IconClose size={16} />
        </button>
      )}
    </div>
  );
}
