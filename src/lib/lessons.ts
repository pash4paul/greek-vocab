/**
 * Уроки учебника «Ελληνικά για σας Α1».
 *
 * Коды приходят из data/lessons.json: «1»…«25» — уроки, «K1»…«K3» — тексты
 * для чтения в конце каждой части (Κ в указателе учебника), «P2», «P3» —
 * страницы о традициях (Π). Слово может встречаться в нескольких местах.
 */
import type { Settings, Word } from '../types.ts';

/** Слово, которого нет в указателе учебника: добавлено самостоятельно. */
export const OWN = 'own';

export function wordLessons(word: Word): string[] {
  return word.lessons?.length ? word.lessons : [OWN];
}

/** Подпись для чипа: у урока хватает номера, остальным нужно название. */
export function lessonShort(code: string): string {
  if (code === OWN) return 'Мои слова';
  if (code[0] === 'K') return `Тексты ${code.slice(1)}`;
  if (code[0] === 'P') return `Традиции ${code.slice(1)}`;
  return code;
}

/** Полная подпись — там, где рядом нет слова «урок». */
export function lessonLabel(code: string): string {
  return /^\d+$/.test(code) ? `Урок ${code}` : lessonShort(code);
}

/**
 * Можно ли начинать это слово. Фильтр касается ТОЛЬКО новых слов: повторения
 * уже начатых идут по всем урокам, иначе выученное раньше начнёт забываться.
 * Старый прогресс поля не знает — тогда открыты все уроки.
 */
export function lessonAllowed(word: Word, settings: Settings): boolean {
  const on = settings.enabledLessons ?? [];
  return !on.length || wordLessons(word).some((l) => on.includes(l));
}
