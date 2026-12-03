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

const CACHE_VERSION = "fc-v28";
// Cache à part pour les images Blizzard (icônes d'objets, rendu du personnage).
const IMAGE_CACHE = "fc-images-v1";
const IMAGE_HOSTS = ["render.worldofwarcraft.com", "render-eu.worldofwarcraft.com", "render-us.worldofwarcraft.com"];
const MAX_IMAGES = 300;

const APP_SHELL = [
  "./",
  "index.html",
  "style.css",
  "app.js",
  "theme-init.js",
  "lua-parser.js",
  "sync.js",
  "guild.js",
  "guides.js",
  "config.js",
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
      /*
        cache: "reload" force le téléchargement depuis le serveur. Sans lui,
        le navigateur peut reprendre sa copie HTTP (GitHub Pages la garde
        10 min) : la nouvelle version embarquait alors d'anciens fichiers.
      */
      .then((cache) => cache.addAll(APP_SHELL.map((url) => new Request(url, { cache: "reload" }))))
      .then(() => self.skipWaiting()) // active tout de suite la nouvelle version
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_VERSION && k !== IMAGE_CACHE).map((k) => caches.delete(k))))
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
  // Seulement les images affichées (mode "no-cors") : la lecture des pixels du
  // rendu par app.js (mode "cors", voir frameRender) va directement au réseau.
  if (request.method === "GET" && request.mode === "no-cors" && IMAGE_HOSTS.includes(new URL(request.url).hostname)) {
    event.respondWith(cachedImage(request));
    return;
  }
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;
  // Installateurs (plusieurs dizaines de Mo) : jamais en cache, toujours la dernière version.
  if (new URL(request.url).pathname.includes("/telecharger/")) return;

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

/*
  Images Blizzard : "cache puis réseau en arrière-plan" (stale-while-revalidate).
  On répond tout de suite avec la copie gardée (l'appli marche hors ligne),
  et on la remplace par la version du réseau pour la prochaine fois.
  Ces images viennent d'un autre site : la réponse est "opaque" (illisible
  par le code, status 0), mais elle s'affiche quand même dans un <img>.
  On garde au plus MAX_IMAGES images (les plus anciennes sont supprimées).
*/
async function cachedImage(request) {
  const cache = await caches.open(IMAGE_CACHE);
  const cached = await cache.match(request);
  const network = fetch(request).then(async (response) => {
    if (response.ok || response.type === "opaque") {
      await cache.put(request, response.clone());
      const keys = await cache.keys();
      for (const old of keys.slice(0, Math.max(0, keys.length - MAX_IMAGES))) await cache.delete(old);
    }
    return response;
  });
  if (cached) {
    network.catch(() => {}); // hors ligne : on garde la copie, sans erreur
    return cached;
  }
  return network;
}
