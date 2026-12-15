/**
 * Сервер синхронизации прогресса: Cloudflare Worker + база D1.
 *
 * Сервер ничего не знает о FSRS и карточках. Он хранит записи
 * `(t, k) → (o, d)` и сливает их по тем же правилам, что и браузер
 * (src/lib/merge.ts): из двух версий записи остаётся та, у которой `o` больше,
 * а у статистики дня — максимум по каждому счётчику. Поэтому неважно,
 * какое устройство синхронизировалось первым.
 *
 * Каждая изменённая запись получает номер ревизии `r`. Устройство помнит,
 * до какой записи дочитало, и в следующий раз забирает только то, что новее.
 *
 * Тело запроса в базу передаётся строкой, без разбора: JSON читает сам SQLite
 * (json_each). На бесплатном тарифе у обработчика 10 мс процессора, а разбор
 * и сериализация тысяч записей — как раз то, что их съело бы.
 *
 * Эндпоинты (все требуют заголовок Authorization: Bearer <ключ>):
 *   GET  /ping                     проверка ключа, отдаёт эпоху
 *   POST /push    [Item, ...]      принять записи
 *   GET  /pull?r=&t=&k=&limit=     записи после курсора (r, t, k)
 *   POST /reset                    стереть всё; меняет эпоху
 *
 * Эпоха меняется при сбросе. Устройство, увидевшее чужую эпоху, забывает
 * курсор и заливает свой прогресс заново — иначе после сброса на одном
 * устройстве сервер навсегда разошёлся бы с остальными.
 *
 * Типы D1 описаны здесь минимально, без @cloudflare/workers-types:
 * тот же файл исполняет тест в node (scripts/sync.test.mjs) на node:sqlite.
 */

interface D1Result<T> { results: T[] }
interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<unknown>;
}
export interface D1Database {
  prepare(sql: string): D1Statement;
  batch(statements: D1Statement[]): Promise<unknown[]>;
}
export interface Env {
  DB: D1Database;
  SYNC_KEY: string;
}

/** Предел тела /push. Клиент шлёт пачками по 500 записей — это ~150 КБ, здесь запас. */
const MAX_BODY = 2_000_000;
const MAX_PULL = 2000;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS items (
     t TEXT NOT NULL, k TEXT NOT NULL, o TEXT NOT NULL, d TEXT NOT NULL, r INTEGER NOT NULL,
     PRIMARY KEY (t, k))`,
  `CREATE INDEX IF NOT EXISTS items_rev ON items (r, t, k)`,
  `CREATE TABLE IF NOT EXISTS counter (
     id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL, epoch TEXT NOT NULL)`,
];

/** Ревизия внутри пакета берётся подзапросом: пакет D1 атомарен, гонки нет. */
const BUMP = `UPDATE counter SET n = n + 1 WHERE id = 1`;
const REV = `(SELECT n FROM counter WHERE id = 1)`;

/**
 * `value -> '$.d'`, а не json_extract: тот для строки отдаёт её без кавычек,
 * и `lastStudied` переставал быть JSON.
 */
const UPSERT = `
  INSERT INTO items (t, k, o, d, r)
  SELECT json_extract(value, '$.t'), json_extract(value, '$.k'),
         coalesce(json_extract(value, '$.o'), ''), value -> '$.d', ${REV}
  FROM json_each(?1)
  WHERE json_extract(value, '$.t') IN ('card', 'review', 'meta')
  ON CONFLICT (t, k) DO UPDATE SET o = excluded.o, d = excluded.d, r = excluded.r
  WHERE excluded.o > items.o`;

const DAY_FIELDS = ['newWords', 'unlocked', 'reviewed', 'correct'];
const field = (tbl: string, f: string) => `coalesce(json_extract(${tbl}.d, '$.${f}'), 0)`;

const UPSERT_DAYS = `
  INSERT INTO items (t, k, o, d, r)
  SELECT 'day', json_extract(value, '$.k'), '', value -> '$.d', ${REV}
  FROM json_each(?1)
  WHERE json_extract(value, '$.t') = 'day'
  ON CONFLICT (t, k) DO UPDATE SET
    d = json_object(${DAY_FIELDS.map((f) => `'${f}', max(${field('items', f)}, ${field('excluded', f)})`).join(', ')}),
    r = excluded.r
  WHERE ${DAY_FIELDS.map((f) => `${field('excluded', f)} > ${field('items', f)}`).join(' OR ')}`;

/**
 * Список собирает SQLite — json_group_array, — обработчик только склеивает строки.
 * Курсор — тройка (r, t, k): у записей одного пакета ревизия одна, и без
 * ключа в курсоре страница, оборвавшаяся посреди пакета, теряла бы хвост.
 */
const PULL = `
  SELECT coalesce(json_group_array(json_object('t', t, 'k', k, 'o', o, 'd', json(d), 'r', r)), '[]') AS items
  FROM (SELECT t, k, o, d, r FROM items
        WHERE (r, t, k) > (?1, ?2, ?3)
        ORDER BY r, t, k LIMIT ?4)`;

/** Схема создаётся при первом запросе — отдельного шага «завести таблицы» нет. */
const ready = new WeakMap<D1Database, Promise<void>>();

function ensureSchema(db: D1Database): Promise<void> {
  let p = ready.get(db);
  if (p) return p;
  p = db
    .batch([
      ...SCHEMA.map((s) => db.prepare(s)),
      db.prepare(`INSERT OR IGNORE INTO counter (id, n, epoch) VALUES (1, 0, ?1)`).bind(crypto.randomUUID()),
    ])
    .then(() => undefined)
    .catch((e) => { ready.delete(db); throw e; });
  ready.set(db, p);
  return p;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

function reply(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

const fail = (status: number, error: string) => reply(status, JSON.stringify({ error }));

/** Сравнение ключа за постоянное время: сравниваем хэши, а не строки. */
async function authorized(req: Request, env: Env): Promise<boolean> {
  const header = req.headers.get('Authorization') ?? '';
  const given = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!env.SYNC_KEY || !given) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(given)),
    crypto.subtle.digest('SHA-256', enc.encode(env.SYNC_KEY)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function epoch(db: D1Database): Promise<string> {
  const row = await db.prepare(`SELECT epoch FROM counter WHERE id = 1`).first<{ epoch: string }>();
  return row?.epoch ?? '';
}

export async function handle(req: Request, env: Env): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (!(await authorized(req, env))) return fail(401, 'unauthorized');

  const db = env.DB;
  await ensureSchema(db);
  const url = new URL(req.url);

  switch (`${req.method} ${url.pathname}`) {
    case 'GET /ping':
      return reply(200, JSON.stringify({ epoch: await epoch(db) }));

    case 'POST /push': {
      const body = await req.text();
      if (body.length > MAX_BODY) return fail(413, 'too large');
      try {
        await db.batch([
          db.prepare(BUMP),
          db.prepare(UPSERT).bind(body),
          db.prepare(UPSERT_DAYS).bind(body),
        ]);
      } catch (e) {
        return fail(400, `bad items: ${(e as Error).message}`);
      }
      return reply(200, JSON.stringify({ epoch: await epoch(db) }));
    }

    case 'GET /pull': {
      const r = Number(url.searchParams.get('r') ?? 0) || 0;
      const t = url.searchParams.get('t') ?? '';
      const k = url.searchParams.get('k') ?? '';
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 1000, 1), MAX_PULL);
      const [row, ep] = await Promise.all([
        db.prepare(PULL).bind(r, t, k, limit).first<{ items: string }>(),
        epoch(db),
      ]);
      return reply(200, `{"epoch":${JSON.stringify(ep)},"items":${row?.items ?? '[]'}}`);
    }

    case 'POST /reset': {
      await db.batch([
        db.prepare(`DELETE FROM items`),
        db.prepare(`UPDATE counter SET n = n + 1, epoch = ?1 WHERE id = 1`).bind(crypto.randomUUID()),
      ]);
      return reply(200, JSON.stringify({ epoch: await epoch(db) }));
    }

    default:
      return fail(404, 'not found');
  }
}

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    return handle(req, env).catch((e) => fail(500, (e as Error).message));
  },
};
