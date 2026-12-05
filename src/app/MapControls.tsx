import { focus, updateSettings } from '../data/actions';
import { useApp } from '../data/store';
import { sendMapCommand } from '../map/commands';
import {
  IconFit,
  IconHeat,
  IconLocate,
  IconMinus,
  IconMoon,
  IconPlus,
  IconRoutes,
  IconSun,
} from './icons';

/** The buttons down the right-hand edge of the map. */
export function MapControls() {
  const settings = useApp((s) => s.settings);
  const hasRuns = useApp((s) => s.activities.length > 0);
  const heat = settings.viewMode === 'heat';
  const dark = settings.mapTheme === 'dark';
  return (
    <div className="mapctl" role="toolbar" aria-label="Map">
      <div className="mapctl-group glass zoom-buttons">
        <button
          onClick={() => sendMapCommand({ type: 'zoom', delta: 1 })}
          aria-label="Zoom in"
          title="Zoom in"
        >
          <IconPlus size={20} />
        </button>
        <button
          onClick={() => sendMapCommand({ type: 'zoom', delta: -1 })}
          aria-label="Zoom out"
          title="Zoom out"
        >
          <IconMinus size={20} />
        </button>
      </div>
      <div className="mapctl-group glass">
        <button
          onClick={() => focus('territory')}
          disabled={!hasRuns}
          aria-label="Show all my territory"
          title="Show all my territory"
        >
          <IconFit size={20} />
        </button>
        <button
          onClick={() => sendMapCommand({ type: 'locate' })}
          aria-label="Show where I am"
          title="Show where I am"
        >
          <IconLocate size={20} />
        </button>
      </div>
      <div className="mapctl-group mapctl-layers glass">
        <button
          className={settings.showRoutes ? 'on' : ''}
          aria-pressed={settings.showRoutes}
          onClick={() => updateSettings({ showRoutes: !settings.showRoutes })}
          aria-label="Show the routes of my runs"
          title={settings.showRoutes ? 'Hide routes' : 'Show routes'}
        >
          <IconRoutes size={20} />
        </button>
        <button
          className={heat ? 'on' : ''}
          aria-pressed={heat}
          onClick={() => updateSettings({ viewMode: heat ? 'territory' : 'heat' })}
          aria-label="Shade ground by how often I have circled it"
          title={heat ? 'Even shading' : 'Shade by how often circled'}
        >
          <IconHeat size={20} />
        </button>
        <button
          onClick={() => updateSettings({ mapTheme: dark ? 'light' : 'dark' })}
          aria-label={dark ? 'Switch to the light map' : 'Switch to the dark map'}
          title={dark ? 'Light map' : 'Dark map'}
        >
          {dark ? <IconSun size={20} /> : <IconMoon size={20} />}
        </button>
      </div>
    </div>
  );
}
