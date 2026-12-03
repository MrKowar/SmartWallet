// Сборка веб-версии SmartWallet (iPhone: Safari → «На экран „Домой“»).
// Берёт тот же интерфейс, что и APK (app/src/main/assets), и добавляет веб-мост, манифест,
// иконки и service worker. Результат — dist/web, его целиком выкладываем на хостинг.
// Запуск: node tools/build-web.mjs
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const assets = join(root, 'app/src/main/assets');
const web = join(root, 'web');
const out = join(root, 'dist/web');

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// Интерфейс как есть (без временных файлов предпросмотра «_…», как и в web-bundle.zip)
cpSync(assets, out, { recursive: true, filter: src => !src.split(/[\\/]/).pop().startsWith('_') });
cpSync(web, out, { recursive: true });

// В <head> страниц: манифест, иконка, полноэкранный режим iOS и веб-мост раньше всех скриптов страницы
const HEAD = `
<link rel="manifest" href="manifest.webmanifest">
<link rel="apple-touch-icon" href="icons/icon-180.png">
<link rel="icon" href="icon.svg" type="image/svg+xml">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="apple-mobile-web-app-title" content="SmartWallet">
<meta name="theme-color" content="#080D1C">
<script src="web-bridge.js"></script>`;
for (const page of ['index.html', 'activation.html']) {
  const file = join(out, page);
  const html = readFileSync(file, 'utf8');
  const at = html.search(/<meta charset[^>]*>/i);
  if (at < 0) throw new Error(`${page}: нет <meta charset>`);
  const end = html.indexOf('>', at) + 1;
  writeFileSync(file, html.slice(0, end) + HEAD + html.slice(end));
}

// Номер сборки = хэш всех файлов: новая сборка → новый кэш service worker
function walk(dir) {
  return readdirSync(dir).flatMap(n => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
}
const hash = createHash('sha256');
for (const f of walk(out).sort()) { hash.update(relative(out, f)); hash.update(readFileSync(f)); }
const build = hash.digest('hex').slice(0, 12);
const sw = join(out, 'sw.js');
writeFileSync(sw, readFileSync(sw, 'utf8').replace('__BUILD__', build));
writeFileSync(join(out, '.nojekyll'), ''); // GitHub Pages: отдавать файлы как есть
writeFileSync(join(out, 'version.txt'), build + '\n');

console.log(`Готово: ${relative(root, out)} (сборка ${build}, файлов ${walk(out).length})`);
