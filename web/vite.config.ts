// L'interface de Strata Probe. `npm run dev` : avec strata-probe lancé à côté (PROBE, sinon
// http://127.0.0.1:8130). `npm run build` : dist/, embarqué dans le binaire strata-probe.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const probe = process.env.PROBE ?? 'http://127.0.0.1:8130';

export default defineConfig({
  plugins: [react()],
  resolve: { dedupe: ['react', 'react-dom', 'zustand', 'lucide-react'] },
  build: { assetsDir: 'assets' },
  server: { proxy: { '/api': probe } },
});
