import express from "express";
import cors from "cors";
import { Telegraf } from "telegraf";

const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const PUBLIC_URL = process.env.PUBLIC_URL;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "*";

if (!BOT_TOKEN) {
  throw new Error("Не задан BOT_TOKEN");
}

const app = express();
app.use(cors({ origin: ALLOWED_ORIGIN }));
app.use(express.json());

const bot = new Telegraf(BOT_TOKEN);

// Временное хранилище в памяти (для продакшена замени на БД, например Firebase / SQLite / Postgres)
const balances = new Map();
const orders = new Map();
const processedCharges = new Set();

function getBalance(userId) {
  return balances.get(String(userId)) || 0;
}

function addBalance(userId, amount) {
  const key = String(userId);
  const next = getBalance(key) + Number(amount);
  balances.set(key, next);
  return next;
}

// Получить текущий баланс игрока
app.get("/api/balance/:userId", (req, res) => {
  const { userId } = req.params;
  if (!userId) return res.status(400).json({ error: "Нет userId" });
  res.json({ userId: String(userId), balance: getBalance(userId) });
});

// Создать счёт в звёздах (XTR) на указанное количество звёзд
app.post("/api/create-invoice", async (req, res) => {
  try {
    const userId = String(req.body?.userId || "");
    const stars = Number(req.body?.stars);

    if (!userId || !Number.isInteger(stars) || stars < 1 || stars > 100000) {
      return res.status(400).json({ error: "Укажи корректный userId и целое число звёзд" });
    }

    const orderId = `ord_${userId}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    orders.set(orderId, { userId, stars, status: "pending", createdAt: Date.now() });

    const invoiceUrl = await bot.telegram.createInvoiceLink({
      title: "Пополнение в Gift Farm",
      description: `Пополнение баланса на ${stars} звёзд`,
      payload: JSON.stringify({ orderId, userId, stars }),
      provider_token: "",
      currency: "XTR",
      prices: [{ label: `${stars} звёзд`, amount: stars }]
    });

    res.json({ orderId, url: invoiceUrl });
  } catch (err) {
    console.error("create-invoice error:", err);
    res.status(500).json({ error: "Не удалось создать счёт" });
  }
});

// Telegram спрашивает подтверждение перед списанием звёзд
bot.on("pre_checkout_query", async (ctx) => {
  try {
    const query = ctx.update.pre_checkout_query;
    const data = JSON.parse(query.invoice_payload || "{}");
    const order = orders.get(data.orderId);

    if (!order || order.stars !== query.total_amount || query.currency !== "XTR") {
      await ctx.answerPreCheckoutQuery(false, "Счёт устарел или сумма не совпадает.");
      return;
    }

    await ctx.answerPreCheckoutQuery(true);
  } catch (err) {
    console.error("pre_checkout_query error:", err);
    await ctx.answerPreCheckoutQuery(false, "Ошибка проверки платежа.");
  }
});

// Оплата прошла успешно — начисляем звёзды на баланс
bot.on("message", async (ctx) => {
  const payment = ctx.message?.successful_payment;
  if (!payment) return;

  const chargeId = payment.telegram_payment_charge_id;
  if (processedCharges.has(chargeId)) return;
  processedCharges.add(chargeId);

  try {
    const data = JSON.parse(payment.invoice_payload || "{}");
    const userId = String(data.userId || ctx.from?.id || "");
    const stars = Number(payment.total_amount || data.stars || 0);

    if (userId && stars > 0) {
      const newBalance = addBalance(userId, stars);
      const order = orders.get(data.orderId);
      if (order) order.status = "paid";

      console.log(`Начислено ${stars} XTR пользователю ${userId}. Новый баланс: ${newBalance}`);
      await ctx.reply(`Оплата прошла! На баланс зачислено ${stars} звёзд.`);
    }
  } catch (err) {
    console.error("successful_payment error:", err);
  }
});

// Точка входа для вебхука Telegram
app.post("/bot-webhook", (req, res) => {
  bot.handleUpdate(req.body, res);
});

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

app.listen(PORT, async () => {
  console.log(`Сервер запущен на порту ${PORT}`);
  if (PUBLIC_URL) {
    try {
      await bot.telegram.setWebhook(`${PUBLIC_URL.replace(/\/+$/, "")}/bot-webhook`, {
        allowed_updates: ["message", "pre_checkout_query"]
      });
      console.log("Вебхук установлен:", `${PUBLIC_URL}/bot-webhook`);
    } catch (err) {
      console.error("Ошибка установки вебхука:", err);
    }
  } else {
    console.log("PUBLIC_URL не задан — запускаю long polling для локального теста");
    bot.launch({ allowedUpdates: ["message", "pre_checkout_query"] });
  }
});
