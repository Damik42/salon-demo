// astro.config.mjs — главный конфиг Astro.
// Шаг 1: site — боевой адрес сайта. Нужен для canonical, Open Graph и sitemap.
//        Замените на домен клиента перед деплоем (или задайте SITE_URL в Netlify).
// Шаг 2: Tailwind 4 подключается как плагин Vite (отдельная интеграция больше не нужна).
// Шаг 3: build.inlineStylesheets: 'never' — весь CSS идёт отдельными файлами.
//        Так строгий CSP не требует 'unsafe-inline' для стилей.
import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';
import sitemap from '@astrojs/sitemap';

export default defineConfig({
  site: process.env.SITE_URL || 'https://aru-studio-karaganda.netlify.app',
  output: 'static',
  integrations: [sitemap()],
  build: {
    inlineStylesheets: 'never',
  },
  vite: {
    plugins: [tailwindcss()],
    build: {
      // 0 = никогда не встраивать скрипты и ассеты в HTML (нужно для строгого CSP)
      assetsInlineLimit: 0,
    },
  },
});
