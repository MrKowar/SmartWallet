/*
 * SmartWallet в браузере (iPhone, «На экран Домой»).
 *
 * В Android страницы получают мосты License, AndroidLoans, AndroidBackup, AndroidUpdater из Kotlin.
 * Здесь те же объекты сделаны на JavaScript — только если их нет, поэтому в APK этот файл ничего не меняет.
 *  - AndroidLoans: копия LoanCalculator.kt на точной десятичной арифметике (BigInt), без потерь копеек;
 *  - License: код устройства, пробный период и проверка ключей SW-… тем же открытым ключом (ECDSA P-256);
 *  - AndroidBackup: копия через «Поделиться → Сохранить в Файлы», восстановление из файла;
 *  - AndroidUpdater: веб-версия обновляется сама — проверка просто обновляет service worker.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined') return;
  const IS_WEB = typeof window.AndroidLoans === 'undefined' && typeof window.License === 'undefined';
  if (!IS_WEB) return; // внутри приложения Android работают настоящие мосты
  window.SW_WEB = true;

  // ===================== Десятичные числа (как BigDecimal) =====================
  const DP = 40n;                       // знаков после запятой во внутренних расчётах
  const SCALE = 10n ** DP;
  const abs = x => (x < 0n ? -x : x);

  function dec(v) {
    const s = String(v).trim().replace(',', '.');
    if (!/^-?\d+(\.\d+)?$/.test(s)) throw new Error('Ошибка расчёта');
    const neg = s.startsWith('-');
    const [i, f = ''] = s.replace('-', '').split('.');
    const frac = (f + '0'.repeat(Number(DP))).slice(0, Number(DP));
    const n = BigInt(i) * SCALE + BigInt(frac || '0');
    return neg ? -n : n;
  }
  const D = n => BigInt(n) * SCALE;     // целое → десятичное
  const mul = (a, b) => (a * b) / SCALE;
  const div = (a, b) => { if (b === 0n) throw new Error('Ошибка расчёта'); return (a * SCALE) / b; };
  function pow(a, n) { let r = SCALE; for (let i = 0; i < n; i++) r = mul(r, a); return r; }
  // Округление до копеек HALF_UP, как money() в LoanCalculator.kt
  function money(v) {
    const q = 10n ** (DP - 2n);
    let r = v / q;
    const rem = abs(v % q);
    if (rem * 2n >= q) r += v < 0n ? -1n : 1n;
    return r * q;
  }
  function str(v) {                     // в строку с 2 знаками (после money)
    const cents = money(v) / 10n ** (DP - 2n);
    const neg = cents < 0n;
    const a = abs(cents).toString().padStart(3, '0');
    return (neg ? '-' : '') + a.slice(0, -2) + '.' + a.slice(-2);
  }

  // ===================== Кредитный калькулятор =====================
  const HUNDRED = D(100), TWELVE = D(12), DAYS_IN_YEAR = D(365);
  const monthlyRate = rate => div(div(rate, HUNDRED), TWELVE);

  function annuityPayment(principal, rate, months) {
    if (!(months > 0)) throw new Error('Срок должен быть больше нуля');
    const r = monthlyRate(rate);
    if (r === 0n) return money(div(principal, D(months)));
    const factor = pow(SCALE + r, months);
    return money(div(mul(mul(principal, r), factor), factor - SCALE));
  }

  function principalForPayment(payment, rate, months) {
    const r = monthlyRate(rate);
    if (r === 0n) return money(payment * BigInt(months));
    const factor = pow(SCALE + r, months);
    return money(div(mul(payment, factor - SCALE), mul(r, factor)));
  }

  function parseIso(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s));
    if (!m) throw new Error('Неверная дата');
    return { y: +m[1], m: +m[2], d: +m[3] };
  }
  const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m: 1..12
  const iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  function dueDate(issue, payDay, n) {
    const total = issue.y * 12 + (issue.m - 1) + n;
    const y = Math.floor(total / 12), m = total % 12 + 1;
    return iso(y, m, Math.min(payDay, daysIn(y, m)));
  }

  function schedule(principal, rate, months, issue, payDay, type) {
    if (principal <= 0n) throw new Error('Сумма должна быть больше нуля');
    if (rate < 0n) throw new Error('Ставка не может быть отрицательной');
    if (!(months > 0)) throw new Error('Срок должен быть больше нуля');
    const r = monthlyRate(rate);
    const annuity = type === 'diff' ? 0n : annuityPayment(principal, rate, months);
    const fixedPrincipal = type === 'diff' ? div(principal, D(months)) : 0n;
    const out = [];
    let balance = principal;
    for (let n = 1; n <= months; n++) {
      const interest = money(mul(balance, r));
      let part = type === 'diff' ? money(fixedPrincipal) : annuity - interest;
      if (n === months || part > balance) part = balance;   // последний платёж закрывает остаток
      const amount = part + interest;
      balance -= part;
      out.push({ n, due: dueDate(issue, payDay, n), amount, principal: part, interest, balance });
    }
    return out;
  }
  const totalInterest = plan => plan.reduce((s, p) => s + p.interest, 0n);

  function afterPrepayment(balance, rate, monthsLeft, extra) {
    const r = monthlyRate(rate);
    const current = annuityPayment(balance, rate, monthsLeft);
    const interestBefore = current * BigInt(monthsLeft) - balance;
    const rest = balance - extra;
    if (rest <= 0n) return { newPayment: 0n, newMonths: 0, savedReducePayment: money(interestBefore), savedReduceTerm: money(interestBefore) };
    const newPayment = annuityPayment(rest, rate, monthsLeft);
    const savedReducePayment = interestBefore - (newPayment * BigInt(monthsLeft) - rest);
    let left = rest, months = 0, paid = 0n;
    while (left > 0n && months < monthsLeft) {
      const interest = money(mul(left, r));
      paid += interest;
      left -= current - interest;
      months++;
    }
    return { newPayment, newMonths: months, savedReducePayment: money(savedReducePayment), savedReduceTerm: money(interestBefore - paid) };
  }

  function overdue(amountDue, principalPart, rate, penaltyRate, due, today) {
    const a = parseIso(due), b = parseIso(today);
    const days = Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86400000);
    if (days <= 0) return { days: 0, interest: 0n, penalty: 0n, total: money(amountDue) };
    const dc = D(days);
    const interest = money(mul(div(div(mul(principalPart, rate), HUNDRED), DAYS_IN_YEAR), dc));
    const penalty = money(mul(div(div(mul(amountDue, penaltyRate), HUNDRED), DAYS_IN_YEAR), dc));
    return { days, interest, penalty, total: money(amountDue + interest + penalty) };
  }

  // Те же методы и тот же JSON, что у LoansInterface.kt
  const safe = fn => { try { return JSON.stringify(fn()); } catch (e) { return JSON.stringify({ error: e.message || 'Ошибка расчёта' }); } };
  window.AndroidLoans = {
    schedule: (principal, rate, months, issueDate, payDay, type) => safe(() => {
      const plan = schedule(dec(principal), dec(rate), Number(months), parseIso(issueDate), Number(payDay), type);
      return {
        payment: str(plan[0].amount),
        overpayment: str(totalInterest(plan)),
        schedule: plan.map(p => ({ n: p.n, due: p.due, amount: str(p.amount), principal: str(p.principal), interest: str(p.interest), balance: str(p.balance) }))
      };
    }),
    scenarios: (principal, rate) => safe(() => [12, 24, 36].map(months => {
      const P = dec(principal);
      const plan = schedule(P, dec(rate), months, { y: 2000, m: 1, d: 1 }, 1, 'annuity');
      const interest = totalInterest(plan);
      return { months, payment: str(plan[0].amount), total: str(P + interest), overpayment: str(interest) };
    })),
    prepayForTarget: (balance, rate, monthsLeft, target) => safe(() => {
      const x = dec(balance) - principalForPayment(dec(target), dec(rate), Number(monthsLeft));
      return { amount: str(x > 0n ? x : 0n) };
    }),
    afterPrepay: (balance, rate, monthsLeft, extra) => safe(() => {
      const p = afterPrepayment(dec(balance), dec(rate), Number(monthsLeft), dec(extra));
      return { newPayment: str(p.newPayment), newMonths: p.newMonths, savedReducePayment: str(p.savedReducePayment), savedReduceTerm: str(p.savedReduceTerm) };
    }),
    overdue: (amountDue, principalPart, rate, penaltyRate, due, today) => safe(() => {
      const o = overdue(dec(amountDue), dec(principalPart), dec(rate), dec(penaltyRate), due, today);
      return { days: o.days, interest: str(o.interest), penalty: str(o.penalty), total: str(o.total) };
    })
  };
  // Для проверки в Node (tools/web-loans-test.mjs)
  window.__swLoanMath = { dec, str, annuityPayment, principalForPayment, schedule, totalInterest, afterPrepayment, overdue, dueDate, parseIso };

  // ===================== Лицензия =====================
  const PUBLIC_KEY_BASE64 = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEpOI5SupTzBC9lRoucOwYF5yzPqzHqUlLG88CvtL/4gqlweFmGe3bF1AJoPXqN1OU4hR18AxplDeGIrVdgxjTTg==';
  const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const TRIAL_DAYS = 7;
  const LIFETIME_EXPIRY = 0xFFFF;
  const BUY_URL = 'https://t.me/+vVnx3FwEgZM0MTYy';
  const K = {
    device: 'sw_web_device', firstRun: 'sw_web_first_run', lastSeen: 'sw_web_last_seen',
    key: 'sw_web_license_key', license: 'sw_web_license', promptDay: 'sw_web_trial_prompt_day'
  };
  const ls = {
    get: k => { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} },
    del: k => { try { localStorage.removeItem(k); } catch (e) {} }
  };

  // Случайный идентификатор этого телефона: живёт, пока не очищены данные сайта
  function deviceId() {
    let id = ls.get(K.device);
    if (!id) {
      const b = crypto.getRandomValues(new Uint8Array(16));
      id = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
      ls.set(K.device, id);
    }
    return id;
  }

  // Код XXXX-XXXX-XXXX — та же схема, что LicenseVerifier.deviceCodeFrom (SHA-256 → base32)
  let deviceCode = ls.get('sw_web_device_code') || '';
  async function computeDeviceCode() {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('SmartWallet:web:' + deviceId())));
    let out = '', buffer = 0, bits = 0, i = 0;
    while (out.length < 12) {
      buffer = ((buffer << 8) | hash[i++]) & 0xFFFF;
      bits += 8;
      while (bits >= 5 && out.length < 12) { bits -= 5; out += CODE_ALPHABET[(buffer >> bits) & 31]; }
    }
    return out.match(/.{4}/g).join('-');
  }

  function trustedNow() {                // время не уходит назад при переводе часов
    const now = Date.now();
    const last = Number(ls.get(K.lastSeen)) || 0;
    const t = Math.max(now, last);
    if (t !== last) ls.set(K.lastSeen, String(t));
    return t;
  }
  const trustedToday = () => Math.floor(trustedNow() / 86400000);

  function b64ToBytes(b64) { return Uint8Array.from(atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64.length + 3) % 4)), c => c.charCodeAt(0)); }
  // Подпись Java (DER) → «сырая» r||s, которую понимает WebCrypto
  function derToRaw(der) {
    if (der[0] !== 0x30) return null;
    let i = 2;
    if (der[1] & 0x80) i = 2 + (der[1] & 0x7f);
    const read = () => { if (der[i] !== 0x02) return null; const len = der[i + 1]; const v = der.slice(i + 2, i + 2 + len); i += 2 + len; return v; };
    const r = read(), s = read();
    if (!r || !s) return null;
    const fit = v => { v = v[0] === 0 ? v.slice(1) : v; const o = new Uint8Array(32); o.set(v.slice(-32), 32 - Math.min(32, v.length)); return o; };
    const raw = new Uint8Array(64); raw.set(fit(r), 0); raw.set(fit(s), 32);
    return raw;
  }
  let publicKey = null;
  async function verifyKey(key, code) {
    const cleaned = String(key).replace(/\s+/g, '');
    if (!/^SW-/i.test(cleaned)) return null;
    let bytes;
    try { bytes = b64ToBytes(cleaned.slice(3)); } catch (e) { return null; }
    if (bytes.length < 12 || bytes[0] !== 1) return null;
    const plan = String.fromCharCode(bytes[1]);
    if (plan !== 'L' && plan !== 'T') return null;
    const expiry = (bytes[2] << 8) | bytes[3];
    const raw = derToRaw(bytes.slice(4));
    if (!raw) return null;
    try {
      publicKey = publicKey || await crypto.subtle.importKey('spki', b64ToBytes(PUBLIC_KEY_BASE64), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, raw, new TextEncoder().encode(`SW1|${code}|${plan}|${expiry}`));
      return ok ? { plan, expiry } : null;
    } catch (e) { return null; }
  }

  function savedLicense() {
    try {
      const l = JSON.parse(ls.get(K.license) || 'null');
      return l && l.code === deviceCode ? l : null;
    } catch (e) { return null; }
  }

  function status() {
    const l = savedLicense();
    if (l) return (l.expiry === LIFETIME_EXPIRY || trustedToday() <= l.expiry) ? { status: 'licensed' } : { status: 'license_expired' };
    const now = trustedNow();
    let first = Number(ls.get(K.firstRun)) || 0;
    if (!first) { first = now; ls.set(K.firstRun, String(first)); }
    const daysLeft = TRIAL_DAYS - Math.floor((now - first) / 86400000);
    return daysLeft > 0 ? { status: 'trial', daysLeft } : { status: 'trial_expired' };
  }

  function shouldShowActivation() {
    const s = status().status;
    if (s === 'licensed') return false;
    if (s === 'trial') return ls.get(K.promptDay) !== String(trustedToday());
    return true;
  }

  const expiryText = l => l.expiry === LIFETIME_EXPIRY ? 'навсегда' : 'до ' + new Date(l.expiry * 86400000).toLocaleDateString('ru-RU');

  function go(page) { location.href = page; }

  /**
   * Сессия на сервере: без неё сервер не отдаёт само приложение (см. tools/license-server, /app/).
   * Ответ: {ok:true} — пустят; {ok:false, message} — нет (пробный период закончился и т.п.).
   * Если сервера-«привратника» нет (локальная проверка), считаем, что можно.
   */
  async function startSession(key) {
    try {
      const res = await fetch('session', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ device: deviceCode, key: key || ls.get(K.key) || '' })
      });
      if (res.status === 404 || res.status === 405 || res.status === 501) return { ok: true, offline: true };
      const data = await res.json().catch(() => ({}));
      return res.ok && data.ok ? { ok: true } : { ok: false, message: data.message || 'Доступ не подтверждён' };
    } catch (e) {
      return { ok: true, offline: true }; // нет сети: открываем сохранённую копию, проверим при следующем запуске
    }
  }

  window.License = {
    getState: () => JSON.stringify({ deviceCode, ...status() }),
    // В Android ответ синхронный; здесь проверка подписи асинхронная — страницы ждут его через await
    activate: async key => {
      const l = await verifyKey(key, deviceCode);
      if (!l || (l.expiry !== LIFETIME_EXPIRY && trustedToday() > l.expiry)) {
        return JSON.stringify({ ok: false, message: 'Ключ не подходит к этому устройству или срок его действия истёк' });
      }
      ls.set(K.key, String(key).replace(/\s+/g, ''));
      ls.set(K.license, JSON.stringify({ ...l, code: deviceCode }));
      await startSession(String(key).replace(/\s+/g, ''));
      if (/activation\.html/.test(location.pathname)) setTimeout(() => go('index.html'), 900);
      return JSON.stringify({ ok: true, message: `SmartWallet активирован ${expiryText(l)}. Открываю приложение…` });
    },
    continueTrial: async () => {
      if (status().status !== 'trial') return;
      // Пробный период считает и сервер: новый «телефон» каждые пять минут не получится
      const s = await startSession('');
      if (!s.ok) { toastLite(s.message); return; }
      ls.set(K.promptDay, String(trustedToday()));
      go('index.html');
    },
    copyDeviceCode: () => {
      const done = () => toastLite('Код скопирован');
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(deviceCode).then(done, () => prompt('Скопируйте код', deviceCode));
      else prompt('Скопируйте код', deviceCode);
    },
    readClipboard: async () => {
      try { return navigator.clipboard && navigator.clipboard.readText ? (await navigator.clipboard.readText()) || '' : ''; } catch (e) { return ''; }
    },
    openBuy: () => { window.open(BUY_URL, '_blank', 'noopener'); },
    savedKey: () => ls.get(K.key) || ''
  };

  // Маленькое сообщение для страниц без своего showToast (экран активации)
  function toastLite(text) {
    if (typeof window.showToast === 'function') { window.showToast(text); return; }
    const el = document.createElement('div');
    el.textContent = text;
    el.style.cssText = 'position:fixed;left:50%;top:calc(16px + env(safe-area-inset-top,0px));transform:translateX(-50%);z-index:999;padding:10px 16px;border-radius:12px;background:#1E3A8A;color:#fff;font:600 14px system-ui,sans-serif';
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2200);
  }

  // ===================== Резервная копия =====================
  window.AndroidBackup = {
    exportData: async (json, fileName) => {
      const file = new File([json], fileName, { type: 'application/json' });
      // iPhone: «Поделиться» → «Сохранить в Файлы» (или отправить себе в Telegram)
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: 'Копия SmartWallet' }); return; }
        catch (e) { if (e && e.name === 'AbortError') return; }
      }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file);
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    },
    importData: () => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'application/json,.json,text/plain';
      input.onchange = () => {
        const f = input.files && input.files[0];
        if (!f) return;
        f.text().then(t => window.onBackupImported && window.onBackupImported(t));
      };
      input.click();
    }
  };

  // ===================== Обновления =====================
  window.AndroidUpdater = {
    checkNow: async () => {
      try {
        const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
        if (reg) await reg.update();
      } catch (e) {}
      if (window.onAppUpToDate) window.onAppUpToDate();
    },
    downloadAndInstall: () => location.reload()
  };

  // ===================== Запуск =====================
  // Данные лежат в хранилище сайта — просим iOS не очищать его при нехватке места
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  // То, чего на iPhone нет: чтение уведомлений Mir Pay (iOS не даёт читать чужие уведомления)
  document.addEventListener('DOMContentLoaded', () => {
    const mir = document.getElementById('mirpay-switch');
    const row = mir && mir.closest('.set-row');
    if (row) row.style.display = 'none';
    const ver = document.getElementById('app-version');
    if (ver) ver.textContent = ver.textContent.replace(/интерфейс .*$/, 'веб-версия');
  });

  const onIndex = !/activation\.html/.test(location.pathname);
  window.__swReady = (async () => {
    if (!deviceCode) { deviceCode = await computeDeviceCode(); ls.set('sw_web_device_code', deviceCode); }
    // Сохранённый ключ перепроверяем подписью при каждом запуске
    const key = ls.get(K.key);
    if (key && !(await verifyKey(key, deviceCode))) { ls.del(K.key); ls.del(K.license); }
    if (onIndex && shouldShowActivation()) { location.replace('activation.html'); return; }
    // Продлеваем сессию при каждом запуске; если сервер больше не пускает — на экран активации
    if (onIndex) {
      const s = await startSession('');
      if (!s.ok) location.replace('activation.html');
    }
  })();
})();
