import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { closePanel } from '../data/actions';
import type { Panel } from '../data/store';
import { IconClose } from './icons';
import { rememberScroll, rememberedScroll } from './panelMemory';

/**
 * Move the keyboard (and with it a screen reader) into a sheet when it opens, and back to what
 * opened it when it closes. Without this, focus stays on the button behind the sheet, and after
 * closing it falls back to the top of the page.
 */
export function useSheetFocus(target: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const el = target.current;
    el?.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      // Only when focus would otherwise be lost with the sheet. If the user has already moved on
      // (pressed another tab of the dock, say), it stays where they put it.
      const lost =
        !active ||
        active === document.body ||
        !active.isConnected ||
        (el?.closest('.sheet')?.contains(active) ?? false);
      if (lost && opener && opener !== document.body && opener.isConnected) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [target]);
}

/** The frame every panel sits in: a bottom sheet on phones, a side column on wide screens. */
export function Sheet({
  title,
  panel,
  onClose = closePanel,
  actions,
  children,
}: {
  title: string;
  /**
   * Which section this is, when it should come back scrolled as far as it was after a run's card
   * has been opened over it and closed again.
   */
  panel?: Panel;
  onClose?: () => void;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useSheetFocus(heading);
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || !panel) return;
    const top = rememberedScroll(panel);
    if (top > 0) el.scrollTop = top;
    const onScroll = () => rememberScroll(panel, el.scrollTop);
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [panel]);

  return (
    <section className="sheet glass" aria-label={title}>
      <header className="sheet-head">
        <h2 ref={heading} tabIndex={-1}>
          {title}
        </h2>
        <div className="sheet-actions">
          {actions}
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <IconClose size={20} />
          </button>
        </div>
      </header>
      <div className="sheet-body" ref={body}>
        {children}
      </div>
    </section>
  );
}
