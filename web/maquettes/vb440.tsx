// Maquette : la vue instrument de Probe (parité R01–R24, voir docs/parite.md) sur la source DEMO.
// Tout vient de Probe (web/src/vb440) : la coquille (barre du haut, horloge), `DemoInstrument` ;
// Probe en DEMO affiche exactement cette page (test de régression visuelle dans test:e2e).
// Construite par docs/maquettes/build-vb440.mjs en un seul fichier : docs/maquettes/vb440.html.
// Adresse : ?svc=mcr|xs|gen|st4 &tab=… &sub=… &open=<id,id|none> &full &theme=light &at=<s> &paused &seed=<n>
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@strata/ui/styles.css';
import { ContextMenuHost, installTooltips, setTheme } from '@strata/ui';
import * as demo from '../src/vb440/demo';
import { DemoControls, DemoInstrument, initialSvc } from '../src/vb440/DemoInstrument';
import { ClockButton, InstrumentShell, ThemeButton } from '../src/vb440/Shell';
import { sim } from '../src/vb440/sim';

const q = new URLSearchParams(location.search);

function App() {
  const [light, setLight] = useState(q.get('theme') === 'light');
  const [svcId, setSvcId] = useState(initialSvc);
  useEffect(() => setTheme(light ? 'light' : 'dark'), [light]);
  return (
    <InstrumentShell controls={<DemoControls svcId={svcId} />} theme={<ThemeButton light={light} onToggle={() => setLight(!light)} />} clock={<ClockButton name="DEMO" now={sim.now} tz="Europe/Paris" title="Heure simulée" />}>
      <DemoInstrument svcId={svcId} onSvc={setSvcId} />
    </InstrumentShell>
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
