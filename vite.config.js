import { defineConfig } from 'vite';
import { createHash } from 'node:crypto';

export default defineConfig({
  plugins: [{
    name: 'offline-library',
    generateBundle(_, bundle) {
      const assets = Object.keys(bundle).filter(name => !name.endsWith('.html'));
      const version = createHash('sha256').update(assets.join(',')).digest('hex').slice(0, 12);
      const files = ['/', '/manifest.webmanifest', '/sereno-icon-192.png', '/sereno-icon-512.png', ...assets.map(name => '/' + name)];
      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: `
const cacheName = 'edna-${version}';
self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(${JSON.stringify(files)})).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key =>
    key.startsWith('edna-') && key !== cacheName).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).catch(() => caches.match('/')));
    return;
  }
  event.respondWith(caches.match(event.request).then(response => response || fetch(event.request)));
});`
      });
    }
  }]
});
