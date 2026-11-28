# Gift Farm Stars Server

Сервер на Node.js + Express + Telegraf для создания счетов в звёздах Telegram (`XTR`) и зачисления баланса после оплаты.

## Куда что вставлять

1. **На сервер (Render, Railway, VPS и т.п.):**
   - Залей содержимое этой папки (`package.json`, `server.js`).
   - В настройках хостинга задай переменные окружения:
     - `BOT_TOKEN` — токен бота из `@BotFather`
     - `PUBLIC_URL` — публичный HTTPS-адрес твоего сервера (например, `https://giftfarm-pay.onrender.com`)
     - `ALLOWED_ORIGIN` — адрес сайта (например, `https://твой-ник.github.io`)
   - Команда запуска: `npm install && npm start` (или `npm start`, если зависимости уже установлены).

2. **На сайт (GitHub Pages / фронтенд):**
   - **Не клади** `server.js` и `BOT_TOKEN` в репозиторий GitHub Pages.
   - Код из `client-deposit-snippet.js` вставь в клиентский JS (`app.js` или блок `<script>`) и вызывай `depositStars(stars, "https://твой-сервер.onrender.com")` при нажатии на пополнение.
