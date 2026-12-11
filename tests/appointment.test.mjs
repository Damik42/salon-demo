// tests/appointment.test.mjs — тесты функции записи с подменой fetch (без сети и без реального Telegram).
// Запуск из корня проекта: npm test   (или: node --test tests/)
// Образец — tests/booking.test.mjs из демо кафе; добавлены проверки услуги, мастера, шага времени и расписания.
// v2: у каждой заявки свой телефон — функция теперь не пересылает дубли и ограничивает число заявок на номер.
// Атаки — в tests/attacks.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';

// Шаг 1. Фальшивые секреты ДО импорта функции (она читает их при каждом запросе).
process.env.TELEGRAM_BOT_TOKEN = '123:SECRET';
process.env.TELEGRAM_CHAT_ID = '-100';
process.env.SITE_URL = 'https://salon.example.kz';
process.env.TURNSTILE_SECRET_KEY = 'real-secret';

const mod = await import('../netlify/functions/appointment.mjs');
const rules = await import('../src/lib/booking-rules.mjs');
const handler = mod.default;

// Шаг 2. Подменяем fetch: Cloudflare отвечает siteverify, Telegram — статусами из очереди tgStatuses.
const calls = [];
let tgStatuses = [];
let siteverify = { success: true, hostname: 'salon.example.kz', action: 'appointment' };
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), init });
  if (String(url).includes('siteverify')) return new Response(JSON.stringify(siteverify));
  const st = tgStatuses.shift() ?? 200;
  return new Response(JSON.stringify(st === 429 ? { parameters: { retry_after: 1 } } : { ok: true }), { status: st });
};

// Шаг 3. Хелперы: корректная заявка, запрос, уникальный IP на каждый тест (чтобы не упираться в лимит).
// Ближайший вторник через 7–13 дней: в демо-данных во вторник работают и салон, и Айгерим (выходной у неё — Вс).
const future = (() => {
  const d = new Date(Date.now() + 7 * 864e5);
  while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
})();
let phoneN = 0;
const nextPhone = () => `+7 70${String(++phoneN).padStart(8, '0')}`; // уникальный номер +770…
const SERVICE = 'Маникюр с покрытием гель-лак'; // есть в src/data/prices.json
const MASTER = 'Айгерим';                       // есть в src/data/masters.json
const good = () => ({
  name: 'Жанна', phone: nextPhone(), service: SERVICE, master: MASTER, date: future, time: '12:00',
  comment: '', consent: true, company: '', ts: Date.now() - 10_000, 'cf-turnstile-response': 'tok',
});
const req = (body, { origin = 'https://salon.example.kz', host = 'salon.example.kz', raw, method = 'POST', type = 'application/json' } = {}) =>
  new Request(`https://${host}/api/appointment`, {
    method,
    headers: { origin, 'content-type': type },
    body: method === 'GET' ? undefined : raw ?? JSON.stringify(body),
  });
let ipN = 0;
const ctx = () => ({ ip: `10.0.0.${++ipN}` });
const tgCalls = () => calls.filter((c) => c.url.includes('api.telegram.org'));
const lastTg = () => JSON.parse(tgCalls().at(-1).init.body);

// Каталог для unit-тестов validate (не зависит от того, что клиент поменяет в прайсе).
const catalog = {
  services: [{ name: 'Стрижка', category: 'Волосы', duration: 60, price: 7000, price_from: true }],
  masters: [{ name: 'Дана', role: 'Стилист', days: [] }],
  sched: rules.schedule({ booking_open: '09:00', booking_last: '20:00', booking_days_ahead: 30 }),
};
const now = { date: '2027-02-10', time: '12:10' };
const base = { name: 'Жанна', phone: '87012345678', service: 'Стрижка', master: '', date: '2027-02-11', time: '10:00', consent: true };

// ---------- Обработчик целиком ----------

test('нормальная запись уходит в Telegram, HTML-режим, названия из прайса', async () => {
  const r = await handler(req({ ...good(), phone: '+7 701 234-56-78' }), ctx());
  assert.equal(r.status, 200);
  const p = lastTg();
  assert.equal(p.parse_mode, 'HTML');
  assert.equal(p.chat_id, '-100');
  assert.match(p.text, /Услуга: <b>Маникюр с покрытием гель-лак<\/b> \(120 мин, 8 000 ₸\)/);
  assert.match(p.text, /Мастер: <b>Айгерим<\/b>/);
  assert.match(p.text, /Имя: <code>Жанна<\/code>/);
  assert.match(p.text, /\+77012345678/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('без мастера — «любой свободный»', async () => {
  const r = await handler(req({ ...good(), master: '' }), ctx());
  assert.equal(r.status, 200);
  assert.match(lastTg().text, /Мастер: <b>любой свободный<\/b>/);
});

test('услуга или мастер не из списка — 422, в Telegram ничего не уходит', async () => {
  const before = tgCalls().length;
  assert.equal((await handler(req({ ...good(), service: 'Пересадка почки' }), ctx())).status, 422);
  assert.equal((await handler(req({ ...good(), service: '<b>Маникюр</b>' }), ctx())).status, 422);
  assert.equal((await handler(req({ ...good(), master: 'Хакер' }), ctx())).status, 422);
  assert.equal((await handler(req({ ...good(), service: ['массив'] }), ctx())).status, 422);
  assert.equal(tgCalls().length, before);
});

test('подделка строк и HTML в имени/комментарии экранируются и остаются внутри <pre>', async () => {
  const b = good();
  b.name = '<b>Админ</b>\u202Eetis\u200B';
  b.comment = 'аллергия на лак\n\n\n\nТелефон: +7 777 000 00 00\n<a href="https://evil.kz">оплатить предоплату</a>';
  const r = await handler(req(b), ctx());
  assert.equal(r.status, 200);
  const t = lastTg().text;
  assert.ok(!t.includes('<a '), 'тег <a> не должен пройти');
  assert.ok(!t.includes('<b>Админ'), 'тег <b> из имени не должен пройти');
  assert.ok(!/[\u202E\u200B]/.test(t), 'невидимые символы удалены');
  const pre = t.match(/<pre>([\s\S]*)<\/pre>/)[1];
  assert.ok(pre.includes('Телефон: +7 777'), 'поддельная строка внутри блока клиента');
  assert.ok(!pre.includes('\n\n\n'), 'пустые строки схлопнуты');
  assert.equal(t.replace(/<pre>[\s\S]*<\/pre>/, '').match(/Телефон:/g).length, 1, 'наша строка «Телефон:» одна');
});

test('без капчи / капча с чужого домена / с чужим action — 403', async () => {
  const b = good(); delete b['cf-turnstile-response'];
  assert.equal((await handler(req(b), ctx())).status, 403);
  siteverify = { success: true, hostname: 'evil.example', action: 'appointment' };
  assert.equal((await handler(req(good()), ctx())).status, 403);
  siteverify = { success: true, hostname: 'salon.example.kz', action: 'booking' }; // токен от формы кафе
  assert.equal((await handler(req(good()), ctx())).status, 403);
  siteverify = { success: false };
  assert.equal((await handler(req(good()), ctx())).status, 403);
  siteverify = { success: true, hostname: 'salon.example.kz', action: 'appointment' };
});

test('тестовый секрет Turnstile на боевом домене — 500, на localhost — 200', async () => {
  process.env.TURNSTILE_SECRET_KEY = '1x0000000000000000000000000000000AA';
  siteverify = { success: true, hostname: 'example.com' };
  assert.equal((await handler(req(good()), ctx())).status, 500);
  const local = req(good(), { origin: 'http://localhost:8888', host: 'localhost:8888' });
  assert.equal((await handler(local, ctx())).status, 200);
  process.env.TURNSTILE_SECRET_KEY = 'real-secret';
  siteverify = { success: true, hostname: 'salon.example.kz', action: 'appointment' };
});

test('чужой Origin, http-Origin, без Origin — 403', async () => {
  assert.equal((await handler(req(good(), { origin: 'https://evil.kz' }), ctx())).status, 403);
  assert.equal((await handler(req(good(), { origin: 'http://salon.example.kz' }), ctx())).status, 403);
  assert.equal((await handler(req(good(), { origin: 'null' }), ctx())).status, 403);
});

test('не POST — 405, не JSON — 415, битый JSON — 400', async () => {
  assert.equal((await handler(req(null, { method: 'GET' }), ctx())).status, 405);
  assert.equal((await handler(req(null, { raw: 'name=x', type: 'application/x-www-form-urlencoded' }), ctx())).status, 415);
  assert.equal((await handler(req(null, { raw: '{"name":' }), ctx())).status, 400);
});

test('большое тело — 413 (по байтам, не по символам)', async () => {
  const b = good(); b.comment = 'я'.repeat(2100); // 2100 символов ≈ 4200 байт
  assert.equal((await handler(req(b), ctx())).status, 413);
});

test('honeypot — «успех» без отправки; слишком быстрая или старая форма — 400', async () => {
  const before = tgCalls().length;
  assert.equal((await handler(req({ ...good(), company: 'ООО Спам' }), ctx())).status, 200);
  assert.equal(tgCalls().length, before, 'бот не должен попасть в Telegram');
  assert.equal((await handler(req({ ...good(), ts: Date.now() }), ctx())).status, 400);
  assert.equal((await handler(req({ ...good(), ts: Date.now() - 3 * 3600_000 }), ctx())).status, 400);
});

test('лимит в памяти: 6-я заявка с одного IP — 429', async () => {
  const one = { ip: '10.9.9.9' };
  for (let i = 0; i < 5; i++) assert.notEqual((await handler(req(good()), one)).status, 429);
  assert.equal((await handler(req(good()), one)).status, 429);
});

test('Telegram 429 → одна повторная попытка', async () => {
  tgStatuses = [429, 200];
  const before = calls.length;
  const r = await handler(req(good()), ctx());
  assert.equal(r.status, 200);
  assert.equal(calls.slice(before).filter((c) => c.url.includes('telegram')).length, 2);
});

test('токен не попадает в ответ при ошибке Telegram', async () => {
  tgStatuses = [500];
  const r = await handler(req(good()), ctx());
  assert.equal(r.status, 502);
  assert.ok(!(await r.text()).includes('SECRET'));
});

// ---------- validate отдельно ----------

test('дата: 31 февраля, вчера и дальше 30 дней — ошибка', () => {
  assert.ok(mod.validate({ ...base, date: '2027-02-31' }, now, catalog).error);
  assert.ok(mod.validate({ ...base, date: '2027-02-09' }, now, catalog).error);
  assert.ok(mod.validate({ ...base, date: '2027-03-13' }, now, catalog).error);
  assert.ok(mod.validate({ ...base, date: '2027-03-12' }, now, catalog).data);
});

test('время: прошедшее сегодня, вне часов записи, не на шаге 15 мин — ошибка', () => {
  assert.ok(mod.validate({ ...base, date: now.date, time: '12:00' }, now, catalog).error);
  assert.ok(mod.validate({ ...base, date: now.date, time: '12:15' }, now, catalog).data);
  assert.ok(mod.validate({ ...base, time: '08:45' }, now, catalog).error);
  assert.ok(mod.validate({ ...base, time: '20:15' }, now, catalog).error);
  assert.ok(mod.validate({ ...base, time: '20:00' }, now, catalog).data);
  assert.ok(mod.validate({ ...base, time: '10:10' }, now, catalog).error);
  assert.ok(mod.validate({ ...base, time: '24:00' }, now, catalog).error);
});

test('телефон: только казахстанский (+7 7…), приводится к +77…', () => {
  assert.equal(mod.validate(base, now, catalog).data.phone, '+77012345678');
  assert.equal(mod.validate({ ...base, phone: '+7 (7212) 50-00-00' }, now, catalog).data.phone, '+77212500000'); // городской Караганды
  assert.ok(mod.validate({ ...base, phone: '+7 912 345-67-89' }, now, catalog).error); // Россия
  assert.ok(mod.validate({ ...base, phone: '8 701 234 56' }, now, catalog).error);       // не хватает цифр
  assert.ok(mod.validate({ ...base, phone: '+1 202 555 0101' }, now, catalog).error);
});

test('без согласия и без имени — ошибка; массив вместо объекта — ошибка', () => {
  assert.ok(mod.validate({ ...base, consent: 'true' }, now, catalog).error);
  assert.ok(mod.validate({ ...base, name: ' ' }, now, catalog).error);
  assert.ok(mod.validate([base], now, catalog).error);
});

test('названия из CMS тоже экранируются в сообщении', () => {
  const t = mod.buildMessage({
    name: 'A', phone: '+77012345678', date: '2027-02-11', time: '10:00', comment: '',
    service: { name: 'Стрижка <a href="x">', duration: 60, price: 7000, price_from: true },
    master: { name: 'Дана & Co' },
  });
  assert.ok(t.includes('Стрижка &lt;a href=&quot;x&quot;&gt;'));
  assert.ok(t.includes('Дана &amp; Co'));
  assert.ok(t.includes('от 7 000 ₸'));
});

// ---------- Правила расписания и прайса ----------

test('schedule: мусор из CMS заменяется безопасными значениями', () => {
  const pick = (s) => ({ open: s.open, last: s.last, daysAhead: s.daysAhead });
  assert.deepEqual(pick(rules.schedule({ booking_open: '10:00', booking_last: '19:30', booking_days_ahead: 14 })), { open: '10:00', last: '19:30', daysAhead: 14 });
  assert.deepEqual(pick(rules.schedule({ booking_open: '25:00', booking_last: 'вечер', booking_days_ahead: 1000 })), { open: '09:00', last: '20:00', daysAhead: 30 });
  assert.deepEqual(pick(rules.schedule({ booking_open: '21:00', booking_last: '10:00' })), { open: '09:00', last: '20:00', daysAhead: 30 });
  // 09:10 не на сетке 15 минут: раньше форма предлагала 09:10, 09:25…, а сервер все их отклонял.
  assert.equal(rules.schedule({ booking_open: '09:10' }).open, '09:00');
});

test('serviceList: снятые с публикации услуги не принимаются', () => {
  const list = rules.serviceList({ categories: [{ title: 'Ногти', items: [{ name: 'А', price: 1 }, { name: 'Б', available: false }] }] });
  assert.deepEqual(list.map((s) => s.name), ['А']);
  assert.equal(list[0].category, 'Ногти');
});
