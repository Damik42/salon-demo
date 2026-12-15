# Демо-сайт салона красоты «Ару Studio» (Astro + Decap CMS)

Образец для портфолио №2: салон красоты в Караганде. Главная, прайс услуг в ₸, мастера, галерея работ,
отзывы, онлайн-запись на услугу → Telegram, контакты, карта (2ГИС + Google), панель `/admin/`,
где владелец сам правит прайс, мастеров, фото работ, отзывы, контакты и часы записи.

Основа — демо кафе (v0.1) с исправлениями безопасности v2 (Turnstile, экранирование в Telegram,
проверка дат, лимит по байтам, referrerPolicy карты, CSP с challenges.cloudflare.com, CODEOWNERS).

## Что внутри

| Путь | Что это |
|---|---|
| `src/data/*.json` | Весь контент: прайс, мастера, галерея, отзывы, главная, контакты и часы записи. Это правит клиент через CMS |
| `src/assets/uploads/` | Фото. Astro сам делает из них AVIF/WebP нужных размеров. Сейчас там абстрактные заглушки |
| `src/pages/` | Страницы: `/`, `/prices/`, `/masters/`, `/gallery/`, `/privacy/`, 404 |
| `src/components/` | Форма записи, строки прайса, карточки мастеров и отзывов, галерея, карта |
| `src/lib/booking-rules.mjs` | Правила записи, общие для формы и сервера: часы, шаг 15 мин, список услуг и мастеров |
| `netlify/functions/appointment.mjs` | Приём записи: проверки, антиспам, капча, отправка в Telegram |
| `tests/appointment.test.mjs` | Тесты функции записи (без сети, Telegram и Cloudflare подменены) |
| `tests/attacks.test.mjs` | Тесты атак: подмена услуги/цены, расписание, флуд, chunked-тело, дубли |
| `public/admin/` | Decap CMS: `index.html` + `config.yml` (какие поля редактируются) |
| `netlify.toml` | Сборка, заголовки безопасности, CSP для `/admin/`, кеш |
| `.github/CODEOWNERS` | Изменения кода требуют вашего одобрения (см. раздел «Защита репозитория») |

## 1. Запуск на Windows (PowerShell, VS Code)

Нужен **Node.js 22.23+ или 24 LTS** (Astro 7 требует новее 22.23). Проверка: `node -v`.

```powershell
# распаковать архив, затем:
cd C:\projects\salon-demo
npm ci                              # ставит точно те версии, что в package-lock.json (~1 минута)
Copy-Item .env.example .env         # тестовые ключи Turnstile для локальной работы
npm run dev                         # сайт на http://localhost:4321
```

Проверки перед деплоем:

```powershell
npm test          # все тесты: функция записи + атаки
npm audit         # должно быть: found 0 vulnerabilities
npm run build     # сборка, как на хостинге
npm run preview   # посмотреть сборку: http://localhost:4321
```

> Без файла `.env` `npm run build` остановится с ошибкой «Не задан PUBLIC_TURNSTILE_SITE_KEY». Это сделано
> специально: на Netlify без ключа сайт не соберётся, и форма-«пустышка» не попадёт на боевой домен.
> Сборка с тестовым ключом выводит предупреждение — локально это нормально.

## 2. CMS локально (без интернета и логина)

Два терминала в VS Code (`` Ctrl+Shift+` `` — новый терминал):

```powershell
npm run cms    # терминал 1: локальный сервер Decap (пишет прямо в файлы проекта)
npm run dev    # терминал 2
```

Откройте http://localhost:4321/admin/ → «Войти». Изменения сразу видны в `src/data/*.json`.
`decap-server` не входит в зависимости проекта: `npm run cms` запускает его через `npx` с точной версией
(3.12.0), поэтому он не попадает ни в сборку, ни в `npm audit` сайта.

## 3. Бот для заявок в Telegram

1. В Telegram: `@BotFather` → `/newbot` → получите **токен**.
2. Создайте группу «Записи», добавьте туда бота и администратора салона, напишите в группе любое сообщение.
3. Узнайте **chat id** — НЕ через адресную строку браузера (токен останется в истории и синхронизируется в облако):
   ```powershell
   $env:TG = Read-Host "Токен бота"     # введённый текст не сохраняется в истории PowerShell
   curl.exe -s "https://api.telegram.org/bot$env:TG/getUpdates"
   Remove-Item Env:TG
   ```
   В ответе найдите `"chat":{"id":-100...}` — это chat id.
4. В группе: «Изменить» → **Автоудаление сообщений → 1 месяц**. Политика конфиденциальности обещает хранить
   заявки не дольше 30 дней — без автоудаления они лежат в Telegram вечно, и обещание ложное.
5. Токен и chat id — **только** в переменные окружения Netlify (шаг 5). В код и в Git — никогда.

Проверить форму локально вместе с функцией: `npm i -g netlify-cli`, вписать токен и chat id в `.env`,
затем `netlify dev` (сайт на http://localhost:8888, форма реально шлёт в Telegram; капча — тестовая).

## 4. Cloudflare Turnstile (капча)

1. dash.cloudflare.com → Turnstile → Add widget → домен сайта (например `salon-demo.netlify.app`), режим **Managed**.
2. Получите **Site key** (публичный) и **Secret key** (секрет).
3. Оба — в переменные окружения Netlify (шаг 5). Тестовые ключи из `.env.example` функция принимает только на localhost.

## 5. Деплой на Netlify

1. Создать **приватный** репозиторий на GitHub и запушить проект:
   ```powershell
   git init; git add .; git commit -m "Демо-сайт салона красоты"
   git branch -M main
   git remote add origin https://github.com/<логин>/salon-demo.git
   git push -u origin main
   ```
   Перед коммитом: `git status` — файла `.env` в списке быть не должно (он в `.gitignore`).
2. Netlify → Add new project → Import from GitHub → выбрать репозиторий. Настройки подтянутся из `netlify.toml`.
3. Project configuration → Environment variables (секреты — с галочкой «Contains secret values»):
   `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TURNSTILE_SECRET_KEY`, `PUBLIC_TURNSTILE_SITE_KEY`,
   `SITE_URL` (например `https://salon-demo.netlify.app`). Затем Deploys → Trigger deploy.
   **Deploy contexts для трёх секретов — только Production.** По умолчанию переменная доступна всем контекстам,
   а Deploy Preview собирается из кода ветки pull request'а: кто может создать ветку (а Git Gateway это позволяет
   любому, кто вошёл в `/admin/`), тот поменяет в ней `netlify.toml` или функцию и вытащит токен в превью.
   В превью форма записи ответит «временно недоступна» — так и задумано.
4. CMS для клиента: Project configuration → **Identity** → Enable; Registration → **Invite only**;
   Services → **Git Gateway** → Enable. Identity → Invite users → e-mail владельца.
5. В логе деплоя проверить, что функция `appointment` собрана и правило rate limit применено.
6. Проверки после деплоя:
   ```powershell
   curl.exe -sI https://<сайт>/admin/ | Select-String "content-security"   # ровно одна строка, с unpkg
   curl.exe -s https://<сайт>/ | Select-String "Content-Security-Policy"    # meta со строгим CSP на месте
   ```
   PageSpeed: https://pagespeed.web.dev (цель — 90+ на мобильных). Заголовки: https://securityheaders.com
   (он смотрит только HTTP-заголовки и не видит CSP в meta — см. «Безопасность»).

## 6. Защита репозитория (обязательно для сайта клиента)

Git Gateway даёт вошедшему в `/admin/` запись во **весь** репозиторий. Кто узнал пароль клиента — может
поменять код функции записи или телефон салона на свой. Защита:

1. `publish_mode: editorial_workflow` в `public/admin/config.yml` уже включён — правки идут через pull request.
2. **Отдельный GitHub-аккаунт для Git Gateway** (например, `salon-cms-bot`): пригласите его в репозиторий с правом Write,
   выпустите у него fine-grained token только на этот репозиторий (Contents и Pull requests: Read and write)
   и вставьте в Netlify → Identity → Services → Git Gateway. Зачем: Git Gateway действует от имени владельца токена.
   Если это ваш токен, а вы в списке обхода правил (иначе вы не сможете сами вливать код), — защита не работает.
3. GitHub → Settings → Rules → Rulesets → New branch ruleset на `main`: Enforcement **Active**;
   «Require a pull request before merging» с **Required approvals = 0** и галочкой «Require review from Code Owners»;
   «Block force pushes», «Restrict deletions». Bypass list — **только ваш аккаунт**, бот туда не добавляется.
4. `.github/CODEOWNERS` уже настроен: код и `src/data/settings.json` (телефон, WhatsApp, часы) — только с вашего
   одобрения; прайс, мастера, галерея, отзывы и фото — без него (клиент публикует их сам).
5. Netlify Identity: Registration — **Invite only**, External providers — выключены. Двухфакторной защиты у Identity
   нет: попросите клиента поставить длинный уникальный пароль (менеджер паролей).
6. Netlify пометил Git Gateway устаревшим (работает, но получает только исправления безопасности).
   Для новых клиентов закладывайте в оценку возможный переход на другой способ входа в CMS.

## 7. Перед сдачей клиенту (чек-лист)

- [ ] `src/data/settings.json` (или `/admin/` → «Контакты, часы работы, запись»): название, телефон, WhatsApp,
      адрес, координаты и ссылка на карточку 2ГИС, часы работы, **время первой и последней записи**, на сколько дней вперёд
- [ ] Прайс, мастера, фото работ — реальные, фото с согласия мастеров и клиентов
- [ ] Отзывы — только настоящие (2ГИС, Google, Instagram) с согласия авторов; снять галочку «Показывать пометку „пример“»
- [ ] `SITE_URL` в Netlify (переменная доступна при сборке): домен клиента — из неё берутся canonical, sitemap и `robots.txt`
- [ ] Текст `/privacy/` сверить с юристом
- [ ] Тестовая запись дошла в Telegram; 6 заявок подряд — получили «слишком много попыток»
- [ ] `.github/CODEOWNERS`: логин владельца репозитория (2 строки)
- [ ] В Telegram-группе включено автоудаление через 1 месяц
- [ ] Секреты в Netlify — только для контекста Production; Git Gateway — токен бот-аккаунта; ruleset активен
- [ ] После любого исправления безопасности в функции — новый токен бота (`/revoke` в @BotFather) и redeploy:
      старые деплои Netlify доступны по адресам вида `https://<id>--<сайт>.netlify.app` вместе со старым кодом
      функции и теми секретами, что были при их сборке

## Безопасность: что сделано

- **Секреты**: только переменные окружения Netlify; `.env` в `.gitignore`. В логах функции — только коды ошибок, без токена и данных клиента.
- **Форма записи**: honeypot, проверка времени заполнения (≥ 3 с), Cloudflare Turnstile (проверка на сервере: домен и action),
  валидация в браузере и на сервере, лимит Netlify 5 запросов/мин с IP + запасной лимит в памяти, лимит тела 4 КБ по байтам.
- **Услуга и мастер** проверяются по прайсу и списку мастеров; в Telegram уходят названия, длительность и цена из данных
  сайта, а не из запроса.
- **Дата и время**: дата существует (31.02 не проходит), не в прошлом, не дальше N дней; часы — свои для каждого дня недели,
  выходные и праздники закрыты, услуга должна закончиться до закрытия, мастер — в свой рабочий день; шаг 15 минут;
  прошедшее время сегодня отклоняется (по часовому поясу Казахстана). Правила общие для формы и сервера.
- **Флуд**: одинаковая повторная заявка не дублируется в Telegram; не больше 3 заявок на номер за сутки
  (в памяти функции — см. ограничения в отчёте). Слоты сайт не бронирует: администратор подтверждает запись звонком,
  поэтому «занять все слоты» нельзя — можно только прислать много заявок, и это режут капча и лимиты.
- **Telegram**: `parse_mode: HTML`, всё введённое клиентом экранировано и стоит в `<code>`/`<pre>`; невидимые и
  «переворачивающие» Unicode-символы удаляются; подделать строку «как от сайта» нельзя.
- **CSRF**: у сайта нет cookie и сессий; функция принимает только JSON и только с `Origin` своего домена по https.
- **XSS**: Astro экранирует весь вывод; ответ сервера и подписи галереи выводятся через `textContent`; ссылка на 2ГИС
  из CMS перепроверяется при сборке (только `https://2gis.kz/…`, иначе `javascript:`-ссылка стала бы XSS).
- **CSP**: строгий (`script-src 'self' https://challenges.cloudflare.com`, без `unsafe-inline`) — в `<meta>` каждой страницы;
  для `/admin/` — свой, мягче (требование Decap), заголовком. Почему так — комментарий в `netlify.toml`.
  Минус: securityheaders.com не видит CSP в meta и снизит оценку, хотя браузер политику применяет.
- **Остальные заголовки**: HSTS, nosniff, Referrer-Policy, X-Frame-Options DENY, Permissions-Policy, COOP.
- **Сторонний код**: до начала заполнения формы на странице нет ни одного внешнего скрипта; Turnstile грузится при
  первом касании формы, карта Google — по кнопке. Decap CMS — с unpkg, точная версия и SRI-хеш.

## Обновление Decap CMS (пересчёт SRI)

```powershell
npm pack decap-cms@<версия>
tar -xzf decap-cms-<версия>.tgz
# хеш (PowerShell 7):
$h = [Convert]::ToBase64String((Get-FileHash package\dist\decap-cms.js -Algorithm SHA384 | % { [Convert]::FromHexString($_.Hash) }))
"sha384-$h"
```
Поменять версию и `integrity` в `public/admin/index.html` и версию в CSP для `/admin/*` в `netlify.toml`.
