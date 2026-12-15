#!/usr/bin/env node
/**
 * Проверка синхронизации: два «устройства» обмениваются прогрессом через
 * настоящий код сервера (server/src/worker.ts), а базу D1 изображает
 * встроенный в node SQLite — тот же движок, те же запросы.
 *
 * Повод: потеря прогресса необратима, а ошибка в слиянии проявилась бы
 * не сразу — карточка просто вернулась бы к старому расписанию, и заметить
 * это глазами почти невозможно.
 *
 * Запуск: npm run test:sync
 */
import { DatabaseSync } from 'node:sqlite';

const { default: worker } = await import('../server/src/worker.ts');
const { exchange, START } = await import('../src/lib/sync.ts');
const { applyItems, changedItems, recomputeDays } = await import('../src/lib/merge.ts');
const { emptyProgress } = await import('../src/lib/storage.ts');
const { dayKey } = await import('../src/lib/session.ts');

let failed = 0;
let passed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; return; }
  failed++;
  console.error(`✗ ${name}${detail !== undefined ? `\n    ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}

// ── D1 поверх node:sqlite ───────────────────────────────────────────────

function d1(db) {
  // Компилируем при выполнении, а не при prepare: в пакете D1 индекс
  // создаётся следом за своей таблицей, и раньше её он не скомпилируется.
  const stmt = (sql) => {
    let args = [];
    const o = {
      bind(...a) { args = a; return o; },
      async all() { return { results: db.prepare(sql).all(...args) }; },
      async first() { return db.prepare(sql).get(...args) ?? null; },
      async run() { db.prepare(sql).run(...args); return { success: true }; },
    };
    return o;
  };
  return {
    prepare: stmt,
    // Пакет D1 атомарен — здесь так же: транзакция.
    async batch(list) {
      db.exec('BEGIN');
      try {
        for (const s of list) await s.run();
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return [];
    },
  };
}

const KEY = 'test-key-0123456789abcdef';
const URL_ = 'https://sync.test';

function server() {
  const env = { DB: d1(new DatabaseSync(':memory:')), SYNC_KEY: KEY };
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`);
    const res = await worker.fetch(new Request(url, init), env);
    if (res.status >= 500) console.error(`сервер: ${res.status} ${await res.clone().text()}`);
    return res;
  };
  return { env, calls };
}

/** Устройство: свой прогресс, своё состояние синхронизации, свой снимок. */
function device(progress = emptyProgress()) {
  const dev = {
    progress,
    state: { url: URL_, key: KEY, cursor: { ...START } },
    snapshot: {},
    async sync() {
      const out = await exchange(dev.state, dev.snapshot, dev.progress, (items) => {
        dev.progress = applyItems(dev.progress, items);
      });
      dev.state = out.state;
      dev.snapshot = out.snapshot;
    },
  };
  return dev;
}

// ── данные ──────────────────────────────────────────────────────────────

/** Полдень по местному времени: день не уедет из-за часа отсечки. */
const at = (day, minute = 0) => new Date(2026, 11, day, 12, minute).toISOString();

function card(wordId, kind, last, reps, extra = {}) {
  return {
    wordId, kind, due: at(28), stability: reps * 2, difficulty: 5,
    elapsed_days: 0, scheduled_days: reps, reps, lapses: 0, state: 2, last_review: last, ...extra,
  };
}

/** Ответ так, как его записывает App.handleAnswer. */
function answer(p, wordId, kind, when, rating = 3) {
  const key = `${wordId}|${kind}`;
  const existing = p.cards[key];
  const dk = dayKey(new Date(when));
  const day = { ...(p.days[dk] ?? { newWords: 0, unlocked: 0, reviewed: 0, correct: 0 }) };
  day.reviewed += 1;
  if (rating !== 1) day.correct += 1;
  if (!existing) {
    const hadOthers = Object.values(p.cards).some((c) => c.wordId === wordId);
    if (hadOthers) day.unlocked += 1; else day.newWords += 1;
  }
  return {
    ...p,
    cards: { ...p.cards, [key]: card(wordId, kind, when, (existing?.reps ?? 0) + 1) },
    reviews: [...p.reviews, { at: when, wordId, kind, rating, ms: 1000, first: !existing }],
    days: { ...p.days, [dk]: day },
    lastStudied: when,
  };
}

/** Сравнение без учёта порядка ключей: пришедшие с сервера записи идут в его порядке. */
const canon = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]))
  : Array.isArray(v) ? v.map(canon) : v);
const sameJson = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const keys = (o) => Object.keys(o).sort();

// ── 1. Первое подключение: второе устройство получает всё ──────────────

{
  server();
  let p = emptyProgress();
  p = answer(p, 'spiti:noun', 'recognize', at(1));
  p = answer(p, 'spiti:noun', 'recognize', at(3));
  p = answer(p, 'spiti:noun', 'listen', at(3, 5));
  p = answer(p, 'grafo:verb', 'recognize', at(3, 10), 1);
  p = { ...p, settings: { ...p.settings, newWordsPerDay: 12 }, settingsAt: at(2) };

  const a = device(p);
  const b = device();
  await a.sync();
  await b.sync();

  check('карточки доехали', sameJson(b.progress.cards, a.progress.cards), keys(b.progress.cards));
  check('журнал доехал', b.progress.reviews.length === 4, b.progress.reviews.length);
  check('настройки доехали', b.progress.settings.newWordsPerDay === 12, b.progress.settings);
  check('дни доехали', sameJson(b.progress.days, a.progress.days), { a: a.progress.days, b: b.progress.days });
  check('последнее занятие доехало', b.progress.lastStudied === a.progress.lastStudied);
}

// ── 2. Повторный обмен ничего не отправляет ─────────────────────────────

{
  const { calls } = server();
  const a = device(answer(emptyProgress(), 'spiti:noun', 'recognize', at(3)));
  await a.sync();
  calls.length = 0;
  await a.sync();
  check('второй обмен без отправки', !calls.includes('POST /push'), calls);
  check('и ничего не забрал повторно', changedItems(a.progress, a.snapshot).length === 0);
}

// ── 3. Занимались на двух устройствах офлайн ────────────────────────────

{
  server();
  let base = emptyProgress();
  base = answer(base, 'spiti:noun', 'recognize', at(1));
  base = answer(base, 'grafo:verb', 'recognize', at(1, 5));
  const a = device(base);
  await a.sync();
  const b = device();
  await b.sync();

  // Один день, разные часы: A отвечает раньше, B — позже на ту же карточку.
  a.progress = answer(a.progress, 'spiti:noun', 'recognize', at(5, 0), 1);
  a.progress = answer(a.progress, 'spiti:noun', 'listen', at(5, 1));
  b.progress = answer(b.progress, 'spiti:noun', 'recognize', at(5, 30));
  b.progress = answer(b.progress, 'grafo:verb', 'recognize', at(5, 31));
  b.progress = answer(b.progress, 'megalos:adj', 'recognize', at(5, 32));

  // Порядок обмена намеренно «неудобный»: B первым, хотя его ответ позже.
  await b.sync();
  await a.sync();
  await b.sync();

  const k = 'spiti:noun|recognize';
  check('побеждает более поздний ответ', a.progress.cards[k].last_review === at(5, 30), a.progress.cards[k]);
  check('у обоих одно и то же', sameJson(a.progress.cards, b.progress.cards));
  check('журнал объединён', a.progress.reviews.length === 7 && b.progress.reviews.length === 7,
    { a: a.progress.reviews.length, b: b.progress.reviews.length });
  check('журнал по времени', a.progress.reviews.every((r, i, l) => i === 0 || l[i - 1].at <= r.at));

  const day = dayKey(new Date(at(5)));
  const want = { newWords: 1, unlocked: 1, reviewed: 5, correct: 4 };
  check('день досчитан с обоих устройств', sameJson(a.progress.days[day], want), a.progress.days[day]);
  check('и на втором тоже', sameJson(b.progress.days[day], want), b.progress.days[day]);

  // Ещё круг: ничего не должно меняться и раздуваться.
  await a.sync(); await b.sync(); await a.sync();
  check('счётчики дня не растут от обменов', sameJson(a.progress.days[day], want), a.progress.days[day]);
}

// ── 4. Старая версия карточки не перетирает новую на сервере ────────────

{
  server();
  const a = device(answer(answer(emptyProgress(), 'spiti:noun', 'recognize', at(1)), 'spiti:noun', 'recognize', at(6)));
  await a.sync();
  // B — устройство с давно не открывавшейся копией: знает только первый ответ.
  const b = device(answer(emptyProgress(), 'spiti:noun', 'recognize', at(1)));
  await b.sync();
  const c = device();
  await c.sync();
  check('сервер оставил новую версию', c.progress.cards['spiti:noun|recognize'].last_review === at(6),
    c.progress.cards['spiti:noun|recognize']);
  check('старое устройство подтянулось', b.progress.cards['spiti:noun|recognize'].last_review === at(6));
}

// ── 5. Настройки: побеждает последняя правка ────────────────────────────

{
  server();
  const a = device({ ...emptyProgress(), settings: { ...emptyProgress().settings, newWordsPerDay: 5 }, settingsAt: at(1) });
  const b = device({ ...emptyProgress(), settings: { ...emptyProgress().settings, newWordsPerDay: 20 }, settingsAt: at(2) });
  await a.sync(); await b.sync(); await a.sync();
  check('более поздняя правка победила', a.progress.settings.newWordsPerDay === 20 && b.progress.settings.newWordsPerDay === 20,
    { a: a.progress.settings.newWordsPerDay, b: b.progress.settings.newWordsPerDay });

  // Нетронутые настройки нового устройства не затирают настроенные.
  const c = device();
  await c.sync();
  check('новое устройство берёт настройки с сервера', c.progress.settings.newWordsPerDay === 20, c.progress.settings.newWordsPerDay);
  await a.sync();
  check('и не портит их остальным', a.progress.settings.newWordsPerDay === 20);
}

// ── 6. Много записей: отправка пачками, чтение страницами ───────────────

{
  const { calls } = server();
  let p = emptyProgress();
  const reviews = [];
  for (let i = 0; i < 2600; i++) {
    reviews.push({ at: new Date(Date.UTC(2026, 5, 1) + i * 60_000).toISOString(), wordId: `w${i % 300}:noun`, kind: 'recognize', rating: 3, ms: 900 });
  }
  const cards = {};
  for (let i = 0; i < 300; i++) cards[`w${i}:noun|recognize`] = card(`w${i}:noun`, 'recognize', at(1), 3);
  p = { ...p, reviews, cards };
  const a = device(p);
  await a.sync();
  check('отправлено несколькими пачками', calls.filter((c) => c === 'POST /push').length >= 6, calls.length);
  const b = device();
  calls.length = 0;
  await b.sync();
  check('прочитано несколькими страницами', calls.filter((c) => c === 'GET /pull').length >= 3, calls);
  check('всё на месте', b.progress.reviews.length === 2600 && Object.keys(b.progress.cards).length === 300,
    { reviews: b.progress.reviews.length, cards: Object.keys(b.progress.cards).length });
}

// ── 7. Сброс на сервере ─────────────────────────────────────────────────

{
  server();
  const a = device(answer(emptyProgress(), 'spiti:noun', 'recognize', at(1)));
  await a.sync();
  const b = device();
  await b.sync();
  b.progress = answer(b.progress, 'grafo:verb', 'recognize', at(2));

  await fetch(`${URL_}/reset`, { method: 'POST', headers: { Authorization: `Bearer ${KEY}` }, body: '' });
  await b.sync();
  check('после чужого сброса устройство заливает своё заново',
    Object.keys(b.progress.cards).length === 2, keys(b.progress.cards));
  const c = device();
  await c.sync();
  check('и сервер его получил целиком', Object.keys(c.progress.cards).length === 2, keys(c.progress.cards));
}

// ── 8. Ключ ─────────────────────────────────────────────────────────────

{
  server();
  const res = await fetch(`${URL_}/ping`, { headers: { Authorization: 'Bearer wrong-key-wrong-key' } });
  check('чужой ключ не пускают', res.status === 401, res.status);
  const none = await fetch(`${URL_}/pull`);
  check('без ключа не пускают', none.status === 401, none.status);
  const pre = await fetch(`${URL_}/push`, { method: 'OPTIONS' });
  check('предварительный запрос браузера проходит без ключа', pre.status === 204 && pre.headers.get('Access-Control-Allow-Origin') === '*');
  const bad = await fetch(`${URL_}/push`, { method: 'POST', headers: { Authorization: `Bearer ${KEY}` }, body: 'not json' });
  check('мусор в теле — 400, а не падение', bad.status === 400, bad.status);
}

// ── 9. Пересчёт дней не занижает и не трогает первый день журнала ───────

{
  let p = emptyProgress();
  p = answer(p, 'spiti:noun', 'recognize', at(1));
  p = answer(p, 'spiti:noun', 'recognize', at(2));
  const day1 = dayKey(new Date(at(1)));
  // День, начатый до того, как журнал обрезался: хранимое больше видимого.
  p = { ...p, days: { ...p.days, [day1]: { newWords: 4, unlocked: 2, reviewed: 30, correct: 25 } } };
  const r = recomputeDays(p);
  check('первый день журнала не пересчитывается', sameJson(r.days[day1], p.days[day1]), r.days[day1]);
  check('без изменений — тот же объект', r === p);
}

console.log(`\n${failed ? '✗' : '✓'} синхронизация: ${passed} проверок прошло${failed ? `, ${failed} упало` : ''}`);
process.exit(failed ? 1 : 0);
