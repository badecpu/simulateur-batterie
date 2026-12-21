const CACHE_NAME = "battsim-cache-v35";

const APP_SHELL = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./base.js",
  "./meteo.js",
  "./scenario-pv.js",
  "./enedis-conso.json",
  "./manifest.json",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

// Fichiers propres à l'app : toujours tenter le réseau en premier, pour que
// les mises à jour soient visibles immédiatement. Le cache ne sert que de secours hors-ligne.
const NETWORK_FIRST_PATTERNS = [/index\.html$/, /app\.js$/, /base\.js$/, /meteo\.js$/, /scenario-pv\.js$/, /style\.css$/, /manifest\.json$/, /enedis-conso\.json$/, /\/$/];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).catch(() => {
      // Si une ressource est momentanément injoignable, on n'empêche pas l'installation.
    })
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((names) =>
      Promise.all(
        names.filter((n) => n !== CACHE_NAME).map((n) => caches.delete(n))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);

  // API GitHub : jamais interceptée
  if (url.hostname === "api.github.com") return;

  // Base de données préchargée : toujours la version du réseau, jamais mise en cache ici
  // (l'app garde sa propre copie dans localStorage)
  if (/simulateur-batterie-resultats/.test(url.pathname)) {
    event.respondWith(fetch(event.request, { cache: "no-store" }));
    return;
  }

  // Le cache applicatif (IndexedDB) gère déjà la météo ; pas de double cache ici.
  if (url.hostname.includes("archive-api.open-meteo.com")) {
    event.respondWith(fetch(event.request));
    return;
  }

  // Couleurs Tempo : réseau d'abord (sinon on restait bloqué sur d'anciennes réponses),
  // copie en cache uniquement comme secours hors-ligne
  if (url.hostname.includes("api-couleur-tempo.fr")) {
    event.respondWith(
      fetch(event.request, { cache: "no-store" })
        .then((response) => {
          if (response && response.status === 200) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return response;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  const isAppFile = NETWORK_FIRST_PATTERNS.some((re) => re.test(event.request.url));

  if (isAppFile) {
    event.respondWith(
      fetch(event.request, { cache: "no-store" })
        .then((response) => {
          if (response && response.status === 200) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return response;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  // Ressources externes (CDN, icônes) : cache d'abord, pour la résilience hors-ligne.
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request)
        .then((response) => {
          if (response && response.status === 200) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return response;
        })
        .catch(() => cached);
    })
  );
});
