// src/lib/format.ts — общие форматтеры.

/** 8000 → "8 000 ₸", с from=true → "от 8 000 ₸" (неразрывные пробелы, чтобы цена не переносилась) */
export function formatPrice(value: number, from = false): string {
  const n = new Intl.NumberFormat('ru-RU').format(value).replace(/\s/g, '\u00a0') + '\u00a0₸';
  return from ? `от\u00a0${n}` : n;
}

/** 90 → "1 ч 30 мин", 45 → "45 мин", 0 → "" */
export function formatDuration(min: number): string {
  if (!min || min <= 0) return '';
  const h = Math.floor(min / 60);
  const m = min % 60;
  return [h ? `${h}\u00a0ч` : '', m ? `${m}\u00a0мин` : ''].filter(Boolean).join(' ');
}

/** "+7 700 000 00 00" → "tel:+77000000000" */
export function telHref(phone: string): string {
  return 'tel:' + phone.replace(/[^\d+]/g, '');
}

/** Номер WhatsApp только цифрами + готовый текст сообщения */
export function waHref(number: string, text = 'Здравствуйте! Хочу записаться в салон.'): string {
  return `https://wa.me/${number.replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;
}

/** Ссылка «Записаться» с заранее выбранной услугой или мастером: /?service=…#booking */
export function bookHref(params: { service?: string; master?: string }): string {
  const q = new URLSearchParams();
  if (params.service) q.set('service', params.service);
  if (params.master) q.set('master', params.master);
  const s = q.toString();
  return `/${s ? `?${s}` : ''}#booking`;
}
