/* mottECOgoods 注文メールの共通処理。
   申し込み（決済リンク付き有難うメール）→決済完了メール→
   未決済なら1日後に確認メール→3日で決済リンク期限切れ（再申し込み）。
   注文の記録は Square の注文（Order）の metadata に持つ（別DBを持たない）。
   メール送信は既存の環境変数を使う（Vercelプロジェクト mottecogoods）:
     SQUARE_ACCESS_TOKEN / SQUARE_LOCATION_ID … 既存
     ZOHO_USER / ZOHO_APP_PASSWORD … info@mottecogoods.com のZoho送信認証（優先）
     GMAIL_USER / GMAIL_APP_PASSWORD … Zohoで送れない時の予備
     SQUARE_WEBHOOK_SIGNATURE_KEY … 任意。SquareのWebhook購読の署名キー
     CRON_SECRET … 任意。Vercel Cron の認証
   キー値はコードに書かない。 */

const crypto = require("crypto");

const PRODUCTS = {
  craftbox: { name: "オリジナルクラフトボックス", unitEx: 10000, shipEx: 2500, unit: "ケース" },
  craftbag: { name: "オリジナルクラフトバッグ", unitEx: 6000, shipEx: 2500, unit: "ケース" },
  "startup-kit": { name: "スタートアップキット", unitEx: 20000, shipEx: 5000, unit: "セット" },
};
const SITE = "https://mottecogoods.com";
const OPERATOR_MAIL = "info@mottecogoods.com";
/* 運営側の受信先。お客さんへのメールと同じ内容をこちらにも送る。 */
const OPERATOR_MAILS = ["mottecogoods@gmail.com", OPERATOR_MAIL];
const DAY_MS = 24 * 60 * 60 * 1000;

function yen(n) {
  return "¥" + Number(n || 0).toLocaleString("ja-JP");
}

function calcOrder(body) {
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
  return {
    items, prepaid, sub, ship, tax, total: sub + ship + tax,
    invoice: body.invoice === true, receipt: body.receipt === true,
  };
}

function itemsText(c) {
  return c.items.map((i) => i.product.name + " " + i.qty + i.product.unit).join("、");
}
function summaryText(c) {
  return (
    itemsText(c) + "／商品小計 " + yen(c.sub) + "（税別）／送料区分 " +
    (c.prepaid ? "送料も合わせて支払う（送料 " + yen(c.ship) + " 税別）" : "着払い") +
    "／消費税 " + yen(c.tax) + "／合計金額 " + yen(c.total) + "（税込）／請求書 " +
    (c.invoice ? "必要" : "不要") + "／領収書 " + (c.receipt ? "必要" : "不要")
  );
}
function detailLines(c) {
  const lines = c.items.map((i) => "・" + i.product.name + "　" + i.qty + i.product.unit + "　" + yen(i.amountEx) + "（税別）");
  lines.push("商品小計：" + yen(c.sub) + "（税別）");
  lines.push("送料区分：" + (c.prepaid ? "送料も合わせて支払う（送料 " + yen(c.ship) + " 税別）" : "着払い（お届け時に配達員へお支払いください）"));
  lines.push("消費税：" + yen(c.tax));
  lines.push("合計金額：" + yen(c.total) + "（税込）");
  lines.push("請求書：" + (c.invoice ? "必要" : "不要") + "／領収書：" + (c.receipt ? "必要" : "不要"));
  if (c.invoice || c.receipt) lines.push("請求書、領収書は支払い後メールにて送付致します。");
  return lines;
}

function validEmail(s) {
  return typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim()) && s.trim().length <= 254;
}

/* Square注文metadataへの記録（値は255文字まで）。
   metadataは1注文につき最大10項目まで。送信済みの印を別項目で足すと
   11項目になって保存できないため、印は motteco_order の値に文字で足す
   （"1"=申し込み済み、r=未決済確認メール送信済み、e=期限切れメール送信済み、
   p=決済完了メール送信済み）。合計金額は items から再計算できるので持たない。 */
function orderMetadata({ name, email, calc, linkId, linkUrl }) {
  return {
    motteco_order: "1",
    customer_name: String(name || "").slice(0, 100),
    customer_email: String(email || "").slice(0, 200),
    items: calc.items.map((i) => i.id + ":" + i.qty).join(","),
    prepaid: calc.prepaid ? "1" : "0",
    invoice: calc.invoice ? "1" : "0",
    receipt: calc.receipt ? "1" : "0",
    payment_link_id: String(linkId || "").slice(0, 100),
    payment_link_url: String(linkUrl || "").slice(0, 255),
  };
}
function isMottecoOrder(md) {
  return !!md && typeof md.motteco_order === "string" && md.motteco_order.startsWith("1");
}
/* 送信済みの印があるか。旧形式の別項目（reminder_sent等）も一応見る。 */
function hasState(md, ch) {
  if (!isMottecoOrder(md)) return false;
  if (md.motteco_order.includes(ch)) return true;
  if (ch === "r") return md.reminder_sent === "1";
  if (ch === "e") return md.expired === "1";
  if (ch === "p") return md.paid_mail_sent === "1";
  return false;
}
/* metadataから注文内容を復元する。 */
function calcFromMetadata(md) {
  if (!isMottecoOrder(md)) return null;
  const items = String(md.items || "").split(",").filter(Boolean).map((p) => {
    const [product, qty] = p.split(":");
    return { product, qty: parseInt(qty, 10) };
  });
  return calcOrder({ items, prepaid: md.prepaid === "1", invoice: md.invoice === "1", receipt: md.receipt === "1" });
}

function squareConfig() {
  const token = (process.env.SQUARE_ACCESS_TOKEN || "").trim();
  let locationId = (process.env.SQUARE_LOCATION_ID || "").trim();
  if (!locationId || locationId === "SQUARE_LOCATION_ID") locationId = "L4F7H0S4M04TN";
  const sandbox = process.env.SQUARE_ENVIRONMENT === "sandbox";
  return { token, locationId, base: sandbox ? "https://connect.squareupsandbox.com" : "https://connect.squareup.com" };
}
async function squareFetch(path, opts) {
  const { token, base } = squareConfig();
  const r = await fetch(base + path, {
    method: (opts && opts.method) || "GET",
    headers: {
      Authorization: "Bearer " + token,
      "Square-Version": "2025-04-16",
      "Content-Type": "application/json",
    },
    body: opts && opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
}
async function getOrder(orderId) {
  const r = await squareFetch("/v2/orders/" + encodeURIComponent(orderId));
  return r.ok ? r.data.order : null;
}
/* metadataを更新する（送信済みの二重送信防止）。
   UpdateOrderは毎回新しいidempotency_keyが無いと、200が返っても
   更新が反映されない（Square公式ドキュメント）。必ず新しいキーを付け、
   返ってきた注文に実際に書けている事まで確認してから成功とする。
   versionは読み取った注文のものをそのまま使う。読み直して最新版に
   上書きすると、同時実行した2つの処理が両方とも「書けた」になって
   メールが2通出る。Squareは古いversionの更新を弾くので、先に書けた
   処理だけが成功する形にする。 */
async function putOrderMetadata(snapshot, patch) {
  const r = await squareFetch("/v2/orders/" + encodeURIComponent(snapshot.id), {
    method: "PUT",
    body: {
      idempotency_key: crypto.randomUUID(),
      order: {
        location_id: snapshot.location_id,
        version: snapshot.version,
        metadata: Object.assign({}, snapshot.metadata || {}, patch),
      },
    },
  });
  const errors = (r.data && r.data.errors) || [];
  const versionMismatch = r.status === 409 || errors.some((e) => /VERSION_MISMATCH|CONFLICT/i.test(String(e.code || "")));
  if (!r.ok) {
    if (!versionMismatch) console.error("order metadata update failed", r.status, JSON.stringify(r.data).slice(0, 300));
    return { ok: false, applied: false, versionMismatch };
  }
  const saved = (r.data && r.data.order && r.data.order.metadata) || {};
  const applied = Object.keys(patch).every((k) => saved[k] === patch[k]);
  if (!applied) console.error("order metadata update not applied", snapshot.id, JSON.stringify(patch));
  return { ok: true, applied, versionMismatch: false };
}
async function markOrder(order, patch) {
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const fresh = (await getOrder(order.id)) || (attempt === 0 ? order : null);
      if (!fresh) return false;
      const md = fresh.metadata || {};
      if (Object.keys(patch).every((k) => md[k] === patch[k])) return true;
      const r = await putOrderMetadata(fresh, patch);
      if (r.applied) return true;
      if (!r.versionMismatch) return false;
      /* 他の処理が先に書いた。読み直して、目的の値になっていれば成功、
         なっていなければ最新版の上に書き直す。 */
    }
    return false;
  } catch (e) {
    console.error("order metadata update error", e && e.message);
    return false;
  }
}
/* 送信済みの印（r/e/p）を付ける権利を取る。同時実行しても、印を
   無い状態から有る状態へ変えられた処理だけが true になる。
   既に印がある場合と、他の処理が先に付けた場合は false で、送らない。 */
async function claimState(order, ch) {
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const fresh = (await getOrder(order.id)) || (attempt === 0 ? order : null);
      if (!fresh) return false;
      const md = fresh.metadata || {};
      if (!isMottecoOrder(md)) return false;
      if (hasState(md, ch)) return false;
      const state = md.motteco_order + ch;
      const r = await putOrderMetadata(fresh, { motteco_order: state });
      if (r.applied) return true;
      if (!r.versionMismatch) return false;
      /* 版数が進んだ＝他の処理が書いた。読み直し、同じ印が付いて
         いれば送らない。別の印が付いただけなら、その上に付け直す。 */
    }
    return false;
  } catch (e) {
    console.error("order state claim error", e && e.message);
    return false;
  }
}
/* 送信済みの印（r/e/p）を motteco_order の値へ足す／外す。
   項目数を増やさないので、既に10項目ある既存注文にも書ける。
   足す場合は claimState で、先に付けた処理だけが送れる形にする。 */
async function markState(order, add, remove) {
  if (add && !remove) return claimState(order, add);
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const fresh = (await getOrder(order.id)) || (attempt === 0 ? order : null);
      if (!fresh) return false;
      const md = fresh.metadata || {};
      if (!isMottecoOrder(md)) return false;
      let state = md.motteco_order;
      if (remove) state = state.replace(remove, "");
      if (add && !state.includes(add)) state += add;
      if (state === md.motteco_order) return true;
      const r = await putOrderMetadata(fresh, { motteco_order: state });
      if (r.applied) return true;
      if (!r.versionMismatch) return false;
    }
    return false;
  } catch (e) {
    console.error("order state update error", e && e.message);
    return false;
  }
}
function orderPaid(order) {
  if (!order) return false;
  if (Array.isArray(order.tenders) && order.tenders.length) return true;
  const due = order.net_amount_due_money && order.net_amount_due_money.amount;
  return order.state === "COMPLETED" && (due === 0 || due == null);
}

/* ---- メール ---- */
function mailProviders() {
  const providers = [];
  const zohoUser = (process.env.ZOHO_USER || "").trim();
  const zohoPass = process.env.ZOHO_APP_PASSWORD || "";
  if (zohoUser && zohoPass) {
    providers.push({
      name: "zoho", host: "smtp.zoho.jp", user: zohoUser, pass: zohoPass,
      from: '"mottECOgoods.com" <' + OPERATOR_MAIL + ">",
    });
  }
  const gmailUser = (process.env.GMAIL_USER || "").trim();
  const gmailPass = process.env.GMAIL_APP_PASSWORD || "";
  if (gmailUser && gmailPass) {
    providers.push({
      name: "gmail", host: "smtp.gmail.com", user: gmailUser, pass: gmailPass,
      from: '"mottECOgoods.com" <' + gmailUser + ">",
    });
  }
  return providers;
}
function mailConfig() {
  const providers = mailProviders();
  const first = providers[0] || {};
  return { user: first.user || "", configured: providers.length > 0, providers: providers.map((p) => p.name) };
}
const MAIL_CREAM_BG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGP8/vEpAymAiSTVoxpGNQwpDQDC0ALtfFmuoAAAAABJRU5ErkJggg==";
async function sendMail({ to, subject, text, html, attachments }) {
  const providers = mailProviders();
  if (!providers.length) {
    console.error("[mail] skipped (mail env not set): to=" + to + " subject=" + subject);
    return { sent: false, reason: "not_configured" };
  }
  const nodemailer = require("nodemailer");
  let lastError = "";
  for (const provider of providers) {
    const transporter = nodemailer.createTransport({
      host: provider.host, port: 465, secure: true,
      auth: { user: provider.user, pass: provider.pass },
    });
    const message = { from: provider.from, replyTo: OPERATOR_MAIL, to, subject, text, html };
    message.attachments = Array.isArray(attachments) ? attachments.slice() : [];
    if (html && html.includes("cid:motteco-cream-bg")) {
      message.attachments.push({
        filename: "mail-bg-cream.png",
        content: Buffer.from(MAIL_CREAM_BG_BASE64, "base64"),
        cid: "motteco-cream-bg",
        contentDisposition: "inline",
      });
    }
    if (!message.attachments.length) delete message.attachments;
    try {
      const info = await transporter.sendMail(message);
      console.log("[mail] sent via " + provider.name + ": to=" + to + " subject=" + subject);
      return { sent: true, provider: provider.name, accepted: info.accepted || [], rejected: info.rejected || [] };
    } catch (e) {
      lastError = String((e && e.message) || e);
      const senderRejected = /553|sender.*(reject|not allowed)|from address.*not allowed|not authorized to send/i.test(lastError);
      if (senderRejected && provider.user !== OPERATOR_MAIL && !message.from.includes("<" + provider.user + ">")) {
        try {
          const info = await transporter.sendMail(Object.assign({}, message, { from: '"mottECOgoods.com" <' + provider.user + ">" }));
          console.error("[mail] from " + OPERATOR_MAIL + " rejected, resent as auth user via " + provider.name + ": to=" + to);
          return { sent: true, provider: provider.name, fallbackFrom: true, accepted: info.accepted || [], rejected: info.rejected || [] };
        } catch (e2) {
          lastError = String((e2 && e2.message) || e2);
        }
      }
      console.error("[mail] failed via " + provider.name + ": to=" + to + " subject=" + subject + " " + lastError);
    }
  }
  return { sent: false, reason: lastError };
}

const SIGN = [
  "",
  "────────────────────",
  "mottECOgoods.com",
  "運営会社：the合同会社",
  "埼玉県飯能市中藤下郷23-21",
  OPERATOR_MAIL,
  SITE,
].join("\n");


/* ---- HTMLメール（テキスト版と一緒に送る multipart/alternative） ---- */
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
/* 背景はクリーム色。ダークモードのメール画面で黒く反転しないよう、
   背景色だけでなくクリーム色の背景画像とグラデーションを重ねる
   （画像・グラデーションは反転の対象にならない）。 */
const MAIL_CREAM = "#f7f1e5";
const MAIL_BG_IMG = SITE + "/mail-bg-cream.png";
function mailBg() {
  return "background-color:" + MAIL_CREAM + " !important;background-image:url('cid:motteco-cream-bg'),url('" + MAIL_BG_IMG + "') !important;background-repeat:repeat !important;background-size:16px 16px !important;";
}
function blackText(html) {
  return '<font color="#000000"><span class="mail-black" style="color:#000000 !important;-webkit-text-fill-color:#000000 !important;">' + html + "</span></font>";
}
function textCell(html, style) {
  return '<table role="presentation" class="mail-card" bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" width="100%" cellpadding="0" cellspacing="0" style="' + mailBg() + '"><tr><td class="mail-card" bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" style="' + mailBg() + (style || "") + '">' + blackText(html) + "</td></tr></table>";
}
function detailRowsHtml(c) {
  const row = (label, value, bold) =>
    '<tr><td bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" style="padding:8px 12px;border-bottom:1px solid #e2d5bd;' + mailBg() + 'color:#000000;font-size:14px;">' + blackText(esc(label)) + '</td>' +
    '<td bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" style="padding:8px 12px;border-bottom:1px solid #e2d5bd;' + mailBg() + 'color:#000000;text-align:right;font-size:14px;' + (bold ? "font-weight:bold;font-size:17px;" : "") + '">' + blackText(esc(value)) + "</td></tr>";
  let rows = c.items.map((i) => row(i.product.name + "　" + i.qty + i.product.unit, yen(i.amountEx) + "（税別）")).join("");
  rows += row("商品小計", yen(c.sub) + "（税別）");
  rows += row("送料区分", c.prepaid ? "送料も合わせて支払う（送料 " + yen(c.ship) + " 税別）" : "着払い（お届け時に配達員へお支払いください）");
  rows += row("消費税", yen(c.tax));
  rows += row("合計金額", yen(c.total) + "（税込）", true);
  rows += row("請求書／領収書", (c.invoice ? "請求書 必要" : "請求書 不要") + "／" + (c.receipt ? "領収書 必要" : "領収書 不要"));
  return rows;
}
function buttonHtml(url, label) {
  return '<table role="presentation" class="mail-card" bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" cellpadding="0" cellspacing="0" style="margin:24px auto;' + mailBg() + '"><tr><td class="mail-card mail-button" bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" style="' + mailBg() + 'text-align:center;">' +
    '<a href="' + esc(url) + '" style="display:inline-block;padding:16px 40px;color:#ffffff;font-size:17px;font-weight:bold;text-decoration:none;border-radius:999px;background-color:#e3352b;background-image:linear-gradient(#e3352b,#e3352b);">' + esc(label) + "</a>" +
    "</td></tr></table>" +
    textCell('ボタンが押せない場合はこちら：<br><a href="' + esc(url) + '" style="color:#e3352b !important;background:transparent;">' + esc(url) + "</a>", "padding:0 0 8px;text-align:center;font-size:12px;line-height:1.7;color:#000000;word-break:break-all;");
}
function htmlMail({ heading, lines, calc, button, notes }) {
  const paras = (lines || []).map((l) => textCell(esc(l), "padding:0 0 14px;font-size:15px;line-height:1.9;color:#000000;")).join("");
  const noteParas = (notes || []).map((l) => textCell(esc(l), "padding:0 0 10px;font-size:14px;line-height:1.9;color:#000000;")).join("");
  /* メール側の背景が黒でも、その上にクリーム色の面（枠の中）が乗る形。
     外側は透明にしてメール画面の背景をそのまま見せ、枠の中だけ
     クリーム色の背景画像（添付埋め込み）を敷く。 */
  return '<!DOCTYPE html><html lang="ja" xmlns="http://www.w3.org/1999/xhtml"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="color-scheme" content="only light"><meta name="supported-color-schemes" content="light">' +
    '<style> :root{color-scheme:only light;}body,.mail-bg{background:transparent !important;background-color:transparent !important;background-image:none !important;}.mail-card,.mail-card table,.mail-card tr,.mail-card td{background-color:' + MAIL_CREAM + ' !important;background-image:url(\'cid:motteco-cream-bg\'),url(\'' + MAIL_BG_IMG + '\') !important;background-size:16px 16px !important;background-repeat:repeat !important;}' +
    '@media (prefers-color-scheme:dark){body,.mail-bg{background:transparent !important;background-color:transparent !important;background-image:none !important;}.mail-card,.mail-card table,.mail-card tr,.mail-card td{background-color:' + MAIL_CREAM + ' !important;background-image:url(\'cid:motteco-cream-bg\'),url(\'' + MAIL_BG_IMG + '\') !important;background-size:16px 16px !important;}.mail-text,.mail-card p,.mail-card h1,.mail-card h2,.mail-card td,.mail-card span,.mail-card font,.mail-black{color:#000000 !important;-webkit-text-fill-color:#000000 !important;}}' +
    '[data-ogsc] body,[data-ogsc] .mail-bg{background:transparent !important;background-color:transparent !important;background-image:none !important;}[data-ogsc] .mail-card,[data-ogsc] .mail-card table,[data-ogsc] .mail-card tr,[data-ogsc] .mail-card td{background-color:' + MAIL_CREAM + ' !important;background-image:url(\'cid:motteco-cream-bg\'),url(\'' + MAIL_BG_IMG + '\') !important;background-size:16px 16px !important;}[data-ogsc] .mail-text,[data-ogsc] .mail-card p,.mail-card h1,.mail-card h2,.mail-card td{color:#000000 !important;}.mail-card p,.mail-card h1,.mail-card h2,.mail-card div{background:transparent !important;background-color:transparent !important;background-image:none !important;}.mail-card span,.mail-card font,.mail-black{color:#000000 !important;-webkit-text-fill-color:#000000 !important;}.mail-card td.mail-button a{color:#ffffff !important;background-color:#e3352b !important;background-image:linear-gradient(#e3352b,#e3352b) !important;}</style></head>' +
    '<body class="mail-bg" style="margin:0;padding:0;background:transparent;font-family:\'Hiragino Kaku Gothic ProN\',\'Hiragino Sans\',Meiryo,sans-serif;color:#000000;">' +
    '<table role="presentation" class="mail-bg" width="100%" cellpadding="0" cellspacing="0" style="background:transparent;padding:24px 12px;"><tr><td class="mail-bg" align="center" style="background:transparent;padding:24px 12px;">' +
    '<table role="presentation" class="mail-card" bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;' + mailBg() + 'border:1px solid #e2d5bd;border-radius:16px;overflow:hidden;">' +
    '<tr><td class="mail-card" bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" style="padding:36px 32px 0;text-align:center;' + mailBg() + '">' +
    '<img src="' + SITE + '/mail-header.png" alt="mottECOgoods　食べきれなかったら、mottECO!!" width="536" height="220" style="display:block;margin:0 auto;max-width:100%;height:auto;">' +
    '</td></tr>' +
    '<tr><td class="mail-card mail-text" bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" style="padding:24px 32px 8px;' + mailBg() + 'color:#000000;">' +
    textCell('<span style="font-size:21px;font-weight:bold;line-height:1.5;">' + esc(heading) + "</span>", "padding:0 0 20px;text-align:center;color:#000000;") +
    paras +
    (button ? buttonHtml(button.url, button.label) : "") +
    (calc ? textCell('<span style="font-size:15px;font-weight:bold;border-left:4px solid #e3352b;padding-left:10px;">ご注文内容</span>', "padding:24px 0 10px;color:#000000;") +
      '<table role="presentation" class="mail-card" bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" width="100%" cellpadding="0" cellspacing="0" style="' + mailBg() + 'border:1px solid #e2d5bd;border-radius:10px;border-collapse:separate;overflow:hidden;">' + detailRowsHtml(calc) + "</table>" +
      ((calc.invoice || calc.receipt) ? textCell("請求書、領収書は支払い後メールにて送付致します。", "padding:10px 0 0;font-size:13px;line-height:1.7;color:#000000;") : "") : "") +
    (noteParas ? '<table role="presentation" class="mail-card" bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" width="100%" cellpadding="0" cellspacing="0" style="' + mailBg() + 'margin-top:22px;"><tr><td class="mail-card" bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" style="' + mailBg() + '">' + noteParas + "</td></tr></table>" : "") +
    "</td></tr>" +
    '<tr><td class="mail-card" bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" style="padding:20px 32px 28px;border-top:1px solid #e2d5bd;text-align:center;font-size:12px;line-height:1.9;color:#000000;' + mailBg() + '">' +
    blackText('mottECOgoods.com<br>運営会社：the合同会社<br>埼玉県飯能市中藤下郷23-21') + '<br>' +
    '<a href="mailto:' + OPERATOR_MAIL + '" style="color:#000000;">' + OPERATOR_MAIL + '</a><br>' +
    '<a href="' + SITE + '" style="color:#e3352b;">' + SITE + "</a>" +
    "</td></tr></table></td></tr></table></body></html>";
}

/* ---- 画像化HTMLメール ----
   Zoho等のダークモードは黒文字を白文字に反転し、クリーム地では
   読めなくなる（実機で確認）。そのため本文・注文内容・表の文字は
   全部PNG画像として添付埋め込み（cid）し、反転の対象にならない形にする。
   決済ボタンとリンクだけはHTMLのまま押せる形で残す。
   画像の生成は @resvg/resvg-js + 同梱フォント（api/_fonts、Noto Sans CJK JP
   のJIS範囲サブセット）。生成に失敗した時だけ従来の文字HTMLへ戻す。 */
const MAIL_RED = "#d32a24"; /* ロゴのECOと同じ赤 */
const IMG_W = 1200, IMG_PAD = 64, IMG_CW = IMG_W - IMG_PAD * 2;
function charW(ch, size) {
  const c = ch.codePointAt(0);
  if (ch === " ") return size * 0.3;
  if (c < 128) return size * ("ilj.,:;'|!".includes(ch) ? 0.3 : "mwMW@".includes(ch) ? 0.88 : 0.56);
  if (c >= 0xff61 && c <= 0xff9f) return size * 0.5;
  return size;
}
function textW(t, size) { let w = 0; for (const ch of t) w += charW(ch, size); return w; }
function wrapText(t, maxW, size) {
  const lines = [];
  for (const para of String(t).split("\n")) {
    let line = "", w = 0;
    for (const ch of para) {
      const cw = charW(ch, size);
      if (w + cw > maxW && line && !"、。！？）」』・：；".includes(ch)) { lines.push(line); line = ""; w = 0; }
      line += ch; w += cw;
    }
    lines.push(line);
  }
  return lines;
}
/* ブロック列をSVGにする。block: {text,size,bold,align,lh,gap,color} /
   {rows:[[label,value,bold],...]} / {bar:true} / {rule:true} */
function blocksToSvg(blocks) {
  let y = 8;
  const els = [];
  for (const b of blocks) {
    if (b.rule) {
      y += b.gap || 0;
      els.push('<line x1="' + IMG_PAD + '" y1="' + y + '" x2="' + (IMG_W - IMG_PAD) + '" y2="' + y + '" stroke="#e2d5bd" stroke-width="2"/>');
      y += 2;
      continue;
    }
    if (b.rows) {
      y += b.gap || 0;
      const rowData = b.rows.map(([label, value, bold]) => {
        const size = bold ? 34 : 28;
        const lLines = wrapText(label, 400, 28);
        const vLines = wrapText(value, 560, size);
        const h = Math.max(lLines.length, vLines.length) * 44 + 30;
        return { lLines, vLines, bold, size, h };
      });
      const totalH = rowData.reduce((a, r) => a + r.h, 0);
      els.push('<rect x="' + IMG_PAD + '" y="' + y + '" width="' + IMG_CW + '" height="' + totalH + '" rx="20" fill="' + MAIL_CREAM + '" stroke="#e2d5bd" stroke-width="2"/>');
      let ry = y;
      rowData.forEach((r, idx) => {
        if (idx) els.push('<line x1="' + IMG_PAD + '" y1="' + ry + '" x2="' + (IMG_W - IMG_PAD) + '" y2="' + ry + '" stroke="#e2d5bd" stroke-width="2"/>');
        r.lLines.forEach((ln, i) => els.push('<text x="' + (IMG_PAD + 26) + '" y="' + (ry + 48 + i * 44) + '" font-size="28" fill="#000000">' + esc(ln) + "</text>"));
        r.vLines.forEach((ln, i) => els.push('<text x="' + (IMG_W - IMG_PAD - 26) + '" y="' + (ry + 48 + i * 44) + '" font-size="' + r.size + '"' + (r.bold ? ' font-weight="bold"' : "") + ' text-anchor="end" fill="#000000">' + esc(ln) + "</text>"));
        ry += r.h;
      });
      y += totalH;
      continue;
    }
    const size = b.size || 30, lh = b.lh || Math.round(size * 1.9);
    y += b.gap || 0;
    const lines = wrapText(b.text, b.maxW || IMG_CW, size);
    if (b.bar) els.push('<rect x="' + IMG_PAD + '" y="' + (y + 6) + '" width="8" height="' + size + '" fill="' + MAIL_RED + '"/>');
    lines.forEach((ln, i) => {
      const x = b.align === "center" ? IMG_W / 2 : IMG_PAD + (b.bar ? 26 : 0);
      const anchor = b.align === "center" ? ' text-anchor="middle"' : "";
      els.push('<text x="' + x + '" y="' + (y + size + i * lh) + '" font-size="' + size + '"' + (b.bold ? ' font-weight="bold"' : "") + anchor + ' fill="' + (b.color || "#000000") + '">' + esc(ln) + "</text>");
    });
    y += size + (lines.length - 1) * lh + Math.round(size * 0.45);
  }
  const h = Math.ceil(y + 8);
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + IMG_W + '" height="' + h + '" viewBox="0 0 ' + IMG_W + " " + h + '">' +
    '<rect width="' + IMG_W + '" height="' + h + '" fill="' + MAIL_CREAM + '"/>' +
    '<g font-family="Noto Sans CJK JP">' + els.join("") + "</g></svg>";
}
let resvgFontFiles = null;
function svgToPng(svg) {
  const { Resvg } = require("@resvg/resvg-js");
  if (!resvgFontFiles) {
    const path = require("path");
    resvgFontFiles = [
      path.join(__dirname, "_fonts", "NotoSansCJKjp-Regular.otf"),
      path.join(__dirname, "_fonts", "NotoSansCJKjp-Bold.otf"),
    ];
  }
  const r = new Resvg(svg, { font: { fontFiles: resvgFontFiles, loadSystemFonts: false, defaultFontFamily: "Noto Sans CJK JP" } });
  return r.render().asPng();
}
function detailRows(c) {
  const rows = c.items.map((i) => [i.product.name + "　" + i.qty + i.product.unit, yen(i.amountEx) + "（税別）"]);
  rows.push(["商品小計", yen(c.sub) + "（税別）"]);
  rows.push(["送料区分", c.prepaid ? "送料も合わせて支払う（送料 " + yen(c.ship) + " 税別）" : "着払い（お届け時に配達員へお支払いください）"]);
  rows.push(["消費税", yen(c.tax)]);
  rows.push(["合計金額", yen(c.total) + "（税込）", true]);
  rows.push(["請求書／領収書", (c.invoice ? "請求書 必要" : "請求書 不要") + "／" + (c.receipt ? "領収書 必要" : "領収書 不要")]);
  return rows;
}
function htmlMailImage({ heading, lines, calc, button, notes }) {
  const topBlocks = [{ text: heading, size: 42, bold: true, align: "center", lh: 62, gap: 18 }];
  (lines || []).forEach((l) => topBlocks.push({ text: l, size: 30, lh: 57, gap: 26 }));
  const bottomBlocks = [];
  if (calc) {
    bottomBlocks.push({ text: "ご注文内容", size: 30, bold: true, bar: true, gap: button ? 34 : 40 });
    bottomBlocks.push({ rows: detailRows(calc), gap: 22 });
    if (calc.invoice || calc.receipt) bottomBlocks.push({ text: "請求書、領収書は支払い後メールにて送付致します。", size: 26, lh: 48, gap: 20 });
  }
  (notes || []).forEach((l) => bottomBlocks.push({ text: l, size: 28, lh: 53, gap: 30 }));
  bottomBlocks.push({ rule: true, gap: 44 });
  bottomBlocks.push({ text: "mottECOgoods.com\n運営会社：the合同会社\n埼玉県飯能市中藤下郷23-21", size: 24, lh: 45, align: "center", gap: 30 });
  const topPng = svgToPng(blocksToSvg(topBlocks));
  const bottomPng = svgToPng(blocksToSvg(bottomBlocks));
  const altTop = esc(heading + "。" + (lines || []).join(" "));
  const altBottom = esc((calc ? "ご注文内容：" + detailLines(calc).join(" ") + " " : "") + (notes || []).join(" "));
  const buttonHtmlImg = button
    ? '<table role="presentation" bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" cellpadding="0" cellspacing="0" style="margin:10px auto 4px;' + mailBg() + '"><tr><td bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" align="center" style="' + mailBg() + 'text-align:center;">' +
      '<a href="' + esc(button.url) + '" style="display:inline-block;padding:18px 48px;color:#ffffff;font-size:18px;font-weight:bold;text-decoration:none;border-radius:999px;background-color:' + MAIL_RED + ';background-image:linear-gradient(' + MAIL_RED + "," + MAIL_RED + ');">' + esc(button.label) + "</a>" +
      '</td></tr></table>' +
      '<table role="presentation" bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" width="100%" cellpadding="0" cellspacing="0" style="' + mailBg() + '"><tr><td bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" align="center" style="' + mailBg() + 'padding:8px 32px 0;text-align:center;font-size:12px;line-height:1.7;word-break:break-all;">' +
      '<a href="' + esc(button.url) + '" style="color:' + MAIL_RED + ';">ボタンが押せない場合はこちら：' + esc(button.url) + "</a></td></tr></table>"
    : "";
  const html = '<!DOCTYPE html><html lang="ja" xmlns="http://www.w3.org/1999/xhtml"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="color-scheme" content="only light"><meta name="supported-color-schemes" content="light"></head>' +
    '<body style="margin:0;padding:0;background:transparent;font-family:\'Hiragino Kaku Gothic ProN\',\'Hiragino Sans\',Meiryo,sans-serif;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:transparent;"><tr><td align="center" style="background:transparent;padding:24px 12px;">' +
    '<table role="presentation" bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;' + mailBg() + 'border:1px solid #e2d5bd;border-radius:16px;overflow:hidden;">' +
    '<tr><td bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" align="center" style="' + mailBg() + 'padding:32px 32px 0;text-align:center;">' +
    '<img src="' + SITE + '/mail-header.png" alt="mottECOgoods　食べきれなかったら、mottECO!!" width="536" height="220" style="display:block;margin:0 auto;max-width:100%;height:auto;">' +
    "</td></tr>" +
    '<tr><td bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" style="' + mailBg() + 'padding:6px 0 0;">' +
    '<img src="cid:motteco-mail-top" alt="' + altTop + '" width="600" style="display:block;width:100%;max-width:600px;height:auto;">' +
    "</td></tr>" +
    (button ? '<tr><td bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" align="center" style="' + mailBg() + 'padding:8px 16px 0;text-align:center;">' + buttonHtmlImg + "</td></tr>" : "") +
    '<tr><td bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" style="' + mailBg() + 'padding:0 0 4px;">' +
    '<img src="cid:motteco-mail-bottom" alt="' + altBottom + '" width="600" style="display:block;width:100%;max-width:600px;height:auto;">' +
    "</td></tr>" +
    '<tr><td bgcolor="' + MAIL_CREAM + '" background="' + MAIL_BG_IMG + '" align="center" style="' + mailBg() + 'padding:2px 32px 28px;text-align:center;font-size:13px;line-height:2;">' +
    '<a href="mailto:' + OPERATOR_MAIL + '" style="color:' + MAIL_RED + ';">' + OPERATOR_MAIL + '</a><br>' +
    '<a href="' + SITE + '" style="color:' + MAIL_RED + ';">' + SITE + "</a>" +
    "</td></tr></table></td></tr></table></body></html>";
  return {
    html,
    attachments: [
      { filename: "motteco-mail-top.png", content: topPng, cid: "motteco-mail-top", contentDisposition: "inline" },
      { filename: "motteco-mail-bottom.png", content: bottomPng, cid: "motteco-mail-bottom", contentDisposition: "inline" },
    ],
  };
}
/* 画像化を優先し、失敗したら従来の文字HTMLへ戻す。 */
function htmlMailParts(opts) {
  try {
    return htmlMailImage(opts);
  } catch (e) {
    console.error("[mail] image mail failed, fallback to text html:", e && e.message);
    return { html: htmlMail(opts), attachments: [] };
  }
}


function thankYouMail({ name, calc, linkUrl, expiresAt }) {
  const parts = htmlMailParts({
      heading: "お申し込みありがとうございます",
      lines: [(name || "お客様") + " 様", "mottECOgoods.com へお申し込みいただき、ありがとうございます。下記のボタンから、Squareによるクレジットカード決済をお願いいたします。"],
      calc,
      button: { url: linkUrl, label: "Squareで決済する" },
      notes: [
        "お支払いの期限：お申し込みから3日以内（" + expiresAt + "まで）にお支払いください。",
        "期限を過ぎますと決済リンクは使えなくなります。その場合は、恐れ入りますが再度お申し込みをお願いいたします。",
        "決済が完了しましたら、決済完了のメールをお送りします。",
        "ご不明な点は、このメールへの返信でご連絡ください。",
      ],
    });
  return {
    subject: "【mottECOgoods.com】お申し込みありがとうございます｜決済リンクのご案内",
    text: [
      (name || "お客様") + " 様",
      "",
      "mottECOgoods.com へお申し込みいただき、ありがとうございます。",
      "下記の決済リンクから、Squareによるクレジットカード決済をお願いいたします。",
      "",
      "■ 決済リンク",
      linkUrl,
      "",
      "■ お申し込み内容",
      ...detailLines(calc),
      "",
      "■ お支払いの期限",
      "お申し込みから3日以内（" + expiresAt + "まで）にお支払いください。",
      "期限を過ぎますと決済リンクは使えなくなります。その場合は、恐れ入りますが再度お申し込みをお願いいたします。",
      "決済が完了しましたら、決済完了のメールをお送りします。",
      "",
      "ご不明な点は、このメールへの返信でご連絡ください。",
      SIGN,
    ].join("\n"),
    html: parts.html,
    attachments: parts.attachments,
  };
}
function paidMail({ name, calc }) {
  const parts = htmlMailParts({
      heading: "決済が完了しました",
      lines: [(name || "お客様") + " 様", "mottECOgoods.com での決済が完了しました。ありがとうございます。お支払いの確認後、発送の手配を致します。ご注文から5営業日以内に発送します。"],
      calc,
      notes: ["ご不明な点は、このメールへの返信でご連絡ください。"],
    });
  return {
    subject: "【mottECOgoods.com】決済が完了しました",
    text: [
      (name || "お客様") + " 様",
      "",
      "mottECOgoods.com での決済が完了しました。ありがとうございます。",
      "お支払いの確認後、発送の手配を致します。ご注文から5営業日以内に発送します。",
      "",
      "■ ご注文内容",
      ...detailLines(calc),
      "",
      "ご不明な点は、このメールへの返信でご連絡ください。",
      SIGN,
    ].join("\n"),
    html: parts.html,
    attachments: parts.attachments,
  };
}
function reminderMail({ name, calc, linkUrl, expiresAt }) {
  const parts = htmlMailParts({
      heading: "決済がまだ完了していません",
      lines: [(name || "お客様") + " 様", "mottECOgoods.com へお申し込みいただき、ありがとうございます。決済がまだ完了していません。下記のボタンからお支払いをお願いいたします。"],
      calc,
      button: { url: linkUrl, label: "Squareで決済する" },
      notes: [
        "お支払いの期限：お申し込みから3日以内（" + expiresAt + "まで）にお支払いください。",
        "期限を過ぎますと決済リンクは使えなくなります。その場合は、恐れ入りますが再度お申し込みをお願いいたします。",
        "すでにお支払い済みの場合は、このメールは行き違いですのでご容赦ください。",
      ],
    });
  return {
    subject: "【mottECOgoods.com】決済がまだ完了していません",
    text: [
      (name || "お客様") + " 様",
      "",
      "mottECOgoods.com へお申し込みいただき、ありがとうございます。",
      "決済がまだ完了していません。下記の決済リンクからお支払いをお願いいたします。",
      "",
      "■ 決済リンク",
      linkUrl,
      "",
      "■ お申し込み内容",
      ...detailLines(calc),
      "",
      "■ お支払いの期限",
      "お申し込みから3日以内（" + expiresAt + "まで）にお支払いください。",
      "期限を過ぎますと決済リンクは使えなくなります。その場合は、恐れ入りますが再度お申し込みをお願いいたします。",
      "",
      "すでにお支払い済みの場合は、このメールは行き違いですのでご容赦ください。",
      SIGN,
    ].join("\n"),
    html: parts.html,
    attachments: parts.attachments,
  };
}
function expiredMail({ name, calc }) {
  const parts = htmlMailParts({
      heading: "決済リンクの期限が切れました",
      lines: [(name || "お客様") + " 様", "mottECOgoods.com へお申し込みいただき、ありがとうございました。お申し込みから3日以内に決済が完了しなかったため、決済リンクの期限が切れました。ご希望の場合は、恐れ入りますが再度お申し込みをお願いいたします。"],
      calc,
      button: { url: SITE + "/order", label: "再度お申し込む" },
    });
  return {
    subject: "【mottECOgoods.com】決済リンクの期限が切れました",
    text: [
      (name || "お客様") + " 様",
      "",
      "mottECOgoods.com へお申し込みいただき、ありがとうございました。",
      "お申し込みから3日以内に決済が完了しなかったため、決済リンクの期限が切れました。",
      "ご希望の場合は、恐れ入りますが再度お申し込みをお願いいたします。",
      "",
      "■ お申し込み内容",
      ...detailLines(calc),
      "",
      "再度のお申し込みはこちらです。",
      SITE + "/order",
      SIGN,
    ].join("\n"),
    html: parts.html,
    attachments: parts.attachments,
  };
}
function operatorMail(kind, { name, email, calc, linkUrl, expiresAt }) {
  const label = { applied: "注文申し込み", paid: "決済完了", expired: "決済期限切れ" }[kind] || kind;
  const parts = htmlMailParts({
      heading: label,
      lines: ["お名前：" + (name || ""), "メールアドレス：" + (email || "")],
      calc,
      button: linkUrl ? { url: linkUrl, label: "決済リンクを開く" } : null,
      notes: linkUrl ? ["決済期限：" + (expiresAt || "") + "まで"] : [],
    });
  return {
    subject: "【mottECOgoods.com】" + label + "：" + itemsText(calc) + " " + yen(calc.total),
    text: [label, "", "お名前：" + (name || ""), "メールアドレス：" + (email || ""), "", ...detailLines(calc),
      ...(linkUrl ? ["", "決済リンク：" + linkUrl, "決済期限：" + (expiresAt || "") + "まで"] : []), SIGN].join("\n"),
    html: parts.html,
    attachments: parts.attachments,
  };
}

function jstText(ms) {
  const d = new Date(ms + 9 * 60 * 60 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return d.getUTCFullYear() + "年" + (d.getUTCMonth() + 1) + "月" + d.getUTCDate() + "日 " + p(d.getUTCHours()) + ":" + p(d.getUTCMinutes());
}

/* 決済完了メール（webhook・完了ページ・cronの照合から共通）。
   Square側の注文を読み直して支払い済みを確認してから送る。二重送信はmetadataの旗で防ぐ。 */
async function sendPaidMailIfPaid(orderId) {
  const order = await getOrder(orderId);
  if (!order) return { ok: false, reason: "order_not_found" };
  const md = order.metadata || {};
  const calc = calcFromMetadata(md);
  if (!calc) return { ok: false, reason: "not_motteco_order" };
  if (!orderPaid(order)) return { ok: true, paid: false };
  if (hasState(md, "p")) return { ok: true, paid: true, alreadySent: true };
  /* 先に送信済みの印を保存し、保存できた時だけ送る（繰り返し送信の防止）。
     メール自体が失敗したら印を外して、次回の照合で送り直す。 */
  if (!(await markState(order, "p"))) {
    const again = await getOrder(orderId);
    if (again && hasState(again.metadata || {}, "p")) return { ok: true, paid: true, alreadySent: true };
    return { ok: true, paid: true, mailSent: false, reason: "mark_failed" };
  }
  const mail = paidMail({ name: md.customer_name, calc });
  const r = await sendMail({ to: md.customer_email, subject: mail.subject, text: mail.text, html: mail.html, attachments: mail.attachments });
  if (r.sent) {
    const op = operatorMail("paid", { name: md.customer_name, email: md.customer_email, calc });
    await sendMail({ to: OPERATOR_MAILS, subject: op.subject, text: op.text, html: op.html, attachments: op.attachments });
  } else {
    await markState(order, "", "p");
  }
  return { ok: true, paid: true, mailSent: r.sent, reason: r.reason };
}

/* cronでの判定（純粋関数）。ageMs=申し込みからの経過。
   未決済確認メールは1日経過後の6時間だけを対象にする。印の保存に
   失敗し続けても、その窓を過ぎれば送らない（繰り返し届くのを防ぐ）。
   期限切れメールは3日経過後に対象になるので、確認メールを逃しても届く。 */
function cronAction({ paid, ageMs, md }) {
  if (paid) return hasState(md, "p") ? "none" : "paid_mail";
  if (hasState(md, "e")) return "none";
  if (ageMs >= 3 * DAY_MS) return "expire";
  if (ageMs >= DAY_MS && ageMs < DAY_MS + 6 * 60 * 60 * 1000 && !hasState(md, "r")) return "reminder";
  return "none";
}

function verifySquareSignature(rawBody, signatureHeader, signatureKey, notificationUrl) {
  if (!rawBody || !signatureHeader || !signatureKey || !notificationUrl) return false;
  const expected = crypto.createHmac("sha256", signatureKey).update(notificationUrl + rawBody).digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signatureHeader));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
  PRODUCTS, SITE, OPERATOR_MAIL, OPERATOR_MAILS, DAY_MS,
  yen, calcOrder, itemsText, summaryText, detailLines, validEmail,
  orderMetadata, calcFromMetadata, isMottecoOrder, hasState, squareConfig, squareFetch, getOrder, markOrder, markState, claimState, orderPaid,
  mailConfig, sendMail, thankYouMail, paidMail, reminderMail, expiredMail, operatorMail,
  jstText, sendPaidMailIfPaid, cronAction, verifySquareSignature,
};
