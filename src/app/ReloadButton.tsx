import { useState } from 'react';
import { reloadToNewest } from '../data/offline';
import { isNative } from '../data/platform';

/**
 * Reload, on the screens that stand in for something that could not be loaded or has crashed.
 *
 * It asks the server for a newer version first, which can take seconds on a bad connection (the
 * usual reason for being on such a screen). Until the page is replaced the button says so and a
 * second press does nothing.
 *
 * It is not switched off meanwhile. A switched-off button cannot hold the keyboard's place: the
 * place falls back to the top of the page, and a screen reader, which had just been on the
 * button, says nothing at all. So the button stays where it is and is marked as unavailable
 * (`aria-disabled`, which the style sheet dims like a switched-off one), and the wait is said in
 * a status line that is on the page from the start, so that it is read out when the words arrive.
 */
export function ReloadButton({ className }: { className: string }) {
  const [looking, setLooking] = useState(false);
  // The iPhone app carries its pages with it: there is no newer version to fetch.
  const waiting = isNative() ? 'Reloading…' : 'Looking for a newer version…';
  return (
    <>
      <button
        className={className}
        aria-disabled={looking || undefined}
        onClick={() => {
          if (looking) return;
          setLooking(true);
          void reloadToNewest();
        }}
      >
        {looking ? waiting : 'Reload'}
      </button>
      <span className="sr-only" role="status">
        {looking ? waiting : ''}
      </span>
    </>
  );
}
