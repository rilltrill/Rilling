import type { ReactNode } from 'react';
import { openPanel } from '../data/actions';
import { useApp, type Panel } from '../data/store';
import { IconPlus, IconRuns, IconSettings, IconStats } from './icons';

const TABS: { panel: Exclude<Panel, 'none'>; label: string; icon: ReactNode }[] = [
  { panel: 'runs', label: 'Runs', icon: <IconRuns /> },
  { panel: 'stats', label: 'Stats', icon: <IconStats /> },
  { panel: 'add', label: 'Add runs', icon: <IconPlus /> },
  { panel: 'settings', label: 'Settings', icon: <IconSettings /> },
];

export function Dock() {
  const panel = useApp((s) => s.panel);
  const selected = useApp((s) => s.selectedId !== null);
  const syncing = useApp((s) => s.strava.syncing);
  return (
    <nav className="dock glass" aria-label="Sections">
      {TABS.map((tab) => {
        const active = !selected && panel === tab.panel;
        return (
          <button
            key={tab.panel}
            className={`dock-tab${active ? ' active' : ''}${tab.panel === 'add' ? ' dock-add' : ''}`}
            aria-pressed={active}
            onClick={() => openPanel(tab.panel)}
          >
            <span className="dock-icon">
              {tab.icon}
              {tab.panel === 'add' && syncing && <span className="dock-dot" />}
            </span>
            <span className="dock-label">{tab.label}</span>
          </button>
        );
      })}
    </nav>
  );
}
