import { build } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.resolve(WEB_DIR, '..', 'public');
const BUNDLES_DIR = path.join(PUBLIC_DIR, 'bundles');
const WITH_SOURCEMAP = process.argv.includes('--sourcemap');

const BUNDLES = [
  // Single unified main React application bundle (core workbench modules in 1 build)
  { name: 'AgyMainAppBundle', entry: 'src/app/index.jsx', outDir: BUNDLES_DIR, fileName: 'dsh-app.js' },
  // On-demand lazy heavy modules (0 KB on initial page load)
  { name: 'AgySettingsBundle', entry: 'src/islands/settings/index.jsx', outDir: PUBLIC_DIR, fileName: 'dsh-settings.js' },
  { name: 'AgyOfficeBundle', entry: 'src/islands/office.jsx', outDir: path.join(PUBLIC_DIR, 'apps'), fileName: 'dsh-office.js' },
  { name: 'AgyIdeasBundle', entry: 'src/islands/ideas.jsx', outDir: path.join(PUBLIC_DIR, 'apps'), fileName: 'dsh-ideas.js' },
  { name: 'AgyMediaPreviewBundle', entry: 'src/islands/media-preview/index.jsx', outDir: path.join(PUBLIC_DIR, 'apps'), fileName: 'dsh-media-preview.js' },
  { name: 'AgyFilePickerBundle', entry: 'src/islands/file-picker.jsx', outDir: path.join(PUBLIC_DIR, 'apps'), fileName: 'dsh-file-picker.js' },
  { name: 'AgyBtwBundle', entry: 'src/islands/btw.jsx', outDir: path.join(PUBLIC_DIR, 'apps'), fileName: 'dsh-btw.js' },
  { name: 'AgyTokenDashboardBundle', entry: 'src/islands/quota/token-dashboard-entry.jsx', outDir: path.join(PUBLIC_DIR, 'apps'), fileName: 'dsh-token-dashboard.js' },
  { name: 'AgyReviewBundle', entry: 'src/islands/review-annotations.jsx', outDir: path.join(PUBLIC_DIR, 'apps'), fileName: 'dsh-review.js' },
  { name: 'AgySidebarDialogsBundle', entry: 'src/islands/sidebar-dialogs-entry.jsx', outDir: path.join(PUBLIC_DIR, 'apps'), fileName: 'dsh-sidebar-dialogs.js' },
  { name: 'AgyEmbedModalsBundle', entry: 'src/features/embed-modals-entry.jsx', outDir: path.join(PUBLIC_DIR, 'apps'), fileName: 'dsh-embed-modals.js' },
  { name: 'AgyBrowserLiveBundle', entry: 'src/features/browser-live.jsx', outDir: path.join(PUBLIC_DIR, 'apps'), fileName: 'dsh-browser-live.js' },
  { name: 'AgyRightPanelBundle', entry: 'src/islands/right-panel/index.jsx', outDir: path.join(PUBLIC_DIR, 'apps'), fileName: 'dsh-right-panel.js' },
  { name: 'AgySearchQuoteBundle', entry: 'src/islands/search-quote/index.jsx', outDir: path.join(PUBLIC_DIR, 'apps'), fileName: 'dsh-search-quote.js' },
  { name: 'AgyQuotaBundle', entry: 'src/islands/quota/index.jsx', outDir: path.join(PUBLIC_DIR, 'apps'), fileName: 'dsh-quota.js' },
  { name: 'AgyComposerMenuBundle', entry: 'src/features/composer-menu.jsx', outDir: path.join(PUBLIC_DIR, 'apps'), fileName: 'dsh-composer-menu.js' },
];

// 1. Build shared React runtime once (React + ReactDOMClient + jsxRuntime + shared icons/hosts/stores)
await build({
  root: WEB_DIR,
  configFile: false,
  plugins: [react()],
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    outDir: BUNDLES_DIR,
    emptyOutDir: false,
    minify: 'esbuild',
    lib: {
      entry: path.join(WEB_DIR, 'src/runtime.jsx'),
      name: '__AGY_REACT_BOOT__',
      formats: ['iife'],
      fileName: () => 'agy-react-runtime.js',
    },
  },
});

// 2. Build unified main app + 4 lazy heavy modules against window.__AGY_REACT__ (zero duplicate React)
for (const bundle of BUNDLES) {
  await build({
    root: WEB_DIR,
    configFile: false,
    plugins: [react()],
    define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      outDir: bundle.outDir,
      emptyOutDir: false,
      minify: 'esbuild',
      sourcemap: WITH_SOURCEMAP,
      lib: {
        entry: path.join(WEB_DIR, bundle.entry),
        name: bundle.name,
        formats: ['iife'],
        fileName: () => bundle.fileName,
      },
      rollupOptions: {
        external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'],
        output: {
          exports: 'named',
          globals: {
            react: 'window.__AGY_REACT__.React',
            'react-dom': 'window.__AGY_REACT__.ReactDOM',
            'react-dom/client': 'window.__AGY_REACT__.ReactDOMClient',
            'react/jsx-runtime': 'window.__AGY_REACT__.jsxRuntime',
          },
        },
      },
    },
  });
}

console.log(`[web] built shared runtime + unified dsh-app.js + ${BUNDLES.length - 1} lazy bundles (${BUNDLES.length + 1} total)`);
