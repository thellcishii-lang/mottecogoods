/* Square Webhook。決済完了を検知して決済完了メールを送る。
   Square Developer Console の Webhooks で購読を作り、通知先に
   https://mottecogoods.com/api/square-webhook を登録する（payment.updated / order.updated）。
   署名キー（SQUARE_WEBHOOK_SIGNATURE_KEY）が設定されていれば署名を検証する。
   未設定でも、通知内容は信用せずSquare側の注文を読み直して支払い済みを確認してから
   メールを送るため、偽の通知でメールが送られる事はない。 */

const O = require("./_order");

module.exports.config = { api: { bodyParser: false } };

function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "method_not_allowed" });
    return;
  }
  const raw = await readRaw(req).catch(() => "");
  const key = (process.env.SQUARE_WEBHOOK_SIGNATURE_KEY || "").trim();
  if (key) {
    const url = (process.env.SQUARE_WEBHOOK_URL || O.SITE + "/api/square-webhook").trim();
    if (!O.verifySquareSignature(raw, req.headers["x-square-hmacsha256-signature"], key, url)) {
      res.status(403).json({ error: "invalid_signature" });
      return;
    }
  }
  let event = {};
  try { event = JSON.parse(raw || "{}"); } catch (_) {}
  const obj = event && event.data && event.data.object ? event.data.object : {};
  let orderId = null;
  if (obj.payment && obj.payment.order_id) orderId = obj.payment.order_id;
  if (obj.order_updated && obj.order_updated.order_id) orderId = obj.order_updated.order_id;
  if (obj.order && obj.order.id) orderId = obj.order.id;
  if (!orderId) {
    res.status(200).json({ ok: true, ignored: true });
    return;
  }
  const r = await O.sendPaidMailIfPaid(orderId).catch((e) => ({ ok: false, reason: String(e && e.message) }));
  res.status(200).json(r);
};
