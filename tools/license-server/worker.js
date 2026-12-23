// SmartWallet — сервер тестовых кодов и админ-панель (Cloudflare Workers).
//
// Как это работает:
//  • Коды вида SWT-XXXX-XXXX-XXXX вычисляются из закрытого ключа (HMAC), поэтому их не нужно
//    нигде хранить: сервер узнаёт свой код по подписи, подобрать чужой невозможно.
//  • Человек вводит код в приложении → POST /redeem {code, device} → сервер один раз привязывает
//    код к телефону и выдаёт обычный ключ SW-… на N дней, подписанный тем же ключом, что KeyGen.
//    Дальше приложение проверяет лицензию само, без интернета.
//  • Админ-панель живёт по секретному адресу /a/<токен>. Токен тоже вычисляется из закрытого
//    ключа (java tools/KeyGen.java codes его печатает). Любой другой адрес отвечает 404,
//    в APK о панели нет ни строчки.
//
// Переменные окружения:
//   LICENSE_PRIVATE_KEY — секрет: содержимое %USERPROFILE%\SmartWalletKeys\private_key.txt
//   BATCHES             — партии кодов «буква:количество:дней», через запятую. Пример: "A:100:30"
//   CODES_KV            — KV namespace, где хранится, какой код к какому телефону привязан
//   FREEPAY_API_KEY     — секрет: ключ ИИ (api.freepay.space). В приложении его нет
//   AI_MODEL            — необязательно, модель ИИ (по умолчанию claude-haiku-5-5)
//   AI_DEVICE_LIMIT     — необязательно, запросов к ИИ в сутки с одного телефона (по умолчанию 30)
//   AI_DAILY_LIMIT      — необязательно, запросов к ИИ в сутки всего, защита баланса (по умолчанию 1500)
//   AI_TASK_LIMIT       — необязательно, служебных запросов ИИ (чек, смайл) в сутки на телефон (по умолчанию 60)
//   SUB_PRICE           — необязательно, цена подписки за месяц в рублях (по умолчанию 200)
//
// Подписка (как выдача прав в X5 Planer — через главного админа):
//  • Человек копирует код устройства, платит и присылает код. Админ в панели жмёт «Выдать подписку»:
//    POST /a/<токен>/issue {device, months | lifetime} → сервер подписывает ключ SW-… и кладёт в KV (s:<код>).
//  • Телефон сам забирает свой ключ: POST /license {device}. Вставлять ничего не нужно.

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEVICE_CODE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const enc = new TextEncoder();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });
      if (url.pathname === '/redeem' && request.method === 'POST') return await redeem(request, env);
      if (url.pathname === '/ai' && request.method === 'POST') return await askAi(request, env);
      if (url.pathname === '/ai/task' && request.method === 'POST') return await aiTask(request, env);
      if (url.pathname === '/license' && request.method === 'POST') return await fetchLicense(request, env);

      if (url.pathname === '/app') return Response.redirect(url.origin + '/app/', 301);
      if (url.pathname.startsWith('/app/')) return await serveApp(request, env, url);

      const admin = url.pathname.match(/^\/a\/([A-Za-z0-9]+)(\/api|\/issue)?$/);
      if (admin) {
        const secrets = await deriveSecrets(env);
        if (!safeEqual(admin[1], secrets.adminToken)) return notFound();
        if (admin[2] === '/issue' && request.method === 'POST') return await issueSub(request, env, secrets);
        if (request.method === 'GET' && admin[2] !== '/issue') return admin[2] ? await adminApi(env, secrets) : adminPage();
        return notFound();
      }
      return notFound();
    } catch (e) {
      return json({ ok: false, message: 'Ошибка сервера, попробуйте позже' }, 500);
    }
  }
};

// ---------- Веб-версия для iPhone: только по ключу ----------
//
// Файлы сборки tools/build-web.mjs (dist/web) подключены как ASSETS и отдаются по /app/.
// Открыто только то, что нужно для входа: экран активации, веб-мост, иконки, манифест.
// Само приложение (index.html, сканер) — только с cookie сессии, которую выдаёт POST /app/session
// после проверки ключа SW-… (той же подписью, что в APK), выданной подписки или пробного периода.

const APP_PUBLIC = new Set(['activation.html', 'web-bridge.js', 'sw.js', 'manifest.webmanifest', 'icon.svg',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png', 'version.txt']);
const APP_COOKIE = 'sw_app';
const SESSION_MAX_DAYS = 30;        // дольше не выдаём: продление — при каждом запуске приложения
const TRIAL_DAYS = 7;
const TRIALS_PER_IP = 3;            // новых пробных периодов с одного адреса за 30 дней
const PUBLIC_KEY_BASE64 = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEpOI5SupTzBC9lRoucOwYF5yzPqzHqUlLG88CvtL/4gqlweFmGe3bF1AJoPXqN1OU4hR18AxplDeGIrVdgxjTTg==';

async function serveApp(request, env, url) {
  const path = url.pathname.slice('/app/'.length);
  if (path === 'session' && request.method === 'POST') return await appSession(request, env);
  if (request.method !== 'GET' && request.method !== 'HEAD') return notFound();
  if (!env.ASSETS) return notFound();

  const file = path === '' ? 'index.html' : path;
  if (APP_PUBLIC.has(file)) return assetResponse(env, url, file, 'no-cache');

  const session = await readSession(request, env);
  if (!session) {
    const wantsPage = (request.headers.get('accept') || '').includes('text/html');
    return wantsPage
      ? new Response(null, { status: 302, headers: { location: '/app/activation.html', 'cache-control': 'no-store' } })
      : new Response('Нужна активация', { status: 401, headers: { 'cache-control': 'no-store' } });
  }
  return assetResponse(env, url, file, 'private, no-cache');
}

async function assetResponse(env, url, file, cacheControl) {
  const res = await env.ASSETS.fetch(new Request(url.origin + '/' + file));
  if (!res.ok) return notFound();
  const headers = new Headers(res.headers);
  headers.set('cache-control', cacheControl);
  headers.set('x-robots-tag', 'noindex, nofollow');
  headers.set('referrer-policy', 'no-referrer');
  return new Response(res.body, { status: 200, headers });
}

/**
 * Выдать или продлить сессию веб-версии. Тело: {device, key?}.
 * Пускаем, если: действующий ключ SW-… для этого кода, или подписка в KV, или пробный период (считает сервер).
 */
async function appSession(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, message: 'Неверный запрос' }, 400); }
  const device = String(body.device || '').toUpperCase();
  if (!DEVICE_CODE.test(device)) return json({ ok: false, message: 'Неверный код устройства' }, 400);
  const now = Date.now();
  const cap = now + SESSION_MAX_DAYS * 86400000;
  let until = 0, mode = '';

  const fromKey = async key => {
    const lic = key && await verifyLicenseKey(String(key), device);
    if (!lic) return 0;
    const end = lic.expiry === LIFETIME_EXPIRY ? cap : (lic.expiry + 1) * 86400000;
    return end > now ? Math.min(end, cap) : 0;
  };
  until = await fromKey(body.key);
  if (until) mode = 'key';
  if (!until) {
    const sub = await env.CODES_KV.get('s:' + device, 'json');
    until = sub ? await fromKey(sub.key) : 0;
    if (until) mode = 'subscription';
  }
  if (!until) {
    const tKey = 't:' + device;
    let first = Number(await env.CODES_KV.get(tKey)) || 0;
    if (!first) {
      // Новый пробный период: ограничиваем частые «переустановки» с одного адреса
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      const ipKey = 'ti:' + ip;
      const started = Number(await env.CODES_KV.get(ipKey)) || 0;
      if (started >= TRIALS_PER_IP) return json({ ok: false, reason: 'trial_limit', message: 'Пробный период на этом подключении уже использован. Оформите подписку' }, 403);
      first = now;
      await env.CODES_KV.put(tKey, String(first));
      await env.CODES_KV.put(ipKey, String(started + 1), { expirationTtl: 30 * 86400 });
    }
    const end = first + TRIAL_DAYS * 86400000;
    if (end <= now) return json({ ok: false, reason: 'trial_expired', message: 'Пробный период закончился. Оформите подписку, чтобы продолжить' }, 403);
    until = Math.min(end, cap);
    mode = 'trial';
  }

  const secrets = await deriveSecrets(env);
  const payload = b64url(enc.encode(JSON.stringify({ d: device, e: until })));
  const sig = b64url(await hmac(secrets.codeKey, 'app|' + payload));
  const maxAge = Math.max(60, Math.floor((until - now) / 1000));
  return new Response(JSON.stringify({ ok: true, mode, until }), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'set-cookie': `${APP_COOKIE}=${payload}.${sig}; Path=/app/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`
    }
  });
}

async function readSession(request, env) {
  const cookie = request.headers.get('cookie') || '';
  const m = cookie.match(new RegExp('(?:^|;\\s*)' + APP_COOKIE + '=([A-Za-z0-9_-]+)\\.([A-Za-z0-9_-]+)'));
  if (!m) return null;
  const secrets = await deriveSecrets(env);
  const expected = b64url(await hmac(secrets.codeKey, 'app|' + m[1]));
  if (!safeEqual(m[2], expected)) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(b64urlDecode(m[1])));
    return data && data.e > Date.now() ? data : null;
  } catch { return null; }
}

let publicKeyCache = null;
/** Проверка ключа SW-… открытым ключом — как LicenseVerifier.parse в приложении. */
async function verifyLicenseKey(key, device) {
  const cleaned = key.replace(/\s+/g, '');
  if (!/^SW-/i.test(cleaned)) return null;
  let bytes;
  try { bytes = b64urlDecode(cleaned.slice(3)); } catch { return null; }
  if (bytes.length < 12 || bytes[0] !== 1) return null;
  const plan = String.fromCharCode(bytes[1]);
  if (plan !== 'L' && plan !== 'T') return null;
  const expiry = (bytes[2] << 8) | bytes[3];
  const raw = derToRawSig(bytes.slice(4));
  if (!raw) return null;
  publicKeyCache = publicKeyCache || await crypto.subtle.importKey('spki', b64urlDecode(PUBLIC_KEY_BASE64), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKeyCache, raw, enc.encode(`SW1|${device}|${plan}|${expiry}`));
  return ok ? { plan, expiry } : null;
}

function derToRawSig(der) {
  if (der[0] !== 0x30) return null;
  let i = (der[1] & 0x80) ? 2 + (der[1] & 0x7f) : 2;
  const read = () => { if (der[i] !== 0x02) return null; const len = der[i + 1]; const v = der.slice(i + 2, i + 2 + len); i += 2 + len; return v; };
  const r = read(), s = read();
  if (!r || !s) return null;
  const fit = v => { while (v.length > 32 && v[0] === 0) v = v.slice(1); const o = new Uint8Array(32); o.set(v, 32 - v.length); return o; };
  const raw = new Uint8Array(64); raw.set(fit(r), 0); raw.set(fit(s), 32);
  return raw;
}

function b64url(bytes) {
  let bin = '';
  bytes.forEach(b => { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(s) {
  const t = s.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(t + '==='.slice((t.length + 3) % 4)), c => c.charCodeAt(0));
}

// ---------- Активация ----------

async function redeem(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, message: 'Неверный запрос' }, 400); }
  const code = normalizeCode(String(body.code || ''));
  const device = String(body.device || '').toUpperCase();
  if (!DEVICE_CODE.test(device)) return json({ ok: false, message: 'Неверный код устройства' }, 400);

  const secrets = await deriveSecrets(env);
  const info = code && await checkCode(code, secrets, batches(env));
  if (!info) return json({ ok: false, message: 'Такого кода нет. Проверьте, что он введён без ошибок' }, 404);

  const kvKey = 'r:' + info.code;
  const existing = await env.CODES_KV.get(kvKey, 'json');
  if (existing) {
    if (existing.device !== device) {
      return json({ ok: false, message: 'Этот код уже активирован на другом телефоне' }, 409);
    }
    return json({ ok: true, key: existing.key, expiry: existing.expiry });
  }

  const expiry = todayEpochDay() + info.days;
  const key = await signLicense(secrets.privateKey, device, 'T', expiry);
  const record = { device, key, expiry, at: new Date().toISOString(), batch: info.batch };
  await env.CODES_KV.put(kvKey, JSON.stringify(record));
  return json({ ok: true, key, expiry });
}

// ---------- Подписка ----------

const LIFETIME_EXPIRY = 0xFFFF;

/** Телефон спрашивает, выдана ли ему подписка. Ключ привязан к коду устройства, на другом телефоне он бесполезен. */
async function fetchLicense(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, message: 'Неверный запрос' }, 400); }
  const device = String(body.device || '').toUpperCase();
  if (!DEVICE_CODE.test(device)) return json({ ok: false, message: 'Неверный код устройства' }, 400);
  const sub = await env.CODES_KV.get('s:' + device, 'json');
  if (!sub) return json({ ok: false, message: 'Подписка пока не выдана. Если вы уже оплатили — подождите, админ скоро её включит' }, 404);
  return json({ ok: true, key: sub.key, expiry: sub.expiry, plan: sub.plan });
}

/** Админ выдаёт или продлевает подписку. Продление считается от конца текущей, если она ещё действует. */
async function issueSub(request, env, secrets) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, message: 'Неверный запрос' }, 400); }
  const device = normalizeDevice(String(body.device || ''));
  if (!device) return json({ ok: false, message: 'Код устройства — 12 символов, например ABCD-EFGH-JKLM' }, 400);
  const lifetime = body.lifetime === true;
  const months = Math.round(Number(body.months));
  if (!lifetime && !(months >= 1 && months <= 36)) return json({ ok: false, message: 'Срок — от 1 до 36 месяцев' }, 400);

  const kvKey = 's:' + device;
  const prev = await env.CODES_KV.get(kvKey, 'json');
  const today = todayEpochDay();
  let plan = 'L', expiry = LIFETIME_EXPIRY;
  if (!lifetime) {
    plan = 'T';
    const from = prev && prev.plan === 'T' && prev.expiry > today ? prev.expiry : today;
    const d = new Date(from * 86400000);
    const day = d.getUTCDate();
    d.setUTCMonth(d.getUTCMonth() + months);
    // 31 января + 1 месяц — это 28 февраля, а не 3 марта
    if (d.getUTCDate() !== day) d.setUTCDate(0);
    expiry = Math.floor(d.getTime() / 86400000);
  }
  const key = await signLicense(secrets.privateKey, device, plan, expiry);
  const price = Number(env.SUB_PRICE || 200);
  const entry = { at: new Date().toISOString(), months: lifetime ? 0 : months, lifetime, sum: lifetime ? null : months * price };
  const note = String(body.note || prev?.note || '').slice(0, 60);
  const record = { device, key, plan, expiry, note, at: entry.at, first: prev?.first || entry.at, history: [...(prev?.history || []), entry].slice(-20) };
  await env.CODES_KV.put(kvKey, JSON.stringify(record));
  return json({ ok: true, sub: record });
}

function normalizeDevice(raw) {
  const s = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.length !== 12) return null;
  const code = s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8);
  return DEVICE_CODE.test(code) ? code : null;
}

async function listByPrefix(env, prefix) {
  const out = [];
  let cursor;
  do {
    const page = await env.CODES_KV.list({ prefix, cursor });
    const values = await Promise.all(page.keys.map(k => env.CODES_KV.get(k.name, 'json')));
    page.keys.forEach((k, i) => { if (values[i]) out.push([k.name.slice(prefix.length), values[i]]); });
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return out;
}

// ---------- ИИ-анализ ----------
// Ключ ИИ хранится только здесь. Телефон присылает свой код устройства и текст запроса;
// сервер считает лимиты (на телефон и общий на сутки) и спрашивает модель.

const AI_SYSTEM = 'Ты — финансовый помощник в приложении SmartWallet. Пользователь присылает сводку своего бюджета и вопрос. ' +
  'Отвечай полными предложениями на русском языке, опираясь на присланные цифры. ' +
  'Если вопрос прямой (например, «хватит ли денег»), сначала ответь на него одной фразой. ' +
  'Советы давай списком из 3–5 пунктов, каждый начинается с «- »: конкретное действие и сумма в рублях. ' +
  'В конце — одна строка с итогом. Без таблиц и заголовков. Не советуй покупку ценных бумаг и криптовалюты.';

async function askAi(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, message: 'Неверный запрос' }, 400); }
  const device = String(body.device || '').toUpperCase();
  const prompt = String(body.prompt || '').trim();
  if (!DEVICE_CODE.test(device)) return json({ ok: false, message: 'Неверный код устройства' }, 400);
  if (!prompt) return json({ ok: false, message: 'Пустой запрос' }, 400);
  if (prompt.length > 6000) return json({ ok: false, message: 'Слишком длинный запрос' }, 400);
  if (!env.FREEPAY_API_KEY) return json({ ok: false, message: 'ИИ ещё не подключён на сервере' }, 503);

  const day = new Date().toISOString().slice(0, 10);
  const deviceKey = `ai:${day}:${device}`;
  const totalKey = `ai:${day}:total`;
  const [deviceUsed, totalUsed] = await Promise.all([
    env.CODES_KV.get(deviceKey).then(Number).catch(() => 0),
    env.CODES_KV.get(totalKey).then(Number).catch(() => 0)
  ]);
  if ((deviceUsed || 0) >= Number(env.AI_DEVICE_LIMIT || 30)) {
    return json({ ok: false, message: 'На сегодня лимит запросов к ИИ исчерпан. Завтра он обновится' }, 429);
  }
  if ((totalUsed || 0) >= Number(env.AI_DAILY_LIMIT || 1500)) {
    return json({ ok: false, message: 'ИИ сейчас перегружен, попробуйте завтра' }, 429);
  }

  // Провайдер иногда «зависает» на минуту. Первая попытка ограничена по времени,
  // вторая — с короткими размышлениями: она отвечает быстрее, хоть и проще
  const attempts = [
    { effort: 'medium', ms: 40000 },
    { effort: 'low', ms: 25000 }
  ];
  let answer = '';
  let lastStatus = 0;
  for (const a of attempts) {
    const r = await callModel(env, prompt, a.effort, a.ms);
    lastStatus = r.status;
    if (r.answer) { answer = r.answer; break; }
    if (r.status === 402 || r.status === 401) break;
  }
  if (!answer) {
    return json({ ok: false, message: lastStatus === 402 ? 'Закончился баланс ИИ' : 'ИИ сейчас не ответил. Попробуйте ещё раз — запрос не засчитан' }, 502);
  }

  // Считаем только удачные ответы. Ошибка записи счётчика не должна ломать ответ
  const ttl = { expirationTtl: 3 * 86400 };
  await Promise.all([
    env.CODES_KV.put(deviceKey, String((deviceUsed || 0) + 1), ttl),
    env.CODES_KV.put(totalKey, String((totalUsed || 0) + 1), ttl)
  ]).catch(() => {});
  const left = Math.max(0, Number(env.AI_DEVICE_LIMIT || 30) - (deviceUsed || 0) - 1);
  return json({ ok: true, answer, left });
}

/** Один запрос к модели. Возвращает { answer, status } или { status } без исключений. */
async function callModel(env, prompt, effort, ms, system = AI_SYSTEM, maxTokens = 2500) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch('https://api.freepay.space/v1/chat/completions', {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.FREEPAY_API_KEY },
      body: JSON.stringify({
        model: env.AI_MODEL || 'claude-haiku-5-5',
        // Размышления тоже расходуют лимит токенов, поэтому запас большой.
        // На low ответы Haiku беднее, поэтому low — только запасной вариант
        reasoning_effort: effort,
        max_tokens: maxTokens,
        temperature: 0.4,
        messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }]
      })
    });
    const data = await res.json().catch(() => ({}));
    const answer = String(data?.choices?.[0]?.message?.content || '').trim();
    return res.ok && answer ? { answer, status: res.status } : { status: res.status };
  } catch {
    return { status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Короткие задачи ИИ: разложить чек по категориям, подобрать смайл ----------
// Отдельный счётчик: это служебные запросы, они не должны съедать лимит советов

async function aiTask(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, message: 'Неверный запрос' }, 400); }
  const device = String(body.device || '').toUpperCase();
  if (!DEVICE_CODE.test(device)) return json({ ok: false, message: 'Неверный код устройства' }, 400);
  if (!env.FREEPAY_API_KEY) return json({ ok: false, message: 'ИИ ещё не подключён на сервере' }, 503);

  let system, prompt, parse;
  if (body.task === 'classify') {
    const items = (Array.isArray(body.items) ? body.items : []).slice(0, 80).map(x => String(x).slice(0, 120));
    const cats = (Array.isArray(body.categories) ? body.categories : []).slice(0, 40)
      .map(c => ({ id: String(c.id || '').slice(0, 40), name: String(c.name || '').slice(0, 40) }))
      .filter(c => c.id && c.name);
    if (!items.length || !cats.length) return json({ ok: false, message: 'Пустой чек' }, 400);
    system = 'Ты раскладываешь позиции кассового чека по категориям расходов. Отвечай только JSON без пояснений.';
    prompt = 'Категории (id: название):\n' + cats.map(c => `${c.id}: ${c.name}`).join('\n') +
      '\n\nПозиции чека (номер: название):\n' + items.map((n, i) => `${i}: ${n}`).join('\n') +
      '\n\nДля каждой позиции выбери самый подходящий id категории. Примеры: куриная грудка, молоко, хлеб — продукты; ' +
      'шоколадка, конфеты, чипсы, газировка — сладкое и вкусняшки; таблетки — здоровье; пакет — продукты. ' +
      'Если не подходит ничего — id категории «Разное». Ответ строго в виде JSON-объекта {"0":"id","1":"id",...}.';
    const ids = new Set(cats.map(c => c.id));
    parse = text => {
      const m = text.match(/\{[\s\S]*\}/);
      if (!m) return null;
      const obj = JSON.parse(m[0]);
      const out = {};
      items.forEach((_, i) => { const v = String(obj[i] ?? obj[String(i)] ?? ''); if (ids.has(v)) out[i] = v; });
      return Object.keys(out).length ? out : null;
    };
  } else if (body.task === 'emoji') {
    const name = String(body.name || '').trim().slice(0, 40);
    if (!name) return json({ ok: false, message: 'Пустое название' }, 400);
    system = 'Ты подбираешь иконку-эмодзи для категории расходов. Отвечай только эмодзи, без текста.';
    prompt = `Категория расходов: «${name}». Дай 4 разных подходящих эмодзи через пробел, самый подходящий первым.`;
    parse = text => {
      const list = (text.match(/\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|\p{Emoji_Modifier})*/gu) || []).slice(0, 4);
      return list.length ? list : null;
    };
  } else {
    return json({ ok: false, message: 'Неизвестная задача' }, 400);
  }

  const day = new Date().toISOString().slice(0, 10);
  const key = `ait:${day}:${device}`;
  const used = Number(await env.CODES_KV.get(key).catch(() => 0)) || 0;
  if (used >= Number(env.AI_TASK_LIMIT || 60)) return json({ ok: false, message: 'На сегодня лимит ИИ исчерпан' }, 429);

  const r = await callModel(env, prompt, 'low', 30000, system, 1500);
  let result = null;
  try { result = r.answer ? parse(r.answer) : null; } catch { result = null; }
  if (!result) return json({ ok: false, message: 'ИИ не ответил' }, 502);
  await env.CODES_KV.put(key, String(used + 1), { expirationTtl: 3 * 86400 }).catch(() => {});
  return json({ ok: true, result });
}

// ---------- Админ-панель ----------

async function adminApi(env, secrets) {
  const used = new Map(await listByPrefix(env, 'r:'));
  const subs = (await listByPrefix(env, 's:')).map(([, v]) => v).sort((a, b) => String(b.at).localeCompare(String(a.at)));

  const codes = [];
  for (const b of batches(env)) {
    for (let n = 0; n < b.count; n++) {
      const code = await makeCode(secrets.codeKey, b.letter, n);
      const r = used.get(code);
      codes.push({
        code, batch: b.letter, days: b.days, n: n + 1,
        device: r ? r.device : null, at: r ? r.at : null, expiry: r ? r.expiry : null
      });
    }
  }
  // CORS нужен скрытой админке в приложении; без токена этот адрес отвечает 404
  const aiToday = Number(await env.CODES_KV.get(`ai:${new Date().toISOString().slice(0, 10)}:total`)) || 0;
  return new Response(JSON.stringify({ today: todayEpochDay(), codes, subs, price: Number(env.SUB_PRICE || 200), ai: { today: aiToday, limit: Number(env.AI_DAILY_LIMIT || 1500) } }), {
    headers: { 'content-type': 'application/json; charset=utf-8', ...privateHeaders(), 'Access-Control-Allow-Origin': '*' }
  });
}

function adminPage() {
  return new Response(ADMIN_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', ...privateHeaders() } });
}

// ---------- Коды ----------

function batches(env) {
  return String(env.BATCHES || 'A:100:30').split(',').map(s => s.trim()).filter(Boolean).map(s => {
    const [letter, count, days] = s.split(':');
    return { letter: letter.toUpperCase(), count: Math.min(Number(count) || 0, 1024), days: Number(days) || 30 };
  }).filter(b => b.letter.length === 1 && ALPHABET.includes(b.letter) && b.count > 0);
}

function normalizeCode(raw) {
  let s = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.startsWith('SWT')) s = s.slice(3);
  if (s.length !== 12 || [...s].some(c => !ALPHABET.includes(c))) return null;
  return 'SWT-' + s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8);
}

/** Код = буква партии + номер (2 символа) + 9 символов HMAC. */
async function makeCode(codeKey, letter, n) {
  const body = letter + ALPHABET[n >> 5] + ALPHABET[n & 31];
  const mac = await hmac(codeKey, 'code|' + body);
  const s = body + toBase32(mac, 9);
  return 'SWT-' + s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8);
}

async function checkCode(code, secrets, list) {
  const s = code.slice(4).replace(/-/g, '');
  const batch = list.find(b => b.letter === s[0]);
  if (!batch) return null;
  const n = ALPHABET.indexOf(s[1]) * 32 + ALPHABET.indexOf(s[2]);
  if (n >= batch.count) return null;
  const expected = await makeCode(secrets.codeKey, batch.letter, n);
  if (!safeEqual(expected, code)) return null;
  return { code, batch: batch.letter, days: batch.days };
}

// ---------- Криптография ----------

let cachedSecrets = null;

async function deriveSecrets(env) {
  const pem = String(env.LICENSE_PRIVATE_KEY || '').replace(/\s+/g, '');
  if (!pem) throw new Error('LICENSE_PRIVATE_KEY не задан');
  if (cachedSecrets && cachedSecrets.pem === pem) return cachedSecrets;

  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const privateKey = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const seed = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('SWT1|' + pem)));
  const codeKey = await crypto.subtle.importKey('raw', seed, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const adminToken = toBase32(await hmac(codeKey, 'admin'), 26);
  cachedSecrets = { pem, privateKey, codeKey, adminToken };
  return cachedSecrets;
}

async function hmac(key, text) {
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}

/** Тот же формат, что у tools/KeyGen.java issue: "SW-" + base64url(1, план, срок(2 байта), подпись DER). */
async function signLicense(privateKey, device, plan, expiry) {
  const message = enc.encode(`SW1|${device}|${plan}|${expiry}`);
  const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, message));
  const der = rawToDer(raw);
  const payload = new Uint8Array(4 + der.length);
  payload.set([1, plan.charCodeAt(0), (expiry >> 8) & 255, expiry & 255]);
  payload.set(der, 4);
  let bin = '';
  payload.forEach(b => { bin += String.fromCharCode(b); });
  return 'SW-' + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function rawToDer(raw) {
  const part = bytes => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let v = bytes.slice(i);
    if (v[0] & 0x80) v = Uint8Array.from([0, ...v]);
    return [0x02, v.length, ...v];
  };
  const r = part(raw.slice(0, 32));
  const s = part(raw.slice(32));
  return Uint8Array.from([0x30, r.length + s.length, ...r, ...s]);
}

function toBase32(bytes, chars) {
  let out = '', buffer = 0, bits = 0, i = 0;
  while (out.length < chars) {
    if (bits < 5) { buffer = (buffer << 8) | bytes[i++]; bits += 8; }
    bits -= 5;
    out += ALPHABET[(buffer >> bits) & 31];
  }
  return out;
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function todayEpochDay() {
  return Math.floor(Date.now() / 86400000);
}

// ---------- HTTP ----------

function cors() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type'
  };
}

function privateHeaders() {
  return {
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex, nofollow',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY'
  };
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors() }
  });
}

function notFound() {
  return new Response('Not found', { status: 404 });
}

const ADMIN_HTML = `<!doctype html>
<html lang="ru"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#0A1124">
<title>SW · Админка</title>
<style>
:root{--bg:#0A1124;--card:#111C38;--line:#1E2C52;--text:#EAF0FF;--muted:#8A9AC4;--blue:#2F7BFF;--orange:#FF8A2B;--green:#2BD49A;--red:#FF5C6C;--ease:cubic-bezier(0.23,1,0.32,1)}
*{box-sizing:border-box}
html{-webkit-tap-highlight-color:transparent;-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:calc(16px + env(safe-area-inset-top)) 16px calc(24px + env(safe-area-inset-bottom))}
h1{font-size:20px;margin:0 0 14px;display:flex;align-items:center;gap:10px}
h1 b{background:linear-gradient(135deg,var(--blue),#5AA0FF);border-radius:10px;padding:4px 8px;font-size:13px;letter-spacing:.5px}
.stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-bottom:12px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:10px 12px}
.stat div{font-size:22px;font-weight:700;font-variant-numeric:tabular-nums}
.stat span{font-size:12px;color:var(--muted)}
.tabs{display:flex;gap:6px;margin-bottom:10px;overflow-x:auto}
.tab{flex:0 0 auto;border:1px solid var(--line);background:transparent;color:var(--muted);border-radius:999px;padding:7px 14px;font:inherit;font-size:13px;touch-action:manipulation;user-select:none;-webkit-user-select:none;transition:transform 120ms var(--ease),background-color 160ms ease,color 160ms ease}
.tab:active{transform:scale(.97)}
.tab.on{background:var(--blue);border-color:var(--blue);color:#fff}
input{width:100%;font:inherit;font-size:16px;background:var(--card);color:var(--text);border:1px solid var(--line);border-radius:12px;padding:10px 12px;margin-bottom:10px;outline:none}
input:focus{border-color:var(--blue)}
.list{display:flex;flex-direction:column;gap:6px}
.row{display:flex;align-items:center;gap:10px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:10px 12px}
.n{flex-shrink:0;width:30px;color:var(--muted);font-size:12px;font-variant-numeric:tabular-nums}
.main{flex:1;min-width:0}
.code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:14px;letter-spacing:.3px;overflow-wrap:anywhere}
.meta{font-size:12px;color:var(--muted);margin-top:2px}
.badge{flex-shrink:0;white-space:nowrap;font-size:11px;font-weight:600;border-radius:999px;padding:3px 8px}
.free{background:rgba(47,123,255,.15);color:#7FB0FF}
.used{background:rgba(43,212,154,.14);color:var(--green)}
.exp{background:rgba(255,92,108,.14);color:var(--red)}
.copy{flex-shrink:0;border:0;background:rgba(255,138,43,.14);color:var(--orange);border-radius:10px;padding:8px 10px;font:inherit;font-size:13px;touch-action:manipulation;user-select:none;-webkit-user-select:none;transition:transform 120ms var(--ease)}
.copy:active{transform:scale(.95)}
.empty,.err{color:var(--muted);text-align:center;padding:30px 0}
.issue{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px;margin-bottom:14px}
.issue h2{font-size:16px;margin:0 0 4px}
.issue p{margin:0 0 10px;font-size:13px;color:var(--muted)}
.terms{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:6px;margin-bottom:10px}
.term{border:1px solid var(--line);background:transparent;color:var(--text);border-radius:12px;padding:8px 2px;font:inherit;font-size:12px;line-height:1.2;touch-action:manipulation;user-select:none;-webkit-user-select:none;transition:transform 120ms var(--ease),background-color 160ms ease}
.term small{display:block;font-size:11px;color:var(--muted)}
.term:active{transform:scale(.97)}
.term.on{background:rgba(47,123,255,.18);border-color:var(--blue)}
.go{width:100%;border:0;background:var(--blue);color:#fff;border-radius:12px;padding:12px;font:inherit;font-weight:600;touch-action:manipulation;transition:transform 120ms var(--ease)}
.go:active{transform:scale(.97)}
.go:disabled{opacity:.6}
.res{margin-top:10px;font-size:13px;color:var(--green);display:none}
.res.bad{color:var(--red)}
.toast{position:fixed;left:50%;bottom:calc(20px + env(safe-area-inset-bottom));transform:translate(-50%,16px);opacity:0;background:#1B2A55;border:1px solid var(--line);padding:10px 16px;border-radius:12px;font-size:14px;pointer-events:none;transition:transform 220ms var(--ease),opacity 220ms var(--ease)}
.toast.show{transform:translate(-50%,0);opacity:1}
@media (prefers-reduced-motion:reduce){.toast{transition:opacity 150ms ease;transform:translate(-50%,0)}}
</style></head>
<body>
<h1><b>SW</b> Админка</h1>
<div class="issue">
  <h2>Выдать подписку</h2>
  <p id="price-note">Человек присылает код устройства из приложения. Телефон сам подхватит подписку — ключ пересылать не нужно.</p>
  <input id="dev" placeholder="Код устройства: ABCD-EFGH-JKLM" autocomplete="off" autocapitalize="characters" spellcheck="false">
  <input id="note" placeholder="Кто это (необязательно): Иван, Telegram @ivan" autocomplete="off" maxlength="60">
  <div class="terms" id="terms">
    <button class="term on" data-m="1">1 мес<small></small></button>
    <button class="term" data-m="3">3 мес<small></small></button>
    <button class="term" data-m="6">6 мес<small></small></button>
    <button class="term" data-m="12">12 мес<small></small></button>
    <button class="term" data-m="0">Навсегда<small>&nbsp;</small></button>
  </div>
  <button class="go" id="go">Выдать подписку</button>
  <div class="res" id="res"></div>
</div>
<div class="stats">
  <div class="stat"><div id="s-all">—</div><span>всего</span></div>
  <div class="stat"><div id="s-used">—</div><span>активировано</span></div>
  <div class="stat"><div id="s-free">—</div><span>свободно</span></div>
</div>
<div class="tabs">
  <button class="tab" data-f="subs">Подписки</button>
  <button class="tab on" data-f="all">Все коды</button>
  <button class="tab" data-f="free">Свободные</button>
  <button class="tab" data-f="used">Активированные</button>
  <button class="tab" data-f="exp">Истёкшие</button>
</div>
<input id="q" placeholder="Поиск по коду или коду устройства" autocomplete="off" autocapitalize="characters" spellcheck="false">
<div class="list" id="list"><div class="empty">Загрузка…</div></div>
<div class="toast" id="toast"></div>
<script>
let data = null, filter = 'all';
const $ = id => document.getElementById(id);
const fmt = d => { const t = new Date(d * 86400000); return t.toLocaleDateString('ru-RU', { timeZone: 'UTC' }); };
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
function state(c) { return !c.device ? 'free' : (c.expiry < data.today ? 'exp' : 'used'); }
function renderSubs(q) {
  const rows = (data.subs || []).filter(s => !q || s.device.includes(q) || String(s.note || '').toUpperCase().includes(q));
  $('list').innerHTML = rows.length ? rows.map(s => {
    const life = s.plan === 'L';
    const active = life || s.expiry >= data.today;
    const badge = life ? '<span class="badge used">навсегда</span>' : active ? '<span class="badge used">до ' + fmt(s.expiry) + '</span>' : '<span class="badge exp">истекла</span>';
    const paid = (s.history || []).reduce((a, h) => a + (h.sum || 0), 0);
    return '<div class="row"><div class="main"><div class="code">' + esc(s.device) + '</div><div class="meta">' + (s.note ? esc(s.note) + ' · ' : '') +
      'выдано ' + (s.history || []).length + ' раз' + (paid ? ' · ' + paid + ' ₽' : '') + '</div></div>' + badge +
      '<button class="copy" data-dev="' + esc(s.device) + '" data-note="' + esc(s.note || '') + '">Продлить</button></div>';
  }).join('') : '<div class="empty">Подписок пока нет</div>';
}
function render() {
  if (!data) return;
  const q = $('q').value.trim().toUpperCase();
  if (filter === 'subs') { renderSubs(q); return; }
  const used = data.codes.filter(c => c.device).length;
  $('s-all').textContent = data.codes.length;
  $('s-used').textContent = used;
  $('s-free').textContent = data.codes.length - used;
  const rows = data.codes.filter(c => {
    const st = state(c);
    if (filter === 'used' && st === 'free') return false;
    if (filter !== 'all' && filter !== 'used' && st !== filter) return false;
    return !q || c.code.includes(q) || (c.device || '').includes(q);
  });
  $('list').innerHTML = rows.length ? rows.map(c => {
    const st = state(c);
    const badge = st === 'free' ? '<span class="badge free">свободен</span>'
      : st === 'exp' ? '<span class="badge exp">истёк</span>' : '<span class="badge used">активирован</span>';
    const meta = c.device
      ? 'Телефон ' + esc(c.device) + ' · с ' + new Date(c.at).toLocaleDateString('ru-RU') + ' до ' + fmt(c.expiry)
      : c.days + ' дней с момента активации';
    return '<div class="row"><div class="n">' + c.batch + c.n + '</div><div class="main"><div class="code">' + esc(c.code) +
      '</div><div class="meta">' + meta + '</div></div>' + badge +
      (c.device ? '' : '<button class="copy" data-code="' + esc(c.code) + '">Копировать</button>') + '</div>';
  }).join('') : '<div class="empty">Ничего не найдено</div>';
}
function toast(t) {
  const el = $('toast'); el.textContent = t; el.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('show'), 1600);
}
document.querySelector('.tabs').addEventListener('click', e => {
  const b = e.target.closest('.tab'); if (!b) return;
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('on', t === b));
  filter = b.dataset.f; render();
});
let months = 1;
function prices() {
  const p = data && data.price || 200;
  document.querySelectorAll('.term').forEach(t => { const m = +t.dataset.m; if (m) t.querySelector('small').textContent = (m * p) + ' ₽'; });
}
$('terms').addEventListener('click', e => {
  const b = e.target.closest('.term'); if (!b) return;
  document.querySelectorAll('.term').forEach(t => t.classList.toggle('on', t === b));
  months = +b.dataset.m;
});
$('go').addEventListener('click', async () => {
  const res = $('res'), go = $('go');
  const device = $('dev').value.trim();
  if (!device) { res.className = 'res bad'; res.style.display = 'block'; res.textContent = 'Вставьте код устройства'; return; }
  go.disabled = true;
  try {
    const r = await fetch(location.pathname + '/issue', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device, note: $('note').value.trim(), months: months || undefined, lifetime: months === 0 }) });
    const d = await r.json();
    res.style.display = 'block';
    if (!d.ok) { res.className = 'res bad'; res.textContent = d.message || 'Не получилось'; return; }
    res.className = 'res';
    res.textContent = 'Готово: ' + d.sub.device + (d.sub.plan === 'L' ? ' — навсегда' : ' — до ' + fmt(d.sub.expiry)) + '. Телефон подхватит подписку сам при следующем запуске.';
    $('dev').value = ''; $('note').value = '';
    filter = 'subs'; document.querySelectorAll('.tab').forEach(t => t.classList.toggle('on', t.dataset.f === 'subs'));
    load();
  } catch (e) { res.className = 'res bad'; res.style.display = 'block'; res.textContent = 'Нет связи с сервером'; }
  finally { go.disabled = false; }
});
$('list').addEventListener('click', async e => {
  const ext = e.target.closest('[data-dev]');
  if (ext) { $('dev').value = ext.dataset.dev; $('note').value = ext.dataset.note; window.scrollTo({ top: 0, behavior: 'smooth' }); $('dev').focus(); return; }
  const b = e.target.closest('.copy'); if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.code); toast('Код скопирован'); }
  catch { prompt('Скопируйте код', b.dataset.code); }
});
$('q').addEventListener('input', render);
async function load() {
  try {
    const r = await fetch(location.pathname + '/api', { cache: 'no-store' });
    if (!r.ok) throw new Error(r.status);
    data = await r.json(); prices(); render();
  } catch (e) { $('list').innerHTML = '<div class="err">Не удалось загрузить список</div>'; }
}
load();
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
</script>
</body></html>`;
