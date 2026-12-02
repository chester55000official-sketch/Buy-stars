import express from "express";
import cors from "cors";
import crypto from "crypto";
import { Telegraf } from "telegraf";
import { createClient } from "@supabase/supabase-js";

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const PUBLIC_URL = process.env.PUBLIC_URL;
const ADMIN_ID = String(process.env.ADMIN_ID || "");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!BOT_TOKEN || !PUBLIC_URL || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error("Не заданы обязательные переменные окружения Render");
  process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);

const supabase = createClient(
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY
);

// Проверка подлинности Telegram Web App initData
function verifyTelegramInitData(initData) {
  if (!initData || typeof initData !== "string") {
    throw new Error("Не переданы данные Telegram");
  }

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");

  if (!hash) {
    throw new Error("Отсутствует hash Telegram");
  }

  params.delete("hash");

  const authDate = Number(params.get("auth_date"));

  if (!authDate || Date.now() / 1000 - authDate > 86400) {
    throw new Error("Данные Telegram устарели");
  }

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const secretKey = crypto
    .createHmac("sha256", "WebAppData")
    .update(BOT_TOKEN)
    .digest();

  const calculatedHash = crypto
    .createHmac("sha256", secretKey)
    .update(dataCheckString)
    .digest("hex");

  const hashBuffer = Buffer.from(hash, "hex");
  const calculatedBuffer = Buffer.from(calculatedHash, "hex");

  if (
    hashBuffer.length !== calculatedBuffer.length ||
    !crypto.timingSafeEqual(hashBuffer, calculatedBuffer)
  ) {
    throw new Error("Неверная подпись Telegram");
  }

  const userData = params.get("user");

  if (!userData) {
    throw new Error("Не найден пользователь Telegram");
  }

  const user = JSON.parse(userData);

  if (!user.id) {
    throw new Error("Не найден ID пользователя");
  }

  return user;
}

// Создание пользователя в Supabase
async function ensureUser(telegramId) {
  const { error } = await supabase
    .from("users")
    .upsert(
      { telegram_id: telegramId },
      { onConflict: "telegram_id", ignoreDuplicates: true }
    );

  if (error) throw error;
}

// Проверка здоровья сервера
app.get("/health", (req, res) => {
  res.json({ status: "ok" });
});

// Получение актуального баланса пользователя из Supabase.
app.post("/api/balance", async (req, res) => {
  try {
    const user = verifyTelegramInitData(req.body?.initData);
    const telegramId = user.id;

    await ensureUser(telegramId);

    const { data, error } = await supabase
      .from("users")
      .select("balance")
      .eq("telegram_id", telegramId)
      .single();

    if (error) throw error;

    const balance = Number(data?.balance ?? 0);

    if (!Number.isSafeInteger(balance) || balance < 0) {
      throw new Error("В базе найден некорректный баланс пользователя");
    }

    return res.json({ ok: true, balance });
  } catch (error) {
    console.error("Ошибка получения баланса:", error);
    return res.status(400).json({
      ok: false,
      error: error.message || "Не удалось получить баланс"
    });
  }
});
// Создание ссылки на оплату Stars
app.post("/api/create-invoice", async (req, res) => {
  try {
    const { initData, amount, promo } = req.body;

    const user = verifyTelegramInitData(initData);
    const telegramId = user.id;

    const stars = Number(amount);

    if (!Number.isInteger(stars) || stars < 1 || stars > 100000) {
      return res.status(400).json({
        error: "Некорректное количество Stars"
      });
    }

    await ensureUser(telegramId);

    let bonusAmount = 0;
    let promoCode = null;

    if (promo && String(promo).trim()) {
      promoCode = String(promo).trim().toUpperCase();

      const { data, error } = await supabase.rpc(
        "reserve_promo_code",
        { p_code: promoCode }
      );

      if (error) throw error;

      if (data === null || data === undefined) {
        return res.status(400).json({
          error: "Промокод недействителен или закончились активации"
        });
      }

      bonusAmount = Number(data);
    }

    const orderId = crypto.randomUUID();

    const { error: insertError } = await supabase
      .from("payments")
      .insert({
        order_id: orderId,
        telegram_id: telegramId,
        amount: stars,
        bonus_amount: bonusAmount,
        promo_code: promoCode,
        currency: "XTR",
        status: "pending"
      });

    if (insertError) throw insertError;

    // Создаём счёт через Telegram Bot API
    const invoiceLink = await bot.telegram.callApi(
      "createInvoiceLink",
      {
        title: "Пополнение Gift Farm",
        description: `Пополнение баланса на ${stars} Telegram Stars`,
        payload: orderId,
        provider_token: "",
        currency: "XTR",
        prices: [
          {
            label: "Пополнение баланса",
            amount: stars
          }
        ]
      }
    );

    res.json({ invoice_link: invoiceLink });

  } catch (error) {
    console.error("Ошибка создания платежа:", error);

    res.status(400).json({
      error: error.message || "Не удалось создать платёж"
    });
  }
});

// Создание промокода администратором
app.post("/api/admin/promo", async (req, res) => {
  try {
    const { initData, code, amount, uses } = req.body;

    const user = verifyTelegramInitData(initData);

    if (String(user.id) !== ADMIN_ID) {
      return res.status(403).json({
        error: "Нет доступа"
      });
    }

    const promo = String(code || "").trim().toUpperCase();
    const bonus = Number(amount);
    const maxUses = Number(uses);

    if (
      !promo ||
      !Number.isInteger(bonus) ||
      bonus < 1 ||
      !Number.isInteger(maxUses) ||
      maxUses < 1
    ) {
      return res.status(400).json({
        error: "Проверьте данные промокода"
      });
    }

    const { error } = await supabase
      .from("promo_codes")
      .insert({
        code: promo,
        bonus_stars: bonus,
        max_uses: maxUses,
        used_count: 0,
        active: true
      });

    if (error) {
      if (error.code === "23505") {
        return res.status(400).json({
          error: "Такой промокод уже существует"
        });
      }

      throw error;
    }

    res.json({
      success: true,
      message: "Промокод создан"
    });

  } catch (error) {
    console.error("Ошибка создания промокода:", error);

    res.status(400).json({
      error: error.message || "Не удалось создать промокод"
    });
  }
});
// Проверка платежа перед оплатой
bot.on("pre_checkout_query", async (ctx) => {
  try {
    const query = ctx.update.pre_checkout_query;
    const orderId = query.invoice_payload;

    const { data: payment, error } = await supabase
      .from("payments")
      .select("telegram_id, amount, status")
      .eq("order_id", orderId)
      .maybeSingle();

    if (error) throw error;

    const valid =
      payment &&
      payment.status === "pending" &&
      String(payment.telegram_id) === String(query.from.id) &&
      Number(payment.amount) === Number(query.total_amount) &&
      query.currency === "XTR";

    if (!valid) {
      await ctx.answerPreCheckoutQuery(
        false,
        "Платёж не найден или уже обработан"
      );
      return;
    }

    await ctx.answerPreCheckoutQuery(true);

  } catch (error) {
    console.error("Ошибка проверки платежа:", error);

    try {
      await ctx.answerPreCheckoutQuery(
        false,
        "Не удалось проверить платёж. Попробуйте позже."
      );
    } catch (e) {
      console.error(e);
    }
  }
});

// Зачисление Stars после успешной оплаты
bot.on("message", async (ctx) => {
  const payment = ctx.message?.successful_payment;

  if (!payment) return;

  try {
    const orderId = payment.invoice_payload;

    const { data: order, error } = await supabase
      .from("payments")
      .select("telegram_id, amount, status")
      .eq("order_id", orderId)
      .maybeSingle();

    if (error) throw error;

    if (
      !order ||
      order.status !== "pending" ||
      String(order.telegram_id) !== String(ctx.from.id) ||
      Number(order.amount) !== Number(payment.total_amount) ||
      payment.currency !== "XTR"
    ) {
      console.error("Платёж не прошёл проверку:", orderId);
      return;
    }

    const { data: completed, error: completeError } =
      await supabase.rpc("complete_stars_payment", {
        p_order_id: orderId,
        p_telegram_payment_charge_id:
          payment.telegram_payment_charge_id
      });

    if (completeError) throw completeError;

    if (!completed) {
      console.log("Платёж уже обработан или не найден:", orderId);
      return;
    }

    await ctx.reply(
      "Оплата прошла успешно! Звёзды зачислены на баланс Gift Farm."
    );

  } catch (error) {
    console.error("Ошибка зачисления платежа:", error);
    // При сбое базы/RPC возвращаем ошибку webhook.
    throw error;
  }
});

// Webhook Telegram
app.use(bot.webhookCallback("/bot-webhook"));

app.listen(PORT, async () => {
  console.log(`Gift Farm server запущен на порту ${PORT}`);

  try {
    await bot.telegram.setWebhook(
      `${PUBLIC_URL.replace(/\/$/, "")}/bot-webhook`,
      {
        allowed_updates: ["message", "pre_checkout_query"]
      }
    );

    console.log("Webhook Telegram успешно установлен");

  } catch (error) {
    console.error("Не удалось установить webhook:", error);
  }
});
