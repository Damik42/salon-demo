// src/lib/images.ts
// Decap CMS сохраняет картинку как строку пути: "/src/assets/uploads/latte.jpg".
// Astro оптимизирует (WebP, ресайз) только импортированные картинки,
// поэтому заранее собираем все файлы из uploads через import.meta.glob
// и по строке пути находим нужный объект ImageMetadata.
import type { ImageMetadata } from 'astro';

const files = import.meta.glob<{ default: ImageMetadata }>(
  '/src/assets/uploads/*.{jpg,jpeg,png,webp,avif}',
  { eager: true },
);

/** Возвращает картинку по пути из CMS или null, если поле пустое/файла нет. */
export function getUpload(path?: string | null): ImageMetadata | null {
  if (!path) return null;
  const mod = files[path];
  if (!mod) {
    // Не роняем сборку из-за одной битой картинки, но пишем в лог сборки.
    console.warn(`[images] Файл не найден: ${path}`);
    return null;
  }
  return mod.default;
}
