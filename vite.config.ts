import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react-swc';
import { VitePWA } from 'vite-plugin-pwa';

const PDFJS_MIME_TYPES: Record<string, string> = {
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.css': 'text/css; charset=utf-8',
};

function createPdfjsAssetsMiddleware(pdfjsRoot: string) {
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const rawUrl = req.url?.split('?')[0];
    if (!rawUrl || !rawUrl.startsWith('/pdfjs/')) {
      next();
      return;
    }

    const relativeSubpath = rawUrl.slice('/pdfjs/'.length);
    let sourceFile: string | null = null;

    if (relativeSubpath === 'pdf.worker.min.mjs') {
      sourceFile = path.resolve(pdfjsRoot, 'build', 'pdf.worker.min.mjs');
    } else if (
      relativeSubpath.startsWith('wasm/') ||
      relativeSubpath.startsWith('cmaps/') ||
      relativeSubpath.startsWith('standard_fonts/') ||
      relativeSubpath.startsWith('iccs/')
    ) {
      const candidate = path.resolve(pdfjsRoot, relativeSubpath);
      if (candidate.startsWith(pdfjsRoot + path.sep)) {
        sourceFile = candidate;
      }
    }

    if (!sourceFile || !fs.existsSync(sourceFile) || !fs.statSync(sourceFile).isFile()) {
      next();
      return;
    }

    const ext = path.extname(sourceFile).toLowerCase();
    res.setHeader('Content-Type', PDFJS_MIME_TYPES[ext] ?? 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    fs.createReadStream(sourceFile).pipe(res);
  };
}

/**
 * Serves PDF.js worker, WASM decoders (OpenJPEG/QCMS), CMap tables (for CJK PDFs),
 * and standard fonts locally in dev/preview and copies them into dist/pdfjs on build.
 * This completely eliminates external CDN failures and supports offline PWA mode.
 */
function pdfjsAssetsPlugin(): Plugin {
  const pdfjsRoot = path.resolve(process.cwd(), 'node_modules/pdfjs-dist');
  let outDir = 'dist';

  return {
    name: 'pdfjs-local-assets',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    configureServer(server) {
      server.middlewares.use(createPdfjsAssetsMiddleware(pdfjsRoot));
    },
    configurePreviewServer(server) {
      server.middlewares.use(createPdfjsAssetsMiddleware(pdfjsRoot));
    },
    closeBundle() {
      const targetRoot = path.resolve(process.cwd(), outDir, 'pdfjs');
      if (!fs.existsSync(pdfjsRoot)) return;

      fs.mkdirSync(targetRoot, { recursive: true });

      const workerSrc = path.join(pdfjsRoot, 'build', 'pdf.worker.min.mjs');
      if (fs.existsSync(workerSrc)) {
        fs.copyFileSync(workerSrc, path.join(targetRoot, 'pdf.worker.min.mjs'));
      }

      for (const dirName of ['wasm', 'cmaps', 'standard_fonts', 'iccs']) {
        const srcDir = path.join(pdfjsRoot, dirName);
        if (fs.existsSync(srcDir)) {
          fs.cpSync(srcDir, path.join(targetRoot, dirName), { recursive: true, force: true });
        }
      }
    },
  };
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    pdfjsAssetsPlugin(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.png', 'apple-touch-icon.png', 'logo.png'],
      manifest: {
        name: '松鼠EPUB阅读器',
        short_name: '松鼠阅读',
        description: '一个优雅的EPUB电子书阅读器',
        theme_color: '#1890ff',
        background_color: '#ffffff',
        display: 'standalone',
        scope: '/',
        start_url: '/',
        orientation: 'portrait-primary',
        icons: [
          {
            src: '/icon-72x72.png',
            sizes: '72x72',
            type: 'image/png',
            purpose: 'maskable any',
          },
          {
            src: '/icon-96x96.png',
            sizes: '96x96',
            type: 'image/png',
            purpose: 'maskable any',
          },
          {
            src: '/icon-128x128.png',
            sizes: '128x128',
            type: 'image/png',
            purpose: 'maskable any',
          },
          {
            src: '/icon-144x144.png',
            sizes: '144x144',
            type: 'image/png',
            purpose: 'maskable any',
          },
          {
            src: '/icon-152x152.png',
            sizes: '152x152',
            type: 'image/png',
            purpose: 'maskable any',
          },
          {
            src: '/icon-192x192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'maskable any',
          },
          {
            src: '/icon-384x384.png',
            sizes: '384x384',
            type: 'image/png',
            purpose: 'maskable any',
          },
          {
            src: '/icon-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable any',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024, // 5MB limit for highlight.js bundle
        runtimeCaching: [
          {
            urlPattern: /\/pdfjs\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'pdfjs-local-assets-cache',
              expiration: {
                maxEntries: 200,
                maxAgeSeconds: 60 * 60 * 24 * 30,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'google-fonts-cache',
              expiration: {
                maxEntries: 10,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'gstatic-fonts-cache',
              expiration: {
                maxEntries: 10,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
        ],
      },
      devOptions: {
        enabled: true,
      },
    }),
  ],
});
