// Модификаторы: спрятаны в случайных вопросах раунда. Все видят, что модификатор есть,
// но какой — узнаёт только тот, кто первым нажал кнопку. Действует только на него.
//
// good — класс: true — хороший (только поймавшему и только в плюс), false — плохой, null — решает сам поймавший.
// В раунде по одному каждого класса (настраивается в лобби и в паке).
//
// right   — множитель очков за верный ответ
// safe    — за неверный ответ очки не снимаются
// rule    — особое правило ответа; очки не меняет, следит ведущий
// instant — меняет очки сразу, до ответа на вопрос: см. apply()
// pick    — сначала поймавший выбирает столько игроков (кроме себя), потом срабатывает apply()
// token   — остаётся у поймавшего на потом: 'pass' — пропуск вопроса, 'sleep' — пропускает следующий вопрос
// min     — сколько нужно участников, чтобы модификатор имел смысл
// newyear — имя, значок и описание для паков с "modifierTheme": "newyear"; действие то же

const MODS = {
  // хорошие
  gift:    { good: true, instant: true, name: 'Подарок', emoji: '🎁', desc: 'Просто так: +2000 очков',
    newyear: { name: 'Подарок от Деда Мороза', emoji: '🎅', desc: '+2000 очков. Стишок можно не рассказывать' } },
  pass:    { good: true, token: 'pass', name: 'Пропуск', emoji: '🎟️', desc: 'Один любой вопрос можно не отвечать, а очки за него забрать',
    newyear: { name: 'Новогодние каникулы', emoji: '🏖️', desc: 'Один любой вопрос можно не отвечать, а очки забрать. Ты в отпуске' } },
  double:  { good: true, right: 2, name: 'Двойные очки', emoji: '✖️2', desc: 'Верный ответ — ×2 очков',
    newyear: { name: 'Двойной бой курантов', emoji: '🕛', desc: 'Верный ответ — ×2 очков. Загадывай сразу два желания' } },
  safe:    { good: true, safe: true, name: 'Страховка', emoji: '🛟', desc: 'Ошибка ничего не стоит: очки не снимаются',
    newyear: { name: 'Бабушкина шуба', emoji: '🧥', desc: 'Падать мягко: за ошибку очки не снимаются' } },
  approx:  { good: true, rule: true, name: 'Примерно', emoji: '🎯', desc: 'Засчитывается ответ «примерно» — близкий к правильному' },
  // плохие
  fine:    { good: false, instant: true, name: 'Штраф', emoji: '🧾', desc: 'С тебя 1000 очков. Просто так',
    newyear: { name: 'Налог на ёлку', emoji: '🎄', desc: 'С тебя 1000 очков. Ёлка сама себя не нарядит' } },
  sleep:   { good: false, token: 'sleep', min: 2, name: 'Тихий час', emoji: '😴', desc: 'Следующий вопрос ты спишь: кнопка не работает',
    newyear: { name: 'Лицом в оливье', emoji: '🥗', desc: 'Следующий вопрос ты спишь в салате: кнопка не работает' } },
  half:    { good: false, right: 0.5, name: 'Половинка', emoji: '🌗', desc: 'Верный ответ — только половина очков',
    newyear: { name: 'Опять носки', emoji: '🧦', desc: 'Ждал большего? Верный ответ — только половина очков' } },
  letterR: { good: false, rule: true, name: 'Только на «Р»', emoji: '🗣️', desc: 'Отвечать можно только словами на букву «Р»' },
  minus:   { good: false, instant: true, name: 'Плюс на минус', emoji: '➖', desc: 'Твои очки становятся минусом: было +800 — стало −800' },
  // решает поймавший
  swap:    { good: null, instant: true, pick: 1, min: 2, ask: ['с кем меняемся очками?'], name: 'Махнёмся?', emoji: '🔁', desc: 'Выбери любого игрока и поменяйся с ним очками',
    newyear: { name: 'Махнёмся подарками?', emoji: '🔁', desc: 'Выбери любого игрока и поменяйся с ним очками. Чек не сохранился' } },
  robin:   { good: null, instant: true, pick: 2, min: 3, ask: ['у кого отнимаем 500?', 'кому их отдать?'], name: 'Робин Гуд', emoji: '🏹', desc: 'Отними 500 очков у любого игрока и отдай другому. Себе нельзя' },
  share:   { good: null, instant: true, pick: 1, min: 2, ask: ['с кем делишься удачей?'], name: 'На двоих', emoji: '🤝', desc: 'Выбери игрока: вы оба получите по 500 очков',
    newyear: { name: 'Тайный Санта', emoji: '🤫', desc: 'Выбери, кому дарить: вы оба получите по 500 очков. Уже не тайный' } },
  snowball:{ good: null, instant: true, pick: 1, min: 2, ask: ['в кого кидаем?'], name: 'Подножка', emoji: '🍌', desc: 'Выбери игрока: он потеряет 500 очков',
    newyear: { name: 'Снежок', emoji: '❄️', desc: 'Кинь в любого игрока: он потеряет 500 очков' } },
};

const round10 = n => Math.round(n / 10) * 10;

// Раскладывает модификаторы по раунду: заданные в паке + случайные в обычных вопросах.
// count — сколько положительных+отрицательных (их всегда поровну), neutral — сколько нейтральных сверху.
// players — сколько участников: кому не хватает игроков (см. min), те не выпадают.
// used — модификаторы, которые уже сыграли или сгорели в этой игре: они больше не выпадают. В раунде все разные.
// seen — уже лежали в прошлых раундах или сыграли в прошлой игре: берём их, только если других не осталось.
// В паке у вопроса можно указать "modifier": "<id>" | "random" | "none".
// У раунда можно задать точный список "modifiers": ["double", "minus"] — тогда count и neutral не используются.
// Возвращает { "t:i": modId }
function assignRound(round, count, neutral = 0, used = [], players = Infinity, seen = []) {
  const fits = id => MODS[id] && !used.includes(id) && (MODS[id].min || 1) <= players;
  if (Array.isArray(round.modifiers)) return assignListed(round, listed(round.modifiers, fits, seen));
  const out = {}, free = [];
  round.themes.forEach((t, ti) => t.questions.forEach((q, qi) => {
    const key = `${ti}:${qi}`;
    if (fits(q.modifier) && !Object.values(out).includes(q.modifier)) out[key] = q.modifier;
    else if (q.modifier === 'random') free.unshift(key); // «random» из пака занимаем в первую очередь
    else if ((q.type || 'normal') === 'normal' && q.modifier !== 'none') free.push(key);
  }));
  const fixed = Object.values(out);
  const has = g => fixed.filter(id => MODS[id].good === g).length;
  // что ещё можно выдать: не пойманные раньше и не занятые в этом раунде
  const pool = g => Object.keys(MODS).filter(id => MODS[id].good === g && fits(id) && !fixed.includes(id))
    .sort(() => Math.random() - 0.5).sort((a, b) => seen.includes(a) - seen.includes(b));
  const goodPool = pool(true), badPool = pool(false), neutralPool = pool(null);
  // поровну: итоговое число положительных = отрицательных, насколько хватает оставшихся
  const target = Math.min(Math.max(Math.round(count / 2), has(true), has(false)), has(true) + goodPool.length, has(false) + badPool.length);
  const kinds = [
    ...goodPool.slice(0, Math.max(0, target - has(true))),
    ...badPool.slice(0, Math.max(0, target - has(false))),
    ...neutralPool.slice(0, Math.max(0, neutral - has(null))),
  ];
  // «random» из пака стоят в начале free, остальные ячейки — случайные
  const forced = free.filter(k => round.themes[k.split(':')[0]].questions[k.split(':')[1]].modifier === 'random');
  const rest = free.filter(k => !forced.includes(k)).sort(() => Math.random() - 0.5);
  const slots = [...forced, ...rest].slice(0, kinds.length);
  kinds.sort(() => Math.random() - 0.5);
  slots.forEach((key, k) => { out[key] = kinds[k]; });
  return out;
}

// Список из пака; те, что не подходят (мало игроков или уже выпадали), заменяются случайными другими
function listed(ids, fits, seen) {
  const spare = Object.keys(MODS).filter(id => fits(id) && !ids.includes(id)).sort(() => Math.random() - 0.5)
    .sort((a, b) => seen.includes(b) - seen.includes(a)); // берём с конца: сначала те, что ещё не лежали
  return ids.map(id => fits(id) ? id : spare.pop()).filter(Boolean);
}

// Точный список модификаторов раунда — в случайные обычные вопросы
function assignListed(round, ids) {
  const free = [];
  round.themes.forEach((t, ti) => t.questions.forEach((q, qi) => {
    if ((q.type || 'normal') === 'normal' && q.modifier !== 'none') free.push(`${ti}:${qi}`);
  }));
  free.sort(() => Math.random() - 0.5);
  return Object.fromEntries(ids.slice(0, free.length).map((id, k) => [free[k], id]));
}

// Сколько очков получит/потеряет игрок за ответ
function judgeDelta(modId, value, correct) {
  const m = MODS[modId] || {};
  if (!correct) return m.safe ? 0 : -value;
  return round10(value * (m.right ?? 1));
}

// Мгновенные модификаторы: меняют очки сразу, до ответа.
// me — кто поймал, picks — выбранные игроки по порядку (robin: у кого отнять, кому отдать).
function apply(modId, me, picks = []) {
  switch (modId) {
    case 'gift': me.score += 2000; break;
    case 'fine': me.score -= 1000; break;
    case 'minus': me.score = -Math.abs(me.score); break;
    case 'swap': [me.score, picks[0].score] = [picks[0].score, me.score]; break;
    case 'robin': picks[0].score -= 500; picks[1].score += 500; break;
    case 'share': me.score += 500; picks[0].score += 500; break;
    case 'snowball': picks[0].score -= 500; break;
  }
}

// Для клиентов: только описание, с учётом оформления пака
const publicList = theme => Object.fromEntries(Object.entries(MODS).map(([id, m]) => {
  const { name, emoji, desc } = m[theme] || m;
  return [id, { name, emoji, desc, good: m.good, ask: m.ask, rule: !!m.rule, instant: !!(m.instant || m.token) }];
}));

module.exports = { MODS, publicList, assignRound, judgeDelta, apply };
