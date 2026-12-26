// Своя игра — сервер. Вся логика игры живёт здесь, клиенты только показывают состояние.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const Mods = require('./modifiers');
const Awards = require('./awards');
const Auction = require('./auction');

const PORT = Number(process.env.PORT) || 3000;
const ONLINE = process.argv.includes('--online');
const MAX_PLAYERS = 10;  // людей всего — и в обычной игре, и в командах
const MAX_TEAMS = 4;
const FINAL_SECONDS = 60;
const BUZZ_SECONDS = 10;     // сколько ждём нажатия после открытия кнопок, потом — показ ответа
const REVEAL_FX_MS = 6000;   // пока крутится рулетка модификатора, таймер на ответ стоит
const ANSWER_SECONDS = 15;   // таймер на ответ (только показывается, решает ведущий)
const FALSE_START_MS = 1000; // нажал до открытия кнопок — блокировка, как в передаче
const PUBLIC_DIR = path.join(__dirname, 'public');
const PACKS_DIR = path.join(__dirname, 'packs');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg',
  '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
};

// ---------- паки ----------

function listPacks() {
  return fs.readdirSync(PACKS_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory() && fs.existsSync(path.join(PACKS_DIR, d.name, 'pack.json')))
    .map(d => {
      try {
        const p = JSON.parse(fs.readFileSync(path.join(PACKS_DIR, d.name, 'pack.json'), 'utf8'));
        return { id: d.name, title: p.title || d.name };
      } catch (e) {
        return { id: d.name, title: `${d.name} (ошибка в pack.json: ${e.message})`, broken: true };
      }
    });
}

function loadPack(id) {
  const raw = JSON.parse(fs.readFileSync(path.join(PACKS_DIR, id, 'pack.json'), 'utf8'));
  // пути к медиа делаем абсолютными, чтобы клиенту не думать
  const media = v => (v && !/^https?:\/\//.test(v) ? `/packs/${id}/${v}` : v);
  const fixQ = q => ({
    type: 'normal', ...q,
    image: media(q.image), audio: media(q.audio), video: media(q.video),
    answerImage: media(q.answerImage), answerAudio: media(q.answerAudio), answerVideo: media(q.answerVideo),
  });
  raw.rounds = (raw.rounds || []).map(r => ({ ...r, themes: r.themes.map(t => ({ ...t, questions: t.questions.map(fixQ) })) }));
  if (raw.final) raw.final.themes = raw.final.themes.map(t => ({ ...t, question: fixQ(t.question) }));
  if (raw.finale) raw.finale.image = media(raw.finale.image);
  if (raw.finale) raw.finale.audio = media(raw.finale.audio);
  return raw;
}

// ---------- состояние ----------

const packs = listPacks();
const defaultPack = (packs.find(p => p.id === 'birthday' && !p.broken) || packs.find(p => !p.broken) || {}).id;

const S = {
  packId: defaultPack,
  pack: defaultPack ? loadPack(defaultPack) : null,
  hostToken: null,
  phase: 'lobby', // lobby | board | question | final | end
  mode: 'solo',   // solo — каждый сам за себя; teams — команды
  people: [],     // люди: {id, token, name, score, team}
  teams: [],      // команды: {id, name, color, score}
  roundIndex: 0,
  used: {},       // "r:t:i" -> true
  chooser: null,
  q: null,
  final: null,
  mods: {},             // модификаторы текущего раунда: "t:i" -> id
  roundMods: {},        // то же по раундам: вернулись в раунд — модификаторы лежат там же
  ceremony: null,       // вручение наград в конце: { list, step }, см. ceremonyView()
  stats: {},            // статистика участников для наград в конце: id участника -> {...}
  passes: {},           // у кого есть неиспользованный пропуск вопроса: id участника -> true
  sleep: {},            // кто пропускает следующий вопрос: id участника -> true
  seenMods: [],         // лежали на табло в этой игре — в следующих раундах берём другие
  effects: {},          // пойманные модификаторы, ждущие ответа участника: id участника -> modId
  modsPerRound: 2,
  neutralPerRound: 1,
  usedMods: [],          // уже сыгравшие или сгоревшие за игру — больше не выпадают
  mediaOnPhones: ONLINE, // играть музыку/видео прямо на телефонах (нужно, когда игроки не в одной комнате)
};

S.modsPerRound = S.pack?.modifiersPerRound ?? 2;
S.neutralPerRound = S.pack?.neutralModifiersPerRound ?? 1;

const uid = () => crypto.randomBytes(8).toString('hex');

// Ключ ведущего: без него страницу ведущего можно открыть только с этого компьютера
const KEY_FILE = path.join(__dirname, '.host-key');
// На хостинге задаётся переменной окружения HOST_KEY — тогда ключ нужен всегда.
const KEY_FROM_ENV = !!process.env.HOST_KEY;
const HOST_KEY = process.env.HOST_KEY
  || (fs.existsSync(KEY_FILE) ? fs.readFileSync(KEY_FILE, 'utf8').trim() : crypto.randomBytes(4).toString('hex'));
if (!KEY_FROM_ENV) { try { fs.writeFileSync(KEY_FILE, HOST_KEY); } catch {} }
let publicUrl = null; // https://….trycloudflare.com, когда поднят туннель
// Участник игры: в обычном режиме — человек, в командном — команда (у неё общие очки и кнопка)
const comps = () => S.mode === 'teams' ? S.teams.filter(t => S.people.some(p => p.team === t.id)) : S.people;
const comp = id => comps().find(p => p.id === id);
const person = id => S.people.find(p => p.id === id);
// от чьего имени действует человек с этим сокетом
function actor(socket) {
  const p = person(socket.data.personId);
  if (!p) return null;
  return S.mode === 'teams' ? p.team : p.id;
}

const TEAM_PRESETS = [
  { name: 'Красные', color: '#ff4b4b' }, { name: 'Синие', color: '#4b8bff' },
  { name: 'Зелёные', color: '#31d17c' }, { name: 'Жёлтые', color: '#ffc61a' },
];
function setTeamsCount(n) {
  n = Math.max(2, Math.min(MAX_TEAMS, n));
  while (S.teams.length < n) { const k = S.teams.length; S.teams.push({ id: 'team' + (k + 1), ...TEAM_PRESETS[k], score: 0 }); }
  S.teams.length = n;
  for (const p of S.people) if (!S.teams.some(t => t.id === p.team)) p.team = smallestTeam();
}
// разложить всех поровну по командам (по порядку входа)
function rebalance() {
  S.people.forEach((p, k) => { p.team = S.teams[k % S.teams.length].id; });
}
function smallestTeam() {
  return [...S.teams].sort((a, b) => S.people.filter(p => p.team === a.id).length - S.people.filter(p => p.team === b.id).length)[0]?.id;
}
setTeamsCount(2);
const round = () => S.pack?.rounds?.[S.roundIndex];

function roundLeft() {
  const r = round();
  if (!r) return 0;
  let n = 0;
  r.themes.forEach((t, ti) => t.questions.forEach((_, qi) => { if (!S.used[`${S.roundIndex}:${ti}:${qi}`]) n++; }));
  return n;
}

// ---------- что видит каждая роль ----------

function view(role, personId) {
  const host = role === 'host';
  const me = person(personId);
  const playerId = me ? (S.mode === 'teams' ? me.team : me.id) : null; // участник, за которого играет этот человек
  const v = {
    now: Date.now(), modList: Mods.publicList(S.pack?.modifierTheme), passes: S.passes, sleep: S.sleep, modsPerRound: host ? S.modsPerRound : undefined, usedMods: S.usedMods, effects: S.effects, neutralPerRound: host ? S.neutralPerRound : undefined,
    role, you: playerId || null, phase: S.phase, maxPlayers: MAX_PLAYERS, mediaOnPhones: S.mediaOnPhones,
    packs: host && S.phase === 'lobby' ? listPacks() : undefined, packId: S.packId,
    pack: S.pack ? { title: S.pack.title, subtitle: S.pack.subtitle, roundsCount: S.pack.rounds.length, hasFinal: !!S.pack.final } : null,
    mode: S.mode,
    me: me ? { id: me.id, name: me.name, team: me.team } : null,
    players: comps().map(p => ({ id: p.id, name: p.name, score: p.score, online: isOnline(p.id), color: p.color,
      members: S.mode === 'teams' ? S.people.filter(m => m.team === p.id).map(m => m.name) : undefined })),
    people: S.people.map(p => ({ id: p.id, name: p.name, team: p.team, online: personOnline(p.id) })),
    teams: S.teams.map(t => ({ id: t.id, name: t.name, color: t.color })),
    chooser: S.chooser, roundIndex: S.roundIndex, roundLeft: roundLeft(), canUndo: host ? history.length > 0 : undefined,
  };

  const r = round();
  if (r && (S.phase === 'board' || S.phase === 'question')) {
    v.round = {
      name: r.name,
      themes: r.themes.map((t, ti) => ({
        name: t.name,
        cells: t.questions.map((q, qi) => ({ price: q.price, used: !!S.used[`${S.roundIndex}:${ti}:${qi}`], mod: host && !S.usedMods.includes(S.mods[`${ti}:${qi}`]) ? S.mods[`${ti}:${qi}`] : undefined })),
      })),
    };
  }

  if (S.q) {
    const q = S.q;
    const showAnswer = host || q.stage === 'reveal';
    const hideQuestion = !host && (['cat-pick', 'mod-pick'].includes(q.stage) || q.stage === 'stake-bet' || q.stage === 'auction');
    v.q = {
      slept: q.slept,
      t: q.t, i: q.i, theme: q.theme, price: q.price, type: q.type, stage: q.stage, value: q.value,
      target: q.target, answering: q.answering, tried: q.tried, buzzOpenedAt: q.buzzOpenedAt,
      buzzDeadline: q.buzzDeadline, answerDeadline: q.answerDeadline, race: q.race, now: Date.now(),
      text: hideQuestion ? null : q.text,
      image: hideQuestion ? null : q.image, audio: hideQuestion ? null : q.audio, video: hideQuestion ? null : q.video, videoMuted: !!q.videoMuted,
      answer: showAnswer ? q.answer : null,
      answerImage: showAnswer ? q.answerImage : null, answerAudio: showAnswer ? q.answerAudio : null, answerVideo: showAnswer ? q.answerVideo : null,
      comment: showAnswer ? q.comment : null,
      stakeMin: q.stakeMin, stakeMax: q.stakeMax,
      auction: q.auction ? { ...q.auction, limits: q.auction.turn ? Auction.limits(q.auction, comps(), q.auction.turn) : null } : undefined,
      mod: host || q.modOwner ? q.mod : null, modOwner: q.modOwner, picks: q.picks,
      ...(host && q.answering ? previewDeltas(q) : {}),
    };
  }

  if (S.final) {
    const f = S.final;
    const showQ = host || f.stage === 'question' || f.stage === 'reveal';
    const fq = f.chosen != null ? S.pack.final.themes[f.chosen].question : null;
    v.final = {
      stage: f.stage, removed: f.removed, chosen: f.chosen, participants: f.participants, deadline: f.deadline,
      themes: S.pack.final.themes.map(t => t.name),
      question: fq && showQ ? { text: fq.text, image: fq.image, audio: fq.audio, video: fq.video } : null,
      answer: fq && (host || f.stage === 'reveal' && f.participants.every(id => f.judged[id] != null)) ? fq.answer : null,
      answerImage: fq && host ? fq.answerImage : null,
      betDone: Object.fromEntries(f.participants.map(id => [id, f.bets[id] != null])),
      answerDone: Object.fromEntries(f.participants.map(id => [id, f.answers[id] != null])),
      bets: {}, answers: {}, judged: f.judged, opened: f.opened,
    };
    for (const id of f.participants) {
      const mine = id === playerId;
      if (host || mine || f.opened[id]) {
        v.final.bets[id] = f.bets[id] ?? null;
        v.final.answers[id] = f.answers[id] ?? null;
      }
    }
  }

  if (S.phase === 'end') {
    if (S.ceremony && !S.ceremony.done) v.ceremony = ceremonyView(host, playerId);
    else {
      if (S.pack?.finale) v.finale = S.pack.finale;
      v.awards = (S.ceremony?.list || []).map(({ emoji, title, names, detail }) => ({ emoji, title, names, detail }));
    }
  }
  return v;
}

// ---------- сеть ----------

function serveStatic(req, res) {
  const bad = code => { res.writeHead(code); res.end(); };
  let url;
  try { url = decodeURIComponent(req.url.split('?')[0]); } catch { return bad(400); } // боты шлют и битые адреса
  if (url.includes('\0')) return bad(400);
  if (url === '/') url = '/index.html';
  if (['/host', '/screen', '/play'].includes(url)) url += '.html';
  const inPacks = url.startsWith('/packs/');
  const base = inPacks ? PACKS_DIR : PUBLIC_DIR;
  const file = path.normalize(path.join(base, inPacks ? url.slice('/packs'.length) : url));
  if (!file.startsWith(base + path.sep)) return bad(403);
  // из паков отдаём только медиа: в pack.json лежат ответы
  if (inPacks && !/^(image|audio|video)/.test(MIME[path.extname(file).toLowerCase()] || '')) return bad(404);
  const send = opts => fs.createReadStream(file, opts).on('error', () => res.destroy()).pipe(res);
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('Not found'); }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    // Range нужен Safari для аудио/видео
    const range = req.headers.range;
    if (range && /^(audio|video)/.test(type)) {
      const [, s, e] = /^bytes=(\d*)-(\d*)/.exec(range) || [];
      const start = s ? Number(s) : e ? Math.max(0, st.size - Number(e)) : 0; // «-500» — последние 500 байт
      const end = s && e ? Math.min(Number(e), st.size - 1) : st.size - 1;
      if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
      return send({ start, end });
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
    send();
  });
}

// Подключение «с этого компьютера»: локальный адрес и без заголовков прокси/туннеля
function isLocal(socket) {
  if (KEY_FROM_ENV) return false;
  const h = socket.handshake;
  const addr = h.address || '';
  const proxied = h.headers['cf-connecting-ip'] || h.headers['x-forwarded-for'] || h.headers['cf-ray'];
  return !proxied && (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1');
}

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254')) return a.address;
  }
  return 'localhost';
}

const server = http.createServer(async (req, res) => {
  // проверка «жив ли сервер» для хостинга
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  if (req.url.startsWith('/api/join-info')) {
    const lan = `http://${lanAddress()}:${PORT}/play`;
    // на хостинге берём адрес сайта из запроса; дома (localhost) — IP в локальной сети
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const siteUrl = process.env.PUBLIC_URL
      || (host && !/^(localhost|127\.|\[::1\]|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) ? `${proto}://${host}` : null);
    const url = publicUrl ? `${publicUrl}/play` : siteUrl ? `${siteUrl.replace(/\/$/, '')}/play` : lan;
    const qr = await QRCode.toDataURL(url, { margin: 1, width: 360, color: { dark: '#1b1340', light: '#ffffff' } });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ url, lan, qr, online: ONLINE || !!siteUrl, ready: !ONLINE || !!publicUrl }));
  }
  serveStatic(req, res);
});

const io = new Server(server);

function personOnline(id) {
  for (const s of io.sockets.sockets.values()) if (s.data.personId === id) return true;
  return false;
}
// участник в сети: человек — если подключён; команда — если подключён кто-то из неё
function isOnline(compId) {
  if (S.mode === 'teams') return S.people.some(p => p.team === compId && personOnline(p.id));
  return personOnline(compId);
}

function broadcast(event) {
  trackScores();
  for (const s of io.sockets.sockets.values()) {
    if (!s.data.role) continue;
    s.emit('state', view(s.data.role, s.data.personId));
    if (event) s.emit('fx', event);
  }
}

function toast(socket, text) { socket.emit('toast', text); }

// ---------- логика вопроса ----------

// Обычный вопрос ячейки (без открытия)
function makeQuestion(t, i) {
  const r = round(), q = r.themes[t].questions[i];
  return {
    ...q, t, i, theme: r.themes[t].name, value: q.price, tried: [], answering: null, target: null, buzzOpenedAt: null,
    buzzDeadline: null, answerDeadline: null, lock: {}, race: {}, buzzAt: null,
    stage: q.type === 'cat' ? 'cat-pick' : q.type === 'stake' ? 'stake-bet' : q.type === 'auction' ? 'auction' : 'reading',
  };
}

function openQuestion(t, i) {
  const r = round();
  const q = r?.themes[t]?.questions?.[i];
  if (!q || S.used[`${S.roundIndex}:${t}:${i}`]) return;
  snapshot();
  S.phase = 'question';
  const fresh = makeQuestion(t, i);
  // кто спит, пропускает ближайший обычный вопрос: и модификатор в нём, и сам ответ
  if (fresh.type === 'normal') {
    fresh.slept = Object.keys(S.sleep).filter(comp);
    fresh.tried = [...fresh.slept];
    S.sleep = {};
  }
  const modId = S.mods[`${t}:${i}`];
  if (modId && !S.usedMods.includes(modId)) { // выбывший мог остаться лежать в другом раунде
    // ячейка-модификатор: сначала только «МОДИФИКАТОР» и открытые кнопки. Кто первый нажал — забирает его
    // и первым отвечает на вопрос этой ячейки (вопрос лежит в base и до этого никому не показывается)
    S.q = { t, i, type: 'mod', mod: modId, modOwner: null, theme: r.themes[t].name, price: q.price, value: 0,
      text: null, answer: null, slept: fresh.slept, tried: [...fresh.tried], answering: null, lock: {}, race: {}, base: fresh };
    openBuzz(S.q);
    return broadcast({ kind: 'mod-open' });
  }
  S.q = fresh;
  if (q.type === 'auction') S.q.auction = Auction.create(comps(), S.chooser || comps()[0]?.id, q.price);
  if (q.type === 'stake') {
    S.q.stakeMin = q.price;
    stakeTarget(S.q, S.chooser);
  }
  broadcast({ kind: q.type === 'normal' ? 'open' : q.type });
}

// Модификатор никто не взял — он сгорает, вопрос ячейки разыгрывается как обычный
function burnMod() {
  const q = S.q;
  if (!q || q.type !== 'mod') return;
  clearTimeout(buzzTimer);
  retireMod(q.mod);
  S.q = q.base;
  broadcast({ kind: 'mod-burn' });
}

function closeQuestion() {
  if (!S.q) return;
  if (S.q.type === 'mod') retireMod(S.q.mod);
  S.used[`${S.roundIndex}:${S.q.t}:${S.q.i}`] = true;
  S.q = null;
  S.phase = 'board';
}

// Открыть кнопки. Если за BUZZ_SECONDS никто не нажал — показываем ответ.
let buzzTimer = null;
function openBuzz(q) {
  q.stage = 'buzz';
  q.answering = null;
  q.race = {};
  q.buzzOpenedAt = Date.now();
  q.buzzDeadline = q.buzzOpenedAt + BUZZ_SECONDS * 1000;
  clearTimeout(buzzTimer);
  buzzTimer = setTimeout(() => {
    if (S.q !== q || q.stage !== 'buzz') return;
    snapshot();
    if (q.type === 'mod') return burnMod();
    q.stage = 'reveal';
    broadcast({ kind: 'timeout' });
  }, BUZZ_SECONDS * 1000 + 150);
}

function setAnswering(q, id, delay = 0) {
  clearTimeout(buzzTimer);
  q.stage = 'answering';
  q.answering = id;
  q.buzzAt = Date.now();
  q.answerDeadline = q.buzzAt + delay + ANSWER_SECONDS * 1000;
}

// ---------- отмена последнего шага игры ----------

const history = [];
function snapshot() {
  history.push(JSON.stringify({ scores: [...S.people, ...S.teams].map(x => [x.id, x.score]), q: S.q, chooser: S.chooser, used: S.used, phase: S.phase, final: S.final, usedMods: S.usedMods, effects: S.effects, passes: S.passes, sleep: S.sleep,
    roundIndex: S.roundIndex, mods: S.mods, roundMods: S.roundMods, seenMods: S.seenMods, stats: S.stats, ceremony: S.ceremony }));
  if (history.length > 100) history.shift();
}
function undo() {
  const snap = history.pop();
  if (!snap) return false;
  const o = JSON.parse(snap);
  // восстанавливаем очки, но не трогаем список игроков (кто-то мог подключиться)
  const old = new Map(o.scores);
  for (const x of [...S.people, ...S.teams]) if (old.has(x.id)) x.score = old.get(x.id);
  Object.assign(S, { q: o.q, chooser: o.chooser, used: o.used, phase: o.phase, final: o.final, usedMods: o.usedMods || [], effects: o.effects || {}, passes: o.passes || {}, sleep: o.sleep || {},
    roundIndex: o.roundIndex, mods: o.mods, roundMods: o.roundMods, seenMods: o.seenMods, stats: o.stats, ceremony: o.ceremony || null });
  dropGone(); // за это время кого-то могли удалить
  if (S.q && S.q.stage === 'buzz') openBuzz(S.q);
  return true;
}

// Игрока удалили: игра не должна ждать того, кого больше нет
function dropGone() {
  const all = comps(), here = id => !!comp(id);
  if (!here(S.chooser)) S.chooser = all[0]?.id || null;
  if (S.final) S.final.participants = S.final.participants.filter(here);
  const q = S.q;
  if (!q || !all.length) return;
  if (q.stage === 'auction' && !q.auction.order.every(here)) q.auction = Auction.create(all, S.chooser, q.price); // торги заново
  if (q.stage === 'stake-bet' && !here(q.target)) stakeTarget(q, S.chooser);
  if (q.stage === 'mod-pick') {
    if (!here(q.modOwner)) { q.stage = 'reading'; q.mod = q.modOwner = null; }
    else if (all.length <= Mods.MODS[q.mod].pick) setAnswering(q, q.modOwner);
    else if (!q.picks.every(here)) q.picks = [];
  }
  if (q.stage === 'answering' && !here(q.answering)) {
    q.answering = null;
    q.stage = q.type === 'normal' && all.some(p => !q.tried.includes(p.id)) ? 'reading' : 'reveal';
  }
}

// ---------- модификаторы ----------

let roundAt = 0; // когда начался раунд
let playedMods = []; // сыграли в текущей игре — в следующей сначала берём другие
// Модификатор выбыл: до конца игры он больше не выпадет
function retireMod(id) {
  if (!S.usedMods.includes(id)) S.usedMods.push(id);
  if (!playedMods.includes(id)) playedMods.push(id);
}
function assignMods() {
  const r = round();
  if (S.roundMods[S.roundIndex]) { S.mods = S.roundMods[S.roundIndex]; return; }
  S.mods = S.roundMods[S.roundIndex] = r ? Mods.assignRound(r, S.modsPerRound, S.neutralPerRound, S.usedMods, comps().length, S.seenMods) : {};
  S.seenMods.push(...Object.values(S.mods));
}

// Мгновенный модификатор: меняет очки и возвращает, у кого что изменилось — [{ id, from, to }]
function applyMod(q, picks = []) {
  const all = comps(), before = all.map(p => p.score);
  Mods.apply(q.mod, comp(q.modOwner), picks.map(comp));
  return all.map((p, i) => ({ id: p.id, from: before[i], to: p.score })).filter(c => c.from !== c.to);
}

// Поймавший модификатор выбирает игроков по одному. Возвращает текст ошибки или null.
function modPick(id) {
  const q = S.q;
  if (!q || q.stage !== 'mod-pick') return 'Сейчас выбирать не нужно';
  if (id === q.modOwner) return 'Себя выбрать нельзя';
  if (!comp(id) || !comp(q.modOwner) || q.picks.includes(id)) return 'Этого игрока выбрать нельзя';
  snapshot();
  q.picks = [...q.picks, id];
  if (q.picks.length < Mods.MODS[q.mod].pick) { broadcast(); return null; }
  const changes = q.picks.every(comp) ? applyMod(q, q.picks) : [];
  setAnswering(q, q.modOwner, 4000);
  broadcast({ kind: 'mod-apply', id: q.modOwner, mod: q.mod, changes });
  return null;
}

// пойманный модификатор действует на следующий ответ игрока (любой вопрос), потом сгорает
function previewDeltas(q) {
  const eff = S.effects[q.answering];
  return { rightDelta: Mods.judgeDelta(eff, q.value, true), wrongDelta: Mods.judgeDelta(eff, q.value, false) };
}

// ---------- статистика и награды ----------

const stat = id => S.stats[id] || (S.stats[id] = Awards.blank());
// личная статистика человека (для «пальцевых» наград в командной игре)
const pstat = personId => stat('person:' + personId);

// самые низкие и высокие очки за игру — для «Камбэка»
function trackScores() {
  if (!['board', 'question', 'final'].includes(S.phase)) return;
  for (const p of comps()) {
    const st = stat(p.id);
    st.low = Math.min(st.low, p.score);
    st.high = Math.max(st.high, p.score);
  }
}

// ---------- вручение наград ----------
// Каждый клик — шаг: 0 — заставка, дальше по два шага на награду (номинация, победитель), потом — главный приз
// и итоги. Ведущий видит следующую номинацию заранее, остальные — только то, что уже открыто.

function ceremonyView(host, playerId) {
  const c = S.ceremony, n = c.list.length;
  const at = step => {
    if (step < 1) return { kind: 'intro' };
    if (step > 2 * n) return { kind: 'grand' };
    const k = Math.ceil(step / 2) - 1, a = c.list[k], open = step % 2 === 0;
    return { kind: 'award', k, open, emoji: a.emoji, title: a.title,
      ...(open || host ? { names: a.names, detail: a.detail, mine: open && a.ids.includes(playerId) } : {}) };
  };
  return { ...at(c.step), step: c.step, total: n, next: host && c.step <= 2 * n ? at(c.step + 1) : undefined };
}

function ceremonyNext() {
  const c = S.ceremony;
  if (S.phase !== 'end' || !c || c.done || Date.now() - (c.at || 0) < 500) return; // двойной клик — один шаг
  snapshot();
  c.at = Date.now();
  if (c.step > 2 * c.list.length) return ceremonyFinish();
  c.step++;
  const { kind, open } = ceremonyView(false);
  broadcast({ kind: kind === 'grand' ? 'award-grand' : open ? 'award-open' : 'award-title' });
}

function ceremonyFinish() {
  S.ceremony.done = true;
  broadcast({ kind: 'end' });
}

// Пропуск: отвечающий не отвечает, но забирает очки за вопрос. На аукцион и вопрос со ставкой не действует.
function usePass(id) {
  const q = S.q;
  if (!S.passes[id] || !q || q.stage !== 'answering' || q.answering !== id || !['normal', 'cat'].includes(q.type)) return;
  snapshot();
  delete S.passes[id];
  comp(id).score += q.value;
  S.chooser = id;
  q.stage = 'reveal';
  broadcast({ kind: 'right', id });
}

function judge(correct) {
  const q = S.q;
  if (!q || q.stage !== 'answering' || !q.answering) return;
  snapshot();
  const p = comp(q.answering);
  const delta = Mods.judgeDelta(S.effects[q.answering], q.value, correct);
  if (p) p.score += delta;
  delete S.effects[q.answering];
  Awards.record(stat(q.answering), correct, { delta, theme: q.theme, steal: q.tried.some(id => !q.slept?.includes(id)) });
  if (correct) {
    S.chooser = q.answering;
    q.stage = 'reveal';
    return broadcast({ kind: 'right', id: q.answering });
  }
  q.tried.push(q.answering);
  q.answering = null;
  const othersLeft = comps().some(pl => !q.tried.includes(pl.id));
  if (q.type === 'normal' && othersLeft && !q.oneTry) { // oneTry: вопрос «или — или», вторая попытка была бы подарком
    openBuzz(q);
  } else {
    q.stage = 'reveal';
  }
  broadcast({ kind: 'wrong', id: p?.id });
}

// ---------- финал ----------

function startFinal() {
  closeQuestion();
  if (!S.pack.final) return endGame();
  const positive = comps().filter(p => p.score > 0).map(p => p.id);
  S.phase = 'final';
  S.final = {
    stage: 'themes', removed: [], chosen: null,
    participants: positive.length ? positive : comps().map(p => p.id),
    bets: {}, answers: {}, judged: {}, opened: {}, deadline: null,
  };
  if (S.pack.final.themes.length === 1) { S.final.chosen = 0; S.final.stage = 'bets'; }
  broadcast({ kind: 'final' });
}

function endGame() {
  trackScores();
  S.q = null;
  S.phase = 'end';
  const list = Object.values(S.stats).some(st => st.right || st.wrong || st.buzzes) // ни одного ответа — вручать нечего
    ? Awards.build(S.stats, comps(), S.mode === 'teams' ? S.people.filter(p => p.team) : null) : [];
  S.ceremony = { list, step: 0, done: !list.length };
  broadcast({ kind: S.ceremony.done ? 'end' : 'award-start' });
}

// ---------- обработчики ----------

io.on('connection', socket => {
  socket.on('hello', msg => {
    const { role, token, hostToken, hostKey, takeover } = msg || {};
    if (role === 'host') {
      if (!isLocal(socket) && hostKey !== HOST_KEY) return socket.emit('host-denied');
      if (S.hostToken && S.hostToken !== hostToken && !takeover) return socket.emit('host-busy');
      // управление забрали — прежний ведущий больше не управляет
      if (S.hostToken && S.hostToken !== hostToken) {
        for (const s of io.sockets.sockets.values()) if (s !== socket && s.data.role === 'host') { s.data.role = null; s.emit('host-busy'); }
      }
      S.hostToken = hostToken || uid();
      socket.data.role = 'host';
      socket.emit('host-token', S.hostToken);
      socket.emit('host-key', HOST_KEY);
    } else if (role === 'screen') {
      socket.data.role = 'screen';
    } else if (role === 'player') {
      const p = S.people.find(pl => pl.token === token);
      socket.data.role = 'player';
      socket.data.personId = p ? p.id : null;
    }
    broadcast();
  });

  socket.on('join', msg => {
    let { name, token } = msg || {};
    name = String(name || '').trim().slice(0, 20);
    if (!name) return toast(socket, 'Введите имя');
    let p = S.people.find(pl => pl.token === token);
    // потерял телефон / почистил браузер — можно вернуться под тем же именем, если тот игрок не в сети
    if (!p) {
      const same = S.people.find(pl => pl.name.toLowerCase() === name.toLowerCase());
      if (same && !personOnline(same.id)) p = same;
    }
    if (!p) {
      if (S.people.length >= MAX_PLAYERS) return toast(socket, `Уже ${MAX_PLAYERS} игроков — мест нет`);
      if (S.people.some(pl => pl.name.toLowerCase() === name.toLowerCase())) return toast(socket, 'Такое имя уже занято');
      p = { id: uid(), token: token || uid(), name, score: 0, team: smallestTeam() };
      S.people.push(p);
    } else {
      p.name = name;
    }
    socket.data.role = 'player';
    socket.data.personId = p.id;
    socket.emit('player-token', p.token);
    broadcast({ kind: 'join', id: p.id });
  });

  // выбирающий игрок может сам нажать на ячейку у себя на телефоне
  socket.on('pick', msg => {
    const { t, i } = msg || {};
    if (S.phase !== 'board' || !actor(socket) || actor(socket) !== S.chooser) return;
    openQuestion(t, i);
  });

  // в командной игре человек сам выбирает команду в лобби
  socket.on('chooseTeam', teamId => {
    const p = person(socket.data.personId);
    if (!p || S.mode !== 'teams' || S.phase !== 'lobby' || !S.teams.some(t => t.id === teamId)) return;
    p.team = teamId;
    broadcast();
  });

  socket.on('buzz', () => {
    const q = S.q, id = actor(socket), now = Date.now();
    if (!q || !id || q.tried.includes(id)) return;
    if (q.stage === 'reading') {
      // фальстарт: нажал раньше, чем ведущий открыл кнопки
      q.lock[id] = now + FALSE_START_MS;
      stat(id).falseStarts++;
      pstat(socket.data.personId).falseStarts++;
      return socket.emit('false-start', FALSE_START_MS);
    }
    if (q.stage === 'answering' && q.answering !== id && q.race[id] == null && q.type === 'normal') {
      q.race[id] = now - q.buzzAt; // на сколько опоздал — для интереса
      stat(id).late++;
      pstat(socket.data.personId).late++;
      return broadcast();
    }
    if (q.stage !== 'buzz') return;
    if (q.lock[id] > now) return socket.emit('false-start', q.lock[id] - now);
    if (q.type === 'mod') {
      // первый нажавший забирает модификатор
      snapshot();
      clearTimeout(buzzTimer);
      retireMod(q.mod);
      const m = Mods.MODS[q.mod];
      for (const st of [stat(id), pstat(socket.data.personId)]) {
        st.mods++;
        if (m.good === true) st.goodMods++;
        if (m.good === false) st.badMods++;
      }
      // открываем вопрос ячейки: первым отвечает тот, кто забрал модификатор
      const base = q.base;
      base.mod = q.mod;
      base.modOwner = id;
      S.q = base;
      let changes;
      if (m.token) S[m.token === 'pass' ? 'passes' : 'sleep'][id] = true; // пригодится потом
      else if (!m.instant) S.effects[id] = q.mod;                         // сработает на ответе на этот вопрос
      else if (!m.pick) changes = applyMod(base);                         // срабатывает сразу
      else if (comps().length > m.pick) { base.stage = 'mod-pick'; base.picks = []; } // сначала выбирает игроков
      if (base.stage !== 'mod-pick') setAnswering(base, id, REVEAL_FX_MS);
      return broadcast({ kind: 'mod', id, mod: q.mod, changes });
    }
    snapshot();
    const reaction = now - q.buzzOpenedAt;
    for (const st of [stat(id), pstat(socket.data.personId)]) {
      st.buzzes++;
      if (st.fastest == null || reaction < st.fastest) st.fastest = reaction;
      if (reaction > st.slowest) st.slowest = reaction;
    }
    setAnswering(q, id);
    broadcast({ kind: 'buzz', id });
  });

  // награды можно листать и кликом по общему экрану
  socket.on('ceremony-next', () => { if (socket.data.role === 'screen') ceremonyNext(); });

  socket.on('use-pass', () => usePass(actor(socket)));

  socket.on('mod-pick', id => {
    if (!S.q || S.q.stage !== 'mod-pick' || actor(socket) !== S.q.modOwner) return;
    const err = modPick(id);
    if (err) toast(socket, err);
  });

  socket.on('auction', msg => {
    const { action, amount } = msg || {};
    const err = auctionAct(actor(socket), action, amount);
    if (err) toast(socket, err);
  });

  socket.on('stake', amount => {
    const q = S.q;
    if (!q || q.stage !== 'stake-bet' || actor(socket) !== q.target) return;
    setStake(amount);
  });

  socket.on('final-bet', amount => {
    const f = S.final, id = actor(socket);
    if (!f || f.stage !== 'bets' || !f.participants.includes(id)) return;
    const max = Math.max(0, comp(id).score);
    f.bets[id] = Math.max(0, Math.min(max, Math.round(Number(amount) || 0)));
    broadcast({ kind: 'final-bet', id });
  });

  socket.on('final-answer', text => {
    const f = S.final, id = actor(socket);
    if (!f || f.stage !== 'question' || !f.participants.includes(id)) return;
    f.answers[id] = String(text || '').trim().slice(0, 200);
    broadcast({ kind: 'final-answer', id });
  });

  socket.on('host', a => {
    if (socket.data.role !== 'host' || !a) return;
    const q = S.q, f = S.final;
    switch (a.type) {
      case 'mediaOnPhones': S.mediaOnPhones = !!a.on; break;
      case 'mode':
        if (S.phase !== 'lobby' || !['solo', 'teams'].includes(a.mode)) return;
        S.mode = a.mode; history.length = 0;
        if (S.mode === 'teams') rebalance();
        break;
      case 'teamsCount': if (S.phase === 'lobby') { history.length = 0; setTeamsCount(Math.round(Number(a.n) || 2)); rebalance(); } break;
      case 'renameTeam': { const t = S.teams.find(t => t.id === a.id); if (t && a.name) t.name = String(a.name).trim().slice(0, 20) || t.name; break; }
      case 'moveMember': { const p = person(a.id); if (p && S.teams.some(t => t.id === a.team)) p.team = a.team; break; }
      case 'shuffleTeams': {
        if (S.phase !== 'lobby') return;
        const order = [...S.people].sort(() => Math.random() - 0.5);
        order.forEach((p, k) => { p.team = S.teams[k % S.teams.length].id; });
        break;
      }
      case 'neutralPerRound': S.neutralPerRound = Math.max(0, Math.min(5, Math.round(Number(a.n) || 0))); break;
      case 'modsPerRound': S.modsPerRound = Math.max(0, Math.min(10, Math.round((Number(a.n) || 0) / 2) * 2)); break; // чётное: поровну хороших и плохих
      case 'setPack':
        if (S.phase !== 'lobby') return;
        try { S.pack = loadPack(a.id); S.packId = a.id; history.length = 0; S.modsPerRound = S.pack.modifiersPerRound ?? 2; S.neutralPerRound = S.pack.neutralModifiersPerRound ?? 1; } catch (e) { return toast(socket, `Не удалось загрузить пак: ${e.message}`); }
        break;
      case 'start':
        if (!S.pack) return toast(socket, 'Нет пака');
        if (!comps().length) return toast(socket, 'Нет ни одного игрока');
        if (S.mode === 'teams' && comps().length < 2) return toast(socket, 'Нужно хотя бы 2 команды с игроками');
        S.phase = 'board'; S.roundIndex = 0; S.roundMods = {}; roundAt = Date.now(); S.used = {}; S.q = null; S.final = null; history.length = 0; S.usedMods = []; S.effects = {}; S.passes = {}; S.sleep = {}; S.seenMods = playedMods; playedMods = []; S.stats = {}; S.ceremony = null;
        S.people.forEach(p => { p.score = 0; }); S.teams.forEach(t => { t.score = 0; });
        S.chooser = comps()[Math.floor(Math.random() * comps().length)].id;
        assignMods();
        return broadcast({ kind: 'round' });
      case 'kick': // удаляем человека (в командной игре команда остаётся)
        S.people = S.people.filter(p => p.id !== a.id);
        for (const s of io.sockets.sockets.values()) if (s.data.personId === a.id) { s.data.personId = null; s.emit('kicked'); }
        dropGone();
        break;
      case 'score': { const p = comp(a.id); if (p) { snapshot(); p.score += Number(a.delta) || 0; } break; }
      case 'setScore': { const p = comp(a.id); if (p) { snapshot(); p.score = Math.round(Number(a.value) || 0); } break; }
      case 'undo': if (!undo()) return toast(socket, 'Нечего отменять'); break;
      case 'rename': { const p = comp(a.id); if (p && a.name) p.name = String(a.name).slice(0, 20); break; }
      case 'chooser': if (comp(a.id)) S.chooser = a.id; break;
      case 'open': if (S.phase === 'board') return openQuestion(a.t, a.i); return;
      case 'catTarget':
        if (!q || q.stage !== 'cat-pick' || !comp(a.id)) return;
        snapshot(); q.target = a.id; stat(a.id).cats++; setAnswering(q, a.id);
        return broadcast({ kind: 'cat-target', id: a.id });
      case 'modPick': { // ведущий выбирает за игрока
        const err = modPick(a.id);
        if (err) toast(socket, err);
        return;
      }
      case 'modSkip':
        if (!q || q.stage !== 'mod-pick') return;
        snapshot(); setAnswering(q, q.modOwner);
        break;
      case 'auctionAct': { // ведущий ходит за игрока (если у того проблемы с телефоном)
        const err = auctionAct(q?.auction?.turn, a.action, a.amount);
        if (err) toast(socket, err);
        return;
      }
      case 'auctionFinish': {
        if (!q || q.stage !== 'auction') return;
        snapshot();
        const err = Auction.finish(q.auction);
        if (err) { history.pop(); return toast(socket, err); }
        return auctionDone();
      }
      case 'stake':
        if (!q || q.stage !== 'stake-bet') return;
        if (a.target && comp(a.target)) {
          stakeTarget(q, a.target);
          break;
        }
        return setStake(a.amount);
      case 'openBuzz':
        if (!q || (q.stage !== 'reading' && q.stage !== 'answering')) return;
        snapshot(); openBuzz(q);
        return broadcast({ kind: 'buzz-open' });
      case 'judge': return judge(!!a.correct);
      case 'usePass': return usePass(q?.answering);
      case 'reveal': if (!q || q.stage === 'reveal') return; snapshot(); if (q.type === 'mod') return burnMod(); { clearTimeout(buzzTimer); q.stage = 'reveal'; q.answering = null; } return broadcast({ kind: 'reveal' });
      case 'back': if (!q) return; snapshot(); closeQuestion(); break;
      case 'nextRound':
        // второй клик подряд не должен перескочить через раунд
        if (!['board', 'question'].includes(S.phase) || Date.now() - roundAt < 800) return;
        snapshot(); closeQuestion(); roundAt = Date.now();
        if (S.roundIndex + 1 < S.pack.rounds.length) { S.roundIndex++; S.phase = 'board'; assignMods(); return broadcast({ kind: 'round' }); }
        return startFinal();
      case 'prevRound':
        if (S.roundIndex > 0 && ['board', 'question'].includes(S.phase)) { snapshot(); closeQuestion(); S.roundIndex--; S.phase = 'board'; assignMods(); }
        break;
      case 'final': if (!['board', 'question'].includes(S.phase)) return; snapshot(); return startFinal();
      case 'finalRemove': {
        if (!f || f.stage !== 'themes' || f.removed.includes(a.t)) return;
        if (!S.pack.final.themes[a.t]) return;
        snapshot(); f.removed.push(a.t);
        const left = S.pack.final.themes.map((_, i) => i).filter(i => !f.removed.includes(i));
        if (left.length === 1) { f.chosen = left[0]; f.stage = 'bets'; }
        return broadcast({ kind: 'final-remove' });
      }
      case 'finalParticipants':
        if (!f || f.stage !== 'themes' && f.stage !== 'bets') return;
        f.participants = (a.ids || []).filter(id => comp(id));
        break;
      case 'finalBet': {
        if (!f || !f.participants.includes(a.id)) return;
        f.bets[a.id] = Math.max(0, Math.min(comp(a.id)?.score || 0, Math.round(Number(a.amount) || 0)));
        break;
      }
      case 'finalQuestion':
        if (!f || f.stage !== 'bets') return;
        snapshot();
        f.participants.forEach(id => { if (f.bets[id] == null) f.bets[id] = 0; });
        f.stage = 'question'; f.deadline = Date.now() + FINAL_SECONDS * 1000;
        return broadcast({ kind: 'final-question' });
      case 'finalReveal':
        if (!f || f.stage !== 'question') return;
        snapshot(); f.stage = 'reveal';
        return broadcast({ kind: 'reveal' });
      case 'finalOpen': if (f && f.stage === 'reveal') f.opened[a.id] = true; break;
      case 'finalJudge': {
        if (!f || f.stage !== 'reveal' || f.judged[a.id] != null) return;
        const p = comp(a.id); if (!p) return;
        snapshot();
        f.opened[a.id] = true;
        f.judged[a.id] = !!a.correct;
        const delta = (a.correct ? 1 : -1) * (f.bets[a.id] || 0);
        p.score += delta;
        Awards.record(stat(a.id), !!a.correct, { delta });
        stat(a.id).maxBet = Math.max(stat(a.id).maxBet, f.bets[a.id] || 0);
        return broadcast({ kind: a.correct ? 'right' : 'wrong', id: a.id });
      }
      case 'ceremonyNext': return ceremonyNext();
      case 'ceremonySkip': if (S.phase !== 'end' || !S.ceremony || S.ceremony.done) return; snapshot(); return ceremonyFinish();
      case 'end': if (S.phase === 'lobby' || S.phase === 'end') return; snapshot(); return endGame();
      case 'reset':
        snapshot();
        S.roundMods = {}; S.phase = 'lobby'; S.q = null; S.final = null; S.used = {}; S.roundIndex = 0; S.usedMods = []; S.effects = {}; S.passes = {}; S.sleep = {}; S.seenMods = []; S.stats = {}; S.ceremony = null;
        S.people.forEach(p => { p.score = 0; });
        S.teams.forEach(t => { t.score = 0; });
        break;
      default: return;
    }
    broadcast();
  });

  socket.on('disconnect', () => broadcast());
});

function auctionAct(id, action, amount) {
  const q = S.q;
  if (!q || q.stage !== 'auction' || !id) return 'Сейчас не аукцион';
  snapshot();
  const err = Auction.act(q.auction, comps(), id, action, amount);
  if (err) { history.pop(); return err; }
  if (q.auction.done) return auctionDone();
  broadcast({ kind: 'auction-bid' });
  return null;
}

function auctionDone() {
  const q = S.q;
  q.value = q.auction.bet;
  stat(q.auction.leader).maxBet = Math.max(stat(q.auction.leader).maxBet, q.value);
  setAnswering(q, q.auction.leader);
  broadcast({ kind: 'auction-won', id: q.auction.leader });
  return null;
}

function stakeTarget(q, id) {
  q.target = id;
  q.stakeMax = Math.max(q.price, comp(id)?.score || 0);
}

function setStake(amount) {
  const q = S.q;
  snapshot();
  q.value = Math.max(q.stakeMin, Math.min(q.stakeMax, Math.round(Number(amount) || 0)));
  stat(q.target).maxBet = Math.max(stat(q.target).maxBet, q.value);
  setAnswering(q, q.target);
  broadcast({ kind: 'stake-set' });
}

// Последний рубеж: одна непредвиденная ошибка не должна обрывать игру всем
server.on('error', e => { console.error(e.message); process.exit(1); });
process.on('uncaughtException', e => console.error('Ошибка:', e));
process.on('unhandledRejection', e => console.error('Ошибка:', e));

server.listen(PORT, () => { // без адреса: и IPv4, и IPv6 (в Docker localhost бывает ::1)
  const ip = lanAddress();
  console.log(`\n  🎂 Своя игра запущена!\n`);
  console.log(`  Ведущий:      http://localhost:${PORT}/host${KEY_FROM_ENV ? '   (ключ из HOST_KEY)' : ''}`);
  console.log(`  Экран (ТВ):   http://${ip}:${PORT}/screen`);
  console.log(`  Игроки:       http://${ip}:${PORT}/play   (тот же Wi‑Fi)\n`);
  if (!S.pack) console.log('  ⚠️  Не найден ни один пак в папке packs/\n');
  if (ONLINE) startTunnel();
  if (!KEY_FROM_ENV) console.log(`  🔑 Ключ ведущего (нужен, если открываешь /host не с этого компьютера): ${HOST_KEY}\n`);
});

// ---------- публичная ссылка через Cloudflare (бесплатно, без регистрации) ----------

function startTunnel() {
  console.log('  🌍 Создаю публичную ссылку…');
  let proc;
  try {
    proc = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://localhost:${PORT}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    return console.log('  ❌ Не удалось запустить cloudflared:', e.message);
  }
  proc.on('error', e => console.log(`  ❌ cloudflared не найден (${e.message}). Установи: brew install cloudflared`));
  const onData = buf => {
    const m = String(buf).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (!m || publicUrl) return;
    publicUrl = m[0];
    console.log(`\n  🔗 Ссылка для игроков (скинь её всем):\n\n     ${publicUrl}/play\n`);
    console.log(`  🔑 Ведущий с другого устройства: ${publicUrl}/host?key=${HOST_KEY}\n`);
    io.emit('join-info-changed');
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('exit', code => { if (code) console.log(`  ⚠️  Туннель закрылся (код ${code}). Перезапусти: npm run online`); publicUrl = null; io.emit('join-info-changed'); });
  const stop = () => { proc.kill(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

// Хостинг останавливает приложение сигналом SIGTERM — закрываемся аккуратно
if (!ONLINE) {
  process.on('SIGTERM', () => { io.close(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
}
