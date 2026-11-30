/*
  Forever Companion - sw.js (service worker)

  Un service worker est un script que le navigateur exécute à part de la
  page. Il reçoit des événements :
  - "install"  : première installation, on met les fichiers de l'appli en cache ;
  - "activate" : la nouvelle version prend la main, on supprime les vieux caches ;
  - "fetch"    : chaque requête de la page passe par lui ; on répond depuis
                 le cache si possible, sinon depuis le réseau.

  event.waitUntil(promesse) dit au navigateur "attends la fin de ce travail".
  event.respondWith(promesse) fournit la réponse à une requête.

  Pour publier une nouvelle version : changez CACHE_VERSION, sinon les
  utilisateurs garderont les anciens fichiers en cache.
*/

const CACHE_VERSION = "fc-v5";

const APP_SHELL = [
  "./",
  "index.html",
  "style.css",
  "app.js",
  "lua-parser.js",
  "sync.js",
  "vendor/qrcode.js",
  "manifest.json",
  "icons/icon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/icon-maskable-512.png",
  "icons/apple-touch-icon.png",
  "demo/ForeverCompanion.lua",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting()) // active tout de suite la nouvelle version
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Stratégie "cache d'abord, puis réseau" : rapide et fonctionne hors ligne.
// Les réponses réseau réussies sont ajoutées au cache pour la prochaine fois.
// Les appels au relais (autre adresse que la PWA) et les portraits Blizzard
// ne passent PAS par ce cache : le "return" ci-dessous les laisse au
// navigateur. Les données synchronisées sont gardées par app.js dans le
// localStorage, ce qui suffit pour le hors ligne.
self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;

  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response.ok) {
          const copy = response.clone(); // une réponse ne se lit qu'une fois : on la copie
          caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy));
        }
        return response;
      }).catch(() => caches.match("index.html")); // hors ligne et pas en cache
    })
  );
});
