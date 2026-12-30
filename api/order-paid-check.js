/* 決済完了ページから呼ばれる照合。Square側の注文を読み直して
   支払い済みなら決済完了メールを送る（Webhook未登録でも完了メールが届く形）。
   二重送信は注文metadataの旗で防ぐ。 */

const O = require("./_order");

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "method_not_allowed" });
    return;
  }
  const body = req.body || {};
  let orderId = String(body.orderId || body.order_id || "").trim();
  const transactionId = String(body.transactionId || body.transaction_id || "").trim();
  if (!orderId && transactionId) {
    const r = await O.squareFetch("/v2/payments/" + encodeURIComponent(transactionId));
    if (r.ok && r.data.payment) orderId = r.data.payment.order_id || "";
  }
  if (!orderId) {
    res.status(400).json({ error: "missing_order" });
    return;
  }
  const r = await O.sendPaidMailIfPaid(orderId).catch((e) => ({ ok: false, reason: String(e && e.message) }));
  res.status(200).json(r);
};
