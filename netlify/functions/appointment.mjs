// netlify/functions/appointment.mjs — приём онлайн-записи в салон и пересылка администратору в Telegram.
// Адрес: POST /api/appointment (задан в config внизу файла).
// Основа — booking.mjs v2 из демо кафе (после security-ревью), переделанная под запись на услугу.
//
// v2 салона (после security-ревью):
//  - расписание по дням недели, время закрытия с учётом длительности услуги, праздники, рабочие дни мастера
//    (правила — в src/lib/booking-rules.mjs, общие с формой);
//  - тело читается потоком с лимитом в байтах: без Content-Length (chunked) функция больше не читает всё подряд;
//  - повторная одинаковая заявка не дублируется в Telegram; не больше 3 заявок на один номер за сутки;
//  - название услуги/мастера из CMS и из запроса нормализуются одинаково.
//
// Слои защиты:
//  1) Origin только наш и только https (localhost — для netlify dev); только JSON.
//  2) Размер тела: по заголовку ДО чтения и по реальным БАЙТАМ после (кириллица — 2 байта на символ).
//  3) Лимиты: Netlify rateLimit 5/мин с IP (config внизу) + запасной лимит в памяти.
//  4) Honeypot и метка времени — против примитивных ботов; Cloudflare Turnstile — против остальных.
//  5) Услуга и мастер проверяются по прайсу и списку мастеров из src/data (их правит клиент в /admin/);
//     в Telegram уходят названия ИЗ НАШИХ ДАННЫХ, а не из запроса.
//  6) Дата существует (31.02 не проходит), не в прошлом, не дальше N дней; время — в часах записи, шаг 15 мин.
//  7) Telegram: parse_mode HTML, всё, что ввёл клиент, — экранировано и стоит внутри <code>/<pre>;
//     невидимые и «переворачивающие» Unicode-символы удалены.
//
// Секреты — ТОЛЬКО в переменных окружения Netlify:
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, TURNSTILE_SECRET_KEY, SITE_URL
//   (необязательно) TELEGRAM_PROTECT_CONTENT=1
//
// JSON подключён через import attributes (with { type: 'json' }). Netlify собирает функцию esbuild'ом
// (node_bundler = "esbuild" в netlify.toml) — данные попадают внутрь бандла, отдельные файлы не нужны.
// После правки прайса в /admin/ Netlify пересобирает сайт, а вместе с ним и эту функцию.

import settings from '../../src/data/settings.json' with { type: 'json' };
import prices from '../../src/data/prices.json' with { type: 'json' };
import mastersData from '../../src/data/masters.json' with { type: 'json' };
import {
  schedule, serviceList, activeMasters, checkSlot, normalizeName, isTime, isRealDate,
} from '../../src/lib/booking-rules.mjs';

// ---------- Настройки ----------
const MIN_FILL_MS = 3_000;            // быстрее 3 с форму заполняет только бот
const MAX_FORM_AGE_MS = 2 * 3600_000; // старше 2 часов — переиспользованный запрос
const MAX_BODY_BYTES = 4_096;         // нормальная заявка весит < 1 КБ
const TZ = 'Asia/Almaty';             // Казахстан: с 1 марта 2024 вся страна в UTC+5
const MAX_COMMENT_LINES = 8;
const TURNSTILE_ACTION = 'appointment'; // то же значение, что action в AppointmentForm.astro
const TURNSTILE_TEST_SECRET = '1x0000000000000000000000000000000AA'; // тестовый ключ Cloudflare, только для localhost

// Запасной лимит в памяти: 5 заявок с одного IP за 10 минут.
// Живёт, пока жив «тёплый» экземпляр функции. Основной лимит — rateLimit в config внизу.
const memoryHits = new Map();
const MEM_LIMIT = 5;
const MEM_WINDOW_MS = 10 * 60_000;

// Заявки, которые уже ушли в Telegram (тоже в памяти тёплого экземпляра):
//  - одинаковая заявка (телефон + услуга + мастер + дата + время) за сутки не дублируется — двойной клик,
//    «отправлю ещё раз, вдруг не дошло»;
//  - не больше PHONE_LIMIT заявок на один номер за сутки — нельзя завалить салон заявками на чужой номер,
//    чтобы администратор звонил человеку десятки раз.
// Ограничение: у каждого экземпляра функции своя память. Надёжный общий счётчик — Netlify Blobs (см. отчёт).
const sentBookings = new Map(); // ключ заявки → время отправки
const phoneHits = new Map();    // телефон → [время отправки, …]
const PHONE_LIMIT = 3;
const DAY_MS = 24 * 3600_000;

// ---------- Утилиты ----------
const json = (status, data) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Управляющие символы (C0/C1), мягкий перенос, zero-width, маркеры направления текста
// (LRE/RLE/PDF/LRO/RLO, LRI/RLI/FSI/PDI), BOM. Через них текст «переворачивают» и прячут.
const INVISIBLE_ONE_LINE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
// То же, но \n (U+000A) оставляем: комментарий может быть в несколько строк.
const INVISIBLE_MULTI_LINE =
  /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

/** Однострочное поле: без невидимых символов, пробелы схлопнуты. */
const clean = (v, max) =>
  typeof v === 'string'
    ? v.replace(INVISIBLE_ONE_LINE, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
    : '';

/** Многострочное поле: не больше MAX_COMMENT_LINES строк, не больше одной пустой строки подряд. */
const cleanMultiline = (v, max) => {
  if (typeof v !== 'string') return '';
  return v
    .replace(/\r\n?/g, '\n')
    .replace(INVISIBLE_MULTI_LINE, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line, i, arr) => line !== '' || (i > 0 && arr[i - 1] !== ''))
    .slice(0, MAX_COMMENT_LINES)
    .join('\n')
    .trim()
    .slice(0, max);
};

/** Экранирование для parse_mode=HTML в Telegram: &, <, > (и " на всякий случай). */
export const escapeHtml = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Сегодняшняя дата и текущее время в Казахстане: { date: 'YYYY-MM-DD', time: 'HH:MM' } */
function nowKz() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date()).map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/**
 * +7 700 123-45-67 / 87001234567 → +77001234567. null, если номер не казахстанский.
 * В Казахстане и мобильные (+7 70X, 747, 77X…), и городские (Караганда +7 7212…) начинаются с +7 7,
 * поэтому городской номер тоже проходит — для обратного звонка это нормально.
 * Российские номера (+7 9XX…) отклоняются: салон местный, а это частый признак спама.
 */
function normalizePhone(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '');
  const m = digits.match(/^(?:7|8)(7\d{9})$/);
  return m ? `+7${m[1]}` : null;
}

function rateLimitedInMemory(ip) {
  const now = Date.now();
  const hits = (memoryHits.get(ip) ?? []).filter((t) => now - t < MEM_WINDOW_MS);
  hits.push(now);
  memoryHits.set(ip, hits);
  if (memoryHits.size > 5_000) memoryHits.clear(); // не даём Map разрастись
  return hits.length > MEM_LIMIT;
}

/** Убираем записи старше суток, чтобы Map не росли бесконечно. */
function pruneSent(now = Date.now()) {
  for (const [k, t] of sentBookings) if (now - t > DAY_MS) sentBookings.delete(k);
  for (const [k, list] of phoneHits) {
    const fresh = list.filter((t) => now - t < DAY_MS);
    if (fresh.length) phoneHits.set(k, fresh);
    else phoneHits.delete(k);
  }
}

const bookingKey = (d) => [d.phone, d.service.name, d.master?.name ?? '', d.date, d.time].join('|');

/**
 * Читаем тело потоком и обрываем, как только превышен лимит в БАЙТАХ.
 * Content-Length может не быть (Transfer-Encoding: chunked) — тогда проверка заголовка ничего не даёт.
 * Возвращает строку, null — если тело больше лимита, undefined — если это не UTF-8.
 */
export async function readBodyCapped(req, maxBytes) {
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return undefined;
  }
}

const isLocalHost = (h) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]';

/** Хосты, с которых разрешено отправлять форму: адрес самой функции + SITE_URL. */
function allowedHosts(req) {
  const hosts = new Set([new URL(req.url).host]);
  try {
    if (process.env.SITE_URL) hosts.add(new URL(process.env.SITE_URL).host);
  } catch {
    console.error('[appointment] SITE_URL задан с ошибкой — проверьте переменную окружения');
  }
  return hosts;
}

/** Запрос пришёл со страницы нашего сайта (защита от отправки формы с чужих страниц). */
function originAllowed(req) {
  const origin = req.headers.get('origin');
  if (!origin) return false;
  try {
    const o = new URL(origin);
    return allowedHosts(req).has(o.host) && (o.protocol === 'https:' || isLocalHost(o.hostname));
  } catch {
    return false;
  }
}

/**
 * Валидация. Возвращает { data } или { error } с понятным клиенту текстом.
 * Параметры now и catalog можно подменить в тестах; по умолчанию — текущее время в КЗ и данные из src/data.
 */
export function validate(
  body,
  now = nowKz(),
  catalog = { services: serviceList(prices), masters: activeMasters(mastersData), sched: schedule(settings) },
) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Некорректный запрос.' };
  const { services, masters, sched } = catalog;

  const name = clean(body.name, 60);
  if (name.length < 2) return { error: 'Укажите имя.' };

  const phone = normalizePhone(body.phone);
  if (!phone) return { error: 'Укажите телефон в формате +7 7XX XXX XX XX.' };

  // Услуга: ищем совпадение в прайсе. Дальше работаем с НАШЕЙ записью (название, длительность, цена),
  // а не со строкой из запроса: цену или длительность клиент подставить не может — их просто не читаем.
  const serviceName = normalizeName(typeof body.service === 'string' ? body.service.slice(0, 200) : '');
  const service = services.find((s) => s.name === serviceName);
  if (!service) return { error: 'Выберите услугу из списка.' };

  // Мастер: пусто = «любой свободный», иначе — только из списка активных мастеров.
  const masterName = normalizeName(typeof body.master === 'string' ? body.master.slice(0, 200) : '');
  let master = null;
  if (masterName !== '') {
    master = masters.find((m) => m.name === masterName) ?? null;
    if (!master) return { error: 'Выберите мастера из списка.' };
  }

  const date = String(body.date ?? '');
  if (!isRealDate(date)) return { error: 'Укажите дату.' };
  const maxDate = new Date(Date.parse(now.date) + sched.daysAhead * 864e5).toISOString().slice(0, 10);
  if (date < now.date || date > maxDate) {
    return { error: `Запись возможна с сегодняшнего дня и на ${sched.daysAhead} дней вперёд.` };
  }

  const time = String(body.time ?? '');
  if (!isTime(time)) return { error: 'Выберите время из списка.' };
  if (date === now.date && time <= now.time) return { error: 'Это время уже прошло. Выберите другое.' };

  // Правила салона: выходные и праздники, часы этого дня, успеет ли услуга до закрытия, рабочие дни мастера.
  const slotError = checkSlot(sched, date, time, service.duration, master);
  if (slotError) return { error: slotError };

  const comment = cleanMultiline(body.comment, 500);

  if (body.consent !== true) return { error: 'Нужно согласие на обработку данных.' };

  return { data: { name, phone, service, master, date, time, comment } };
}

/** 8000 → "8 000 ₸" (для Telegram, без зависимостей от src/lib/format.ts) */
const tenge = (n, from) => `${from ? 'от ' : ''}${new Intl.NumberFormat('ru-RU').format(n).replace(/\s/g, ' ')} ₸`;

/**
 * Текст для Telegram (parse_mode=HTML).
 * Наши строки — снаружи, всё, что ввёл клиент, — экранировано и стоит внутри <code>/<pre>:
 *  - теги из полей не работают (экранирование);
 *  - «Комментарий: \nТелефон: +7 777…» не выглядит как строка от сайта — он внутри серого блока;
 *  - ссылки внутри code/pre Telegram не делает кликабельными.
 * Названия услуги и мастера тоже экранируем: их вводит владелец в /admin/, а пароль владельца могут украсть.
 */
export function buildMessage(data) {
  const [y, m, d] = data.date.split('-');
  const s = data.service;
  const details = [s.duration ? `${s.duration} мин` : '', s.price ? tenge(s.price, s.price_from) : '']
    .filter(Boolean)
    .join(', ');
  const lines = [
    '💅 <b>Новая запись с сайта</b>',
    `Услуга: <b>${escapeHtml(s.name)}</b>${details ? ` (${escapeHtml(details)})` : ''}`,
    `Мастер: <b>${data.master ? escapeHtml(data.master.name) : 'любой свободный'}</b>`,
    `Дата: <b>${d}.${m}.${y} в ${data.time}</b>`,
    `Телефон: ${data.phone}`, // уже нормализован: только +7 и 10 цифр
    `Имя: <code>${escapeHtml(data.name)}</code>`,
  ];
  if (data.comment) lines.push('Комментарий клиента:', `<pre>${escapeHtml(data.comment)}</pre>`);
  lines.push('<i>Перезвоните клиенту и подтвердите время. Ссылки и «просьбы перевести деньги» в заявке пишет клиент, а не сайт.</i>');
  return lines.join('\n');
}

/** Проверка токена Cloudflare Turnstile на стороне сервера. */
async function verifyTurnstile(req, token, ip) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return { ok: false, misconfigured: true };
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return { ok: false };

  const host = new URL(req.url).hostname;
  const isTest = secret === TURNSTILE_TEST_SECRET;
  if (isTest && !isLocalHost(host)) {
    // Тестовый ключ пропускает всех — на боевом домене это дыра. Ошибка конфигурации.
    console.error('[appointment] тестовый TURNSTILE_SECRET_KEY на боевом домене');
    return { ok: false, misconfigured: true };
  }

  const form = new URLSearchParams({ secret, response: token });
  if (ip && ip !== 'unknown') form.set('remoteip', ip);

  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(5_000),
    });
    const r = await res.json();
    if (r.success !== true) return { ok: false };
    if (isTest) return { ok: true }; // тестовый ключ не возвращает action, hostname = example.com
    // Токен должен быть выдан на НАШЕМ домене и для НАШЕЙ формы — иначе его могли «добыть» на чужом сайте.
    const hostOk = [...allowedHosts(req)].some((h) => h.split(':')[0] === r.hostname);
    return { ok: hostOk && r.action === TURNSTILE_ACTION };
  } catch (e) {
    console.error('[appointment] Turnstile недоступен:', e?.name);
    return { ok: false, network: true };
  }
}

/** Отправка в Telegram с одной повторной попыткой при 429 (лимит группы — 20 сообщений/мин). */
async function sendTelegram(token, payload) {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok) return true;
    if (res.status === 429 && attempt === 0) {
      const body = await res.json().catch(() => ({}));
      const wait = Number(body?.parameters?.retry_after);
      if (Number.isFinite(wait) && wait > 0 && wait <= 5) {
        await sleep(wait * 1000);
        continue;
      }
    }
    // В лог — только статус: без токена (он в URL) и без данных клиента.
    console.error('[appointment] Telegram ответил статусом', res.status);
    return false;
  }
  return false;
}

// ---------- Обработчик ----------
export default async (req, context) => {
  // Шаг 1. Только POST.
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed' });

  // Шаг 2. Только со страниц нашего сайта и только JSON.
  if (!originAllowed(req)) return json(403, { error: 'Запрос отклонён.' });
  if (!(req.headers.get('content-type') ?? '').startsWith('application/json')) {
    return json(415, { error: 'Некорректный формат.' });
  }

  // Шаг 3. Размер — ДО чтения тела (иначе функция честно читает мегабайты мусора).
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return json(413, { error: 'Слишком большой запрос.' });
  }

  // Шаг 4. Запасной лимит по IP.
  const ip = context?.ip ?? req.headers.get('x-nf-client-connection-ip') ?? 'unknown';
  if (rateLimitedInMemory(ip)) return json(429, { error: 'Слишком много попыток.' });

  // Шаг 5. Читаем тело потоком и считаем БАЙТЫ (кириллица — 2 байта на символ); сверх лимита — обрываем.
  const raw = await readBodyCapped(req, MAX_BODY_BYTES);
  if (raw === null) return json(413, { error: 'Слишком большой запрос.' });
  if (raw === undefined) return json(400, { error: 'Некорректный запрос.' });
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return json(400, { error: 'Некорректный запрос.' });
  }

  // Шаг 6. Дешёвый антиспам против глупых ботов. На honeypot отвечаем «успехом», чтобы бот не подбирал обход.
  if (typeof body?.company === 'string' && body.company.trim() !== '') return json(200, { ok: true });
  const ts = Number(body?.ts);
  const age = Date.now() - ts;
  if (!Number.isFinite(ts) || age < MIN_FILL_MS || age > MAX_FORM_AGE_MS) {
    return json(400, { error: 'Обновите страницу и попробуйте ещё раз.' });
  }

  // Шаг 7. Валидация полей (до похода в Cloudflare — не тратим сетевой запрос на мусор).
  const { data, error } = validate(body);
  if (error) return json(422, { error });

  // Шаг 8. Секреты Telegram на месте?
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    console.error('[appointment] TELEGRAM_BOT_TOKEN или TELEGRAM_CHAT_ID не заданы');
    return json(500, { error: 'Запись временно недоступна. Позвоните нам, пожалуйста.' });
  }

  // Шаг 9. Капча. Без неё — отказ (fail closed).
  const captcha = await verifyTurnstile(req, body['cf-turnstile-response'], ip);
  if (captcha.misconfigured) {
    console.error('[appointment] TURNSTILE_SECRET_KEY не задан или неверен');
    return json(500, { error: 'Запись временно недоступна. Позвоните нам, пожалуйста.' });
  }
  if (captcha.network) return json(503, { error: 'Проверка временно недоступна. Попробуйте через минуту или позвоните нам.' });
  if (!captcha.ok) return json(403, { error: 'Не удалось пройти проверку. Обновите страницу и попробуйте ещё раз.' });

  // Шаг 9а. Дубли и лимит на номер. Строго ПОСЛЕ капчи: иначе по разнице ответов (200/429 против 403)
  // без всякой капчи можно было бы проверять, записан ли человек с таким-то номером на такое-то время.
  pruneSent();
  if (sentBookings.has(bookingKey(data))) return json(200, { ok: true }); // дубль — «успех» без повторной отправки
  if ((phoneHits.get(data.phone) ?? []).length >= PHONE_LIMIT) {
    return json(429, { error: 'С этого номера уже есть несколько заявок — администратор перезвонит. Если нужно изменить запись, позвоните нам.' });
  }

  // Шаг 10. Отправка в Telegram.
  try {
    const ok = await sendTelegram(token, {
      chat_id: chatId,
      text: buildMessage(data),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      // 1 = сообщения нельзя переслать/сохранить. Плюс: украденный токен не выгрузит историю заявок
      // через forwardMessage. Минус: персонал тоже не сможет переслать заявку коллеге.
      protect_content: process.env.TELEGRAM_PROTECT_CONTENT === '1',
    });
    if (!ok) return json(502, { error: 'Не удалось отправить. Позвоните нам, пожалуйста.' });
    // Запоминаем ТОЛЬКО после успешной отправки: иначе запрос без капчи мог бы «занять» чужую заявку.
    sentBookings.set(bookingKey(data), Date.now());
    phoneHits.set(data.phone, [...(phoneHits.get(data.phone) ?? []), Date.now()]);
    if (sentBookings.size > 5_000) sentBookings.clear();
    if (phoneHits.size > 5_000) phoneHits.clear();
  } catch (e) {
    console.error('[appointment] Ошибка сети Telegram:', e?.name);
    return json(502, { error: 'Не удалось отправить. Позвоните нам, пожалуйста.' });
  }

  return json(200, { ok: true });
};

// Маршрут и лимит Netlify (код-правила доступны на всех тарифах):
// не больше 5 запросов в минуту с одного IP; сверх — 429 на краю сети, функция даже не запускается.
export const config = {
  path: '/api/appointment',
  rateLimit: {
    windowLimit: 5,
    windowSize: 60,
    aggregateBy: ['ip', 'domain'],
  },
};
