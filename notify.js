// Booking notifications: Telegram messages, signed webhooks to the court's own system,
// and a Server-Sent Events stream so open browsers refresh without F5.
const crypto = require('node:crypto');
const { db, getSetting, setSetting } = require('./db');

// Overridable so tests can point at a local mock
const TELEGRAM_API = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';
const RETRY_DELAYS_MS = (process.env.NOTIFY_RETRY_MS || '5000,30000,120000').split(',').map(Number);
const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
const SEND_TIMEOUT_MS = 10_000;

const EVENTS = {
  'booking.created': '🏸 Đặt sân mới',
  'booking.cancelled': '❌ Hủy đặt sân',
  'match.player_joined': '➕ Có người vào kèo',
  'match.player_left': '➖ Có người rời kèo',
  'match.full': '✅ Kèo đã đủ người',
  test: '🔔 Tin nhắn thử',
};
const MATCH_SIZE = { single: 2, double: 4 };
const MATCH_TYPES = { single: 'Đánh đơn', double: 'Đánh đôi' };
const LEVELS = { beginner: 'Mới chơi', intermediate: 'Trung bình', advanced: 'Khá / giỏi' };

// ---------- settings ----------
const telegramToken = () => getSetting('telegram_bot_token') || process.env.TELEGRAM_BOT_TOKEN || '';

function webhookSecret() {
  let secret = getSetting('webhook_secret');
  if (!secret) {
    secret = crypto.randomBytes(24).toString('hex');
    setSetting('webhook_secret', secret);
  }
  return secret;
}

// ---------- realtime (SSE) ----------
const clients = new Set(); // { res, userId }

function sseHandler(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  const client = { res, userId: req.user?.id ?? null };
  clients.add(client);
  req.on('close', () => clients.delete(client));
}

// keeps proxies from closing idle streams
setInterval(() => { for (const c of clients) c.res.write(': ping\n\n'); }, 25_000).unref();

// Only non-personal data goes to browsers; they re-fetch what they are allowed to see
function broadcast(data) {
  const msg = `event: change\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) c.res.write(msg);
}

// ---------- in-app notifications for players (bell icon) ----------
const insertNotice = db.prepare('INSERT INTO user_notifications (user_id, type, title, body, view) VALUES (?, ?, ?, ?, ?)');

// Extra delivery channels for notices (e.g. Web Push); each gets (userId, notice)
const noticeHooks = [];
const onNotice = (fn) => noticeHooks.push(fn);

function notifyUsers(userIds, { type, title, body = '', view = 'mine' }) {
  for (const uid of new Set(userIds.filter(Boolean))) {
    insertNotice.run(uid, type, title, body, view);
    for (const fn of noticeHooks) fn(uid, { type, title, body, view });
    const unread = db.prepare('SELECT COUNT(*) AS n FROM user_notifications WHERE user_id = ? AND read_at IS NULL').get(uid).n;
    const msg = `event: notice\ndata: ${JSON.stringify({ title, body, unread })}\n\n`;
    for (const c of clients) if (c.userId === uid) c.res.write(msg);
  }
}

const matchPlayerIds = (matchId) =>
  matchId ? db.prepare('SELECT user_id FROM match_players WHERE match_id = ?').all(matchId).map((r) => r.user_id) : [];

const slotText = (b) => `${b.court.name} · ${dateLabel(b.date)} · ${pad(b.start_hour)}:00–${pad(b.end_hour)}:00`;

// What each player should hear about, per event. `players` must be captured before a delete.
function noticesFor(event, data, players) {
  const b = data.booking;
  const host = b.customer.id;
  const others = players.filter((id) => id !== host);
  switch (event) {
    case 'booking.created':
      return [[[host], { type: event, title: '✅ Đặt sân thành công', body: `${slotText(b)} · ${money(b.price)}${data.match ? ' · đã mở kèo' : ''}` }]];
    case 'booking.cancelled':
      return [
        ...(data.cancelled_by === 'admin' ? [[[host], {
          type: event, title: '❌ Lượt đặt của bạn đã bị quản trị viên hủy',
          body: `${slotText(b)}${b.paid_amount ? ` · Bạn đã thanh toán ${money(b.paid_amount)}, sân sẽ liên hệ hoàn tiền` : ''}`,
        }]] : []),
        [others, { type: 'match.cancelled', title: '❌ Kèo bạn tham gia đã bị hủy', body: `${slotText(b)} — chủ kèo ${b.customer.name} đã hủy sân`, view: 'matches' }],
      ];
    case 'match.player_joined':
      return [[[host], { type: event, title: `➕ ${data.player.name} đã vào kèo của bạn`, body: `${slotText(b)} · ${data.match.players}/${data.match.max} người` }]];
    case 'match.player_left':
      return [[[host], { type: event, title: `➖ ${data.player.name} đã rời kèo của bạn`, body: `${slotText(b)} · còn ${data.match.players}/${data.match.max} người` }]];
    case 'match.full':
      return [[players, { type: event, title: '🎉 Kèo đã đủ người!', body: slotText(b) }]];
    default:
      return [];
  }
}

// ---------- booking snapshot (shared by Telegram text and webhook payload) ----------
function snapshot(bookingId) {
  const b = db.prepare(`
    SELECT b.id, b.date, b.start_hour, b.end_hour, COALESCE(b.price, c.price) AS price, b.discount, b.voucher_code, b.series_id, b.paid_amount,
           (SELECT weeks FROM booking_series s WHERE s.id = b.series_id) AS series_weeks,
           c.id AS court_id, c.name AS court_name,
           u.id AS user_id, u.name AS user_name, u.phone, u.email,
           m.id AS match_id, m.type, m.level, m.note,
           (SELECT COUNT(*) FROM match_players mp WHERE mp.match_id = m.id) AS players
    FROM bookings b
    JOIN courts c ON c.id = b.court_id
    JOIN users u ON u.id = b.user_id
    LEFT JOIN matches m ON m.booking_id = b.id
    WHERE b.id = ?`).get(bookingId);
  if (!b) return null;
  return {
    booking: {
      id: b.id,
      date: b.date,
      start_hour: b.start_hour,
      end_hour: b.end_hour,
      hours: b.end_hour - b.start_hour,
      price: b.price,
      discount: b.discount || 0,
      paid_amount: b.paid_amount || 0, // paid online (VNPay)
      voucher_code: b.voucher_code || null,
      series: b.series_id ? { id: b.series_id, weeks: b.series_weeks } : null,
      court: { id: b.court_id, name: b.court_name },
      customer: { id: b.user_id, name: b.user_name, phone: b.phone, email: b.email },
    },
    match: b.match_id
      ? { id: b.match_id, type: b.type, level: b.level, note: b.note, players: b.players, max: MATCH_SIZE[b.type] }
      : null,
  };
}

// ---------- message formatting ----------
const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
const money = (n) => `${Number(n).toLocaleString('vi-VN')}đ`;
const phone = (p) => (p && /^\d{10}$/.test(p) ? `${p.slice(0, 4)} ${p.slice(4, 7)} ${p.slice(7)}` : p || '—');

function dateLabel(iso) {
  const d = new Date(`${iso}T00:00:00`);
  const dow = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'][d.getDay()];
  return `${dow}, ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function telegramText(event, data) {
  if (event === 'test') return `${EVENTS.test}\nKết nối Telegram với SânCầu hoạt động bình thường ✅`;
  const { booking: b, match: m, player, cancelled_by: by } = data;
  const lines = [
    `<b>${EVENTS[event]}</b>`,
    `Sân: <b>${esc(b.court.name)}</b>`,
    `Ngày: ${dateLabel(b.date)}`,
    `Giờ: ${pad(b.start_hour)}:00–${pad(b.end_hour)}:00${b.hours > 1 ? ` (${b.hours} giờ)` : ''}`,
    `Tiền sân: ${money(b.price)}${b.discount ? ` (đã giảm ${money(b.discount)}${b.voucher_code ? ` – mã ${esc(b.voucher_code)}` : ''})` : ''}`,
    ...(b.series ? [`🔁 Đặt cố định hằng tuần · chuỗi #${b.series.id} (${b.series.weeks} tuần)`] : []),
    ...(b.paid_amount ? [`💳 Đã thanh toán online: ${money(b.paid_amount)}${event === 'booking.cancelled' ? ' — <b>cần hoàn tiền cho khách</b>' : ''}`] : []),
    `Người đặt: ${esc(b.customer.name)} · ${phone(b.customer.phone)}`,
  ];
  if (m) {
    lines.push(`Kèo: ${MATCH_TYPES[m.type]} ${m.players}/${m.max} · ${LEVELS[m.level] || m.level}${m.note ? ` · “${esc(m.note)}”` : ''}`);
  }
  if (player) lines.push(`${event === 'match.player_left' ? 'Người rời' : 'Người vào'}: ${esc(player.name)} · ${phone(player.phone)}`);
  if (by) lines.push(`Hủy bởi: ${by === 'admin' ? 'Quản trị viên' : 'Khách'}`);
  lines.push(`Mã đặt sân: #${b.id}`);
  return lines.join('\n');
}

// ---------- senders ----------
async function sendTelegram(chatId, text) {
  const token = telegramToken();
  if (!token) throw new Error('Chưa cấu hình Telegram bot token');
  let res;
  try {
    res = await fetch(`${TELEGRAM_API}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Không kết nối được Telegram: ${err.message}`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) throw new Error(`Telegram: ${body.description || `HTTP ${res.status}`}`);
}

// Receivers verify: HMAC-SHA256(secret, raw body) == X-SanCau-Signature (hex, after "sha256=")
async function sendWebhook(url, payload) {
  const body = JSON.stringify(payload);
  const signature = crypto.createHmac('sha256', webhookSecret()).update(body).digest('hex');
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'User-Agent': 'SanCau-Webhook/1.0',
        'X-SanCau-Event': payload.event,
        'X-SanCau-Delivery': payload.id,
        'X-SanCau-Signature': `sha256=${signature}`,
      },
      body,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Không kết nối được webhook: ${err.message}`);
  }
  if (!res.ok) throw new Error(`Webhook trả về HTTP ${res.status}`);
}

// ---------- delivery queue ----------
function destinations(courtId) {
  const out = [];
  const add = (channel, target, scope) => {
    if (target && !out.some((d) => d.channel === channel && d.target === target)) out.push({ channel, target, scope });
  };
  const court = db.prepare('SELECT name, telegram_chat_id, webhook_url FROM courts WHERE id = ?').get(courtId);
  if (telegramToken()) add('telegram', getSetting('notify_telegram_chat'), 'Chung');
  add('webhook', getSetting('notify_webhook_url'), 'Chung');
  if (court) {
    if (telegramToken()) add('telegram', court.telegram_chat_id, court.name);
    add('webhook', court.webhook_url, court.name);
  }
  return out;
}

async function deliver(id) {
  const n = db.prepare('SELECT * FROM notifications WHERE id = ?').get(id);
  if (!n || n.status === 'sent') return;
  const payload = JSON.parse(n.payload);
  const attempts = n.attempts + 1;
  try {
    if (n.channel === 'telegram') await sendTelegram(n.target, telegramText(payload.event, payload.data));
    else await sendWebhook(n.target, payload);
    db.prepare("UPDATE notifications SET status = 'sent', attempts = ?, last_error = NULL, sent_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(attempts, id);
  } catch (err) {
    db.prepare("UPDATE notifications SET status = 'failed', attempts = ?, last_error = ? WHERE id = ?")
      .run(attempts, String(err.message).slice(0, 300), id);
    if (attempts < MAX_ATTEMPTS) setTimeout(() => deliver(id), RETRY_DELAYS_MS[attempts - 1]).unref();
    else console.warn(`[notify] #${id} ${n.channel} → ${n.target} failed after ${attempts} attempts: ${err.message}`);
  }
}

function queue(event, data, dests) {
  const payload = { id: crypto.randomUUID(), event, occurred_at: new Date().toISOString(), data };
  const insert = db.prepare('INSERT INTO notifications (event, channel, target, scope, payload) VALUES (?, ?, ?, ?, ?)');
  for (const d of dests) {
    const { lastInsertRowid } = insert.run(event, d.channel, d.target, d.scope, JSON.stringify(payload));
    // fire-and-forget: the HTTP response to the customer never waits on Telegram/webhooks
    setImmediate(() => deliver(Number(lastInsertRowid)));
  }
}

// Called by the API after a successful change. `snap` must be taken before a delete.
function emit(event, snap, extra = {}) {
  if (!snap) return;
  const { quiet, ...rest } = extra; // quiet: courts are told, the player gets one summary elsewhere
  const data = { ...snap, ...rest };
  delete data.players; // internal only, not sent to courts
  broadcast({ event, date: snap.booking.date, court_id: snap.booking.court.id });
  queue(event, data, destinations(snap.booking.court.id));
  const players = snap.players ?? matchPlayerIds(snap.match?.id);
  if (quiet) return;
  for (const [ids, notice] of noticesFor(event, data, players)) notifyUsers(ids, notice);
}

// Snapshot + the match's players, for events where rows are about to be deleted
function snapshotWithPlayers(bookingId) {
  const snap = snapshot(bookingId);
  if (snap) snap.players = matchPlayerIds(snap.match?.id);
  return snap;
}

// "Starting soon" reminder, once per booking, to the booker and everyone in its match
const REMIND_BEFORE_MS = Number(process.env.REMIND_BEFORE_MIN || 120) * 60_000;
function sendReminders() {
  const now = Date.now();
  const rows = db.prepare(`
    SELECT id FROM bookings
    WHERE reminded_at IS NULL AND status = 'confirmed' AND date BETWEEN local_date(0) AND local_date(1)`).all();
  for (const { id } of rows) {
    const snap = snapshot(id);
    const start = new Date(`${snap.booking.date}T${pad(snap.booking.start_hour)}:00:00`).getTime();
    if (start <= now || start - now > REMIND_BEFORE_MS) continue;
    db.prepare('UPDATE bookings SET reminded_at = CURRENT_TIMESTAMP WHERE id = ?').run(id);
    const mins = Math.round((start - now) / 60_000);
    const when = mins >= 60 ? `${Math.floor(mins / 60)} giờ${mins % 60 ? ` ${mins % 60} phút` : ''}` : `${mins} phút`;
    notifyUsers([snap.booking.customer.id, ...matchPlayerIds(snap.match?.id)], {
      type: 'reminder', title: `⏰ Còn ${when} nữa là tới giờ chơi`, body: slotText(snap.booking),
    });
  }
}
setInterval(sendReminders, Number(process.env.REMIND_EVERY_MS || 60_000)).unref();

function sendTest(channel, target) {
  queue('test', { message: 'Tin nhắn thử từ SânCầu' }, [{ channel, target, scope: 'Thử' }]);
}

function retry(id) {
  db.prepare("UPDATE notifications SET status = 'pending', attempts = 0 WHERE id = ? AND status = 'failed'").run(id);
  setImmediate(() => deliver(id));
}

// Resume anything interrupted by a restart (only recent ones, to avoid stale spam)
function resumePending() {
  const rows = db.prepare(`
    SELECT id FROM notifications
    WHERE status IN ('pending', 'failed') AND attempts < ? AND created_at >= datetime('now', '-1 day')`).all(MAX_ATTEMPTS);
  for (const r of rows) setTimeout(() => deliver(r.id), 2000).unref();
  return rows.length;
}

// Lists chats the bot has seen recently, so admins don't have to find chat IDs by hand
async function recentTelegramChats() {
  const token = telegramToken();
  if (!token) throw new Error('Hãy lưu Telegram bot token trước');
  const res = await fetch(`${TELEGRAM_API}/bot${token}/getUpdates?limit=100`, { signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
  const body = await res.json().catch(() => ({}));
  if (!body.ok) throw new Error(`Telegram: ${body.description || `HTTP ${res.status}`}`);
  const chats = new Map();
  for (const u of body.result || []) {
    const chat = (u.message || u.channel_post || u.my_chat_member || u.edited_message)?.chat;
    if (chat) chats.set(chat.id, { id: String(chat.id), type: chat.type, title: chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username });
  }
  return [...chats.values()];
}

module.exports = {
  onNotice,
  EVENTS, sseHandler, broadcast, snapshot, snapshotWithPlayers, emit, notifyUsers, sendReminders, sendTest, retry, resumePending, recentTelegramChats,
  telegramToken, webhookSecret, telegramText,
};
