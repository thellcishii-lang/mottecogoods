/* mottECOgoods 注文金額でSquare決済する入口。
   注文ボタン（各商品ページ）から商品・数量・送料区分・請求書/領収書の要否を受け取り、
   合計金額はここで再計算して（画面側の金額は信用しない）、
   その金額のSquare決済リンクを都度作ってURLを返す。

   必要な環境変数（Vercelプロジェクト mottecogoods の Settings > Environment Variables）:
     SQUARE_ACCESS_TOKEN  … Square Developer Dashboard の本番アクセストークン
     SQUARE_LOCATION_ID   … 同じアプリの Locations に出る店舗ID
     SQUARE_ENVIRONMENT   … 任意。sandbox と入れるとテスト環境、本番は未設定でよい
   未設定の間は 503 を返し、画面側は今まで通り問い合わせフォームへ引き継ぐ。 */

const PRODUCTS = {
  craftbox: { name: "オリジナルクラフトボックス", unitEx: 10000, shipEx: 2500 },
  craftbag: { name: "オリジナルクラフトバッグ", unitEx: 6000, shipEx: 2500 },
  "startup-kit": { name: "スタートアップキット", unitEx: 20000, shipEx: 5000 },
};

function yen(n) {
  return "¥" + n.toLocaleString("ja-JP");
}

function calcOrder(body) {
  /* 合わせ注文: items=[{product,qty},...]。商品ごとの注文: product+qty（今まで通り） */
  const raw = Array.isArray(body && body.items) && body.items.length
    ? body.items
    : [{ product: body && body.product, qty: body && body.qty }];
  const merged = {};
  for (const it of raw) {
    if (!it || !PRODUCTS[it.product]) return null;
    const qty = parseInt(it.qty, 10);
    if (!Number.isFinite(qty) || qty < 0 || qty > 999) return null;
    if (qty > 0) merged[it.product] = Math.min(999, (merged[it.product] || 0) + qty);
  }
  const items = Object.keys(PRODUCTS)
    .filter((id) => merged[id] > 0)
    .map((id) => ({ id, product: PRODUCTS[id], qty: merged[id], amountEx: PRODUCTS[id].unitEx * merged[id], shipEx: PRODUCTS[id].shipEx * merged[id] }));
  if (!items.length) return null;
  const prepaid = body.prepaid === true;
  const sub = items.reduce((a, i) => a + i.amountEx, 0);
  const ship = prepaid ? items.reduce((a, i) => a + i.shipEx, 0) : 0;
  const tax = Math.floor((sub + ship) * 0.10);
  const total = sub + ship + tax;
  return {
    items,
    /* 商品ごとの注文の互換用 */
    product: items[0].product,
    qty: items[0].qty,
    prepaid,
    sub,
    ship,
    tax,
    total,
    invoice: body.invoice === true,
    receipt: body.receipt === true,
  };
}

function itemsText(c) {
  return c.items.map((i) => i.product.name + " " + i.qty + (i.id === "startup-kit" ? "セット" : "ケース")).join("、");
}

function summaryText(c) {
  return (
    itemsText(c) + "／商品小計 " + yen(c.sub) + "（税別）／送料区分 " +
    (c.prepaid ? "送料も合わせて支払う（送料 " + yen(c.ship) + " 税別）" : "着払い") +
    "／消費税 " + yen(c.tax) + "／合計金額 " + yen(c.total) + "（税込）／請求書 " +
    (c.invoice ? "必要" : "不要") + "／領収書 " + (c.receipt ? "必要" : "不要")
  );
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "method_not_allowed" });
    return;
  }
  const order = calcOrder(req.body || {});
  if (!order) {
    res.status(400).json({ error: "invalid_order", message: "注文内容が正しくありません。" });
    return;
  }
  const token = (process.env.SQUARE_ACCESS_TOKEN || "").trim();
  let locationId = (process.env.SQUARE_LOCATION_ID || "").trim();
  /* ロケーションIDは秘密情報ではない。環境変数に名前そのものが入っていた場合の保険。 */
  if (!locationId || locationId === "SQUARE_LOCATION_ID") locationId = "L4F7H0S4M04TN";
  if (!token || !locationId) {
    res.status(503).json({
      error: "square_not_configured",
      message: "Square決済は設定待ちです。",
      total: order.total,
    });
    return;
  }
  const sandbox = process.env.SQUARE_ENVIRONMENT === "sandbox";
  const base = sandbox ? "https://connect.squareupsandbox.com" : "https://connect.squareup.com";
  const summary = summaryText(order);
  try {
    const r = await fetch(base + "/v2/online-checkout/payment-links", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Square-Version": "2025-04-16",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        idempotency_key:
          "motteco-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12),
        description: summary,
        quick_pay: {
          name: itemsText(order).slice(0, 255),
          price_money: { amount: order.total, currency: "JPY" },
          location_id: locationId,
        },
        checkout_options: {
          ask_for_shipping_address: true,
          redirect_url: "https://mottecogoods.com/order-complete",
          merchant_support_email: "info@mottecogoods.com",
        },
      }),
    });
    const data = await r.json().catch(() => ({}));
    const url = data && data.payment_link && data.payment_link.url;
    if (!r.ok || !url) {
      console.error("square payment link failed", r.status, JSON.stringify(data).slice(0, 500));
      const detail = Array.isArray(data && data.errors)
        ? data.errors.map((e) => [e.category, e.code, e.field, e.detail].filter(Boolean).join(": ")).join(" / ").slice(0, 500)
        : "";
      res.status(502).json({
        error: "square_error",
        message: "Square決済の開始に失敗しました。",
        detail,
        total: order.total,
      });
      return;
    }
    res.status(200).json({ url, total: order.total, summary });
  } catch (e) {
    console.error("square payment link error", e && e.message);
    res.status(502).json({
      error: "square_error",
      message: "Square決済の開始に失敗しました。",
      total: order.total,
    });
  }
};

module.exports.calcOrder = calcOrder;
module.exports.summaryText = summaryText;
module.exports.itemsText = itemsText;
module.exports.PRODUCTS = PRODUCTS;
