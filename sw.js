/* 💧 유동성 레이더 — 서비스 워커 (on-demand: 방문 시 캐시) */
var CACHE = "liquidity-radar-v7";
var DATA_CACHE = "liquidity-radar-data-v1";
var SHELL = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png"
];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (c) {
      // HTTP 캐시를 무시하고 항상 새 셸을 받아 캐시 버전 bump가 즉시 반영되게 한다
      return Promise.all(SHELL.map(function (u) {
        return fetch(new Request(u, { cache: "reload" })).then(function (res) {
          if (res && res.ok) return c.put(u, res);
        });
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== CACHE && k !== DATA_CACHE; })
        .map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 데이터: 네트워크 우선 → 실패 시 캐시
  if (url.pathname.indexOf("/data/") !== -1) {
    event.respondWith(
      fetch(req).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(DATA_CACHE).then(function (c) { c.put(url.origin + url.pathname, copy); });
        }
        return res;
      }).catch(function () {
        return caches.match(url.origin + url.pathname).then(function (hit) {
          return hit || new Response(JSON.stringify({ error: "offline" }), { status: 503, headers: { "Content-Type": "application/json" } });
        });
      })
    );
    return;
  }

  // 페이지(내비게이션)는 네트워크 우선 → 오프라인 시 캐시 (새 버전 즉시 반영)
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE).then(function (c) { c.put("./index.html", copy); });
        }
        return res;
      }).catch(function () {
        return caches.match(req, { ignoreSearch: true }).then(function (hit) {
          if (hit) return hit;
          return caches.match("./").then(function (h2) {
            return h2 || new Response("offline", { status: 503, headers: { "Content-Type": "text/plain" } });
          });
        });
      })
    );
    return;
  }

  // 앱 셸: 캐시 우선 → 네트워크
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE).then(function (c) { c.put(req, copy); });
        }
        return res;
      });
    })
  );
});
