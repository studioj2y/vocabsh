const AUDIO_CACHE = "hukao-audio-v1";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // 仅对 R2 MP3 音频做本地缓存加速（API 请求始终走实时网络）
  if (event.request.method === "GET" && url.pathname.endsWith(".mp3")) {
    event.respondWith(
      caches.open(AUDIO_CACHE).then(async (cache) => {
        const cached = await cache.match(event.request);
        if (cached) return cached;
        const resp = await fetch(event.request);
        if (resp && resp.ok) {
          cache.put(event.request, resp.clone());
        }
        return resp;
      })
    );
  }
});
