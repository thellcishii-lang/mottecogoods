/* mottECOgoods 注文申し込みの入口。
   注文確認画面から商品・数量・送料区分・請求書/領収書の要否と、
   お名前・メールアドレスを受け取り、合計金額はここで再計算して
   その金額のSquare決済リンクを作る。
   申し込みと同時に、決済リンク付きの「お申し込みありがとうございます」メールを
   お客さんと運営側（mottecogoods@gmail.com / info@mottecogoods.com）へ送る。
   決済期限は申し込みから3日。期限切れ・1日後の確認メールは /api/order-cron、
   決済完了メールは /api/square-webhook と /api/order-paid-check が送る。
   注文の記録はSquare注文のmetadataに持つ（api/_order.js）。 */

const O = require("./_order");

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "method_not_allowed" });
    return;
  }
  const body = req.body || {};
  const calc = O.calcOrder(body);
  if (!calc) {
    res.status(400).json({ error: "invalid_order", message: "注文内容が正しくありません。" });
    return;
  }
  const name = String(body.name || "").trim().slice(0, 100);
  const email = String(body.email || "").trim();
  if (!name || !O.validEmail(email)) {
    res.status(400).json({ error: "invalid_customer", message: "お名前とメールアドレスを入力してください。" });
    return;
  }
  const { token, locationId } = O.squareConfig();
  if (!token || !locationId) {
    res.status(503).json({ error: "square_not_configured", message: "Square決済は設定待ちです。", total: calc.total });
    return;
  }
  const summary = O.summaryText(calc);
  try {
    const r = await O.squareFetch("/v2/online-checkout/payment-links", {
      method: "POST",
      body: {
        idempotency_key: "motteco-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12),
        description: summary,
        quick_pay: {
          name: O.itemsText(calc).slice(0, 255),
          price_money: { amount: calc.total, currency: "JPY" },
          location_id: locationId,
        },
        pre_populated_data: { buyer_email: email },
        checkout_options: {
          ask_for_shipping_address: true,
          redirect_url: O.SITE + "/order-complete",
          merchant_support_email: O.OPERATOR_MAIL,
        },
      },
    });
    const link = r.data && r.data.payment_link;
    if (!r.ok || !link || !link.url) {
      console.error("square payment link failed", r.status, JSON.stringify(r.data).slice(0, 500));
      const detail = Array.isArray(r.data && r.data.errors)
        ? r.data.errors.map((e) => [e.category, e.code, e.field, e.detail].filter(Boolean).join(": ")).join(" / ").slice(0, 500)
        : "";
      res.status(502).json({ error: "square_error", message: "Square決済の開始に失敗しました。", detail, total: calc.total });
      return;
    }
    /* 注文記録をSquare注文のmetadataへ。失敗しても決済自体は止めない。 */
    let recorded = false;
    if (link.order_id) {
      const order = await O.getOrder(link.order_id);
      if (order) {
        recorded = await O.markOrder(order, O.orderMetadata({ name, email, calc, linkId: link.id, linkUrl: link.url }));
      }
    }
    if (!recorded) console.error("order metadata record failed", link.order_id);
    /* 申し込み有難うメール（決済リンク付き）。お客さんと運営側の両方へ。
       メール設定が未完了でも決済画面へは進める（画面側でも案内する）。 */
    const expiresAt = O.jstText(Date.now() + 3 * O.DAY_MS);
    const mail = O.thankYouMail({ name, calc, linkUrl: link.url, expiresAt });
    const sentCustomer = await O.sendMail({ to: email, subject: mail.subject, text: mail.text, html: mail.html, attachments: mail.attachments });
    const op = O.operatorMail("applied", { name, email, calc, linkUrl: link.url, expiresAt });
    const sentOperator = await O.sendMail({
      to: O.OPERATOR_MAILS,
      subject: op.subject,
      text: op.text,
      html: op.html,
      attachments: op.attachments,
    });
    res.status(200).json({
      url: link.url,
      orderId: link.order_id || null,
      total: calc.total,
      summary,
      mailSent: sentCustomer.sent,
      mailProvider: sentCustomer.provider || null,
      operatorMailSent: sentOperator.sent,
      operatorMailProvider: sentOperator.provider || null,
      recorded,
    });
  } catch (e) {
    console.error("square payment link error", e && e.message);
    res.status(502).json({ error: "square_error", message: "Square決済の開始に失敗しました。", total: calc.total });
  }
};

module.exports.calcOrder = O.calcOrder;
module.exports.summaryText = O.summaryText;
module.exports.itemsText = O.itemsText;
module.exports.PRODUCTS = O.PRODUCTS;
