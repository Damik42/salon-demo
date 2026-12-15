// src/pages/robots.txt.ts — robots.txt собирается при `astro build` (заменяет статический public/robots.txt).
// Шаг 1: адрес сайта берём из Astro.site — его задаёт `site` в astro.config.mjs,
//        а туда он приходит из переменной SITE_URL в Netlify. Захардкоженного домена здесь нет.
// Шаг 2: /admin/ (панель Decap CMS) закрываем от индексации — как и раньше.
// Шаг 3: строка Sitemap добавляется, только если site задан; адрес строится через URL,
//        поэтому лишний или недостающий «/» в SITE_URL ничего не ломает.
import type { APIRoute } from 'astro';

// Сайт статический: файл генерируется один раз при сборке и кладётся в dist/robots.txt.
export const prerender = true;

export const GET: APIRoute = ({ site }) => {
  const lines = ['User-agent: *', 'Disallow: /admin/'];

  if (site) {
    // BASE_URL = '/' по умолчанию; если когда-нибудь появится base, sitemap окажется под ним — учтём это.
    const root = new URL(import.meta.env.BASE_URL, site);
    lines.push(`Sitemap: ${new URL('sitemap-index.xml', root).href}`);
  }

  return new Response(lines.join('\n') + '\n', {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
