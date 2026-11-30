import express from "express";
import cors from "cors";
import crypto from "node:crypto";
import { Telegraf } from "telegraf";
import { createClient } from "@supabase/supabase-js";

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = String(process.env.ADMIN_ID || "");
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "*";
const INIT_DATA_MAX_AGE_SECONDS = 24 * 60 * 60;

for (const [key, value] of Object.entries({ BOT_TOKEN, ADMIN_ID, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY })) {
  if (!value) throw new Error(`Не задана переменная окружения ${key}`);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false }
});
const bot = new Telegraf(BOT_TOKEN);
const app = express();
app.use(cors({ origin: ALLOWED_ORIGIN === "*" ? true : ALLOWED_ORIGIN.split(",").map(x => x.trim()) }));
app.use(express.json({ limit: "32kb" }));

function safeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function verifyTelegramInitData(initData) {
  if (typeof initData !== "string" || !initData) throw new Error("Открой Gift Farm внутри Telegram");
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash) throw new Error("Не удалось проверить Telegram авторизацию");
  params.delete("hash");
  params.delete("signature");
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const calculatedHash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  if (!safeEqual(calculatedHash, receivedHash)) throw new Error("Недействительные данные Telegram");
  const authDate = Number(params.get("auth_date"));
  if (!Number.isFinite(authDate) || Math.floor(Date.now() / 1000) - authDate > INIT_DATA_MAX_AGE_SECONDS || authDate > Math.floor(Date.now() / 1000) + 60) {
    throw new Error("Сессия Telegram устарела. Перезапусти приложение");
  }
  let user;
  try { user = JSON.parse(params.get("user") || "{}"); } catch { throw new Error("Некорректные данные пользователя Telegram"); }
  if (!user.id) throw new Error("Telegram не передал ID пользователя");
  return { id: String(user.id), user };
}

function authFromBody(req, res, next) {
  try {
    const auth = verifyTelegramInitData(req.body?.initData);
    req.telegramUser = auth.user;
    req.telegramUserId = auth.id;
    next();
  } catch (error) {
    res.status(401).json({ ok: false, error: error.message || "Ошибка авторизации" });
  }
}

async function getOrder(orderId) {
  const { data, error } = await supabase.from("star_orders").select("*").eq("order_id", orderId).maybeSingle();
  if (error) throw error;
  return data;
}

app.get("/health", (_req, res) => res.json({ ok: true }));

app.post("/api/create-invoice", authFromBody, async (req, res) => {
  try {
    const amount = Number(req.body?.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > 100000) {
      return res.status(400).json({ ok: false, error: "Укажи сумму от 1 до 100000 звёзд" });
    }

    const promoCode = String(req.body?.promo || "").trim().toUpperCase().slice(0, 24);
    let bonusStars = 0;
    if (promoCode) {
      const { data: promo, error: promoError } = await supabase
        .from("promo_codes").select("code, bonus_stars, uses_left")
        .eq("code", promoCode).maybeSingle();
      if (promoError) throw promoError;
      if (!promo || promo.uses_left < 1) return res.status(400).json({ ok: false, error: "Промокод недействителен или закончились активации" });
      bonusStars = Number(promo.bonus_stars) || 0;
    }

    const orderId = crypto.randomUUID();
    const { error: userError } = await supabase.from("users")
      .upsert({ telegram_id: req.telegramUserId }, { onConflict: "telegram_id", ignoreDuplicates: true });
    if (userError) throw userError;

    const { error: orderError } = await supabase.from("star_orders").insert({
      order_id: orderId,
      telegram_id: req.telegramUserId,
      amount,
      promo_code: promoCode || null,
      bonus_stars: bonusStars,
      status: "pending"
    });
    if (orderError) throw orderError;

    const invoiceLink = await bot.telegram.createInvoiceLink({
      title: "Пополнение Gift Farm",
      description: `Пополнение баланса на ${amount} Telegram Stars${bonusStars ? ` + бонус ${bonusStars} ⭐` : ""}`,
      payload: orderId,
      provider_token: "",
      currency: "XTR",
      prices: [{ label: `${amount} Telegram Stars`, amount }]
    });

    res.json({ ok: true, invoice_link: invoiceLink, order_id: orderId });
  } catch (error) {
    console.error("create-invoice:", error);
    res.status(500).json({ ok: false, error: "Не удалось создать счёт. Попробуй позже" });
  }
});

app.post("/api/balance", authFromBody, async (req, res) => {
  try {
    const { data, error } = await supabase.from("users")
      .select("balance").eq("telegram_id", req.telegramUserId).maybeSingle();
    if (error) throw error;
    res.json({ ok: true, balance: Number(data?.balance || 0) });
  } catch (error) {
    console.error("balance:", error);
    res.status(500).json({ ok: false, error: "Не удалось получить баланс" });
  }
});

app.post("/api/admin/promo", authFromBody, async (req, res) => {
  if (req.telegramUserId !== ADMIN_ID) return res.status(403).json({ ok: false, error: "Нет доступа" });
  try {
    const code = String(req.body?.code || "").trim().toUpperCase();
    const bonusStars = Number(req.body?.amount);
    const uses = Number(req.body?.uses);
    if (!/^[A-Z0-9_-]{3,24}$/.test(code) || !Number.isInteger(bonusStars) || bonusStars < 1 || bonusStars > 100000 || !Number.isInteger(uses) || uses < 1 || uses > 100000) {
      return res.status(400).json({ ok: false, error: "Проверь код, бонус и количество активаций" });
    }
    const { error } = await supabase.from("promo_codes").insert({ code, bonus_stars: bonusStars, uses_left: uses });
    if (error) {
      if (error.code === "23505") return res.status(409).json({ ok: false, error: "Такой промокод уже существует" });
      throw error;
    }
    res.json({ ok: true });
  } catch (error) {
    console.error("admin promo:", error);
    res.status(500).json({ ok: false, error: "Не удалось создать промокод" });
  }
});

bot.on("pre_checkout_query", async (ctx) => {
  try {
    const query = ctx.update.pre_checkout_query;
    const order = await getOrder(query.invoice_payload);
    const valid = order && order.status === "pending" &&
      String(order.telegram_id) === String(query.from.id) &&
      Number(order.amount) === Number(query.total_amount) && query.currency === "XTR";
    await ctx.answerPreCheckoutQuery(Boolean(valid), valid ? undefined : "Счёт устарел или данные оплаты не совпадают. Создай новый счёт.");
  } catch (error) {
    console.error("pre_checkout_query:", error);
    await ctx.answerPreCheckoutQuery(false, "Не удалось проверить платёж. Попробуй ещё раз.").catch(() => {});
  }
});

bot.on("message", async (ctx) => {
  const payment = ctx.message?.successful_payment;
  if (!payment) return;
  try {
    const order = await getOrder(payment.invoice_payload);
    if (!order || String(order.telegram_id) !== String(ctx.from.id) ||
        Number(order.amount) !== Number(payment.total_amount) || payment.currency !== "XTR") {
      console.error("Платёж не сопоставлен с заказом", payment.telegram_payment_charge_id);
      await ctx.reply("Платёж получен, но его не удалось автоматически сопоставить. Напиши в поддержку @Lovs_mee.");
      return;
    }

    const { data, error } = await supabase.rpc("process_star_payment", {
      p_telegram_id: String(order.telegram_id),
      p_amount: Number(order.amount),
      p_charge_id: payment.telegram_payment_charge_id,
      p_order_id: order.order_id,
      p_promo_code: order.promo_code,
      p_bonus_stars: Number(order.bonus_stars || 0)
    });
    if (error) throw error;

    const totalCredited = Number(order.amount) + Number(data?.bonus_stars || 0);
    await ctx.reply(`Оплата прошла! На баланс Gift Farm зачислено ${totalCredited} ⭐.`);
    await bot.telegram.sendMessage(ADMIN_ID,
      `💰 Новое пополнение Gift Farm\nПользователь: ${ctx.from.id}\nОплачено: ${order.amount} ⭐\nБонус: ${data?.bonus_stars || 0} ⭐\nНачислено: ${totalCredited} ⭐`
    ).catch(err => console.error("Не удалось уведомить администратора:", err.message));
  } catch (error) {
    console.error("successful_payment:", error);
    await ctx.reply("Платёж получен, но возникла ошибка зачисления. Обратись в поддержку @Lovs_mee.").catch(() => {});
  }
});

app.listen(PORT, async () => {
  console.log(`Gift Farm payment server listening on ${PORT}`);
  try {
    await bot.telegram.deleteWebhook({ drop_pending_updates: false });
    await bot.launch({ allowedUpdates: ["message", "pre_checkout_query"] });
    console.log("Telegram bot polling started");
  } catch (error) {
    console.error("Не удалось запустить Telegram-бота:", error);
    process.exit(1);
  }
});

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
