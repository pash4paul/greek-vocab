#!/usr/bin/env node
/**
 * Бэкап прогресса с сервера синхронизации в папку backups/.
 *
 * Файл — в том же формате, что «Настройки → Данные → Файл», поэтому
 * восстанавливается кнопкой «Из файла» на любом устройстве. Журнал ответов
 * сохраняется целиком, без обрезки, которую делает браузер.
 *
 * Код подключения берётся из .env.local (SYNC_CODE=https://…#ключ) —
 * его туда записывает `npm run server:deploy`. Хранятся последние 60 файлов.
 *
 * Запуск: npm run backup
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { parseCode } = await import('../src/lib/sync.ts');
const { applyItems } = await import('../src/lib/merge.ts');
const { emptyProgress, exportProgress } = await import('../src/lib/storage.ts');

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const DIR = join(ROOT, 'backups');
const KEEP = 60;

function readCode() {
  if (process.env.SYNC_CODE) return process.env.SYNC_CODE;
  const file = join(ROOT, '.env.local');
  if (existsSync(file)) {
    const line = readFileSync(file, 'utf8').split(/\r?\n/).find((l) => l.startsWith('SYNC_CODE='));
    if (line) return line.slice('SYNC_CODE='.length).trim();
  }
  console.error('Нет кода подключения: ни переменной SYNC_CODE, ни строки SYNC_CODE= в .env.local.');
  process.exit(1);
}

const { url, key } = parseCode(readCode());

const items = [];
let cursor = { r: 0, t: '', k: '' };
for (;;) {
  const q = new URLSearchParams({ r: String(cursor.r), t: cursor.t, k: cursor.k, limit: '2000' });
  const res = await fetch(`${url}/pull?${q}`, { headers: { Authorization: `Bearer ${key}` } });
  if (!res.ok) {
    console.error(`Сервер ответил ${res.status}: ${await res.text()}`);
    process.exit(1);
  }
  const page = await res.json();
  items.push(...page.items);
  if (page.items.length < 2000) break;
  const last = page.items[page.items.length - 1];
  cursor = { r: last.r, t: last.t, k: last.k };
}

const progress = applyItems(emptyProgress(), items, { keepAllReviews: true });
if (!Object.keys(progress.cards).length) {
  // Пустой сервер — не повод затирать бэкапом-пустышкой ротацию хороших.
  console.error('На сервере нет ни одной карточки — бэкап не записан.');
  process.exit(1);
}

const deckFile = join(ROOT, 'src/generated/deck.json');
const deck = existsSync(deckFile) ? JSON.parse(readFileSync(deckFile, 'utf8')) : undefined;

mkdirSync(DIR, { recursive: true });
const stamp = new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
const name = `greek-progress-${stamp}.json`;
const text = exportProgress(progress, deck);
writeFileSync(join(DIR, name), text);

const old = readdirSync(DIR).filter((f) => /^greek-progress-.*\.json$/.test(f)).sort().slice(0, -KEEP);
for (const f of old) rmSync(join(DIR, f));

console.log(
  `✓ backups/${name} · ${Math.round(text.length / 1024)} КБ · `
  + `${Object.keys(progress.cards).length} карточек, ${progress.reviews.length} ответов`
  + (old.length ? ` · удалено старых: ${old.length}` : ''),
);
