// Online only. No caches, background sync or interception of APIs, frames or downloads.
self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.mode !== "navigate" || request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin ||
      !/^\/(?:app(?:\/(?:devices|sessions|activity|account|help))?|login)?$/.test(url.pathname)) return;
  event.respondWith(fetch(request).catch(() => new Response(
    `<!doctype html><html lang="it"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>RemotePocket · Connessione assente</title>
    <style>body{display:grid;place-items:center;min-height:90vh;font:16px/1.6 system-ui;color:#192d43;background:#f4f6f9}
    main{max-width:22rem;padding:24px}h1{font-size:24px}a{display:inline-block;background:#285fc7;color:white;padding:12px 24px;border-radius:10px;text-decoration:none}</style>
    <main><strong>RemotePocket</strong><h1>Connessione assente</h1>
    <p>Per controllare un dispositivo serve Internet. Verifica la connessione e riprova.</p>
    <a href="/app/devices">Riprova</a></main></html>`,
    {status: 503, headers: {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'sha256-EQ/Jy/Fg/w7Wuc6X/G/HFIUTogi/axfTfzpyVgMmntA='; frame-ancestors 'none'; base-uri 'none'"}})));
});
