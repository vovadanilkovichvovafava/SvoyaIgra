// Награды в конце игры: собираем статистику и решаем, кому что вручить.
//
// Статистика участника (stats[id]) и, для «пальцевых» наград в командной игре, человека (stats['person:' + id]).

const MAX_AWARDS = 15;   // всего
const MAX_PER_PLAYER = 5; // одному участнику: иначе сильный игрок забирает всю церемонию

const blank = () => ({
  fastest: null, slowest: null, buzzes: 0, late: 0, falseStarts: 0, mods: 0, goodMods: 0, badMods: 0,
  right: 0, wrong: 0, streak: 0, bestStreak: 0, wrongStreak: 0, bestWrongStreak: 0, steals: 0, cats: 0,
  maxBet: 0, topRight: 0, topLoss: 0, themes: {}, low: 0, high: 0,
});

// Ответ засчитан или нет. delta — сколько очков это принесло, theme — тема, steal — до него уже кто-то ошибся
function record(st, correct, { delta = 0, theme = null, steal = false } = {}) {
  if (correct) {
    st.right++;
    st.streak++; st.wrongStreak = 0;
    st.bestStreak = Math.max(st.bestStreak, st.streak);
    st.topRight = Math.max(st.topRight, delta);
    if (steal) st.steals++;
    if (theme) st.themes[theme] = (st.themes[theme] || 0) + 1;
  } else {
    st.wrong++;
    st.wrongStreak++; st.streak = 0;
    st.bestWrongStreak = Math.max(st.bestWrongStreak, st.wrongStreak);
    st.topLoss = Math.max(st.topLoss, -delta);
  }
}

const sec = ms => (ms / 1000).toFixed(2).replace('.', ',') + ' с';
const topTheme = st => Object.entries(st.themes).sort((a, b) => b[1] - a[1])[0];
const accuracy = st => Math.round(100 * st.right / (st.right + st.wrong));

// value(статистика, участник) — чем больше, тем лучше; null — не претендует. personal — награда конкретному человеку.
// Порядок — порядок вручения: от шуточных к главным.
const NOMINATIONS = [
  { emoji: '🤦', title: 'Король фальстартов', personal: true, value: s => s.falseStarts || null, detail: s => `Фальстартов: ${s.falseStarts}` },
  { emoji: '🐢', title: 'Золотая черепаха', personal: true, value: s => s.slowest > 1500 ? s.slowest : null, detail: s => `Самое долгое раздумье: ${sec(s.slowest)}` },
  { emoji: '🥈', title: 'Чуть-чуть не успел', personal: true, value: s => s.late || null, detail: s => `Опозданий на кнопку: ${s.late}` },
  { emoji: '🙈', title: 'Смелость города берёт', value: s => s.wrong > 1 ? s.wrong : null, detail: s => `Ошибок: ${s.wrong}. Зато каких!` },
  { emoji: '🕳️', title: 'Чёрная полоса', value: s => s.bestWrongStreak > 2 ? s.bestWrongStreak : null, detail: s => `Ошибок подряд: ${s.bestWrongStreak}` },
  { emoji: '💸', title: 'Самое дорогое «ой»', value: s => s.topLoss || null, detail: s => `Одним ответом минус ${s.topLoss}` },
  { emoji: '🧲', title: 'Магнит для неприятностей', personal: true, value: s => s.badMods || null, detail: s => `Плохих модификаторов: ${s.badMods}` },
  { emoji: '🍀', title: 'Любимчик фортуны', personal: true, value: s => s.goodMods || null, detail: s => `Хороших модификаторов: ${s.goodMods}` },
  { emoji: '🎰', title: 'Не могу пройти мимо', personal: true, value: s => s.mods > 1 ? s.mods : null, detail: s => `Поймано модификаторов: ${s.mods}` },
  { emoji: '🐱', title: 'Главный кошатник', value: s => s.cats || null, detail: s => `Котов в мешке: ${s.cats}` },
  { emoji: '🎲', title: 'Самый рисковый', value: s => s.maxBet || null, detail: s => `Самая большая ставка: ${s.maxBet}` },
  { emoji: '🔨', title: 'Гроза кнопки', personal: true, value: s => s.buzzes > 2 ? s.buzzes : null, detail: s => `Первых нажатий: ${s.buzzes}` },
  { emoji: '⚡', title: 'Самый быстрый палец', personal: true, value: s => s.fastest == null ? null : -s.fastest, detail: s => `Лучшая реакция: ${sec(s.fastest)}` },
  { emoji: '🦊', title: 'Хитрый лис', value: s => s.steals || null, detail: s => `Верных ответов после чужой ошибки: ${s.steals}` },
  { emoji: '🎓', title: 'Профессор одной темы', value: s => { const t = topTheme(s); return t && t[1] > 2 ? t[1] : null; }, detail: s => { const t = topTheme(s); return `«${t[0]}», верных ответов: ${t[1]}`; } },
  { emoji: '🎢', title: 'Камбэк вечера', value: (s, p) => s.low < 0 && p.score > 0 ? p.score - s.low : null, detail: (s, p) => `Путь от ${s.low} до ${p.score}` },
  { emoji: '🔥', title: 'Огненная серия', value: s => s.bestStreak > 2 ? s.bestStreak : null, detail: s => `Верных ответов подряд: ${s.bestStreak}` },
  { emoji: '💎', title: 'Самый дорогой ответ', value: s => s.topRight || null, detail: s => `Одним ответом плюс ${s.topRight}` },
  { emoji: '🎯', title: 'Снайпер', value: s => s.right + s.wrong > 4 ? accuracy(s) : null, detail: s => `Точность: ${accuracy(s)}%` },
  { emoji: '🧠', title: 'Главный знаток', value: s => s.right || null, detail: s => `Верных ответов: ${s.right}` },
];

// Никто не уходит без награды
const CONSOLATION = [
  { emoji: '🛋️', title: 'Душа компании', detail: 'Без вас было бы скучно' },
  { emoji: '🥷', title: 'Тихий омут', detail: 'Знаний полно, но это секрет' },
  { emoji: '👏', title: 'Приз зрительских симпатий', detail: 'Зал аплодирует стоя' },
  { emoji: '🍰', title: 'За стратегический подход к столу', detail: 'Кто-то играл, а кто-то ел' },
  { emoji: '🎭', title: 'За артистизм', detail: 'За уверенное лицо при любом вопросе' },
];

// comps — участники ({id, name, score}), people — люди ({id, name, team}) в командной игре или null
function build(stats, comps, people = null) {
  let list = [];
  for (const n of NOMINATIONS) {
    const personal = n.personal && people;
    const rows = (personal ? people : comps).map(p => {
      const st = stats[(personal ? 'person:' : '') + p.id], v = st ? n.value(st, p) : null;
      return v == null ? null : { p, st, v };
    }).filter(Boolean);
    if (!rows.length) continue;
    const max = Math.max(...rows.map(r => r.v)), top = rows.filter(r => r.v === max);
    if (top.length > 2) continue; // награда для всех сразу — не награда
    list.push({ emoji: n.emoji, title: n.title, names: top.map(r => r.p.name), detail: n.detail(top[0].st, top[0].p), ids: top.map(r => personal ? r.p.team : r.p.id) });
  }
  const count = id => list.filter(a => a.ids.includes(id)).length;
  const perPlayer = comps.length > 2 ? MAX_PER_PLAYER : Infinity;
  // перебор — убираем у того, у кого наград больше всех, начиная с шуточных (сначала те, что не на двоих)
  for (;;) {
    const rich = comps.map(p => p.id).sort((a, b) => count(b) - count(a))[0];
    if (list.length <= MAX_AWARDS && count(rich) <= perPlayer) break;
    const solo = list.findIndex(a => a.ids.length === 1 && a.ids[0] === rich);
    list.splice(solo >= 0 ? solo : Math.max(0, list.findIndex(a => a.ids.includes(rich))), 1);
  }
  const extra = comps.filter(p => !count(p.id)).map((p, i) => {
    const c = CONSOLATION[i % CONSOLATION.length];
    return { ...c, names: [p.name], ids: [p.id] };
  });
  return [...extra, ...list];
}

module.exports = { blank, record, build, NOMINATIONS };
