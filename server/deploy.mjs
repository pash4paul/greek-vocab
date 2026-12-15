#!/usr/bin/env node
/**
 * Выкладка сервера синхронизации на Cloudflare одной командой.
 * Повторный запуск безопасен: что уже есть — база, ключ — переиспользуется.
 *
 *   1. база D1 «greek-vocab»: найти, а если нет — создать, id вписать в wrangler.toml;
 *   2. выложить код (server/src/worker.ts);
 *   3. ключ: взять из .env.local, а если его нет — придумать и передать серверу;
 *   4. записать код подключения в .env.local и проверить его на сервере.
 *
 * Нужен один раз `npx wrangler login` в папке server/.
 * Запуск из корня: npm run server:deploy
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const HERE = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const ROOT = join(HERE, '..');
const TOML = join(HERE, 'wrangler.toml');
const ENV = join(ROOT, '.env.local');
const DB_NAME = 'greek-vocab';

function wrangler(args, input) {
  // Одной строкой: на Windows npx — это .cmd, и запускается он только через
  // оболочку, а массив аргументов вместе с shell node считает устаревшим.
  const r = spawnSync(['npx', 'wrangler', ...args].join(' '), {
    cwd: HERE, input, encoding: 'utf8', shell: true,
  });
  if (r.status !== 0) {
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    if (/not logged in|login|authenticat/i.test(out)) {
      console.error('Wrangler не вошёл в Cloudflare. Один раз выполни в папке server:  npx wrangler login');
    } else {
      console.error(out);
    }
    process.exit(1);
  }
  return r.stdout;
}

// 1. База
let toml = readFileSync(TOML, 'utf8');
if (/database_id = "local"/.test(toml)) {
  const list = JSON.parse(wrangler(['d1', 'list', '--json']));
  let db = list.find((d) => d.name === DB_NAME);
  if (!db) {
    console.log(`Создаю базу ${DB_NAME}…`);
    wrangler(['d1', 'create', DB_NAME]);
    db = JSON.parse(wrangler(['d1', 'list', '--json'])).find((d) => d.name === DB_NAME);
  }
  toml = toml.replace('database_id = "local"', `database_id = "${db.uuid}"`);
  writeFileSync(TOML, toml);
  console.log(`✓ база ${DB_NAME}: ${db.uuid}`);
}

// 2. Код
console.log('Выкладываю сервер…');
const out = wrangler(['deploy']);
const url = out.match(/https:\/\/[\w.-]+\.workers\.dev/)?.[0];
if (!url) {
  console.error(`Не нашёл адрес сервера в выводе wrangler:\n${out}`);
  process.exit(1);
}
console.log(`✓ ${url}`);

// 3. Ключ
const envText = existsSync(ENV) ? readFileSync(ENV, 'utf8') : '';
const oldCode = envText.split(/\r?\n/).find((l) => l.startsWith('SYNC_CODE='));
let key = oldCode ? new URL(oldCode.slice('SYNC_CODE='.length).trim()).hash.slice(1) : '';
if (!key) {
  key = randomBytes(32).toString('base64url');
  wrangler(['secret', 'put', 'SYNC_KEY'], key);
  console.log('✓ ключ создан и передан серверу');
}

// 4. Код подключения
const code = `${url}/#${key}`;
const lines = envText.split(/\r?\n/).filter((l) => l && !l.startsWith('SYNC_CODE='));
writeFileSync(ENV, [...lines, `SYNC_CODE=${code}`, ''].join('\n'));

// У нового аккаунта адрес workers.dev отвечает не сразу: при первой выкладке
// сертификат выпускался около двух минут. Ждём до пяти.
let ok = false;
for (let i = 0; i < 30 && !ok; i++) {
  const res = await fetch(`${url}/ping`, { headers: { Authorization: `Bearer ${key}` } }).catch(() => null);
  ok = !!res?.ok;
  if (!ok) {
    if (i === 0) console.log('Жду, пока сервер начнёт отвечать (у нового адреса до пары минут)…');
    await new Promise((r) => setTimeout(r, 10_000));
  }
}
if (!ok) {
  console.error('Сервер выложен, но за пять минут так и не ответил с этим ключом. Запусти команду ещё раз.');
  process.exit(1);
}

console.log(`
✓ Сервер работает. Код подключения (он же сохранён в .env.local):

  ${code}

Вставь его на каждом устройстве: Настройки → Синхронизация.`);
