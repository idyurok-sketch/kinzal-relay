"use strict";
/**
 * Мост Netlify ↔ Cloudflare-воркер.
 *
 * Почему Netlify, а не Vercel: провайдер душит *.vercel.app на уровне TCP —
 * соединение устанавливается 15–20 с (замерено пять раз), а *.netlify.app
 * открывается за 0,13 с. *.workers.dev закрыт совсем.
 *
 * Логики релея здесь нет: путь, тело и заголовки уходят в воркер как есть,
 * ответ возвращается как есть. Ключи NVIDIA, кэш, D1/R2, справка и озвучка
 * работают без изменений.
 *
 * Приложение обращается так:
 *   https://<сайт>.netlify.app/<секрет>/ver   →   <воркер>/<секрет>/ver
 */

const UPSTREAM = process.env.KINZAL_UPSTREAM || "https://nv-relay.id-yurok.workers.dev";

const SKIP_REQ = new Set([
  "host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "content-length",
  "accept-encoding", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
  "x-real-ip", "x-nf-client-connection-ip", "x-nf-request-id",
  "x-nf-original-request", "cdn-loop",
]);

const SKIP_RES = new Set([
  "connection", "keep-alive", "transfer-encoding", "content-encoding",
  "content-length", "trailer", "upgrade",
]);

/** Сколько ждём воркер (лимит функции — 26 с, берём с запасом). */
const WAIT_MS = 24000;

exports.handler = async function (event) {
  const started = Date.now();

  // При rewrite Netlify подменяет event.path на путь функции, а исходный
  // адрес остаётся в rawUrl. Берём его, иначе теряется и секрет, и маршрут.
  let path = event.path || "/";
  let search = "";
  const raw = event.rawUrl || event.headers["x-nf-original-request"] || "";
  if (raw) {
    try {
      const u = new URL(raw);
      path = u.pathname;
      search = u.search || "";
    } catch (e) { /* оставляем как есть */ }
  }
  if (path.indexOf("/.netlify/functions/proxy") === 0) path = "/";
  const target = UPSTREAM + path + search;

  if (search.indexOf("__debug=1") >= 0) {
    const raw0 = event.body ? Buffer.from(event.body, event.isBase64Encoded ? "base64" : "utf-8") : Buffer.alloc(0);
    return {
      statusCode: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        path: path, search: search, target: target, rawUrl: raw,
        isBase64Encoded: !!event.isBase64Encoded,
        bodyLen: event.body ? event.body.length : 0,
        bytes: raw0.length,
        head: raw0.slice(0, 16).toString("hex"),
        contentEncoding: event.headers["content-encoding"] || null,
      }),
    };
  }

  const headers = {};
  for (const key of Object.keys(event.headers || {})) {
    if (!SKIP_REQ.has(key.toLowerCase())) headers[key] = event.headers[key];
  }
  headers["accept-encoding"] = "identity";
  if (!headers["user-agent"]) headers["user-agent"] = "kinzal-bridge/1.0";

  let body;
  if (event.body) {
    body = event.isBase64Encoded ? Buffer.from(event.body, "base64") : Buffer.from(event.body, "utf-8");
  }

  // Netlify распаковывает тело запроса сам, а заголовок content-encoding
  // оставляет. Воркер видит «gzip» без gzip и падает с «Decompression failed» —
  // именно так отваливался разговор с ИИ. Сверяем по сигнатуре: нет 1f 8b —
  // значит тело уже распаковано, заголовок убираем.
  if (body && body.length > 1 && !(body[0] === 0x1f && body[1] === 0x8b)) {
    delete headers["content-encoding"];
    delete headers["Content-Encoding"];
  }

  const ctrl = new AbortController();
  const timer = setTimeout(function () { ctrl.abort(); }, WAIT_MS);
  try {
    const r = await fetch(target, {
      method: event.httpMethod || "GET",
      headers: headers,
      body: body,
      redirect: "manual",
      signal: ctrl.signal,
    });
    const buf = Buffer.from(await r.arrayBuffer());

    const out = {};
    r.headers.forEach(function (value, key) {
      if (!SKIP_RES.has(key.toLowerCase())) out[key] = value;
    });
    out["x-bridge"] = "netlify";
    out["x-bridge-ms"] = String(Date.now() - started);

    // Netlify отдаёт тело только текстом, двоичное — через base64.
    const type = (out["content-type"] || "").toLowerCase();
    const binary = !/^text\/|json|javascript|xml|x-www-form-urlencoded/.test(type);
    return {
      statusCode: r.status,
      headers: out,
      body: binary ? buf.toString("base64") : buf.toString("utf-8"),
      isBase64Encoded: binary,
    };
  } catch (e) {
    const text = (e && (e.name === "AbortError" ? "воркер не ответил за " + WAIT_MS + " мс" : e.message)) || "ошибка";
    return {
      statusCode: 504,
      headers: { "content-type": "application/json; charset=utf-8", "x-bridge": "netlify" },
      body: JSON.stringify({ error: { message: "bridge: " + text, ms: Date.now() - started } }),
    };
  } finally {
    clearTimeout(timer);
  }
};
