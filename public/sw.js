// Offline: the shared engine caches the app shell (never /api/; recipes live in IndexedDB).
// The website's pages load their files from /v/<build>/ (src/build.js), which never change, so
// they are cache-first like /shared/ and /icons/; the Worker adds "// build <id>" below on each
// deploy, so this worker reinstalls, saves the new folder and drops the old one.
self.MINI_SW = {
  name: 'chow', version: 'v8', pages: ['/'], files: ['/manifest.webmanifest', '/icons/icon.v4.svg'],
  versioned: /^\/(?:shared|icons|vendor|v)\/|\/v?\d+\.\d+\.\d+\/|\.(?:v\d+|\d+\.\d+\.\d+|[0-9a-f]{8,})\.[a-z0-9]+$/,
};
importScripts('/shared/mini-sw.1.0.0.js');
