#!/usr/bin/env node
// Читает data/*.yaml, валидирует, нормализует и собирает src/generated/deck.json.
// Запускается автоматически перед dev и build; `npm run check` — только валидация.

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { slugify, normalize } from '../src/lib/greek.mjs';
import {
  ARTICLES as CASE_ARTICLES, adjectiveForms, conjugatePresent, declineNoun,
  feminineAccusativeArticle, futurePersons, imperfectForm, pastPersons, simpleFuture, withoutPlural,
} from './morphology.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = join(ROOT, 'data');
const OUT_FILE = join(ROOT, 'src/generated/deck.json');

const CHECK_ONLY = process.argv.includes('--check');

const POS = ['noun', 'verb', 'adj', 'adv', 'phrase', 'prep', 'pron', 'num', 'conj', 'other'];
const ARTICLES = ['ο', 'η', 'το', 'οι', 'τα'];

/**
 * Тема, в которую попадает каждый глагол, где бы он ни был записан.
 * Глагол из «Ресторана» учится и там, и среди глаголов — так их можно
 * повторить все разом, не выискивая по урокам.
 */
const VERB_TOPIC = 'Базовые глаголы';

/** Прошедшие времена: в yaml — 1 л. ед. ч. строкой или все шесть лиц списком. */
const PAST_TENSES = { imperfect: 'παρατατικός', aorist: 'αόριστος' };

/**
 * Клетки, вытянутые из Викисловаря скриптом fetch-declensions.mjs.
 * Используются только там, где правило отказалось выводить форму, и уступают
 * ручному ключу `cases` в yaml. Порядок приоритета: руками > Викисловарь > правила.
 */
function loadWiktionary() {
  const path = join(DATA_DIR, 'declensions.wiktionary.json');
  try {
    return JSON.parse(readFileSync(path, 'utf8')).cells ?? {};
  } catch {
    return {};
  }
}
const WIKTIONARY = loadWiktionary();

/**
 * В каких уроках учебника встречается слово: id → коды. Взято из указателя
 * учебника (pdf). Отдельный файл, а не поле в yaml, потому что покрывает почти
 * весь словарь разом; новому слову урок можно вписать и ключом `lessons` —
 * он главнее.
 *
 * «1»…«25» — уроки, «K1»…«K3» — тексты для чтения, «P1»…«P3» — традиции.
 */
const LESSON_CODE = /^(?:[1-9]|1\d|2[0-5]|[KP][1-3])$/;
const lessonRank = (c) => (/^\d/.test(c) ? Number(c) : (c[0] === 'K' ? 100 : 200) + Number(c[1]));
const LESSONS_FILE = 'lessons.json';
let LESSONS = {};
try {
  LESSONS = JSON.parse(readFileSync(join(DATA_DIR, LESSONS_FILE), 'utf8'));
} catch (e) {
  // Без файла словарь рабочий, но фильтр по урокам пуст — молчать об этом нельзя.
  console.warn(`  ! ${LESSONS_FILE}: не читается — ${e.message}`);
}
let fromWiktionary = 0;

const errors = [];
const warnings = [];
const derived = { verb: 0, adj: 0, noun: 0 };
const mismatches = [];
const declensionGaps = new Map();
const gapWords = [];
const noAorist = [];

function err(file, word, msg) {
  errors.push(`${file}${word ? ` [${word}]` : ''}: ${msg}`);
}
function warn(file, word, msg) {
  warnings.push(`${file}${word ? ` [${word}]` : ''}: ${msg}`);
}

function loadFiles() {
  let files;
  try {
    files = readdirSync(DATA_DIR).filter((f) => /\.ya?ml$/.test(f)).sort();
  } catch {
    return [];
  }
  return files.map((f) => {
    const raw = readFileSync(join(DATA_DIR, f), 'utf8');
    let doc;
    try {
      doc = parse(raw);
    } catch (e) {
      err(f, null, `не парсится YAML — ${e.message}`);
      return null;
    }
    return { file: f, doc };
  }).filter(Boolean);
}

function buildWord(file, topic, lesson, raw, index) {
  const where = raw?.el ?? `#${index + 1}`;

  if (!raw || typeof raw !== 'object') {
    err(file, where, 'запись должна быть объектом с полями el/ru');
    return null;
  }
  if (!raw.el || typeof raw.el !== 'string') {
    err(file, where, 'нет обязательного поля el (греческое слово)');
    return null;
  }
  if (!raw.ru || typeof raw.ru !== 'string') {
    err(file, where, 'нет обязательного поля ru (перевод)');
    return null;
  }

  const pos = raw.pos ?? 'other';
  if (!POS.includes(pos)) {
    err(file, where, `неизвестное pos: "${pos}". Допустимо: ${POS.join(', ')}`);
    return null;
  }

  const el = raw.el.trim();
  let article = raw.article?.trim();

  // Артикль часто пишут слитно со словом — вытаскиваем его в отдельное поле.
  const inline = el.match(/^(ο|η|το|οι|τα)\s+(.+)$/);
  let stem = el;
  if (inline && pos === 'noun') {
    article = article ?? inline[1];
    stem = inline[2];
  }

  if (pos === 'noun') {
    if (!article) {
      warn(file, el, 'существительное без артикля — род не выучится, добавь article: ο|η|το');
    } else if (!ARTICLES.includes(article)) {
      err(file, el, `артикль "${article}" не из списка ${ARTICLES.join('/')}`);
      return null;
    }
  } else if (article) {
    warn(file, el, `article задан для pos: ${pos} — игнорирую`);
    article = undefined;
  }

  const display = article ? `${article} ${stem}` : stem;

  const forms = {};
  const f = raw.forms ?? {};
  if (f.plural) forms.plural = String(f.plural).trim();
  if (f.genitive) forms.genitive = String(f.genitive).trim();
  if (f.present) {
    if (!Array.isArray(f.present) || f.present.length !== 6) {
      err(file, el, 'forms.present должен быть списком из 6 форм: εγώ, εσύ, αυτός, εμείς, εσείς, αυτοί');
      return null;
    }
    forms.present = f.present.map((x) => String(x).trim());
  }
  if (f.gender) {
    if (!Array.isArray(f.gender) || f.gender.length !== 3) {
      err(file, el, 'forms.gender должен быть списком из 3 форм: мужской, женский, средний');
      return null;
    }
    forms.gender = f.gender.map((x) => String(x).trim());
  }
  if (f.past) forms.past = String(f.past).trim();
  for (const key of [...Object.keys(PAST_TENSES), 'future']) {
    if (f[key] == null) continue;
    if (Array.isArray(f[key])) {
      if (f[key].length !== 6) {
        err(file, el, `forms.${key} — либо одна форма (1 л. ед. ч.), либо список из 6 лиц`);
        return null;
      }
      forms[key] = f[key].map((x) => String(x).trim());
    } else {
      forms[key] = String(f[key]).trim();
    }
  }

  if (raw.topics != null && !Array.isArray(raw.topics)) {
    err(file, el, 'topics — список дополнительных тем: topics: [Неправильные глаголы]');
    return null;
  }
  const topics = [...new Set([
    topic,
    ...(raw.topics ?? []).map((t) => String(t).trim()),
    ...(pos === 'verb' ? [VERB_TOPIC] : []),
  ])];

  // Идентификатор — транслит без ударений, а в нём η, ι и υ сливаются в «i»/«y»:
  // τάξη и ταξί оба дают taxi. Сменить транслит нельзя — обнулится прогресс
  // у всех слов, поэтому новому слову при столкновении id задаётся руками.
  let id = `${slugify(stem)}:${pos}`;
  if (raw.id != null) {
    const custom = String(raw.id).trim();
    if (!/^[a-z0-9-]+$/.test(custom)) {
      err(file, el, `id — латиница, цифры и дефис, без части речи: id: taksi (получено «${raw.id}»)`);
      return null;
    }
    id = `${custom}:${pos}`;
  }

  // number: singular — у слова нет множественного числа: названия стран,
  // городов, мест. Правило его построит («οι Ελλάδες»), а спрашивать такое
  // в упражнении на падежи нельзя.
  let singular = false;
  if (raw.number != null) {
    if (raw.number !== 'singular') {
      err(file, el, `number: «${raw.number}» — допустимо только number: singular`);
      return null;
    }
    if (pos !== 'noun') {
      err(file, el, `number: singular бывает только у существительных, а тут pos: ${pos}`);
      return null;
    }
    if (forms.plural) {
      err(file, el, 'number: singular и forms.plural противоречат друг другу — оставь одно');
      return null;
    }
    singular = true;
  }

  const lessons = (raw.lessons != null ? [raw.lessons].flat() : LESSONS[id] ?? []).map(String);
  const badLesson = lessons.find((c) => !LESSON_CODE.test(c));
  if (badLesson) {
    err(file, el, `урок «${badLesson}»: допустимы 1–25, K1–K3 (тексты), P1–P3 (традиции)`);
    return null;
  }

  const irregular = raw.irregular === true;
  const declension = applyMorphology(
    file, el, stem, display, pos, article, forms, irregular, raw.cases, id, singular,
  );

  if (raw.example && !raw.example.includes(' ')) {
    warn(file, el, 'example выглядит как одно слово — для cloze нужно предложение');
  }
  if (raw.example && !containsWord(raw.example, stem)) {
    warn(file, el, 'example не содержит само слово — упражнение «пропуск» будет пропущено');
  }

  return {
    id,
    el: stem,
    article,
    display,
    ru: raw.ru.trim(),
    pos,
    forms: Object.keys(forms).length ? forms : undefined,
    declension,
    number: singular ? 'singular' : undefined,
    irregular: irregular || undefined,
    example: raw.example?.trim(),
    exampleRu: raw.exampleRu?.trim(),
    note: raw.note?.trim(),
    topic,
    topics,
    lesson,
    lessons: lessons.length ? lessons : undefined,
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
  };
}

/**
 * Сверяет формы, записанные вручную, с регулярными парадигмами.
 *
 * Правила не заменяют человека: неправильные слова им не по зубам, и для них
 * есть флаг `irregular: true`. Смысл в другом — ни одно расхождение между
 * человеком и правилом не должно пройти незамеченным. Либо это опечатка,
 * либо слово действительно исключение, и это признаётся явно.
 *
 * Где форм нет вовсе, а правило применимо — форма подставляется,
 * чтобы не писать руками предсказуемое.
 */
function applyMorphology(file, el, stem, display, pos, article, forms, irregular, manualCases, wordId, singular) {
  const check = (key, expected, actual, kind) => {
    if (!expected) return;
    if (!actual) {
      forms[key] = expected;
      derived[kind]++;
      return;
    }
    const same = Array.isArray(expected)
      ? expected.length === actual.length && expected.every((v, i) => v === actual[i])
      : expected === actual;
    if (same || irregular) return;
    mismatches.push(
      `${file} [${el}]: ${key} — по правилу «${[expected].flat().join(' · ')}», ` +
      `в файле «${[actual].flat().join(' · ')}». Опечатка? Если слово неправильное, добавь irregular: true`,
    );
  };

  if (pos === 'verb') {
    const r = conjugatePresent(el);
    if (r.forms) check('present', r.forms, forms.present, 'verb');
    else if (!forms.present && !irregular) {
      warn(file, el, `спряжение не выведено: ${r.skip}`);
    }
    // Εξακολουθητικός μέλλοντας — «θα» плюс настоящее, тут выводить нечего.
    if (forms.present) forms.futureCont = forms.present.map((p) => `θα ${p}`);

    // Παρατατικός сверяется с правилом по 1 л. ед. ч.; полный список из шести
    // лиц пишется только у исключений и берётся как есть.
    const imp = imperfectForm(el);
    const manualImp = [forms.imperfect].flat()[0];
    if (imp.form && !manualImp) {
      forms.imperfect = imp.form;
      derived.verb++;
    } else if (imp.form && manualImp !== imp.form && !irregular) {
      mismatches.push(
        `${file} [${el}]: imperfect — по правилу «${imp.form}», в файле «${manualImp}». ` +
        'Опечатка? Если слово неправильное, добавь irregular: true',
      );
    } else if (!imp.form && !manualImp) {
      warn(file, el, `παρατατικός не выведен: ${imp.skip} — впиши forms.imperfect`);
    }

    // Αόριστος правилом не выводится: основа меняется по-разному
    // (γράφω → έγραψα, παίζω → έπαιξα, αγοράζω → αγόρασα), а это и есть
    // то, что учат. Он всегда вписывается руками.
    if (!forms.aorist) noAorist.push(el);

    // Στιγμιαίος μέλλοντας строится от аориста (άρχισα → θα αρχίσω) и
    // сверяется с правилом, как παρατατικός. Сильные аористы (είδα → δω,
    // πήγα → πάω) пишутся руками: forms.future, 1 л. ед. ч. или 6 лиц.
    const aorist1 = [forms.aorist].flat()[0];
    const fut = aorist1 ? simpleFuture(aorist1, el) : { skip: 'нет аориста' };
    const manualFut = [forms.future].flat()[0]?.replace(/^θα\s+/, '');
    if (fut.form && !manualFut) {
      forms.future = fut.form;
      derived.verb++;
    } else if (fut.form && manualFut !== fut.form && !irregular) {
      mismatches.push(
        `${file} [${el}]: future — по правилу «θα ${fut.form}», в файле «θα ${manualFut}». ` +
        'Опечатка? Если слово неправильное, добавь irregular: true',
      );
    } else if (!fut.form && !manualFut && aorist1) {
      warn(file, el, `στιγμιαίος μέλλοντας не выведен: ${fut.skip} — впиши forms.future`);
    }
    if (typeof forms.future === 'string') {
      const p = futurePersons(forms.future);
      if (p.skip) {
        err(file, el, `forms.future «${forms.future}»: ${p.skip}`);
        delete forms.future;
      } else {
        forms.future = p.forms;
      }
    }
    if (forms.future) forms.future = forms.future.map((x) => (x.startsWith('θα ') ? x : `θα ${x}`));

    for (const key of Object.keys(PAST_TENSES)) {
      if (typeof forms[key] !== 'string') continue;
      const p = pastPersons(forms[key], el);
      if (p.skip) {
        err(file, el, `forms.${key} «${forms[key]}»: ${p.skip}`);
        delete forms[key];
      } else {
        forms[key] = p.forms;
      }
    }
    return;
  }

  if (pos === 'adj') {
    const r = adjectiveForms(el);
    if (r.forms) check('gender', r.forms, forms.gender, 'adj');
    else if (!forms.gender && !irregular) {
      warn(file, el, `формы по родам не выведены: ${r.skip}`);
    }
    return;
  }

  if (pos === 'noun' && article) {
    const r = declineNoun(stem, article);
    if (!r.table) {
      // Отказ правила не отменяет того, что вписано руками и найдено
      // в Викисловаре: порядок источников — руками, Викисловарь, правила,
      // и первые два работают сами по себе. Раньше здесь терялось всё:
      // у словосочетаний ключ cases: молча ни на что не влиял.
      if (manualCases || WIKTIONARY[wordId]) {
        return buildDeclension(file, el, display, r, article, manualCases, WIKTIONARY[wordId], singular);
      }
      if (!forms.plural && !irregular) warn(file, el, `склонение не выведено: ${r.skip}`);
      return undefined;
    }
    // Иначе выведенное «οι Ελλάδες» попало бы в forms.plural и в список слов
    if (!singular) check('plural', r.table.nom[1], forms.plural, 'noun');
    return buildDeclension(file, el, display, r, article, manualCases, WIKTIONARY[wordId], singular);
  }
  return undefined;
}

const CASES = ['nom', 'gen', 'acc', 'voc'];

/**
 * Собирает падежную таблицу уже вместе с артиклями. Артикль меняется по
 * падежам не меньше самого слова (ο → τον → του), и учить их порознь
 * бессмысленно — поэтому в данных они склеены.
 *
 * Клетки, которые правилами не выводятся, остаются null. Их можно заполнить
 * вручную через ключ `cases` в yaml — он же перекрывает выведенное.
 */
function buildDeclension(file, el, display, r, article, manualCases, wiktionary, singular) {
  const arts = CASE_ARTICLES[r.gender];
  // Правило могло отказаться целиком — тогда выведенных клеток просто нет,
  // а руками вписанные и найденные в Викисловаре остаются на своих местах.
  const table = r.table ?? { nom: [], gen: [], acc: [], voc: [] };
  const out = {};

  for (const c of CASES) {
    out[c] = [0, 1].map((num) => {
      const manual = manualCases?.[c]?.[num];
      if (manual) return String(manual).trim();

      const form = table[c][num];
      if (form) {
        let art = arts[c][num];
        // «την» теряет -ν перед мягкими согласными: την πόρτα, но τη μέρα.
        if (art === 'την') art = feminineAccusativeArticle(form);
        return art ? `${art} ${form}` : form;
      }

      // Правило отказалось — берём форму из Викисловаря, если она найдена.
      const wik = wiktionary?.[c]?.[num];
      if (wik) { fromWiktionary++; return wik; }
      return null;
    });
  }

  // Именительный единственного — это сама словарная форма, гадать тут не о чем.
  // Нужно там, где правило отказалось, а Викисловарь дал одни косвенные падежи:
  // у «το κρέας» нашлось «του κρέατος», а сам заголовок остался пустым.
  if (!out.nom[0]) out.nom[0] = display;

  // Звательный во множественном числе всегда совпадает с именительным, только
  // без артикля. Выводим его из итоговой формы, а не из правила: иначе слова
  // с руками вписанным множественным (οι πόλεις) остаются без звательного.
  if (!out.voc[1] && out.nom[1]) {
    out.voc[1] = out.nom[1].replace(/^(οι|τα)\s+/, '');
  }

  // Множественного у слова нет — отсутствие формы тут не пробел, а факт,
  // поэтому и в счёт пустых клеток не идёт.
  const result = singular ? withoutPlural(out) : out;

  if (manualCases) {
    const unknown = Object.keys(manualCases).filter((k) => !CASES.includes(k));
    if (unknown.length) {
      warn(file, el, `в cases неизвестные падежи: ${unknown.join(', ')} (нужны nom/gen/acc/voc)`);
    }
  }
  for (const c of CASES) {
    for (const num of singular ? [0] : [0, 1]) {
      if (result[c][num]) continue;
      const key = `${c}${num}`;
      declensionGaps.set(key, (declensionGaps.get(key) ?? 0) + 1);
      gapWords.push(`${article} ${el}`);
    }
  }

  return result;
}

// Грубая проверка вхождения: греческие слова в примере склоняются,
// поэтому сверяем по общей основе (без последних двух букв окончания).
function containsWord(sentence, word) {
  const stem = normalize(word).slice(0, Math.max(3, normalize(word).length - 2));
  return normalize(sentence).includes(stem);
}

/**
 * Ищет слова, которые невозможно различить по вопросу.
 *
 * На карточке RU→EL и в подсказке к пропуску видно только перевод. Если весь
 * перевод одного слова целиком входит в перевод другого — «разведённый»
 * против «разведённый, расставшийся», — вопрос допускает два ответа,
 * и правильный из них засчитается ошибкой.
 *
 * Уточнение в скобках считается частью варианта: «перец (овощ)» и «перец
 * (специя)» уже разведены, а «магазин» и «магазин, лавка» — ещё нет.
 */
function ambiguousTranslations(words) {
  const variants = (w) => new Set(
    w.ru.split(/[,;]/).map((v) => v.trim().toLowerCase().replace(/ё/g, 'е')).filter(Boolean),
  );
  const sets = words.map((w) => ({ w, v: variants(w) }));
  const pairs = [];
  for (const a of sets) {
    for (const b of sets) {
      if (a.w === b.w) continue;
      if (![...a.v].every((v) => b.v.has(v))) continue;
      // При полном совпадении наборов пара нашлась бы дважды — оставляем одну
      if (a.v.size === b.v.size && a.w.id > b.w.id) continue;
      pairs.push([a.w, b.w]);
    }
  }
  return pairs;
}

function main() {
  const docs = loadFiles();
  if (!docs.length) {
    console.error('✗ В data/ нет ни одного .yaml файла');
    process.exit(1);
  }

  const words = [];
  const seen = new Map();

  for (const { file, doc } of docs) {
    if (!doc || !Array.isArray(doc.words)) {
      err(file, null, 'ожидается ключ words со списком слов');
      continue;
    }
    const topic = doc.topic?.trim() || basename(file, '.yaml');
    const lesson = doc.lesson != null ? String(doc.lesson) : undefined;

    doc.words.forEach((raw, i) => {
      const w = buildWord(file, topic, lesson, raw, i);
      if (!w) return;
      const prev = seen.get(w.id);
      if (prev && prev.display !== w.display) {
        // Разные слова с одним id: второе молча вытеснило бы первое вместе
        // с его прогрессом. Так ταξί однажды спрятало τάξη.
        err(
          file, w.el,
          `тот же идентификатор ${w.id}, что у ${prev.display} из ${prev.file}. ` +
          'Это разные слова — новому впиши свой id: (например, id: taksi), у старого не меняй',
        );
        return;
      }
      if (prev) {
        warn(file, w.el, `дубль слова из ${prev.file} (тема «${prev.topic}») — оставляю первое`);
        return;
      }
      seen.set(w.id, { file, topic, display: w.display });
      words.push(w);
    });
  }

  // Сменился id или слово удалили — привязка молча пропала бы.
  for (const id of Object.keys(LESSONS)) {
    if (!seen.has(id)) warn(LESSONS_FILE, id, 'такого слова в словаре нет');
  }

  for (const [a, b] of ambiguousTranslations(words)) {
    warn(
      seen.get(a.id).file, a.el,
      `перевод «${a.ru}» не отличить от ${b.el} «${b.ru}» — по вопросу подойдут оба. ` +
      'Разведи уточнением в скобках',
    );
  }

  for (const w of warnings) console.warn(`  ! ${w}`);
  if (mismatches.length) {
    console.warn('\n  Расхождения с правилами словоизменения:');
    for (const m of mismatches) console.warn(`  ⚠ ${m}`);
    console.warn('');
  }
  if (errors.length) {
    console.error(`\n✗ Ошибок: ${errors.length}`);
    for (const e of errors) console.error(`  ✗ ${e}`);
    process.exit(1);
  }

  // Сначала темы файлов по порядку, затем дополнительные, вроде «Неправильных глаголов».
  const topics = [...new Set([...words.map((w) => w.topic), ...words.flatMap((w) => w.topics)])];
  const lessons = [...new Set(words.flatMap((w) => w.lessons ?? []))]
    .sort((a, b) => lessonRank(a) - lessonRank(b));
  const deck = { version: 1, builtFrom: docs.map((d) => d.file), topics, lessons, words };

  if (!CHECK_ONLY) {
    mkdirSync(dirname(OUT_FILE), { recursive: true });
    writeFileSync(OUT_FILE, JSON.stringify(deck, null, 2) + '\n');
  }

  const withExample = words.filter((w) => w.example).length;
  const withForms = words.filter((w) => w.forms).length;
  const autoTotal = derived.verb + derived.adj + derived.noun;
  console.log(
    `✓ ${words.length} слов · ${topics.length} тем · ${withExample} с примером · ${withForms} с формами` +
    (warnings.length ? ` · предупреждений: ${warnings.length}` : ''),
  );
  if (autoTotal) {
    console.log(
      `  формы выведены по правилам: ${autoTotal} ` +
      `(глаголов ${derived.verb}, прилагательных ${derived.adj}, существительных ${derived.noun})`,
    );
  }
  if (mismatches.length) {
    console.log(`  расхождений с правилами: ${mismatches.length} — см. выше`);
  }
  const withLesson = words.filter((w) => w.lessons).length;
  console.log(`  привязано к урокам: ${withLesson}, своих слов: ${words.length - withLesson}`);
  const verbs = words.filter((w) => w.pos === 'verb').length;
  if (verbs) {
    console.log(
      `  глаголов: ${verbs}, с аористом: ${verbs - noAorist.length}` +
      (noAorist.length ? ` (без него: ${noAorist.join(', ')})` : ''),
    );
  }
  const declined = words.filter((w) => w.declension).length;
  if (declined) console.log(`  склонение построено: ${declined} существительных`);
  if (fromWiktionary) console.log(`  клеток взято из Викисловаря: ${fromWiktionary}`);
  if (declensionGaps.size) {
    const names = { nom: 'им.', gen: 'род.', acc: 'вин.', voc: 'зв.' };
    const total = [...declensionGaps.values()].reduce((a, b) => a + b, 0);
    const unique = new Set(gapWords).size;
    const parts = [...declensionGaps.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `${names[k.slice(0, 3)]} ${k.endsWith('1') ? 'мн.' : 'ед.'} — ${n}`);
    console.log(
      `  пустых клеток склонения: ${total} у ${unique} слов (${parts.join(', ')})\n` +
      '    Это места, где правила нет; заполняются вручную ключом cases: в yaml.',
    );
  }
}

main();
