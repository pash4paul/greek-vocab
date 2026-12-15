/**
 * Синхронизация прогресса с сервером (server/src/worker.ts).
 *
 * Главная копия прогресса по-прежнему в браузере: приложение работает офлайн,
 * а сервер — место встречи устройств. Один обмен:
 *
 *   1. отправить записи, изменившиеся с прошлого обмена (сравнением со снимком
 *      того, что сервер уже видел);
 *   2. забрать записи, изменившиеся на сервере после нашего курсора, и влить
 *      их в прогресс (applyItems — те же правила, что и на сервере).
 *
 * Вливаем через колбэк приложения, а не возвращаем готовый прогресс: пока идёт
 * обмен, пользователь успевает ответить ещё на пару карточек, и прогресс,
 * взятый в начале, их бы затёр.
 *
 * Подключение — «код»: адрес сервера и ключ одной строкой,
 * `https://…workers.dev/#ключ`. Вставляется один раз на устройство.
 */
import { del, get, set } from 'idb-keyval';
import type { Progress } from '../types.ts';
import { changedItems, itemKey, signature, type Item } from './merge.ts';

const STATE_KEY = 'greek-vocab:sync';
const SNAPSHOT_KEY = 'greek-vocab:sync:snapshot';
const PUSH_CHUNK = 500;
const PULL_PAGE = 1000;
/** Пауза после ответа: синхронизируем не каждую карточку, а затишье. */
const DEBOUNCE_MS = 3000;

interface Cursor { r: number; t: string; k: string }

export interface SyncState {
  url: string;
  key: string;
  epoch?: string;
  cursor: Cursor;
  /** Время последнего успешного обмена */
  at?: string;
}

export type SyncStatus =
  | { kind: 'off' }
  | { kind: 'idle'; at?: string }
  | { kind: 'syncing'; at?: string }
  | { kind: 'error'; at?: string; error: string };

export const START: Cursor = { r: 0, t: '', k: '' };

// ── статус для интерфейса ───────────────────────────────────────────────

let status: SyncStatus = { kind: 'off' };
const listeners = new Set<() => void>();

function setStatus(s: SyncStatus) {
  status = s;
  listeners.forEach((l) => l());
}

export const getSyncStatus = () => status;
export function subscribeSync(l: () => void) {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

// ── сеть ────────────────────────────────────────────────────────────────

class SyncError extends Error {}

async function call<T>(s: Pick<SyncState, 'url' | 'key'>, path: string, body?: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(s.url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${s.key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body,
      cache: 'no-store',
    });
  } catch {
    throw new SyncError('нет связи с сервером');
  }
  if (res.status === 401) throw new SyncError('сервер не принял ключ — проверь код подключения');
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new SyncError(`сервер ответил ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
  }
  return res.json() as Promise<T>;
}

/** `https://x.workers.dev/#ключ` → адрес и ключ. */
export function parseCode(code: string): { url: string; key: string } {
  let u: URL;
  try {
    u = new URL(code.trim());
  } catch {
    throw new Error('это не похоже на код подключения: он начинается с https://');
  }
  const key = decodeURIComponent(u.hash.slice(1));
  if (key.length < 16) throw new Error('в коде нет ключа — после адреса должен идти # и длинная строка');
  u.hash = '';
  return { url: u.toString().replace(/\/+$/, ''), key };
}

// ── состояние ───────────────────────────────────────────────────────────

async function loadState(): Promise<SyncState | null> {
  try {
    return (await get<SyncState>(STATE_KEY)) ?? null;
  } catch {
    return null;
  }
}

/** Проверить код на сервере и запомнить его. */
export async function connect(code: string): Promise<void> {
  const { url, key } = parseCode(code);
  await call<{ epoch: string }>({ url, key }, '/ping');
  // Эпоху не запоминаем: первый обмен заливает всё и сам её узнает.
  await set(STATE_KEY, { url, key, cursor: START } satisfies SyncState);
  await del(SNAPSHOT_KEY);
  setStatus({ kind: 'idle' });
  requestSync(0);
}

export async function disconnect(): Promise<void> {
  await del(STATE_KEY);
  await del(SNAPSHOT_KEY);
  setStatus({ kind: 'off' });
}

/**
 * Прогресс на этом устройстве заменили целиком (импорт). Забываем, что сервер
 * видел, — следующий обмен отправит всё и заберёт всё, и слияние решит
 * по каждой карточке, чья версия новее.
 */
export async function forgetSyncHistory(): Promise<void> {
  const s = await loadState();
  if (!s) return;
  await set(STATE_KEY, { ...s, cursor: START, epoch: undefined });
  await del(SNAPSHOT_KEY);
  requestSync(0);
}

/** Сброс прогресса: стереть и на сервере, иначе следующий обмен вернёт всё обратно. */
export async function resetRemote(): Promise<void> {
  const s = await loadState();
  if (!s) return;
  const { epoch } = await call<{ epoch: string }>(s, '/reset', '');
  await set(STATE_KEY, { ...s, cursor: START, epoch });
  await del(SNAPSHOT_KEY);
}

export async function isConnected(): Promise<boolean> {
  return !!(await loadState());
}

// ── обмен ───────────────────────────────────────────────────────────────

interface Hooks {
  getProgress: () => Progress | null;
  apply: (items: Item[]) => void;
}

let hooks: Hooks | null = null;

/** Эпоха на сервере сменилась — там сбросили прогресс. */
class EpochChanged extends Error {}

/**
 * Один обмен без IndexedDB: состояние и снимок приходят и уходят значениями.
 * Отдельно от runOnce, чтобы его можно было прогнать в node против
 * настоящего сервера (scripts/sync.test.mjs).
 */
export async function exchange(
  state: SyncState,
  snapshot: Record<string, string>,
  progress: Progress,
  apply: (items: Item[]) => void,
): Promise<{ state: SyncState; snapshot: Record<string, string> }> {
  try {
    return await exchangeOnce({ ...state, cursor: { ...state.cursor } }, { ...snapshot }, progress, apply);
  } catch (e) {
    if (!(e instanceof EpochChanged)) throw e;
    // На сервере сбросили прогресс. Свой не выбрасываем: забываем, что сервер
    // видел, и заливаем всё заново. Сброс, сделанный на другом устройстве,
    // так не распространяется — зато ничего не теряется молча.
    return exchangeOnce({ ...state, epoch: e.message, cursor: START }, {}, progress, apply);
  }
}

async function exchangeOnce(
  s: SyncState,
  snapshot: Record<string, string>,
  progress: Progress,
  apply: (items: Item[]) => void,
): Promise<{ state: SyncState; snapshot: Record<string, string> }> {
  const seeEpoch = (epoch: string) => {
    if (s.epoch && epoch !== s.epoch) throw new EpochChanged(epoch);
    s.epoch = epoch;
  };

  // 1. Отправить своё.
  const pending = changedItems(progress, snapshot);
  for (let i = 0; i < pending.length; i += PUSH_CHUNK) {
    const chunk = pending.slice(i, i + PUSH_CHUNK);
    seeEpoch((await call<{ epoch: string }>(s, '/push', JSON.stringify(chunk))).epoch);
    for (const it of chunk) snapshot[itemKey(it)] = signature(it);
  }

  // 2. Забрать чужое.
  for (;;) {
    const q = new URLSearchParams({ r: String(s.cursor.r), t: s.cursor.t, k: s.cursor.k, limit: String(PULL_PAGE) });
    const page = await call<{ epoch: string; items: (Item & { r: number })[] }>(s, `/pull?${q}`);
    seeEpoch(page.epoch);
    if (page.items.length) {
      apply(page.items);
      for (const it of page.items) snapshot[itemKey(it)] = signature(it);
      const last = page.items[page.items.length - 1];
      s.cursor = { r: last.r, t: last.t, k: last.k };
    }
    if (page.items.length < PULL_PAGE) break;
  }

  s.at = new Date().toISOString();
  return { state: s, snapshot };
}

async function runOnce(h: Hooks): Promise<void> {
  const s = await loadState();
  if (!s) { setStatus({ kind: 'off' }); return; }
  const progress = h.getProgress();
  if (!progress) return;

  setStatus({ kind: 'syncing', at: s.at });
  const snapshot: Record<string, string> = (await get(SNAPSHOT_KEY).catch(() => null)) ?? {};
  const out = await exchange(s, snapshot, progress, h.apply);
  // Отключились, пока шёл обмен, — не воскрешаем состояние.
  if (!(await loadState())) return;
  await set(SNAPSHOT_KEY, out.snapshot);
  await set(STATE_KEY, out.state);
  setStatus({ kind: 'idle', at: out.state.at });
}

let running = false;
let again = false;
let timer: ReturnType<typeof setTimeout> | undefined;

async function run(): Promise<void> {
  if (!hooks) return;
  if (running) { again = true; return; }
  running = true;
  try {
    do {
      again = false;
      await runOnce(hooks);
    } while (again && hooks);
  } catch (e) {
    const at = status.kind === 'off' ? undefined : status.at;
    setStatus({ kind: 'error', at, error: e instanceof SyncError ? e.message : String(e) });
    if (!(e instanceof SyncError)) console.error('Синхронизация', e);
  } finally {
    running = false;
  }
}

/** Синхронизировать через `delay` мс; повторный вызов переносит срок. */
export function requestSync(delay = DEBOUNCE_MS): void {
  if (timer !== undefined) clearTimeout(timer);
  timer = setTimeout(() => { timer = undefined; void run(); }, delay);
}

/**
 * Подключить приложение. Возвращает функцию отключения — для useEffect,
 * который в StrictMode вызывается дважды: второй вызов не должен оставить
 * после первого ни таймера, ни слушателя.
 */
export function startSync(h: Hooks): () => void {
  hooks = h;
  const onVisibility = () => requestSync(0);
  document.addEventListener('visibilitychange', onVisibility);
  void loadState().then((s) => {
    if (hooks !== h) return;
    if (s) {
      if (status.kind === 'off') setStatus({ kind: 'idle', at: s.at });
      requestSync(0);
    } else setStatus({ kind: 'off' });
  });
  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (hooks === h) hooks = null;
  };
}
