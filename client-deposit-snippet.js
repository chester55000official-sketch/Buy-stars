// Вставь этот код в свой фронтенд (например, в app.js или отдельный скрипт)
// и вызови depositStars(нужноеЧислоЗвёзд, "https://твой-сервер.onrender.com")

async function depositStars(stars, apiBaseUrl = "https://твой-сервер.onrender.com") {
  const tg = window.Telegram?.WebApp;
  const userId = tg?.initDataUnsafe?.user?.id || "demo_user";
  const amount = Number(stars);

  if (!Number.isInteger(amount) || amount < 1) {
    alert("Введи корректное число звёзд");
    return;
  }

  const cleanUrl = apiBaseUrl.replace(/\/+$/, "");
  const res = await fetch(`${cleanUrl}/api/create-invoice`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userId, stars: amount })
  });
  const data = await res.json();
  if (!res.ok || !data.url) {
    alert(data.error || "Ошибка создания счёта");
    return;
  }

  if (tg?.openInvoice) {
    tg.openInvoice(data.url, async (status) => {
      if (status === "paid") {
        await new Promise((r) => setTimeout(r, 800));
        const balRes = await fetch(`${cleanUrl}/api/balance/${userId}`);
        const balData = await balRes.json();
        const el = document.getElementById("balance");
        if (el && typeof balData.balance === "number") {
          el.textContent = balData.balance;
        }
      }
    });
  } else {
    window.open(data.url, "_blank");
  }
}
