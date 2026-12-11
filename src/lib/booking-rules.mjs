// src/lib/booking-rules.mjs — правила записи, общие для формы (браузер) и функции (сервер). v2 после security-ревью.
// Файл на чистом JS без импортов: его подключают и Astro-компоненты, и netlify/functions/appointment.mjs.
// Данные (прайс, мастера, часы) передаём параметрами — так правила легко тестировать.
//
// Что нового в v2:
//  1) Расписание по дням недели: в воскресенье салон открывается позже и закрывается раньше — это теперь учитывается.
//  2) Время закрытия: услуга должна ЗАКОНЧИТЬСЯ до закрытия (окрашивание 2,5 ч в 20:00 больше не принимается).
//  3) Нерабочие даты (праздники) и рабочие дни мастера.
//  4) Время начала/конца из CMS принимается только на шаге 15 минут — иначе форма и сервер расходились
//     (09:10 в настройках → форма предлагала 09:10, 09:25…, а сервер их все отклонял).
//  5) slotStates() — одна функция для формы: какие слоты показать недоступными. Сервер проверяет те же правила
//     через checkSlot(), так что браузер и сервер не могут разойтись.

/** Шаг записи в минутах: 09:00, 09:15, 09:30… */
export const SLOT_STEP_MIN = 15;

/** Значение «любой мастер» в форме. */
export const ANY_MASTER = '';

/** Дни недели в порядке ISO: 1 = понедельник … 7 = воскресенье. Индекс массива = номер − 1. */
export const WEEKDAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 'HH:MM' → true, если это корректное время суток. */
export const isTime = (s) => typeof s === 'string' && TIME_RE.test(s);

/** 'HH:MM' → минуты от полуночи. */
export const toMinutes = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

/** Минуты от полуночи → 'HH:MM'. */
export const fromMinutes = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** Время на сетке 15 минут (09:00, 09:15…). */
const isSlotTime = (s) => isTime(s) && toMinutes(s) % SLOT_STEP_MIN === 0;

/** 'YYYY-MM-DD' → true, только если такая дата существует (2027-02-31 → false). */
export function isRealDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** 'YYYY-MM-DD' → номер дня недели ISO: 1 = Пн … 7 = Вс. Считаем в UTC: дата без времени от часового пояса не зависит. */
export function weekdayOf(date) {
  const [y, m, d] = date.split('-').map(Number);
  return ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) + 1;
}

/**
 * Окно записи на один день: { open, last, close }.
 *  open  — первая запись; last — последняя запись (начало услуги);
 *  close — время закрытия (услуга должна закончиться до него) или null, если не задано.
 * Любая ерунда из CMS заменяется значениями по умолчанию — сайт и функция не падают.
 */
function makeWindow(src, fallback) {
  const open = isSlotTime(src?.open) ? src.open : fallback.open;
  const last = isSlotTime(src?.last) ? src.last : fallback.last;
  if (toMinutes(last) < toMinutes(open)) return { ...fallback };
  let close = isTime(src?.close) ? src.close : fallback.close;
  // Закрытие раньше последней записи — бессмыслица: проверку длительности для этого дня отключаем.
  if (close && toMinutes(close) <= toMinutes(last)) close = null;
  return { open, last, close };
}

/**
 * Расписание записи из settings.json (его правит клиент в /admin/).
 * Возвращает только простые данные (строки, числа, массивы) — объект целиком передаётся в форму через data-атрибут.
 */
export function schedule(settings = {}) {
  const def = makeWindow(
    { open: settings.booking_open, last: settings.booking_last, close: settings.booking_close },
    { open: '09:00', last: '20:00', close: null },
  );

  // week[0] — понедельник … week[6] — воскресенье; null = выходной салона.
  const week = WEEKDAYS.map(() => ({ ...def }));
  for (const d of Array.isArray(settings.booking_weekdays) ? settings.booking_weekdays : []) {
    const n = Number(d?.weekday);
    if (!Number.isInteger(n) || n < 1 || n > 7) continue;
    week[n - 1] = d.closed === true ? null : makeWindow(d, def);
  }

  // Нерабочие даты: ['2027-01-01', …]. Decap сохраняет список строк; на всякий случай понимаем и { date }.
  const closedDates = [];
  for (const x of Array.isArray(settings.booking_closed_dates) ? settings.booking_closed_dates : []) {
    const s = typeof x === 'string' ? x : x?.date;
    if (isRealDate(s) && !closedDates.includes(s)) closedDates.push(s);
  }

  const n = Number(settings.booking_days_ahead);
  const daysAhead = Number.isInteger(n) && n >= 1 && n <= 90 ? n : 30;
  return { open: def.open, last: def.last, close: def.close, daysAhead, week, closedDates };
}

/** Самое раннее открытие и самая поздняя последняя запись за неделю — диапазон слотов для выпадающего списка. */
export function slotRange(sched) {
  const days = sched.week.filter(Boolean);
  if (days.length === 0) return [];
  const from = Math.min(...days.map((d) => toMinutes(d.open)));
  const to = Math.max(...days.map((d) => toMinutes(d.last)));
  const out = [];
  for (let m = from; m <= to; m += SLOT_STEP_MIN) out.push(fromMinutes(m));
  return out;
}

/** Прайс → плоский список услуг, доступных для записи (снятые с публикации не показываем и не принимаем). */
export function serviceList(prices = {}) {
  const out = [];
  for (const c of prices.categories ?? []) {
    for (const i of c.items ?? []) {
      if (i.available === false || typeof i.name !== 'string') continue;
      const name = normalizeName(i.name);
      // Пустые названия и дубли пропускаем: название — ключ услуги, два одинаковых сделали бы цену неоднозначной.
      if (name === '' || out.some((s) => s.name === name)) continue;
      out.push({
        name,
        category: String(c.title ?? ''),
        duration: Math.max(0, Math.min(600, Math.round(Number(i.duration) || 0))),
        price: Number(i.price) || 0,
        price_from: i.price_from === true,
      });
    }
  }
  return out;
}

/** Мастера, к которым сейчас можно записаться. days — рабочие дни (1–7); пустой массив = работает каждый день салона. */
export function activeMasters(data = {}) {
  const out = [];
  for (const m of data.masters ?? []) {
    if (m.active === false || typeof m.name !== 'string') continue;
    const name = normalizeName(m.name);
    if (name === '' || out.some((x) => x.name === name)) continue;
    const days = (Array.isArray(m.work_days) ? m.work_days : [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= 7);
    out.push({ name, role: String(m.role ?? ''), days: [...new Set(days)].sort() });
  }
  return out;
}

/**
 * Приводим название к одному виду: без невидимых символов, пробелы схлопнуты.
 * Тем же способом сервер чистит значение из запроса — поэтому «Маникюр  с покрытием» (два пробела в CMS)
 * больше не превращается в услугу, на которую невозможно записаться.
 */
export function normalizeName(v) {
  return typeof v === 'string'
    ? v
        .replace(/[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .normalize('NFC')
    : '';
}

/**
 * Можно ли записаться на этот день и время. null — можно, иначе — текст ошибки для клиента.
 * Дата и время уже проверены на формат (isRealDate / isTime) — здесь только правила салона.
 *  duration — длительность услуги в минутах (0 = неизвестна, проверку «успеет до закрытия» пропускаем);
 *  master   — объект из activeMasters() или null («любой свободный»).
 * @param {{ closedDates: string[], week: ({ open: string, last: string, close: string | null } | null)[] }} sched
 * @param {string} date
 * @param {string} time
 * @param {number} [duration]
 * @param {{ name: string, days: number[] } | null} [master]
 * @returns {string | null}
 */
export function checkSlot(sched, date, time, duration = 0, master = null) {
  if (sched.closedDates.includes(date)) return 'В этот день салон не работает. Выберите другую дату.';
  const wd = weekdayOf(date);
  const win = sched.week[wd - 1];
  if (!win) return 'В этот день салон не работает. Выберите другую дату.';
  if (toMinutes(time) % SLOT_STEP_MIN !== 0) {
    return `Выберите время с шагом ${SLOT_STEP_MIN} минут (например, 10:00, 10:15, 10:30).`;
  }
  if (time < win.open || time > win.last) return `В этот день запись с ${win.open} до ${win.last}.`;
  if (win.close && duration > 0 && toMinutes(time) + duration > toMinutes(win.close)) {
    const latest = toMinutes(win.close) - duration;
    return latest >= toMinutes(win.open)
      ? `Услуга длится ${duration} мин и не успеет закончиться до закрытия в ${win.close}. Выберите время не позже ${fromMinutes(latest - (latest % SLOT_STEP_MIN))}.`
      : `В этот день услуга не успеет закончиться до закрытия в ${win.close}. Выберите другой день.`;
  }
  if (master && master.days.length > 0 && !master.days.includes(wd)) {
    const names = master.days.map((n) => WEEKDAYS[n - 1]).join(', ');
    return `${master.name} работает: ${names}. Выберите другой день или «Любой свободный мастер».`;
  }
  return null;
}

/**
 * Для формы: состояние каждого слота на выбранную дату. Возвращает Map 'HH:MM' → true (доступен) / false.
 * now — { date, time } по местному времени браузера; прошедшие слоты сегодняшнего дня недоступны.
 * Сервер это не использует: он вызывает checkSlot() и сам сравнивает с текущим временем Казахстана.
 * @param {Parameters<typeof checkSlot>[0]} sched
 * @param {string[]} slots
 * @param {string} date
 * @param {number} duration
 * @param {{ name: string, days: number[] } | null} master
 * @param {{ date: string, time: string }} now
 * @returns {Map<string, boolean>}
 */
export function slotStates(sched, slots, date, duration, master, now) {
  const states = new Map();
  for (const t of slots) {
    const past = date === now.date && t <= now.time;
    states.set(t, !past && isRealDate(date) && checkSlot(sched, date, t, duration, master) === null);
  }
  return states;
}
