"use strict";
/**
 * Мост Vercel ↔ Cloudflare-воркер.
 *
 * Зачем: провайдер режет TLS-рукопожатие с именем *.workers.dev, поэтому
 * приставка до воркера не дотягивается (проверено: ping до IP проходит,
 * рукопожатие с чужим именем на том же IP — тоже, а с workers.dev — тишина).
 * vercel.app при этом открывается, а с серверов Vercel воркер доступен.
 *
 * Здесь нет логики релея: путь, запрос и тело уходят в воркер как есть, ответ
 * возвращается как есть. Поэтому ключи, кэш, D1/R2, справка и озвучка
 * продолжают работать без изменений.
 *
 * Обработчик — веб-стандартный fetch: у него тело приходит сырым (arrayBuffer),
 * и Vercel не пытается разбирать JSON. Это важно: приложение жмёт тело gzip,
 * и любой разборщик на входе его испортил бы.
 *
 * Адрес для приложения: https://<проект>.vercel.app/api/<секрет>/ver
 *                       └──────────── /api вырезается ────────────┘
 */

const UPSTREAM = process.env.KINZAL_UPSTREAM || "https://nv-relay.id-yurok.workers.dev";

/** Заголовки запроса, которые нельзя передавать дальше: их выставит сам fetch. */
const SKIP_REQ = new Set([
  "host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "content-length",
  "accept-encoding", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
  "x-real-ip", "x-vercel-id", "x-vercel-forwarded-for", "x-vercel-proxy-signature",
  "x-vercel-proxy-signature-ts", "x-vercel-deployment-url", "x-vercel-sc-host",
  "x-vercel-sc-basepath", "cdn-loop",
]);

/** Заголовки ответа, которые нельзя отдавать клиенту. */
const SKIP_RES = new Set([
  "connection", "keep-alive", "transfer-encoding", "content-encoding",
  "content-length", "trailer", "upgrade",
]);

/** Сколько ждём воркер. Больше maxDuration (30 с) смысла нет. */
const WAIT_MS = 27000;

function timeout(ms) {
  return new Promise(function (_, no) {
    setTimeout(function () { no(new Error("воркер не ответил за " + ms + " мс")); }, ms);
  });
}

async function bridge(request) {
  const started = Date.now();
  const url = new URL(request.url);

  // /api/<секрет>/ver?q=1  ->  <воркер>/<секрет>/ver?q=1
  let path = url.pathname.replace(/^\/api/, "");
  if (!path.startsWith("/")) path = "/" + path;

  const headers = new Headers();
  request.headers.forEach(function (value, key) {
    if (!SKIP_REQ.has(key.toLowerCase())) headers.set(key, value);
  });
  // Без этого Cloudflare отдаст gzip, а fetch его распакует и потеряет длину:
  // приложение такие ответы обрывает на середине.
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
    const r = await fetch(UPSTREAM + path + url.search, {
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
    // Диагностика: видно, через кого и за сколько пришёл ответ.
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
