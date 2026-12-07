"use strict";
/**
 * Мост Vercel ↔ Cloudflare-воркер (единственная функция проекта).
 *
 * Почему одна функция и rewrite: в обычном каталоге /api у Vercel нет
 * catch-all-маршрутов (это соглашение Next.js). Поэтому vercel.json
 * переписывает любой путь в /api/proxy?__p=<исходный путь>, а здесь мы
 * собираем адрес воркера обратно.
 *
 * Логики релея тут нет: путь, тело и заголовки уходят в воркер как есть.
 * Поэтому ключи NVIDIA, кэш, D1/R2, справка и озвучка работают без изменений.
 *
 * Приложение обращается так:
 *   https://<проект>.vercel.app/<секрет>/ver   →   <воркер>/<секрет>/ver
 */

const UPSTREAM = process.env.KINZAL_UPSTREAM || "https://nv-relay.id-yurok.workers.dev";

const SKIP_REQ = new Set([
  "host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "content-length",
  "accept-encoding", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
  "x-real-ip", "x-vercel-id", "x-vercel-forwarded-for", "x-vercel-proxy-signature",
  "x-vercel-proxy-signature-ts", "x-vercel-deployment-url", "x-vercel-sc-host",
  "x-vercel-sc-basepath", "cdn-loop",
]);

const SKIP_RES = new Set([
  "connection", "keep-alive", "transfer-encoding", "content-encoding",
  "content-length", "trailer", "upgrade",
]);

const WAIT_MS = 27000;

async function bridge(request) {
  const started = Date.now();
  const url = new URL(request.url);

  // Путь, который просило приложение: ?__p=/<секрет>/ver
  let path = url.searchParams.get("__p") || "";
  if (!path) path = url.pathname.replace(/^\/api\/proxy/, "");
  if (!path.startsWith("/")) path = "/" + path;

  // Остальные параметры — это исходная строка запроса (?q=Байкал&part=0).
  const rest = new URLSearchParams();
  url.searchParams.forEach(function (value, key) {
    if (key !== "__p" && key !== "__debug") rest.append(key, value);
  });
  const search = rest.toString();
  const target = UPSTREAM + path + (search ? "?" + search : "");

  // Диагностика: видно, что именно пришло на мост.
  if (url.searchParams.get("__debug")) {
    return new Response(JSON.stringify({
      got: { path: path, search: search, url: request.url },
      target: target,
      headers: Object.fromEntries(request.headers),
    }), { headers: { "content-type": "application/json; charset=utf-8" } });
  }

  const headers = new Headers();
  request.headers.forEach(function (value, key) {
    if (!SKIP_REQ.has(key.toLowerCase())) headers.set(key, value);
  });
  headers.set("accept-encoding", "identity");
  if (!headers.get("user-agent")) headers.set("user-agent", "kinzal-bridge/1.0");

  let body;
  if (request.method !== "GET" && request.method !== "HEAD") {
    const raw = await request.arrayBuffer();
    if (raw.byteLength > 0) body = raw;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(function () { ctrl.abort(); }, WAIT_MS);
  try {
    const r = await fetch(target, {
      method: request.method,
      headers: headers,
      body: body,
      redirect: "manual",
      signal: ctrl.signal,
    });
    const buf = await r.arrayBuffer();

    const out = new Headers();
    r.headers.forEach(function (value, key) {
      if (!SKIP_RES.has(key.toLowerCase())) out.set(key, value);
    });
    out.set("x-bridge", "vercel");
    out.set("x-bridge-ms", String(Date.now() - started));
    return new Response(buf, { status: r.status, headers: out });
  } catch (e) {
    const text = (e && (e.name === "AbortError" ? "воркер не ответил за " + WAIT_MS + " мс" : e.message)) || "ошибка";
    return new Response(JSON.stringify({ error: { message: "bridge: " + text, ms: Date.now() - started } }), {
      status: 504,
      headers: { "content-type": "application/json; charset=utf-8", "x-bridge": "vercel" },
    });
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { fetch: bridge };
