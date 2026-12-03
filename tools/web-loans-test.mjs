// Проверка кредитного калькулятора веб-версии (web/web-bridge.js) теми же примерами,
// что и LoanCalculatorTest.kt. Запуск: node tools/web-loans-test.mjs
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const store = {};
globalThis.window = globalThis;
globalThis.location = { pathname: '/activation.html', protocol: 'file:' };
globalThis.localStorage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } };
globalThis.document = { addEventListener() {} };
new Function(readFileSync(new URL('../web/web-bridge.js', import.meta.url), 'utf8'))();

const L = window.AndroidLoans;
const call = (m, ...a) => JSON.parse(L[m](...a));
let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok -', name); };

test('аннуитет как в банковских калькуляторах', () => {
  assert.equal(call('schedule', '100000', '12', 12, '2026-01-15', 15, 'annuity').payment, '8884.88');
});
test('нулевая ставка делит поровну', () => {
  assert.equal(call('schedule', '120000', '0', 12, '2026-01-15', 15, 'annuity').payment, '10000.00');
});
test('аннуитетный график гасит ровно сумму кредита', () => {
  const p = call('schedule', '350000', '19.9', 24, '2026-01-15', 15, 'annuity').schedule;
  assert.equal(p.length, 24);
  const cents = p.reduce((s, x) => s + Math.round(Number(x.principal) * 100), 0);
  assert.equal(cents, 35000000);
  assert.equal(Number(p[23].balance), 0);
  assert.equal(new Set(p.slice(0, -1).map(x => x.amount)).size, 1);
});
test('дифференцированные платежи убывают', () => {
  const p = call('schedule', '120000', '12', 12, '2026-01-10', 10, 'diff').schedule;
  assert.equal(p[0].amount, '11200.00');
  for (let i = 1; i < p.length; i++) assert.ok(Number(p[i].amount) < Number(p[i - 1].amount));
  assert.equal(Number(p[11].balance), 0);
});
test('даты платежей прижимаются к концу короткого месяца', () => {
  const p = call('schedule', '1000', '10', 2, '2026-01-31', 31, 'annuity').schedule;
  assert.equal(p[0].due, '2026-02-28');
  assert.equal(p[1].due, '2026-03-31');
});
test('сценарии: дольше — меньше платёж, больше переплата', () => {
  const s = call('scenarios', '500000', '18');
  assert.deepEqual(s.map(x => x.months), [12, 24, 36]);
  assert.ok(Number(s[0].payment) > Number(s[1].payment) && Number(s[1].payment) > Number(s[2].payment));
  assert.ok(Number(s[0].overpayment) < Number(s[1].overpayment) && Number(s[1].overpayment) < Number(s[2].overpayment));
  s.forEach(x => assert.equal(Math.round(Number(x.total) * 100), 50000000 + Math.round(Number(x.overpayment) * 100)));
});
test('досрочный взнос, чтобы платёж стал вдвое меньше', () => {
  const x = Number(call('prepayForTarget', '100000', '12', 12, '4442.44').amount);
  assert.ok(Math.abs(x - 50000) < 1, 'x=' + x);
  assert.equal(call('prepayForTarget', '100000', '12', 12, '9000').amount, '0.00');
});
test('сокращение срока выгоднее уменьшения платежа', () => {
  const p = call('afterPrepay', '300000', '20', 36, '100000');
  const full = Number(call('schedule', '300000', '20', 36, '2026-01-01', 1, 'annuity').payment);
  assert.ok(Number(p.newPayment) < full);
  assert.ok(p.newMonths >= 1 && p.newMonths < 36);
  assert.ok(Number(p.savedReduceTerm) > Number(p.savedReducePayment));
  assert.ok(Number(p.savedReducePayment) > 0);
});
test('просрочка: проценты и неустойка', () => {
  const o = call('overdue', '10000', '9000', '20', '20', '2026-11-01', '2026-11-11');
  assert.equal(o.days, 10);
  assert.equal(o.interest, '49.32');
  assert.equal(o.penalty, '54.79');
  assert.equal(o.total, '10104.11');
});
test('до срока просрочки нет', () => {
  const o = call('overdue', '10000', '9000', '20', '20', '2026-11-20', '2026-11-20');
  assert.equal(o.days, 0);
  assert.equal(o.total, '10000.00');
});
test('ошибки ввода как в Android', () => {
  assert.equal(call('schedule', '0', '12', 12, '2026-01-15', 15, 'annuity').error, 'Сумма должна быть больше нуля');
  assert.equal(call('schedule', '1000', '-1', 12, '2026-01-15', 15, 'annuity').error, 'Ставка не может быть отрицательной');
  assert.ok(call('schedule', 'abc', '12', 12, '2026-01-15', 15, 'annuity').error);
});
console.log(`\n${n} проверок пройдено`);
