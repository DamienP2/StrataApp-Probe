// Strata Probe : la sonde et le générateur de mire, derrière le Core (qui dit qui est connecté).
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@strata/ui/styles.css';
import './core.css';
import './probe.css';
import { ContextMenuHost, DialogHost, Toasts, addTranslations, installEscape, installTooltips } from '@strata/ui';
import { fr } from './fr';
import { frProbe } from './fr-probe';
import { App } from './App';
import { Guard } from './Guard';

addTranslations('fr', fr);
addTranslations('fr', frProbe);
installTooltips();
installEscape();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Guard>
      <App />
    </Guard>
    <Toasts />
    <DialogHost />
    <ContextMenuHost />
  </StrictMode>,
);
