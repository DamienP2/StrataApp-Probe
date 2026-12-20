// Maquette : la vue instrument de Probe (parité R01–R24, voir docs/parite.md) sur la source DEMO.
// Les modules sont ceux de Probe (web/src/vb440, `DemoInstrument`) : la maquette n'ajoute que sa
// barre du haut (incidents, pause, thème, heure simulée).
// Construite par docs/maquettes/build-vb440.mjs en un seul fichier : docs/maquettes/vb440.html.
// Adresse : ?svc=mcr|xs|gen|st4 &tab=… &sub=… &open=<id,id|none> &full &theme=light &at=<s> &paused &seed=<n>
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Moon, Sun } from 'lucide-react';
import '@strata/ui/styles.css';
import { ContextMenuHost, ServerClock, TopBar, installTooltips, setTheme } from '@strata/ui';
import * as demo from '../src/vb440/demo';
import { DemoControls, DemoInstrument, pick } from '../src/vb440/DemoInstrument';
import { sim } from '../src/vb440/sim';

const q = new URLSearchParams(location.search);

function App() {
  const [light, setLight] = useState(q.get('theme') === 'light');
  const [svcId, setSvcId] = useState(pick(q.get('svc'), demo.SERVICES.map((s) => s.id), 'mcr'));
  useEffect(() => setTheme(light ? 'light' : 'dark'), [light]);
  return (
    <div className="vb-app">
      <TopBar
        module="Probe"
        end={
          <>
            <DemoControls svcId={svcId} />
            <button type="button" className="st-icon-btn ghost" title={light ? 'Thème sombre' : 'Thème clair'} aria-label={light ? 'Thème sombre' : 'Thème clair'} onClick={() => setLight(!light)}>
              {light ? <Moon size={16} /> : <Sun size={16} />}
            </button>
            <ServerClock name="DEMO" now={sim.now} tz="Europe/Paris" title="Heure simulée" />
          </>
        }
      />
      <DemoInstrument svcId={svcId} onSvc={setSvcId} />
    </div>
  );
}

if (q.has('debug')) Object.assign(window, { vbDemo: { ...demo, sim } });
setTheme(q.get('theme') === 'light' ? 'light' : 'dark');
installTooltips();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <ContextMenuHost />
  </StrictMode>,
);
