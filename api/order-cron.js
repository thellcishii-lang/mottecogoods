/* 毎時の定期処理（Vercel Cron）。
   Squareの注文を見て、申し込みから1日過ぎて未決済なら確認メール、
   3日過ぎて未決済なら決済リンクを削除して期限切れメール（再申し込みの案内）、
   支払い済みで完了メール未送信なら決済完了メールを送る。
   メールはお客さんと運営側（mottecogoods@gmail.com / info@mottecogoods.com）の両方へ。 */

const O = require("./_order");

module.exports = async function handler(req, res) {
  /* 緊急停止中（2027-01-01）：未決済メールが繰り返し届いたため、
     定期実行の登録を外したうえで、ここでも何も送らない。
     再開する時はこの停止を外し、vercel.json の crons も戻す。 */
  res.status(200).json({ disabled: true });
  return;
  const secret = (process.env.CRON_SECRET || "").trim();
  const auth = String(req.headers.authorization || "");
  const isCron = /vercel-cron/i.test(String(req.headers["user-agent"] || ""));
  if (secret ? auth !== "Bearer " + secret : !isCron) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  const { token, locationId } = O.squareConfig();
  if (!token) {
    res.status(503).json({ error: "square_not_configured" });
    return;
  }
  const now = Date.now();
  const startAt = new Date(now - 5 * O.DAY_MS).toISOString();
  const endAt = new Date(now + 60 * 1000).toISOString();
  const search = await O.squareFetch("/v2/orders/search", {
    method: "POST",
    body: {
      location_ids: [locationId],
      query: {
        filter: { date_time_filter: { created_at: { start_at: startAt, end_at: endAt } } },
        sort: { sort_field: "CREATED_AT", sort_order: "ASC" },
      },
      limit: 100,
    },
  });
  if (!search.ok) {
    console.error("orders search failed", search.status, JSON.stringify(search.data).slice(0, 300));
    res.status(502).json({ error: "square_error", status: search.status });
    return;
  }
  const orders = (search.data.orders || []).filter((o) => O.isMottecoOrder(o.metadata));
  const result = { checked: orders.length, reminder: 0, expired: 0, paidMail: 0, mailFailed: 0 };
  for (const order of orders) {
    const md = order.metadata || {};
    const calc = O.calcFromMetadata(md);
    if (!calc || !md.customer_email) continue;
    const createdMs = Date.parse(order.created_at || "");
    if (!Number.isFinite(createdMs)) continue;
    const action = O.cronAction({ paid: O.orderPaid(order), ageMs: now - createdMs, md });
    const expiresAt = O.jstText(createdMs + 3 * O.DAY_MS);
    try {
      if (action === "paid_mail") {
        const r = await O.sendPaidMailIfPaid(order.id);
        if (r.mailSent) result.paidMail++;
        else if (r.paid && !r.alreadySent) result.mailFailed++;
      } else if (action === "reminder") {
        /* 先に送信済みの印を保存し、保存できた時だけ送る。
           印が保存できないまま送ると、毎時の定期処理で繰り返し届く。 */
        if (!(await O.markState(order, "r"))) { result.mailFailed++; continue; }
        const mail = O.reminderMail({ name: md.customer_name, calc, linkUrl: md.payment_link_url, expiresAt });
        const r = await O.sendMail({ to: md.customer_email, subject: mail.subject, text: mail.text, html: mail.html, attachments: mail.attachments });
        if (r.sent) {
          await O.sendMail({ to: O.OPERATOR_MAILS, subject: "【mottECOgoods.com】未決済の確認メール送信：" + (md.customer_name || "") + " 様", text: mail.text, html: mail.html, attachments: mail.attachments });
          result.reminder++;
        } else {
          await O.markState(order, "", "r");
          result.mailFailed++;
        }
      } else if (action === "expire") {
        /* 決済リンクを削除して使えなくする（再申し込みが必要な形）。 */
        if (md.payment_link_id) {
          const del = await O.squareFetch("/v2/online-checkout/payment-links/" + encodeURIComponent(md.payment_link_id), { method: "DELETE" });
          if (!del.ok) console.error("payment link delete failed", del.status, JSON.stringify(del.data).slice(0, 300));
        }
        if (!(await O.markState(order, "e"))) { result.mailFailed++; continue; }
        const mail = O.expiredMail({ name: md.customer_name, calc });
        const r = await O.sendMail({ to: md.customer_email, subject: mail.subject, text: mail.text, html: mail.html, attachments: mail.attachments });
        if (r.sent) {
          const op = O.operatorMail("expired", { name: md.customer_name, email: md.customer_email, calc });
          await O.sendMail({ to: O.OPERATOR_MAILS, subject: op.subject, text: op.text, html: op.html, attachments: op.attachments });
          result.expired++;
        } else {
          await O.markState(order, "", "e");
          result.mailFailed++;
        }
      }
    } catch (e) {
      console.error("order cron item failed", order.id, e && e.message);
      result.mailFailed++;
    }
  }
  res.status(200).json(Object.assign({ ok: true, mailConfigured: O.mailConfig().configured }, result));
};
