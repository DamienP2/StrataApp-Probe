// Les maquettes de Probe faites avec les vrais composants : vite build --config maquettes/vite.config.ts,
// la page choisie par MAQUETTE (vb440 par défaut). Voir docs/maquettes/build-vb440.mjs.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const page = process.env.MAQUETTE ?? 'vb440';

export default defineConfig({
  root: import.meta.dirname,
  base: './',
  plugins: [react()],
  resolve: { dedupe: ['react', 'react-dom', 'zustand', 'lucide-react'] },
  build: { outDir: process.env.MAQUETTE_OUT ?? 'dist', emptyOutDir: true, assetsInlineLimit: 100_000_000, cssCodeSplit: false, rollupOptions: { input: `${page}.html`, output: { codeSplitting: false } } },
});
