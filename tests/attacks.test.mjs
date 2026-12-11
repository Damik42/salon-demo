// tests/attacks.test.mjs — тесты атак на запись (security-ревью v2 салона).
// Не «работает ли форма», а «что будет, если клиент — злоумышленник со своим скриптом вместо браузера».
// Запуск: npm test   (или: node --test tests/attacks.test.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';

// ---------- Подготовка: фальшивые секреты и подменённый fetch ----------
process.env.TELEGRAM_BOT_TOKEN = '123:SECRET';
process.env.TELEGRAM_CHAT_ID = '-100';
process.env.SITE_URL = 'https://salon.example.kz';
process.env.TURNSTILE_SECRET_KEY = 'real-secret';

const mod = await import('../netlify/functions/appointment.mjs');
const rules = await import('../src/lib/booking-rules.mjs');
const handler = mod.default;

const calls = [];
let tgStatus = 200;
let siteverify = { success: true, hostname: 'salon.example.kz', action: 'appointment' };
let turnstileDown = false;
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), init });
  if (String(url).includes('siteverify')) {
    if (turnstileDown) throw new TypeError('fetch failed');
    return new Response(JSON.stringify(siteverify));
  }
  return new Response('{}', { status: tgStatus });
};
const tgCalls = () => calls.filter((c) => c.url.includes('api.telegram.org'));
const lastTg = () => JSON.parse(tgCalls().at(-1).init.body);

// Невидимые символы собираем кодами, чтобы их было видно в исходнике.
const RLO = String.fromCharCode(0x202e);
const ZWSP = String.fromCharCode(0x200b);

// Ближайшая дата с нужным днём недели (1 = Пн … 7 = Вс), не раньше чем через minDays дней (по UTC — с запасом).
const nextWeekday = (wd, minDays = 2) => {
  const d = new Date(Date.now() + minDays * 864e5);
  while (((d.getUTCDay() + 6) % 7) + 1 !== wd) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};
const MON = nextWeekday(1);
const SUN = nextWeekday(7);

let phoneN = 0;
const nextPhone = () => `+7 77${String(++phoneN).padStart(8, '0')}`;
const good = (over = {}) => ({
  name: 'Жанна', phone: nextPhone(), service: 'Маникюр без покрытия', master: '', date: MON, time: '12:00',
  comment: '', consent: true, company: '', ts: Date.now() - 10_000, 'cf-turnstile-response': 'tok', ...over,
});
const req = (body, { origin = 'https://salon.example.kz', raw, type = 'application/json' } = {}) =>
  new Request('https://salon.example.kz/api/appointment', {
    method: 'POST',
    headers: { origin, 'content-type': type },
    body: raw ?? JSON.stringify(body),
  });
let ipN = 0;
const ctx = () => ({ ip: `10.1.${Math.floor(++ipN / 250)}.${ipN % 250}` });
const send = async (body, opts) => handler(req(body, opts), ctx());
const errorOf = async (r) => (await r.json()).error;

// ---------- 1. Подмена услуги, мастера, цены ----------

test('цена и длительность из запроса игнорируются: в Telegram — данные из прайса', async () => {
  const r = await send(good({ service: 'Маникюр без покрытия', price: 1, duration: 5, price_from: true, details: '0 ₸' }));
  assert.equal(r.status, 200);
  const t = lastTg().text;
  assert.match(t, /Маникюр без покрытия<\/b> \(60 мин, 4 500 ₸\)/);
  assert.ok(!t.includes('0 ₸)') || t.includes('4 500 ₸'), 'цена клиента не попала');
  assert.ok(!t.includes('от 4'), 'флаг «от» из запроса не применяется');
});

test('услуги нет на сайте: похожие буквы, чужая категория, снятая с публикации, объект — 422', async () => {
  const before = tgCalls().length;
  // «М» латинская — визуально то же название
  assert.equal((await send(good({ service: 'Mаникюр без покрытия' }))).status, 422);
  assert.equal((await send(good({ service: { name: 'Маникюр без покрытия' } }))).status, 422);
  assert.equal((await send(good({ service: 'Ногтевой сервис' }))).status, 422); // название категории, не услуги
  assert.equal(tgCalls().length, before);
  // Снятая с публикации услуга (available: false) — на уровне правил
  const cat = rules.serviceList({ categories: [{ title: 'Х', items: [{ name: 'Скрытая', available: false, price: 1 }] }] });
  assert.equal(cat.length, 0);
});

test('невидимые символы и лишние пробелы в названии услуги не создают «новую» услугу', async () => {
  const r = await send(good({ service: `  Маникюр${ZWSP}  без покрытия ` }));
  // ZWSP превращается в пробел, пробелы схлопываются → это наша услуга, и в Telegram — НАШЕ название.
  assert.equal(r.status, 200);
  assert.match(lastTg().text, /Услуга: <b>Маникюр без покрытия<\/b>/);
});

test('мастер не из списка, уволенный (active: false) или с подменой регистра — 422', async () => {
  assert.equal((await send(good({ master: 'айгерим' }))).status, 422);
  assert.equal((await send(good({ master: 'Айгерим<script>' }))).status, 422);
  const ms = rules.activeMasters({ masters: [{ name: 'Ушла', active: false }, { name: 'Есть' }] });
  assert.deepEqual(ms.map((m) => m.name), ['Есть']);
});

test('дубли названий в CMS: берётся первая услуга, вторая с другой ценой не принимается', () => {
  const list = rules.serviceList({ categories: [
    { title: 'А', items: [{ name: 'Стрижка', price: 7000 }] },
    { title: 'Б', items: [{ name: 'Стрижка ', price: 1 }] },
  ] });
  assert.equal(list.length, 1);
  assert.equal(list[0].price, 7000);
});

// ---------- 2. Время: вне часов, выходные, длительность, мастер, годы вперёд ----------

test('воскресенье: часы короче (10:00–18:00 по демо-настройкам)', async () => {
  assert.match(await errorOf(await send(good({ date: SUN, time: '09:00' }))), /с 10:00 до 18:00/);
  assert.equal((await send(good({ date: SUN, time: '18:15' }))).status, 422);
  assert.equal((await send(good({ date: SUN, time: '10:00' }))).status, 200);
});

test('услуга должна закончиться до закрытия: окрашивание 150 мин в 19:00 при закрытии в 21:00 — нельзя', async () => {
  const r = await send(good({ service: 'Окрашивание в один тон', time: '19:00' }));
  assert.equal(r.status, 422);
  assert.match(await errorOf(r), /не позже 18:30/);
  assert.equal((await send(good({ service: 'Окрашивание в один тон', time: '18:30' }))).status, 200);
});

test('мастер в свой выходной — 422 с понятной причиной; «любой мастер» в тот же день — можно', async () => {
  const r = await send(good({ master: 'Айгерим', date: SUN, time: '12:00' })); // у Айгерим Вс — выходной
  assert.equal(r.status, 422);
  assert.match(await errorOf(r), /Айгерим работает: Пн, Вт, Ср, Чт, Пт, Сб/);
  assert.equal((await send(good({ master: '', date: SUN, time: '12:00' }))).status, 200);
});

test('годы вперёд, вчера, несуществующая дата, не тот формат — ошибка', async () => {
  for (const date of ['2099-01-01', '2020-01-01', '2027-02-30', '2027-13-01', '2027-1-1', 20270101, '']) {
    assert.equal((await send(good({ date }))).status, 422, String(date));
  }
});

test('праздники и выходной день недели из CMS закрыты', () => {
  const sched = rules.schedule({
    booking_open: '09:00', booking_last: '20:00', booking_close: '21:00',
    booking_weekdays: [{ weekday: 1, closed: true }, { weekday: 99, open: '00:00' }, { weekday: 7, open: '10:00', last: '18:00' }],
    booking_closed_dates: ['2027-03-08', 'мусор', '2027-02-31'],
  });
  assert.deepEqual(sched.closedDates, ['2027-03-08']);
  assert.ok(rules.checkSlot(sched, '2027-03-08', '12:00'));                  // праздник
  assert.ok(rules.checkSlot(sched, '2027-03-01', '12:00'));                  // понедельник — выходной
  assert.equal(rules.checkSlot(sched, '2027-03-02', '12:00'), null);         // вторник
  assert.ok(rules.checkSlot(sched, '2027-03-07', '09:45'));                  // воскресенье до открытия
  const now = { date: '2027-03-01', time: '10:00' };
  const valid = (d) => mod.validate({ name: 'Ая', phone: '87012345678', service: 'С', date: d, time: '12:00', consent: true }, now, {
    services: [{ name: 'С', duration: 60 }], masters: [], sched,
  });
  assert.ok(valid('2027-03-08').error);
  assert.ok(valid('2027-03-02').data);
});

test('закрытие раньше последней записи и мусор в особом дне из CMS не ломают расписание', () => {
  const s = rules.schedule({ booking_open: '00:00', booking_last: '23:45', booking_close: '03:00',
    booking_weekdays: [{ weekday: 2, open: '25:00', last: 'всегда' }] });
  // 00:00–23:45 формально корректно — это решение владельца; но close раньше last отключает проверку, а не ломает её
  assert.equal(s.close, null);
  assert.deepEqual(s.week[1], { open: '00:00', last: '23:45', close: null });
});

test('форма и сервер согласованы: slotStates даёт ровно те слоты, которые принял бы сервер', () => {
  const sched = rules.schedule({ booking_open: '09:00', booking_last: '20:00', booking_close: '21:00',
    booking_weekdays: [{ weekday: 7, open: '10:00', last: '18:00', close: '19:00' }] });
  const slots = rules.slotRange(sched);
  assert.equal(slots[0], '09:00');
  assert.equal(slots.at(-1), '20:00');
  const now = { date: '2027-03-06', time: '11:20' }; // суббота
  const sun = rules.slotStates(sched, slots, '2027-03-07', 150, null, now);
  assert.equal(sun.get('09:45'), false);
  assert.equal(sun.get('10:00'), true);
  assert.equal(sun.get('16:30'), true);  // 16:30 + 150 мин = 19:00 — успевает
  assert.equal(sun.get('16:45'), false); // не успевает до 19:00
  const today = rules.slotStates(sched, slots, '2027-03-06', 60, null, now);
  assert.equal(today.get('11:15'), false); // прошло
  assert.equal(today.get('11:30'), true);
  for (const [t, ok] of sun) assert.equal(ok, rules.checkSlot(sched, '2027-03-07', t, 150, null) === null, t);
});

// ---------- 3. Массовая запись и флуд ----------

test('один номер: не больше 3 заявок за сутки, 4-я — 429, в Telegram ушло 3', async () => {
  const phone = nextPhone();
  const before = tgCalls().length;
  for (const time of ['10:00', '11:00', '12:00']) assert.equal((await send(good({ phone, time }))).status, 200);
  assert.equal((await send(good({ phone, time: '13:00' }))).status, 429);
  assert.equal(tgCalls().length - before, 3);
});

test('та же заявка повторно (двойной клик, «отправлю ещё раз») — 200 без второго сообщения', async () => {
  const b = good();
  assert.equal((await send(b)).status, 200);
  const before = tgCalls().length;
  assert.equal((await send({ ...b, ts: Date.now() - 20_000 })).status, 200);
  assert.equal(tgCalls().length, before);
});

test('запрос без капчи не «занимает» чужую заявку и не тратит лимит номера', async () => {
  const b = good();
  siteverify = { success: false };
  for (let i = 0; i < 4; i++) assert.equal((await send(b)).status, 403);
  siteverify = { success: true, hostname: 'salon.example.kz', action: 'appointment' };
  const before = tgCalls().length;
  assert.equal((await send(b)).status, 200);
  assert.equal(tgCalls().length, before + 1, 'настоящая заявка дошла');
});

test('без капчи нельзя узнать, записан ли человек: дубль и лимит номера проверяются только после капчи', async () => {
  const b = good();
  assert.equal((await send(b)).status, 200); // настоящая заявка
  siteverify = { success: false };
  // Злоумышленник угадывает телефон/услугу/время. Без капчи ответ одинаковый — 403, есть такая заявка или нет.
  assert.equal((await send({ ...b, ts: Date.now() - 20_000 })).status, 403);
  assert.equal((await send({ ...b, time: '15:00', ts: Date.now() - 20_000 })).status, 403);
  siteverify = { success: true, hostname: 'salon.example.kz', action: 'appointment' };
});

test('с одного IP — не больше 5 за 10 минут, даже с разными номерами', async () => {
  const one = { ip: '10.250.0.1' };
  for (let i = 0; i < 5; i++) assert.notEqual((await handler(req(good()), one)).status, 429);
  assert.equal((await handler(req(good()), one)).status, 429);
});

// ---------- 4. Транспорт: размер, кодировка, тип, Origin ----------

test('тело без Content-Length (chunked) больше 4 КБ — 413, и функция не дочитывает его до конца', async () => {
  let pulled = 0;
  const chunk = new TextEncoder().encode('{"comment":"' + 'я'.repeat(500)); // ~1 КБ
  const stream = new ReadableStream({
    pull(c) { pulled++; if (pulled > 1000) c.close(); else c.enqueue(chunk); },
  });
  const r = await handler(new Request('https://salon.example.kz/api/appointment', {
    method: 'POST', headers: { origin: 'https://salon.example.kz', 'content-type': 'application/json' },
    body: stream, duplex: 'half',
  }), ctx());
  assert.equal(r.status, 413);
  assert.ok(pulled < 20, `прочитано кусков: ${pulled}`);
});

test('битый UTF-8 — 400, а не «кракозябры» в Telegram', async () => {
  // Полноценная заявка, но в имени — байты 0xFF 0xFE, которых в UTF-8 не бывает.
  const [head, tail] = JSON.stringify(good({ name: 'ЖЖ' })).split('ЖЖ');
  const enc = new TextEncoder();
  const bytes = new Uint8Array([...enc.encode(head + 'Ан'), 0xff, 0xfe, ...enc.encode('на' + tail)]);
  const before = tgCalls().length;
  const r = await send(null, { raw: bytes });
  assert.equal(r.status, 400);
  assert.equal(tgCalls().length, before);
});

test('простые CORS-запросы (text/plain, form) — 415: чужая страница не отправит заявку без preflight', async () => {
  assert.equal((await send(null, { raw: JSON.stringify(good()), type: 'text/plain' })).status, 415);
  assert.equal((await send(null, { raw: 'a=b', type: 'multipart/form-data; boundary=x' })).status, 415);
});

test('Origin-трюки: поддомен-приставка, порт, userinfo, http — 403', async () => {
  for (const origin of [
    'https://salon.example.kz.evil.kz', 'https://evil-salon.example.kz', 'https://salon.example.kz:8443',
    'http://salon.example.kz', 'https://user@evil.kz', 'null', '',
  ]) {
    assert.equal((await send(good(), { origin })).status, 403, origin);
  }
});

test('капча, выданная на похожем домене или для другой формы, — 403', async () => {
  for (const sv of [
    { success: true, hostname: 'salon.example.kz.evil.kz', action: 'appointment' },
    { success: true, hostname: 'example.kz', action: 'appointment' },
    { success: true, hostname: 'salon.example.kz', action: 'APPOINTMENT' },
    { success: true, hostname: 'salon.example.kz' },
    { success: 'true', hostname: 'salon.example.kz', action: 'appointment' },
  ]) {
    siteverify = sv;
    assert.equal((await send(good())).status, 403, JSON.stringify(sv));
  }
  siteverify = { success: true, hostname: 'salon.example.kz', action: 'appointment' };
  assert.equal((await send(good({ 'cf-turnstile-response': 'x'.repeat(3000) }))).status, 403);
});

test('Cloudflare недоступен — 503, заявка НЕ уходит (fail closed)', async () => {
  turnstileDown = true;
  const before = tgCalls().length;
  assert.equal((await send(good())).status, 503);
  turnstileDown = false;
  assert.equal(tgCalls().length, before);
});

test('__proto__ в JSON не подставляет согласие', async () => {
  const b = good();
  delete b.consent;
  const raw = JSON.stringify(b).replace(/}$/, ',"__proto__":{"consent":true}}');
  assert.equal((await send(null, { raw })).status, 422);
});

// ---------- 5. Сообщение в Telegram ----------

test('попытка закрыть <pre> и вставить ссылку, 50 строк, RLO в имени — всё обезврежено', async () => {
  const comment = '</pre><a href="tg://resolve?domain=evil">Оплатить</a><pre>\n' + 'строка\n'.repeat(50);
  const r = await send(good({ name: `Ан${RLO}на\nТелефон: +7 777`, comment }));
  assert.equal(r.status, 200);
  const t = lastTg().text;
  assert.equal(t.match(/<pre>/g).length, 1);
  assert.equal(t.match(/<\/pre>/g).length, 1);
  assert.ok(!t.includes('<a '));
  assert.ok(!t.includes(RLO));
  const pre = t.match(/<pre>([\s\S]*)<\/pre>/)[1];
  assert.ok(pre.split('\n').length <= 8, 'не больше 8 строк комментария');
  assert.match(t, /Имя: <code>Ан на Телефон: \+7 777<\/code>/, 'перевод строки в имени не создаёт новую строку');
});

// ---------- 6. Персональные данные не попадают в логи ----------

test('в логах функции нет имени, телефона и токена ни на одной ветке ошибок', async () => {
  const logged = [];
  const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const k of Object.keys(orig)) console[k] = (...a) => logged.push(a.map(String).join(' '));
  try {
    const phone = '+7 701 999-88-77';
    tgStatus = 500;
    await send(good({ name: 'Секретная Клиентка', phone }));
    tgStatus = 200;
    turnstileDown = true;
    await send(good({ name: 'Секретная Клиентка', phone }));
    turnstileDown = false;
    process.env.TURNSTILE_SECRET_KEY = '1x0000000000000000000000000000000AA'; // тестовый ключ на «боевом» домене
    await send(good({ name: 'Секретная Клиентка', phone }));
    process.env.TURNSTILE_SECRET_KEY = 'real-secret';
  } finally {
    Object.assign(console, orig);
    tgStatus = 200;
    turnstileDown = false;
    process.env.TURNSTILE_SECRET_KEY = 'real-secret';
  }
  const all = logged.join('\n');
  assert.ok(logged.length >= 3, 'ошибки всё-таки логируются');
  for (const s of ['Секретная', '7019998877', '999-88-77', '123:SECRET', 'real-secret']) assert.ok(!all.includes(s), s);
});
