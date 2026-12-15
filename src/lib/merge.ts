/**
 * Слияние прогресса между устройствами.
 *
 * Прогресс раскладывается на независимые записи — карточка, ответ из журнала,
 * статистика дня, настройки, — и каждая сливается по своему правилу. Правила
 * одни и те же на сервере (SQL в server/src/worker.ts) и здесь, поэтому
 * порядок, в котором устройства обменялись данными, на результат не влияет.
 *
 *   карточка   — побеждает более поздний ответ (`o` = время ответа + число
 *                повторений). Состояние FSRS не складывается: это снимок
 *                после последнего ответа, и правильный снимок ровно один.
 *   ответ      — журнал только растёт: записи с одинаковым ключом — одна запись.
 *   день       — по каждому счётчику максимум. Сумма удвоила бы день при каждой
 *                синхронизации, а максимум идемпотентен. Занятия в один день
 *                на двух устройствах досчитываются по журналу: recomputeDays.
 *   настройки  — побеждает последняя правка (`settingsAt`).
 *
 * Модуль чистый — ни сети, ни IndexedDB, — чтобы его можно было проверить
 * в node: scripts/sync.test.mjs.
 */
import type { DayStats, Progress, ReviewEntry, Settings, StoredCard } from '../types.ts';
import { dayKey } from './session.ts';

export type Table = 'card' | 'review' | 'day' | 'meta';

/** Одна запись обмена. `o` — порядок: из двух версий записи остаётся бо́льшая. */
export interface Item {
  t: Table;
  k: string;
  o: string;
  d: unknown;
}

/** Сколько ответов держит браузер — столько же, сколько App.handleAnswer. */
export const REVIEW_LIMIT = 20000;

export const cardOrd = (c: StoredCard) =>
  `${c.last_review ?? ''}#${String(c.reps).padStart(6, '0')}`;

export const reviewKey = (r: ReviewEntry) => `${r.at}|${r.wordId}|${r.kind}`;

export const itemKey = (it: Pick<Item, 't' | 'k'>) => `${it.t}:${it.k}`;

/**
 * Подпись записи — по ней видно, изменилась ли она с последнего обмена.
 * Ответ из журнала не меняется никогда, поэтому ему хватает факта наличия:
 * так снимок не хранит двадцать тысяч копий журнала.
 */
export const signature = (it: Item) => (it.t === 'review' ? '1' : JSON.stringify([it.o, it.d]));

export function toItems(p: Progress): Item[] {
  const items: Item[] = [];
  for (const [k, c] of Object.entries(p.cards)) items.push({ t: 'card', k, o: cardOrd(c), d: c });
  for (const r of p.reviews) items.push({ t: 'review', k: reviewKey(r), o: '', d: r });
  for (const [k, d] of Object.entries(p.days)) items.push({ t: 'day', k, o: '', d });
  items.push({ t: 'meta', k: 'settings', o: p.settingsAt ?? '', d: p.settings });
  if (p.lastStudied) items.push({ t: 'meta', k: 'lastStudied', o: p.lastStudied, d: p.lastStudied });
  return items;
}

/** Записи, которых сервер ещё не видел в таком виде. */
export function changedItems(p: Progress, snapshot: Record<string, string>): Item[] {
  return toItems(p).filter((it) => snapshot[itemKey(it)] !== signature(it));
}

const DAY_FIELDS = ['newWords', 'unlocked', 'reviewed', 'correct'] as const;

function maxDay(a: DayStats | undefined, b: DayStats): DayStats {
  if (!a) return { ...b };
  const out = { ...a };
  for (const f of DAY_FIELDS) out[f] = Math.max(a[f] ?? 0, b[f] ?? 0);
  return out;
}

const sameDay = (a: DayStats | undefined, b: DayStats) =>
  !!a && DAY_FIELDS.every((f) => (a[f] ?? 0) === (b[f] ?? 0));

export interface ApplyOptions {
  /** Не обрезать журнал — для бэкапа, где нужен весь. */
  keepAllReviews?: boolean;
}

/** Влить пришедшие записи в прогресс. Возвращает тот же объект, если ничего не изменилось. */
export function applyItems(p: Progress, items: Item[], opts: ApplyOptions = {}): Progress {
  let cards = p.cards;
  let days = p.days;
  let settings: Settings = p.settings;
  let settingsAt = p.settingsAt;
  let lastStudied = p.lastStudied;
  let known: Set<string> | null = null;
  const fresh: ReviewEntry[] = [];

  for (const it of items) {
    switch (it.t) {
      case 'card': {
        const c = it.d as StoredCard;
        const cur = cards[it.k];
        if (!cur || cardOrd(c) > cardOrd(cur)) {
          if (cards === p.cards) cards = { ...cards };
          cards[it.k] = c;
        }
        break;
      }
      case 'review': {
        known ??= new Set(p.reviews.map(reviewKey));
        if (!known.has(it.k)) {
          known.add(it.k);
          fresh.push(it.d as ReviewEntry);
        }
        break;
      }
      case 'day': {
        const d = it.d as DayStats;
        const merged = maxDay(days[it.k], d);
        if (!sameDay(days[it.k], merged)) {
          if (days === p.days) days = { ...days };
          days[it.k] = merged;
        }
        break;
      }
      case 'meta': {
        if (it.k === 'settings') {
          // «>=», а не «>»: пока настройки не правили ни там, ни здесь, у обоих
          // пустая отметка, и побеждает сервер — то есть устройство, подключённое
          // первым. Иначе каждое оставалось бы при своих.
          if (it.o >= (settingsAt ?? '') && JSON.stringify(it.d) !== JSON.stringify(settings)) {
            settings = { ...settings, ...(it.d as Settings) };
            settingsAt = it.o || settingsAt;
          }
        } else if (it.k === 'lastStudied') {
          if (it.o > (lastStudied ?? '')) lastStudied = it.o;
        }
        break;
      }
    }
  }

  let reviews = p.reviews;
  if (fresh.length) {
    reviews = [...p.reviews, ...fresh].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    if (!opts.keepAllReviews && reviews.length > REVIEW_LIMIT) reviews = reviews.slice(-REVIEW_LIMIT);
  }

  if (
    cards === p.cards && days === p.days && reviews === p.reviews
    && settings === p.settings && lastStudied === p.lastStudied
  ) return p;

  const next: Progress = { ...p, cards, reviews, days, settings, lastStudied };
  if (settingsAt) next.settingsAt = settingsAt;
  return fresh.length ? recomputeDays(next) : next;
}

/**
 * Досчитать статистику дней по журналу.
 *
 * Если в один день занимались на двух устройствах, каждое знает только свою
 * половину, а максимум по счётчикам даёт бо́льшую из половин. Журнал после
 * слияния полный, и по нему день считается целиком — так же, как его считает
 * App.handleAnswer: «новое слово» — первая карточка слова, «открыто» —
 * первая карточка следующей ступени.
 *
 * Самый ранний день журнала пропускаем: он мог обрезаться лимитом, и подсчёт
 * по нему вышел бы меньше настоящего. Меньшее максимум и так бы отбросил,
 * но «новое слово» вместо «открыто» — нет.
 */
export function recomputeDays(p: Progress): Progress {
  if (!p.reviews.length) return p;
  const counted: Record<string, DayStats> = {};
  const seenCard = new Set<string>();
  const seenWord = new Set<string>();
  const firstDay = dayKey(new Date(p.reviews[0].at));

  for (const r of p.reviews) {
    const dk = dayKey(new Date(r.at));
    const ck = `${r.wordId}|${r.kind}`;
    const isNew = r.first && !seenCard.has(ck);
    const wordSeen = seenWord.has(r.wordId);
    seenCard.add(ck);
    seenWord.add(r.wordId);
    if (dk === firstDay) continue;
    const d = (counted[dk] ??= { newWords: 0, unlocked: 0, reviewed: 0, correct: 0 });
    d.reviewed += 1;
    if (r.rating !== 1) d.correct += 1;
    if (isNew) {
      if (wordSeen) d.unlocked += 1;
      else d.newWords += 1;
    }
  }

  let days = p.days;
  for (const [k, d] of Object.entries(counted)) {
    const merged = maxDay(days[k], d);
    if (!sameDay(days[k], merged)) {
      if (days === p.days) days = { ...days };
      days[k] = merged;
    }
  }
  return days === p.days ? p : { ...p, days };
}
