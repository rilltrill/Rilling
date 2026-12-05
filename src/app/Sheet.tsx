import type { ReactNode } from 'react';
import { closePanel } from '../data/actions';
import { IconClose } from './icons';

/** The frame every panel sits in: a bottom sheet on phones, a side column on wide screens. */
export function Sheet({
  title,
  onClose = closePanel,
  actions,
  children,
}: {
  title: string;
  onClose?: () => void;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="sheet glass" aria-label={title}>
      <header className="sheet-head">
        <h2>{title}</h2>
        <div className="sheet-actions">
          {actions}
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <IconClose size={20} />
          </button>
        </div>
      </header>
      <div className="sheet-body">{children}</div>
    </section>
  );
}
