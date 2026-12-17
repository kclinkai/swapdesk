import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({
  base: './',
  publicDir: false,
  // Electron resolves light-dark() when the user switches the app's color scheme.
  build: {
    cssTarget: 'chrome123',
    // Reuse stable framework and catalog files across renderer-only changes.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react', test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/ },
            { name: 'messages', test: /[\\/]shared[\\/]messages\.ts$/ },
          ],
        },
      },
    },
    // The renderer's font policy accepts bundled files served from its own origin.
    assetsInlineLimit: path => /\.woff2?$/i.test(path) ? false : undefined,
  },
  plugins: [react(), {
    name: 'relay-dev-csp',
    apply: 'serve',
    transformIndexHtml: {
      order: 'pre',
      handler: html => html
        .replace("script-src 'self'", "script-src 'self' 'unsafe-inline'")
        .replace("connect-src 'self'", "connect-src 'self' ws://127.0.0.1:5178"),
    },
  }],
  server: { host: '127.0.0.1', port: 5178, strictPort: true },
});
