// Bookings, reminders and "today" are Vietnam wall-clock times, whatever timezone the host uses.
// (APP_TZ exists only for testing another zone.)
process.env.TZ = process.env.APP_TZ || 'Asia/Ho_Chi_Minh';
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { db, hashPassword, verifyPassword, tx, getSetting, setSetting } = require('./db');
const VNPhone = require('./public/phone.js');
const sheet = require('./sheet-import');
const otp = require('./otp');
const uploads = require('./uploads');
const vnpay = require('./vnpay');
const notify = require('./notify');

const PORT = process.env.PORT || 3000;
// Only Google is contacted for sheet sync; overridable for local testing
const SHEETS_ORIGIN = process.env.SHEETS_ORIGIN || 'https://docs.google.com';
const LEVELS = ['beginner', 'intermediate', 'advanced'];
const MATCH_SIZE = { single: 2, double: 4 };
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
// Firebase Hosting forwards only a cookie named "__session" to the server behind it
const SESSION_COOKIE = '__session';

const limiter = require('./ratelimit');

const app = express();
app.disable('x-powered-by');
// Behind nginx / a hosting proxy set TRUST_PROXY=1 so req.ip and req.secure are the visitor's, not the proxy's
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
const FIREBASE_CSP = otp.PROVIDER !== 'firebase' ? { script: '', frame: '', connect: '' } : {
  script: ' https://www.gstatic.com https://www.google.com https://apis.google.com',
  frame: ' https://*.firebaseapp.com https://recaptcha.google.com',
  connect: ' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com'
    + (process.env.FIREBASE_AUTH_EMULATOR_HOST ? ` http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}` : ''),
};
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'geolocation=(self), camera=(), microphone=()',
    // scripts only from this site; Google Fonts + the Google Maps embed are the only outside resources
    'Content-Security-Policy': [
      "default-src 'self'", `script-src 'self'${FIREBASE_CSP.script}`, "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com", "img-src 'self' data: blob:", `connect-src 'self'${FIREBASE_CSP.connect}`,
      `frame-src https://www.google.com https://maps.google.com${FIREBASE_CSP.frame}`, "frame-ancestors 'self'", "base-uri 'self'", "form-action 'self'", "object-src 'none'",
    ].join('; '),
  });
  next();
});
app.use(express.json({ limit: '20kb' }));
// API answers are per-person: a CDN in front (Firebase Hosting) must never cache them.
// Routes that serve public files (court photos) set their own Cache-Control afterwards.
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
// Liveness check for Cloud Run / uptime monitors
app.get('/healthz', (req, res) => { db.prepare('SELECT 1').get(); res.type('text').send('ok'); });
app.use(express.static(path.join(__dirname, 'public'), { index: false })); // "/" is served by share.js (adds link-preview tags)

// ---------- helpers ----------
const fail = (res, status, error) => res.status(status).json({ error });
// Real calendar dates only ("2026-02-31" is rejected instead of silently becoming 03/03)
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const slotStart = (date, hour) => new Date(`${date}T${String(hour).padStart(2, '0')}:00:00`);
const isPast = (date, hour) => slotStart(date, hour) <= new Date();
const localDate = (d = new Date()) => new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);

function parseCookies(header = '') {
  return Object.fromEntries(
    header.split(';').map((c) => c.trim()).filter(Boolean).map((c) => {
      const i = c.indexOf('=');
      return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))];
    })
  );
}

function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)')
    .run(token, userId, Date.now() + SESSION_MS);
  const https = res.req.secure || String(getSetting('public_base_url') || '').startsWith('https://') || process.env.COOKIE_SECURE === '1';
  res.cookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'lax', maxAge: SESSION_MS, secure: https });
}

const publicUser = (id) => db.prepare('SELECT u.id, u.name, u.email, u.phone, u.level, u.role, (SELECT status FROM teacher_profiles tp WHERE tp.user_id = u.id) AS teacher_status FROM users u WHERE u.id = ?').get(id);

const countPlayers = db.prepare('SELECT COUNT(*) AS n FROM match_players WHERE match_id = ?');
const listPlayers = db.prepare(`
  SELECT u.id, u.name, u.level,
         (SELECT ROUND(AVG(score), 1) FROM ratings r WHERE r.ratee_id = u.id) AS rating,
         (SELECT COUNT(*) FROM ratings r WHERE r.ratee_id = u.id) AS rating_count
  FROM match_players mp JOIN users u ON u.id = mp.user_id
  WHERE mp.match_id = ? ORDER BY mp.joined_at`);

// ---------- auth middleware ----------
app.use((req, res, next) => {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) {
    req.user = db.prepare(`
      SELECT u.id, u.name, u.email, u.phone, u.level, u.role, (SELECT status FROM teacher_profiles tp WHERE tp.user_id = u.id) AS teacher_status
      FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = ? AND s.expires_at > ? AND u.disabled_at IS NULL`).get(token, Date.now());
    req.sessionToken = token;
  }
  next();
});

const requireAuth = (req, res, next) => (req.user ? next() : fail(res, 401, 'Vui lòng đăng nhập'));
const requireAdmin = (req, res, next) => (req.user?.role === 'admin' ? next() : fail(res, 403, 'Không có quyền truy cập'));

// ---------- auth ----------
const requirePhoneOtp = () => getSetting('require_phone_otp') !== '0';

// Each code is an SMS (costs money once a real provider is plugged in): cap per address too
const otpByIp = limiter({ windowMs: 60 * 60_000, max: 10 });
const otpGuard = (req, res) => {
  if (otpByIp.blocked(clientKey(req))) { fail(res, 429, 'Đã gửi quá nhiều mã từ thiết bị này, vui lòng thử lại sau'); return false; }
  otpByIp.hit(clientKey(req));
  return true;
};

app.post('/api/register/otp', async (req, res) => {
  if (!otpGuard(req, res)) return;
  const phone = VNPhone.normalize(req.body?.phone);
  if (!VNPhone.isValid(phone)) return fail(res, 400, 'Số điện thoại di động Việt Nam không hợp lệ');
  if (db.prepare('SELECT 1 FROM users WHERE phone = ?').get(phone)) return fail(res, 409, 'Số điện thoại đã được sử dụng');
  try { res.json({ ok: true, ...(await otp.sendCode(phone, 'register')) }); } catch (err) { return otpFail(res, err); }
});

app.post('/api/register', async (req, res) => {
  const { name, email, phone, password, level } = req.body || {};
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanPhone = VNPhone.normalize(phone);
  if (!cleanName || cleanName.length > 50) return fail(res, 400, 'Tên không hợp lệ');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) return fail(res, 400, 'Email không hợp lệ');
  if (!phone) return fail(res, 400, 'Vui lòng nhập số điện thoại');
  if (!VNPhone.isValid(cleanPhone)) return fail(res, 400, 'Số điện thoại di động Việt Nam không hợp lệ');
  if (typeof password !== 'string' || password.length < 6) return fail(res, 400, 'Mật khẩu tối thiểu 6 ký tự');
  if (!LEVELS.includes(level)) return fail(res, 400, 'Trình độ không hợp lệ');
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(cleanEmail)) return fail(res, 409, 'Email đã được sử dụng');
  if (db.prepare('SELECT 1 FROM users WHERE phone = ?').get(cleanPhone)) return fail(res, 409, 'Số điện thoại đã được sử dụng');
  if (req.body.accept_terms !== true) return fail(res, 400, 'Bạn cần đồng ý Điều khoản sử dụng và Chính sách bảo mật');
  const verified = requirePhoneOtp();
  if (verified) {
    try { await otp.verify(cleanPhone, 'register', req.body); } catch (err) { return otpFail(res, err); }
  }

  let lastInsertRowid;
  try {
    ({ lastInsertRowid } = db.prepare(`
      INSERT INTO users (name, email, phone, password_hash, level, terms_accepted_at, phone_verified_at)
      VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ${verified ? 'CURRENT_TIMESTAMP' : 'NULL'})`)
      .run(cleanName, cleanEmail, cleanPhone, hashPassword(password), level));
  } catch (err) {
    // two sign-ups with the same email/phone at the same moment (checks above ran before the await)
    if (String(err.message).includes('UNIQUE')) return fail(res, 409, 'Email hoặc số điện thoại vừa được đăng ký');
    throw err;
  }
  createSession(res, lastInsertRowid);
  growth.onRegistered(Number(lastInsertRowid), req.body.ref);
  req.user = { id: Number(lastInsertRowid) };
  analytics.record(req, 'signup');
  res.json({ user: publicUser(lastInsertRowid) });
});

// 5 wrong passwords per account / 30 per address in 15 minutes → wait
const loginByAccount = limiter({ windowMs: 15 * 60_000, max: 5 });
const loginByIp = limiter({ windowMs: 15 * 60_000, max: 30 });
const clientKey = (req) => String(req.ip || '');

app.post('/api/login', (req, res) => {
  const { email, password } = req.body || {};
  const account = String(email || '').trim().toLowerCase();
  const ip = clientKey(req);
  if (loginByAccount.blocked(account) || loginByIp.blocked(ip)) {
    const mins = Math.max(loginByAccount.retryMinutes(account), loginByIp.retryMinutes(ip));
    return fail(res, 429, `Đăng nhập sai quá nhiều lần. Vui lòng thử lại sau ${mins} phút hoặc dùng “Quên mật khẩu”.`);
  }
  const row = db.prepare('SELECT id, password_hash, disabled_at FROM users WHERE email = ?').get(account);
  if (!row || typeof password !== 'string' || !verifyPassword(password, row.password_hash)) {
    loginByAccount.hit(account);
    loginByIp.hit(ip);
    return fail(res, 401, 'Sai email hoặc mật khẩu');
  }
  loginByAccount.reset(account);
  if (row.disabled_at) return fail(res, 403, 'Tài khoản đã bị khóa. Vui lòng liên hệ quản trị viên.');
  createSession(res, row.id);
  res.json({ user: publicUser(row.id) });
});

app.post('/api/logout', (req, res) => {
  if (req.sessionToken) db.prepare('DELETE FROM sessions WHERE token = ?').run(req.sessionToken);
  res.clearCookie(SESSION_COOKIE);
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => res.json({ user: req.user || null }));

// ---------- account: profile, password, phone ----------
const otpFail = (res, err) => (err instanceof otp.OtpError ? fail(res, 400, err.message) : Promise.reject(err));

app.put('/api/me', requireAuth, (req, res) => {
  const name = String(req.body?.name || '').trim();
  const level = req.body?.level;
  if (!name || name.length > 50) return fail(res, 400, 'Tên không hợp lệ');
  if (!LEVELS.includes(level)) return fail(res, 400, 'Trình độ không hợp lệ');
  db.prepare('UPDATE users SET name = ?, level = ? WHERE id = ?').run(name, level, req.user.id);
  res.json({ user: publicUser(req.user.id) });
});

app.put('/api/me/password', requireAuth, (req, res) => {
  const { current, next } = req.body || {};
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
  if (typeof current !== 'string' || !verifyPassword(current, row.password_hash)) return fail(res, 400, 'Mật khẩu hiện tại không đúng');
  if (typeof next !== 'string' || next.length < 6) return fail(res, 400, 'Mật khẩu mới tối thiểu 6 ký tự');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(next), req.user.id);
  // sign out other devices, keep this one
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(req.user.id, req.sessionToken);
  res.json({ ok: true });
});

// Forgot password: code goes to the account's phone. Same answer whether or not the phone exists.
app.post('/api/password/forgot', async (req, res) => {
  if (!otpGuard(req, res)) return;
  const phone = VNPhone.normalize(req.body?.phone);
  if (!VNPhone.isValid(phone)) return fail(res, 400, 'Số điện thoại không hợp lệ');
  const user = db.prepare('SELECT id FROM users WHERE phone = ? AND disabled_at IS NULL').get(phone);
  let sent = {};
  if (user) {
    try { sent = await otp.sendCode(phone, 'reset'); } catch (err) { return otpFail(res, err); }
  }
  res.json({ ok: true, message: 'Nếu số điện thoại đã đăng ký, mã xác thực đã được gửi.', ...sent });
});

app.post('/api/password/reset', async (req, res) => {
  const phone = VNPhone.normalize(req.body?.phone);
  const { password } = req.body || {};
  if (typeof password !== 'string' || password.length < 6) return fail(res, 400, 'Mật khẩu mới tối thiểu 6 ký tự');
  const user = db.prepare('SELECT id FROM users WHERE phone = ? AND disabled_at IS NULL').get(phone);
  if (!user) return fail(res, 400, 'Mã đã hết hạn hoặc chưa được gửi, hãy bấm gửi lại mã');
  try { await otp.verify(phone, 'reset', req.body); } catch (err) { return otpFail(res, err); }
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  createSession(res, user.id);
  res.json({ user: publicUser(user.id) });
});

app.post('/api/me/phone/otp', requireAuth, async (req, res) => {
  if (!otpGuard(req, res)) return;
  const phone = VNPhone.normalize(req.body?.phone);
  if (!VNPhone.isValid(phone)) return fail(res, 400, 'Số điện thoại di động Việt Nam không hợp lệ');
  if (phone === req.user.phone) return fail(res, 400, 'Đây đã là số điện thoại của bạn');
  if (db.prepare('SELECT 1 FROM users WHERE phone = ?').get(phone)) return fail(res, 409, 'Số điện thoại đã được sử dụng');
  try { res.json({ ok: true, ...(await otp.sendCode(phone, `phone:${req.user.id}`)) }); } catch (err) { return otpFail(res, err); }
});

app.put('/api/me/phone', requireAuth, async (req, res) => {
  const phone = VNPhone.normalize(req.body?.phone);
  try { await otp.verify(phone, `phone:${req.user.id}`, req.body || {}); } catch (err) { return otpFail(res, err); }
  if (db.prepare('SELECT 1 FROM users WHERE phone = ? AND id <> ?').get(phone, req.user.id)) return fail(res, 409, 'Số điện thoại đã được sử dụng');
  db.prepare('UPDATE users SET phone = ? WHERE id = ?').run(phone, req.user.id);
  res.json({ user: publicUser(req.user.id) });
});

// ---------- in-app notifications ----------
app.get('/api/notifications', requireAuth, (req, res) => {
  const items = db.prepare(`
    SELECT id, type, title, body, view, read_at, created_at FROM user_notifications
    WHERE user_id = ? ORDER BY id DESC LIMIT 30`).all(req.user.id);
  const unread = db.prepare('SELECT COUNT(*) AS n FROM user_notifications WHERE user_id = ? AND read_at IS NULL').get(req.user.id).n;
  res.json({ items, unread });
});

app.post('/api/notifications/read', requireAuth, (req, res) => {
  db.prepare('UPDATE user_notifications SET read_at = CURRENT_TIMESTAMP WHERE user_id = ? AND read_at IS NULL').run(req.user.id);
  res.json({ ok: true });
});

// ---------- booking rules (0 = no limit) ----------
function policy() {
  const n = (key) => Math.max(0, Number(getSetting(key)) || 0);
  return {
    cancel_hours: n('policy_cancel_hours'), max_active: n('policy_max_active'), max_hours: n('policy_max_hours'),
    max_days_ahead: getSetting('policy_max_days_ahead') == null ? 60 : n('policy_max_days_ahead'),
    require_phone_otp: requirePhoneOtp(),
    otp: otp.clientConfig(),
    payment: { enabled: paymentActive(), deposit_percent: depositPercent(), hold_minutes: holdMinutes() },
  };
}

app.get('/api/policy', (req, res) => res.json(policy()));

app.put('/api/admin/policy', requireAdmin, (req, res) => {
  const p = req.body || {};
  for (const key of ['cancel_hours', 'max_active', 'max_hours', 'max_days_ahead']) {
    if (p[key] === undefined && key === 'max_days_ahead') continue; // older clients don't send it
    const v = Number(p[key] ?? 0);
    if (!Number.isInteger(v) || v < 0 || v > 720) return fail(res, 400, 'Giá trị quy định phải là số nguyên từ 0 đến 720');
    setSetting(`policy_${key}`, String(v));
  }
  if (typeof p.require_phone_otp === 'boolean') setSetting('require_phone_otp', p.require_phone_otp ? '1' : '0');
  res.json(policy());
});

// Server-Sent Events: browsers refresh the schedule when anything changes
app.get('/api/events', notify.sseHandler);

// ---------- pricing ----------
const isWeekend = (date) => [0, 6].includes(new Date(`${date}T00:00:00`).getDay());
const priceRows = db.prepare(`
  SELECT days, start_hour, end_hour, price FROM court_prices
  WHERE court_id = ? AND start_hour <= ? AND end_hour > ?`);

// Price of one hour on one court: a weekday/weekend row wins over an "all" row;
// no row -> the court's default price. Returns null when the court is closed.
function quote(court, date, hour) {
  if (hour < court.open_hour || hour >= court.close_hour) return null;
  const dayType = isWeekend(date) ? 'weekend' : 'weekday';
  const rows = priceRows.all(court.id, hour, hour);
  const row = rows.find((r) => r.days === dayType) || rows.find((r) => r.days === 'all');
  return row
    ? { price: row.price, band: { days: row.days, start: row.start_hour, end: row.end_hour } }
    : { price: court.price, band: null };
}

// ---------- courts & availability ----------
app.get('/api/availability', (req, res) => {
  const { date } = req.query;
  if (!isDate(date)) return fail(res, 400, 'Ngày không hợp lệ');

  const courts = db.prepare(`
    SELECT c.id, c.name, c.price, c.open_hour, c.close_hour, c.address, c.map_url, c.amenities, c.district, c.city, c.lat, c.lng,
           (SELECT p.id FROM court_photos p WHERE p.court_id = c.id ORDER BY p.sort, p.id LIMIT 1) AS cover,
           (SELECT COUNT(*) FROM court_photos p WHERE p.court_id = c.id) AS photos,
           (SELECT ROUND(AVG(stars), 1) FROM court_reviews r WHERE r.court_id = c.id AND r.hidden = 0) AS rating,
           (SELECT COUNT(*) FROM court_reviews r WHERE r.court_id = c.id AND r.hidden = 0) AS rating_count
    FROM courts c WHERE c.active = 1 ORDER BY c.id`).all().map((c) => ({ ...c, amenities: JSON.parse(c.amenities || '[]') }));
  const bookings = db.prepare(`
    SELECT b.id, b.court_id, b.start_hour, b.end_hour, b.user_id, b.status, b.purpose, b.label, m.id AS match_id, m.type,
           (SELECT COUNT(*) FROM match_players mp WHERE mp.match_id = m.id) AS players
    FROM bookings b LEFT JOIN matches m ON m.booking_id = b.id
    WHERE b.date = ?`).all(date)
    .map(({ user_id, ...b }) => ({ ...b, mine: !!req.user && user_id === req.user.id })); // no user ids in public data
  const first = Math.min(...courts.map((c) => c.open_hour));
  const last = Math.max(...courts.map((c) => c.close_hour));
  const hours = courts.length ? Array.from({ length: last - first }, (_, i) => first + i) : [];
  // quotes[courtId][hour] = { price, band } for every open hour
  const quotes = Object.fromEntries(courts.map((c) => [c.id, Object.fromEntries(
    hours.map((h) => [h, quote(c, date, h)]).filter(([, q]) => q)
  )]));
  res.json({ courts, hours, bookings, quotes, weekend: isWeekend(date) });
});

// ---------- growth: vouchers & referrals ----------
const growth = require('./growth')(app, { db, tx, fail, requireAuth, requireAdmin, notify, localDate, getSetting, setSetting, isDate });
const reviews = require('./reviews')(app, { db, fail, requireAuth, requireAdmin, notify, localDate });
const analytics = require('./analytics')(app, { db, fail, requireAdmin, localDate });
require('./push')(app, { db, fail, requireAuth, requireAdmin, notify, getSetting, setSetting });

const addDays = (date, n) => { const d = new Date(`${date}T00:00:00`); d.setDate(d.getDate() + n); return localDate(d); };
const hh = (h) => `${String(h).padStart(2, '0')}:00`;
const dmy = (date) => date.split('-').reverse().join('/');

// Everything that must happen when bookings become confirmed (direct or after payment)
function onBookingsConfirmed(ids) {
  if (!ids.length) return;
  const first = notify.snapshot(ids[0]);
  if (!first) return;
  if (ids.length === 1) notify.emit('booking.created', first);
  else {
    for (const id of ids) notify.emit('booking.created', notify.snapshot(id), { quiet: true });
    const last = notify.snapshot(ids[ids.length - 1]);
    const total = db.prepare(`SELECT SUM(price) AS t FROM bookings WHERE id IN (${ids.map(() => '?').join(',')})`).get(...ids).t;
    notify.notifyUsers([first.booking.customer.id], {
      type: 'booking.created', title: `✅ Đã đặt cố định ${ids.length} buổi hằng tuần`,
      body: `${first.booking.court.name} · ${hh(first.booking.start_hour)}–${hh(first.booking.end_hour)} · ${dmy(first.booking.date)} → ${dmy(last.booking.date)} · ${total.toLocaleString('vi-VN')}đ`,
    });
  }
  growth.onBookingConfirmed(first.booking.customer.id);
}

// ---------- bookings ----------
// Body: court_id, date, start_hour, end_hour, match?, voucher_code?, repeat_weeks? (1–12), skip_conflicts?
app.post('/api/bookings', requireAuth, (req, res) => {
  const { court_id, date, start_hour, end_hour, match } = req.body || {};
  const start = Number(start_hour);
  const end = end_hour == null ? start + 1 : Number(end_hour); // end is exclusive
  if (!isDate(date) || !Number.isInteger(start) || !Number.isInteger(end) || end <= start) {
    return fail(res, 400, 'Khung giờ không hợp lệ');
  }
  const weeks = clampInt(req.body?.repeat_weeks, 1, 12, 1);
  if (isPast(date, start)) return fail(res, 400, 'Không thể đặt khung giờ đã qua');
  const allDates = Array.from({ length: weeks }, (_, k) => addDays(date, 7 * k));
  const ahead = policy().max_days_ahead;
  if (ahead && req.user.role !== 'admin') {
    // every week of a weekly series must be inside the window, not only the first one
    const limit = addDays(localDate(), ahead);
    if (date > limit) return fail(res, 400, `Chỉ nhận đặt sân trong vòng ${ahead} ngày tới`);
    const fit = allDates.filter((d) => d <= limit).length;
    if (fit < weeks) {
      return fail(res, 400, `Chỉ nhận đặt sân trong vòng ${ahead} ngày tới (đến ${dmy(limit)}) — `
        + `buổi ${dmy(allDates[fit])} vượt quá. ${fit > 1 ? `Từ ngày này đặt cố định được tối đa ${fit} tuần.` : 'Ngày này chỉ đặt lẻ được, không đặt cố định.'}`);
    }
  }
  const court = db.prepare('SELECT id, name, price, open_hour, close_hour FROM courts WHERE id = ? AND active = 1').get(Number(court_id));
  if (!court) return fail(res, 404, 'Sân không tồn tại');
  if (start < court.open_hour || end > court.close_hour) {
    return fail(res, 400, `${court.name} chỉ mở ${court.open_hour}h–${court.close_hour}h`);
  }
  if (match && (!MATCH_SIZE[match.type] || !LEVELS.includes(match.level))) {
    return fail(res, 400, 'Thông tin kèo không hợp lệ');
  }
  const overlap = db.prepare('SELECT start_hour, end_hour, status FROM bookings WHERE court_id = ? AND date = ? AND start_hour < ? AND end_hour > ?');
  const conflicts = allDates.map((d) => ({ date: d, taken: overlap.get(court.id, d, end, start) })).filter((c) => c.taken)
    .map((c) => ({ date: c.date, start_hour: c.taken.start_hour, end_hour: c.taken.end_hour }));
  const dates = allDates.filter((d) => !conflicts.some((c) => c.date === d));
  if (conflicts.length && (weeks === 1 || !req.body?.skip_conflicts || !dates.length)) {
    const c = conflicts[0];
    return res.status(409).json({
      error: weeks === 1
        ? `${court.name} đã có người đặt ${c.start_hour}h–${c.end_hour}h, trùng với khung bạn chọn`
        : `${conflicts.length}/${weeks} tuần đã có người đặt: ${conflicts.map((x) => dmy(x.date)).join(', ')}`,
      conflicts, available: dates.length,
    });
  }
  const rules = policy();
  if (req.user.role !== 'admin') {
    if (rules.max_hours && end - start > rules.max_hours) return fail(res, 400, `Mỗi lượt đặt tối đa ${rules.max_hours} giờ`);
    if (rules.max_active) {
      const upcoming = db.prepare("SELECT date, start_hour FROM bookings WHERE user_id = ? AND purpose = 'play' AND date >= ?").all(req.user.id, localDate())
        .filter((x) => !isPast(x.date, x.start_hour)).length;
      if (upcoming + dates.length > rules.max_active) {
        return fail(res, 400, dates.length > 1
          ? `Bạn đang có ${upcoming} lượt sắp tới, đặt thêm ${dates.length} buổi sẽ vượt giới hạn ${rules.max_active} lượt. Hãy chọn ít tuần hơn.`
          : `Bạn đang có ${upcoming} lượt đặt sắp tới — tối đa ${rules.max_active} lượt. Hãy chơi xong hoặc hủy bớt rồi đặt tiếp.`);
      }
    }
  }
  // gross price of each date = sum of each hour's price (hours can fall in different price bands)
  const gross = dates.map((d) => Array.from({ length: end - start }, (_, i) => quote(court, d, start + i).price).reduce((a, b) => a + b, 0));
  const grossTotal = gross.reduce((a, b) => a + b, 0);
  let voucher = null;
  let discount = 0;
  if (req.body?.voucher_code) {
    try {
      ({ voucher, discount } = growth.validateVoucher({ code: req.body.voucher_code, userId: req.user.id, amount: grossTotal, kind: 'booking' }));
    } catch (err) {
      if (err instanceof growth.VoucherError) return fail(res, err.status || 400, err.message);
      throw err;
    }
  }
  const discounts = growth.spread(discount, gross);
  const prices = gross.map((g, i) => g - discounts[i]); // bookings.price = what the player owes
  const payNow = paymentActive() && req.user.role !== 'admin' && prices.some((p) => p > 0);
  const holdUntil = payNow ? Date.now() + holdMinutes() * 60_000 : null;

  let ids;
  let seriesId = null;
  try {
    ids = tx(() => {
      for (const d of dates) {
        const taken = overlap.get(court.id, d, end, start);
        if (taken) throw Object.assign(new Error('taken'), { taken, date: d });
      }
      if (dates.length > 1) {
        seriesId = Number(db.prepare('INSERT INTO booking_series (user_id, court_id, start_hour, end_hour, weeks) VALUES (?, ?, ?, ?, ?)')
          .run(req.user.id, court.id, start, end, dates.length).lastInsertRowid);
      }
      const out = dates.map((d, i) => {
        const b = db.prepare(`
          INSERT INTO bookings (court_id, user_id, date, start_hour, end_hour, price, status, hold_until, deposit, series_id, discount, voucher_code)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(court.id, req.user.id, d, start, end, prices[i], payNow ? 'pending' : 'confirmed',
            holdUntil, payNow ? depositFor(prices[i]) : 0, seriesId, discounts[i], voucher ? voucher.code : null);
        const id = Number(b.lastInsertRowid);
        if (match) {
          const m = db.prepare('INSERT INTO matches (booking_id, host_id, type, level, note) VALUES (?, ?, ?, ?, ?)')
            .run(id, req.user.id, match.type, match.level, String(match.note || '').trim().slice(0, 200));
          db.prepare('INSERT INTO match_players (match_id, user_id) VALUES (?, ?)').run(m.lastInsertRowid, req.user.id);
        }
        return id;
      });
      if (voucher) growth.redeem(voucher, req.user.id, discount, seriesId ? { seriesId } : { bookingId: out[0] });
      return out;
    });
  } catch (err) {
    if (err.taken) {
      return fail(res, 409, `${court.name} ngày ${dmy(err.date)} vừa có người đặt ${err.taken.start_hour}h–${err.taken.end_hour}h, vui lòng chọn lại`);
    }
    if (String(err.message).includes('UNIQUE')) return fail(res, 409, 'Khung giờ này vừa có người đặt');
    throw err;
  }
  const price = prices.reduce((a, b) => a + b, 0);
  const summary = { id: ids[0], ids, series_id: seriesId, dates, skipped: conflicts, price, gross: grossTotal, discount };
  if (req.user.role !== 'admin') analytics.record(req, 'booking', court.id);
  if (payNow) {
    const deposit = db.prepare(`SELECT SUM(deposit) AS d FROM bookings WHERE id IN (${ids.map(() => '?').join(',')})`).get(...ids).d;
    const pay_url = createPayment(req, { bookingId: ids[0], seriesId, amount: deposit, holdUntil,
      info: seriesId ? `Thanh toan dat san co dinh SanCau chuoi ${seriesId}` : `Thanh toan dat san SanCau ma ${ids[0]}` });
    res.status(201).json({ ...summary, status: 'pending', deposit, hold_until: holdUntil, pay_url });
    for (const d of dates) notify.broadcast({ event: 'booking.held', date: d, court_id: court.id }); // slot is taken while waiting
  } else {
    res.status(201).json({ ...summary, status: 'confirmed' });
    onBookingsConfirmed(ids);
  }
});

// What cancelBooking needs to know about a booking
const BOOKING_FOR_CANCEL = `
  SELECT id, user_id, date, start_hour, end_hour, court_id, status, purpose, session_id, series_id, paid_amount, paid_txn, created_at,
         COALESCE(price, (SELECT c.price FROM courts c WHERE c.id = bookings.court_id)) AS price
  FROM bookings`;

// Cancel one booking (the rest of its weekly series stays). A confirmed one is kept in
// booking_cancellations; money paid online is marked for an admin to give back.
function cancelBooking(b, req) {
  const isAdmin = req.user.role === 'admin';
  if (b.status === 'pending') {
    db.prepare('DELETE FROM bookings WHERE id = ?').run(b.id);
    notify.broadcast({ event: 'booking.released', date: b.date, court_id: b.court_id });
    return { ok: true };
  }
  const { cancel_hours } = policy();
  if (!isAdmin && cancel_hours && slotStart(b.date, b.start_hour) - Date.now() < cancel_hours * 3600_000) {
    return { error: `Chỉ được hủy trước giờ chơi ít nhất ${cancel_hours} giờ. Vui lòng liên hệ sân để được hỗ trợ.` };
  }
  const snap = notify.snapshotWithPlayers(b.id); // players are deleted with the booking
  const by = b.user_id === req.user.id ? 'customer' : 'admin';
  const paid = b.paid_amount || 0;
  tx(() => {
    db.prepare(`
      INSERT INTO booking_cancellations (booking_id, series_id, court_id, user_id, date, start_hour, end_hour, price, paid_amount,
                                         txn_refs, cancelled_by, by_admin, refund_status, booked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(b.id, b.series_id, b.court_id, b.user_id, b.date, b.start_hour, b.end_hour, b.price, paid,
        b.paid_txn, req.user.id, by === 'admin' ? 1 : 0, paid ? 'pending' : 'none', b.created_at);
    db.prepare('DELETE FROM bookings WHERE id = ?').run(b.id); // cascades to matches & players
  });
  return { ok: true, snap, by, refund: paid };
}

// One notice per cancel request to the other admins when money paid online has to go back
function tellRefund(req, customerId, items) {
  const owed = items.filter((x) => x.refund > 0);
  if (!owed.length) return;
  const total = owed.reduce((a, x) => a + x.refund, 0);
  const who = db.prepare('SELECT name, phone FROM users WHERE id = ?').get(customerId);
  const court = db.prepare('SELECT name FROM courts WHERE id = ?').get(owed[0].court_id)?.name || '';
  const when = owed.length === 1
    ? `${dmy(owed[0].date)} ${hh(owed[0].start_hour)}–${hh(owed[0].end_hour)}`
    : `${owed.length} buổi từ ${dmy(owed[0].date)}`;
  notify.notifyUsers(admins().filter((id) => id !== req.user.id), {
    type: 'refund.needed', view: 'admin',
    title: `💸 Cần hoàn ${total.toLocaleString('vi-VN')}đ cho khách`,
    body: `${who?.name || 'Khách'}${who?.phone ? ` · ${who.phone}` : ''} đã hủy ${court} ${when}. Xem Quản trị → Tổng quan.`,
  });
}

app.delete('/api/bookings/:id', requireAuth, (req, res) => {
  const b = db.prepare(`${BOOKING_FOR_CANCEL} WHERE id = ?`).get(Number(req.params.id));
  if (!b) return fail(res, 404, 'Không tìm thấy lượt đặt');
  const isAdmin = req.user.role === 'admin';
  if (b.purpose === 'class') {
    if (!isAdmin) return fail(res, 400, 'Đây là sân giữ cho buổi dạy — hủy buổi học trong mục “Học cầu lông → Dạy học”');
    classes.cancelSessionById(b.session_id, 'Sân đã bị quản trị viên hủy');
    return res.json({ ok: true });
  }
  if (b.user_id !== req.user.id && !isAdmin) return fail(res, 403, 'Bạn không thể hủy lượt đặt này');
  if (!isAdmin && isPast(b.date, b.start_hour)) return fail(res, 400, 'Không thể hủy lượt đặt đã qua');
  if (b.status === 'pending' && b.series_id) {
    // one payment covers the whole series: dropping a week now would charge the customer for it anyway
    return fail(res, 400, 'Lịch cố định này đang chờ thanh toán chung — hãy “Hủy cả lịch” hoặc thanh toán trước rồi mới hủy từng buổi');
  }
  const r = cancelBooking(b, req);
  if (r.error) return fail(res, 400, r.error);
  growth.releaseRedemptions();
  res.json({ ok: true, refund_amount: r.refund || 0 });
  if (r.snap) notify.emit('booking.cancelled', r.snap, { cancelled_by: r.by });
  tellRefund(req, b.user_id, [{ ...b, refund: r.refund }]);
});

// Cancel every upcoming session of a weekly series (those inside the cancel window are kept)
app.delete('/api/series/:id', requireAuth, (req, res) => {
  const s = db.prepare('SELECT * FROM booking_series WHERE id = ?').get(Number(req.params.id));
  if (!s) return fail(res, 404, 'Không tìm thấy lịch cố định');
  if (s.user_id !== req.user.id && req.user.role !== 'admin') return fail(res, 403, 'Bạn không thể hủy lịch này');
  const rows = db.prepare(`${BOOKING_FOR_CANCEL} WHERE series_id = ? AND purpose = 'play' ORDER BY date`).all(s.id)
    .filter((b) => !isPast(b.date, b.start_hour));
  const cancelled = [];
  const kept = [];
  for (const b of rows) {
    const r = cancelBooking(b, req);
    if (r.error) kept.push(b.date); else cancelled.push({ ...r, booking: b });
  }
  growth.releaseRedemptions();
  const refund = cancelled.reduce((a, r) => a + (r.refund || 0), 0);
  res.json({ ok: true, cancelled: cancelled.length, kept, refund_amount: refund });
  for (const r of cancelled) if (r.snap) notify.emit('booking.cancelled', r.snap, { cancelled_by: r.by });
  tellRefund(req, s.user_id, cancelled.map((r) => ({ ...r.booking, refund: r.refund })));
});

// ---------- admin: refunds for cancelled bookings that were paid online ----------
app.get('/api/admin/refunds', requireAdmin, (req, res) => {
  const list = (status, order, limit) => db.prepare(`
    SELECT k.id, k.booking_id, k.series_id, k.date, k.start_hour, k.end_hour, k.price, k.paid_amount, k.txn_refs,
           k.by_admin, k.refund_status, k.refund_note, k.refunded_at, k.created_at,
           u.name AS customer, u.phone, c.name AS court, a.name AS cancelled_by_name, r.name AS refunded_by_name
    FROM booking_cancellations k
    LEFT JOIN users u ON u.id = k.user_id
    LEFT JOIN courts c ON c.id = k.court_id
    LEFT JOIN users a ON a.id = k.cancelled_by
    LEFT JOIN users r ON r.id = k.refunded_by
    WHERE k.refund_status = ? ORDER BY k.id ${order} LIMIT ?`).all(status, limit);
  res.json({ pending: list('pending', 'ASC', 200), done: list('done', 'DESC', 20) });
});

app.put('/api/admin/refunds/:id', requireAdmin, (req, res) => {
  const k = db.prepare('SELECT * FROM booking_cancellations WHERE id = ?').get(Number(req.params.id));
  if (!k) return fail(res, 404, 'Không tìm thấy lượt hủy');
  if (k.refund_status !== 'pending') return fail(res, 400, 'Lượt hủy này không còn chờ hoàn tiền');
  const note = String(req.body?.note ?? '').trim().slice(0, 200);
  db.prepare("UPDATE booking_cancellations SET refund_status = 'done', refund_note = ?, refunded_by = ?, refunded_at = CURRENT_TIMESTAMP WHERE id = ?")
    .run(note || null, req.user.id, k.id);
  const court = db.prepare('SELECT name FROM courts WHERE id = ?').get(k.court_id)?.name || '';
  notify.notifyUsers([k.user_id], {
    type: 'refund.done', view: 'mine',
    title: `💸 Sân đã hoàn ${k.paid_amount.toLocaleString('vi-VN')}đ cho bạn`,
    body: `${court} · ${dmy(k.date)} ${hh(k.start_hour)}–${hh(k.end_hour)}${note ? ` · ${note}` : ''}`,
  });
  res.json({ ok: true });
});

app.get('/api/my', requireAuth, (req, res) => {
  const uid = req.user.id;
  const rows = db.prepare(`
    SELECT b.id, b.court_id, b.date, b.start_hour, b.end_hour, c.name AS court, COALESCE(b.price, c.price) AS price, (b.user_id = ?) AS is_owner,
           b.status, b.hold_until, b.deposit, b.paid_amount, b.purpose, b.label, b.series_id, b.discount, b.voucher_code,
           (SELECT weeks FROM booking_series s WHERE s.id = b.series_id) AS series_weeks,
           m.id AS match_id, m.type, m.level,
           (SELECT COUNT(*) FROM match_players mp WHERE mp.match_id = m.id) AS players
    FROM bookings b
    JOIN courts c ON c.id = b.court_id
    LEFT JOIN matches m ON m.booking_id = b.id
    WHERE b.user_id = ? OR m.id IN (SELECT match_id FROM match_players WHERE user_id = ?)
    ORDER BY b.date DESC, b.start_hour DESC`).all(uid, uid, uid);
  res.json(rows.map((r) => ({ ...r, is_owner: !!r.is_owner, max: r.type ? MATCH_SIZE[r.type] : null })));
});

// ---------- matchmaking ----------
app.get('/api/matches', (req, res) => {
  const rows = db.prepare(`
    SELECT m.id, m.type, m.level, m.note, m.host_id, h.name AS host,
           b.date, b.start_hour, b.end_hour, c.name AS court, c.district, c.city, COALESCE(b.price, c.price) AS price
    FROM matches m
    JOIN bookings b ON b.id = m.booking_id
    JOIN courts c ON c.id = b.court_id
    JOIN users h ON h.id = m.host_id
    WHERE b.date >= ? AND b.status = 'confirmed'
    ORDER BY b.date, b.start_hour`).all(localDate());
  res.json(
    rows
      .filter((m) => !isPast(m.date, m.start_hour))
      .map((m) => {
        const players = listPlayers.all(m.id);
        // Guests only see how many players and their levels, not who they are
        if (req.user) return { ...m, max: MATCH_SIZE[m.type], players };
        const { host, host_id, ...pub } = m;
        return { ...pub, host: null, max: MATCH_SIZE[m.type], players: players.map((p) => ({ level: p.level, rating: p.rating, rating_count: p.rating_count })) };
      })
  );
});

function loadMatch(id) {
  return db.prepare(`
    SELECT m.id, m.type, m.host_id, m.booking_id, b.date, b.start_hour, b.end_hour, b.status
    FROM matches m JOIN bookings b ON b.id = m.booking_id WHERE m.id = ?`).get(Number(id));
}

app.post('/api/matches/:id/join', requireAuth, (req, res) => {
  const m = loadMatch(req.params.id);
  if (!m || m.status !== 'confirmed') return fail(res, 404, 'Kèo không tồn tại');
  if (isPast(m.date, m.start_hour)) return fail(res, 400, 'Kèo đã diễn ra');

  const result = tx(() => {
    if (db.prepare('SELECT 1 FROM match_players WHERE match_id = ? AND user_id = ?').get(m.id, req.user.id)) return 'joined';
    if (countPlayers.get(m.id).n >= MATCH_SIZE[m.type]) return 'full';
    const clash = db.prepare(`
      SELECT 1 FROM match_players mp
      JOIN matches m2 ON m2.id = mp.match_id JOIN bookings b2 ON b2.id = m2.booking_id
      WHERE mp.user_id = ? AND b2.date = ? AND b2.start_hour < ? AND b2.end_hour > ?`).get(req.user.id, m.date, m.end_hour, m.start_hour);
    if (clash) return 'clash';
    db.prepare('INSERT INTO match_players (match_id, user_id) VALUES (?, ?)').run(m.id, req.user.id);
    return 'ok';
  });

  if (result === 'joined') return fail(res, 409, 'Bạn đã ở trong kèo này');
  if (result === 'full') return fail(res, 409, 'Kèo đã đủ người');
  if (result === 'clash') return fail(res, 409, 'Bạn đã có kèo khác cùng khung giờ');
  res.json({ ok: true });
  const snap = notify.snapshot(m.booking_id);
  const player = { id: req.user.id, name: req.user.name, phone: req.user.phone };
  notify.emit('match.player_joined', snap, { player });
  if (snap?.match && snap.match.players >= snap.match.max) notify.emit('match.full', snap);
});

app.post('/api/matches/:id/leave', requireAuth, (req, res) => {
  const m = loadMatch(req.params.id);
  if (!m) return fail(res, 404, 'Kèo không tồn tại');
  if (m.host_id === req.user.id) return fail(res, 400, 'Chủ kèo không thể rời — hãy hủy lượt đặt sân');
  if (isPast(m.date, m.start_hour)) return fail(res, 400, 'Kèo đã diễn ra');
  const { changes } = db.prepare('DELETE FROM match_players WHERE match_id = ? AND user_id = ?').run(m.id, req.user.id);
  if (!changes) return fail(res, 400, 'Bạn chưa tham gia kèo này');
  res.json({ ok: true });
  notify.emit('match.player_left', notify.snapshot(m.booking_id), { player: { id: req.user.id, name: req.user.name, phone: req.user.phone } });
});

// ---------- online payment (VNPay) ----------
const clampInt = (v, lo, hi, dflt) => { if (v == null || v === '') return dflt; const n = Number(v); return Number.isInteger(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };
const depositPercent = () => clampInt(getSetting('payment_deposit_percent'), 10, 100, 100);
const holdMinutes = () => clampInt(getSetting('payment_hold_minutes'), 5, 60, 15);
const paymentActive = () => getSetting('payment_enabled') === '1' && vnpay.configured();
// deposit rounded up to 1.000đ, never more than the price
const depositFor = (price) => Math.min(price, Math.ceil((price * depositPercent()) / 100 / 1000) * 1000);
const publicBaseUrl = (req) => (getSetting('public_base_url') || process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
const clientIp = (req) => String(req.ip || '127.0.0.1').replace(/^::ffff:/, '').replace(/^::1$/, '127.0.0.1');

// One payment covers one booking, or every pending booking of a weekly series
function createPayment(req, { bookingId, seriesId = null, amount, holdUntil, info }) {
  const txnRef = `${seriesId ? `S${seriesId}` : bookingId}${Date.now().toString().slice(-8)}`; // unique per attempt
  db.prepare("INSERT INTO payments (booking_id, series_id, provider, txn_ref, amount) VALUES (?, ?, 'vnpay', ?, ?)").run(bookingId, seriesId, txnRef, amount);
  return vnpay.buildPayUrl({
    txnRef, amount, orderInfo: info, ipAddr: clientIp(req),
    returnUrl: `${publicBaseUrl(req)}/api/payments/vnpay/return`,
    expireAt: new Date(holdUntil),
  });
}

const admins = () => db.prepare("SELECT id FROM users WHERE role = 'admin'").all().map((r) => r.id);

// Shared by the browser return URL and VNPay's server-to-server IPN. Idempotent.
function settlePayment(q) {
  if (!vnpay.verify(q)) return { code: '97', message: 'Invalid signature' };
  const p = db.prepare('SELECT * FROM payments WHERE txn_ref = ?').get(String(q.vnp_TxnRef || ''));
  if (!p) return { code: '01', message: 'Order not found' };
  if (Number(q.vnp_Amount) !== p.amount * 100) return { code: '04', message: 'Invalid amount', payment: p };
  const lateAfterExpiry = p.status === 'failed' && p.response === 'hold_expired';
  if (p.status !== 'pending' && !lateAfterExpiry) return { code: '02', message: 'Order already confirmed', payment: p };

  const ok = vnpay.isSuccess(q);
  let confirmed = [];
  let orphan = false;
  tx(() => {
    db.prepare(`UPDATE payments SET status = ?, provider_txn = ?, bank_code = ?, response = ?,
                paid_at = CASE WHEN ? THEN CURRENT_TIMESTAMP END WHERE id = ?`)
      .run(ok ? 'paid' : 'failed', q.vnp_TransactionNo || null, q.vnp_BankCode || null, JSON.stringify(q), ok ? 1 : 0, p.id);
    if (!ok) return;
    if (p.enrollment_id) {
      orphan = classes.settleEnrollment(p.enrollment_id, p.amount) === 'orphan';
      return;
    }
    // Only bookings that already existed when this payment started: a booking created later can carry
    // a reused id (databases from before bookings had AUTOINCREMENT) and must never take this money.
    const rows = p.series_id
      ? db.prepare('SELECT id, status, deposit FROM bookings WHERE series_id = ? AND created_at <= ? ORDER BY date').all(p.series_id, p.created_at)
      : db.prepare('SELECT id, status, deposit FROM bookings WHERE id = ? AND created_at <= ?').all(p.booking_id, p.created_at);
    if (!rows.length) { orphan = true; return; }
    for (const b of rows) {
      const share = p.series_id ? (b.status === 'pending' ? b.deposit : 0) : p.amount;
      db.prepare(`UPDATE bookings SET status = 'confirmed', hold_until = NULL, paid_amount = paid_amount + ?,
                  paid_txn = CASE WHEN ? > 0 THEN COALESCE(paid_txn || ', ', '') || ? ELSE paid_txn END WHERE id = ?`)
        .run(share, share, p.txn_ref, b.id);
      if (b.status === 'pending') confirmed.push(b.id);
    }
  });
  onBookingsConfirmed(confirmed);
  if (orphan) {
    // paid after the hold expired: a person has to refund or re-book manually
    notify.notifyUsers(admins(), {
      type: 'payment.orphan', view: 'admin',
      title: '⚠️ Khách thanh toán sau khi hết giờ giữ chỗ',
      body: `Mã giao dịch ${p.txn_ref} · ${p.amount.toLocaleString('vi-VN')}đ — ${p.enrollment_id ? `đăng ký lớp #${p.enrollment_id}` : p.series_id ? `lịch cố định #${p.series_id}` : `lượt đặt #${p.booking_id}`} đã bị hủy, cần hoàn tiền hoặc xử lý lại cho khách.`,
    });
  }
  return { code: '00', message: 'Confirm Success', ok, payment: { ...p, status: ok ? 'paid' : 'failed' } };
}

// Customer's browser comes back here from VNPay
app.get('/api/payments/vnpay/return', (req, res) => {
  const r = settlePayment(req.query);
  if (r.code === '97') return res.redirect('/#pay=invalid');
  const p = r.payment;
  const paid = p?.status === 'paid';
  const ref = p?.enrollment_id ? `e=${p.enrollment_id}` : `b=${p?.booking_id ?? ''}`;
  res.redirect(`/#pay=${paid ? 'ok' : 'fail'}&${ref}${paid ? '' : `&code=${encodeURIComponent(req.query.vnp_ResponseCode || '')}`}`);
});

// VNPay calls this server-to-server (needs a public URL — configure it in the VNPay merchant portal)
app.get('/api/payments/vnpay/ipn', (req, res) => {
  const r = settlePayment(req.query);
  res.json({ RspCode: r.code, Message: r.message });
});

// Retry payment for a booking that is still held
app.post('/api/bookings/:id/pay', requireAuth, (req, res) => {
  const b = db.prepare('SELECT id, user_id, status, deposit, hold_until, series_id FROM bookings WHERE id = ?').get(Number(req.params.id));
  if (!b || b.user_id !== req.user.id) return fail(res, 404, 'Không tìm thấy lượt đặt');
  if (b.status !== 'pending') return fail(res, 400, 'Lượt đặt này không cần thanh toán');
  if (b.hold_until < Date.now() + 30_000) return fail(res, 400, 'Đã hết thời gian giữ chỗ, vui lòng đặt lại');
  if (!paymentActive()) return fail(res, 400, 'Thanh toán online đang tạm tắt, vui lòng liên hệ sân');
  if (b.series_id) {
    const r = db.prepare("SELECT MIN(id) AS first, SUM(deposit) AS amount FROM bookings WHERE series_id = ? AND status = 'pending'").get(b.series_id);
    return res.json({ pay_url: createPayment(req, { bookingId: r.first, seriesId: b.series_id, amount: r.amount, holdUntil: b.hold_until, info: `Thanh toan dat san co dinh SanCau chuoi ${b.series_id}` }) });
  }
  res.json({ pay_url: createPayment(req, { bookingId: b.id, amount: b.deposit, holdUntil: b.hold_until, info: `Thanh toan dat san SanCau ma ${b.id}` }) });
});

app.get('/api/payments/vnpay/response-text', (req, res) => res.json(vnpay.RESPONSE_TEXT));

// Unpaid holds are released automatically
function expireHolds() {
  const rows = db.prepare("SELECT id, user_id, date, court_id, series_id FROM bookings WHERE status = 'pending' AND hold_until < ?").all(Date.now());
  const told = new Set();
  for (const r of rows) {
    db.prepare("DELETE FROM bookings WHERE id = ? AND status = 'pending'").run(r.id);
    // a late success for these is still recorded (see settlePayment) so the money is never lost
    db.prepare("UPDATE payments SET status = 'failed', response = 'hold_expired' WHERE (booking_id = ? OR (series_id IS NOT NULL AND series_id = ?)) AND status = 'pending'").run(r.id, r.series_id);
    notify.broadcast({ event: 'booking.released', date: r.date, court_id: r.court_id });
    const key = r.series_id ? `s${r.series_id}` : `b${r.id}`;
    if (told.has(key)) continue;
    told.add(key);
    notify.notifyUsers([r.user_id], {
      type: 'hold.expired', view: 'book',
      title: '⌛ Hết thời gian giữ chỗ', body: `${r.series_id ? 'Lịch đặt cố định' : 'Lượt đặt'} chưa được thanh toán nên đã được hủy. Bạn có thể đặt lại nếu sân còn trống.`,
    });
  }
  if (rows.length) growth.releaseRedemptions();
}
setInterval(expireHolds, Number(process.env.HOLD_CHECK_MS || 20_000)).unref();

app.get('/api/admin/payment', requireAdmin, (req, res) => {
  const c = vnpay.config();
  res.json({
    enabled: getSetting('payment_enabled') === '1', active: paymentActive(),
    tmn_code: c.tmnCode, hash_secret_set: !!c.secret, hash_secret_hint: c.secret ? `••••${c.secret.slice(-4)}` : null,
    mode: c.mode, deposit_percent: depositPercent(), hold_minutes: holdMinutes(),
    public_base_url: getSetting('public_base_url') || '',
    ipn_url: `${publicBaseUrl(req)}/api/payments/vnpay/ipn`, return_url: `${publicBaseUrl(req)}/api/payments/vnpay/return`,
    recent: db.prepare(`SELECT p.id, p.booking_id, p.txn_ref, p.amount, p.status, p.bank_code, p.created_at, p.paid_at
                        FROM payments p ORDER BY p.id DESC LIMIT 20`).all(),
  });
});

app.put('/api/admin/payment', requireAdmin, (req, res) => {
  const b = req.body || {};
  const tmn = String(b.tmn_code ?? '').trim();
  const secret = String(b.hash_secret ?? '').trim();
  const base = String(b.public_base_url ?? '').trim();
  if (tmn && !/^[A-Za-z0-9]{4,20}$/.test(tmn)) return fail(res, 400, 'Mã website (TMN code) không hợp lệ');
  if (base && !/^https?:\/\/[^\s/]+/.test(base)) return fail(res, 400, 'Địa chỉ website phải bắt đầu bằng http:// hoặc https://');
  const pct = Number(b.deposit_percent);
  const hold = Number(b.hold_minutes);
  if (!Number.isInteger(pct) || pct < 10 || pct > 100) return fail(res, 400, 'Tỷ lệ đặt cọc phải từ 10% đến 100%');
  if (!Number.isInteger(hold) || hold < 5 || hold > 60) return fail(res, 400, 'Thời gian giữ chỗ phải từ 5 đến 60 phút');
  setSetting('vnpay_tmn_code', tmn);
  if (secret) setSetting('vnpay_hash_secret', secret); // empty = keep
  setSetting('vnpay_mode', b.mode === 'production' ? 'production' : 'sandbox');
  setSetting('payment_deposit_percent', String(pct));
  setSetting('payment_hold_minutes', String(hold));
  setSetting('public_base_url', base);
  if (b.enabled && !vnpay.configured()) return fail(res, 400, 'Cần nhập TMN code và Hash secret trước khi bật thanh toán');
  setSetting('payment_enabled', b.enabled ? '1' : '0');
  res.json({ ok: true, active: paymentActive() });
});

// ---------- ratings after a match ----------
const RATING_WINDOW_DAYS = 7;
const matchEnded = (m) => new Date(`${m.date}T00:00:00`).getTime() + m.end_hour * 3600_000 <= Date.now();

app.get('/api/ratings/pending', requireAuth, (req, res) => {
  const rows = db.prepare(`
    SELECT m.id AS match_id, b.date, b.start_hour, b.end_hour, c.name AS court
    FROM match_players mp
    JOIN matches m ON m.id = mp.match_id
    JOIN bookings b ON b.id = m.booking_id
    JOIN courts c ON c.id = b.court_id
    WHERE mp.user_id = ? AND b.status = 'confirmed' AND b.date >= local_date(?)
    ORDER BY b.date DESC, b.start_hour DESC`).all(req.user.id, -RATING_WINDOW_DAYS);
  const out = rows.filter(matchEnded).map((m) => ({
    ...m,
    players: db.prepare(`
      SELECT u.id, u.name, u.level, r.score AS my_score
      FROM match_players mp JOIN users u ON u.id = mp.user_id
      LEFT JOIN ratings r ON r.match_id = mp.match_id AND r.rater_id = ? AND r.ratee_id = u.id
      WHERE mp.match_id = ? AND u.id <> ?`).all(req.user.id, m.match_id, req.user.id),
  })).filter((m) => m.players.length);
  res.json(out);
});

app.post('/api/ratings', requireAuth, (req, res) => {
  const matchId = Number(req.body?.match_id);
  const rateeId = Number(req.body?.ratee_id);
  const score = Number(req.body?.score);
  if (!Number.isInteger(score) || score < 1 || score > 5) return fail(res, 400, 'Điểm đánh giá từ 1 đến 5 sao');
  if (rateeId === req.user.id) return fail(res, 400, 'Không thể tự đánh giá bản thân');
  const m = db.prepare(`
    SELECT m.id, b.date, b.end_hour, b.status FROM matches m JOIN bookings b ON b.id = m.booking_id WHERE m.id = ?`).get(matchId);
  if (!m || m.status !== 'confirmed') return fail(res, 404, 'Kèo không tồn tại');
  const inMatch = db.prepare('SELECT user_id FROM match_players WHERE match_id = ? AND user_id IN (?, ?)').all(matchId, req.user.id, rateeId);
  if (inMatch.length !== 2) return fail(res, 403, 'Chỉ người chơi cùng kèo mới đánh giá được nhau');
  if (!matchEnded(m)) return fail(res, 400, 'Chỉ đánh giá được sau khi trận đấu kết thúc');
  if (Date.now() - new Date(`${m.date}T00:00:00`) > (RATING_WINDOW_DAYS + 1) * 86_400_000) return fail(res, 400, `Chỉ đánh giá trong vòng ${RATING_WINDOW_DAYS} ngày sau trận`);
  db.prepare(`INSERT INTO ratings (match_id, rater_id, ratee_id, score) VALUES (?, ?, ?, ?)
              ON CONFLICT(match_id, rater_id, ratee_id) DO UPDATE SET score = excluded.score, created_at = CURRENT_TIMESTAMP`)
    .run(matchId, req.user.id, rateeId, score);
  const agg = db.prepare('SELECT ROUND(AVG(score), 1) AS rating, COUNT(*) AS rating_count FROM ratings WHERE ratee_id = ?').get(rateeId);
  res.json({ ok: true, ...agg });
});

// After a match ends, ask its players to rate each other (once)
function promptRatings() {
  const rows = db.prepare(`
    SELECT b.id, b.date, b.end_hour, m.id AS match_id FROM bookings b JOIN matches m ON m.booking_id = b.id
    WHERE b.status = 'confirmed' AND b.rate_prompted_at IS NULL AND b.date >= local_date(-1)`).all();
  for (const r of rows) {
    if (!matchEnded(r)) continue;
    db.prepare('UPDATE bookings SET rate_prompted_at = CURRENT_TIMESTAMP WHERE id = ?').run(r.id);
    const players = db.prepare('SELECT user_id FROM match_players WHERE match_id = ?').all(r.match_id).map((x) => x.user_id);
    if (players.length < 2) continue;
    notify.notifyUsers(players, { type: 'rating.prompt', title: '⭐ Trận đấu đã kết thúc — đánh giá người chơi cùng kèo nhé', body: 'Đánh giá giúp ghép kèo đúng trình độ hơn.', view: 'mine' });
  }
}
setInterval(promptRatings, Number(process.env.RATE_PROMPT_MS || 60_000)).unref();

// ---------- coaching (teachers, students, courses, lessons) ----------
function createEnrollmentPayment(req, { id, amount, holdUntil, info }) {
  const txnRef = `E${id}${Date.now().toString().slice(-8)}`;
  db.prepare("INSERT INTO payments (booking_id, enrollment_id, provider, txn_ref, amount) VALUES (0, ?, 'vnpay', ?, ?)").run(id, txnRef, amount);
  return vnpay.buildPayUrl({
    txnRef, amount, orderInfo: info, ipAddr: clientIp(req),
    returnUrl: `${publicBaseUrl(req)}/api/payments/vnpay/return`, expireAt: new Date(holdUntil),
  });
}
const classes = require('./classes')(app, {
  db, tx, fail, requireAuth, requireAdmin, notify, quote, isDate, isPast, localDate, slotStart, LEVELS,
  payments: { active: paymentActive, holdMinutes, createUrl: createEnrollmentPayment },
  vouchers: growth,
});

// ---------- share links with link previews ----------
require('./share')(app, { db, getSetting, publicBaseUrl, localDate });

// ---------- admin ----------
app.get('/api/admin/courts', requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT id, name, price, open_hour, close_hour, active FROM courts ORDER BY id').all());
});

function validateCourt(body) {
  const name = String(body?.name || '').trim();
  const price = Number(body?.price);
  const open = Number(body?.open_hour ?? 6);
  const close = Number(body?.close_hour ?? 22);
  if (!name || name.length > 50) return { error: 'Tên sân không hợp lệ' };
  if (!Number.isInteger(price) || price < 0) return { error: 'Giá không hợp lệ' };
  if (!Number.isInteger(open) || !Number.isInteger(close) || open < 0 || close > 24 || open >= close) {
    return { error: 'Giờ mở/đóng cửa không hợp lệ (0–24h, mở < đóng)' };
  }
  return { name, price, open, close, active: body.active === false ? 0 : 1 };
}

app.post('/api/admin/courts', requireAdmin, (req, res) => {
  const c = validateCourt(req.body);
  if (c.error) return fail(res, 400, c.error);
  const { lastInsertRowid } = db.prepare('INSERT INTO courts (name, price, open_hour, close_hour, active) VALUES (?, ?, ?, ?, ?)')
    .run(c.name, c.price, c.open, c.close, c.active);
  res.status(201).json({ id: lastInsertRowid });
});

app.put('/api/admin/courts/:id', requireAdmin, (req, res) => {
  const c = validateCourt(req.body);
  if (c.error) return fail(res, 400, c.error);
  const { changes } = db.prepare('UPDATE courts SET name = ?, price = ?, open_hour = ?, close_hour = ?, active = ? WHERE id = ?')
    .run(c.name, c.price, c.open, c.close, c.active, Number(req.params.id));
  if (!changes) return fail(res, 404, 'Sân không tồn tại');
  res.json({ ok: true });
});

// ---------- court info: description, address, map, amenities, photos ----------
const COURT_PHOTO_DIR = require('node:path').join(uploads.ROOT, 'court-photos');
const AMENITIES = ['parking', 'shower', 'locker', 'aircon', 'water', 'lighting', 'racket', 'shuttle', 'wifi', 'canteen', 'mat', 'seating'];
const MAX_COURT_PHOTOS = 12;
const photosOf = (courtId) => db.prepare('SELECT id FROM court_photos WHERE court_id = ? ORDER BY sort, id').all(courtId).map((p) => p.id);

// Public: everything a player needs to pick a court
app.get('/api/courts/:id', (req, res) => {
  const court = db.prepare(`SELECT id, name, price, open_hour, close_hour, active, description, address, map_url, amenities, district, city, lat, lng
                            FROM courts WHERE id = ?`).get(Number(req.params.id));
  if (!court || (!court.active && req.user?.role !== 'admin')) return fail(res, 404, 'Sân không tồn tại');
  const prices = db.prepare(`SELECT days, start_hour, end_hour, price FROM court_prices WHERE court_id = ?
                             ORDER BY CASE days WHEN 'weekday' THEN 0 WHEN 'weekend' THEN 1 ELSE 2 END, start_hour`).all(court.id);
  res.json({ ...court, amenities: JSON.parse(court.amenities || '[]'), photos: photosOf(court.id), prices, reviews: reviews.summaryOf(court.id) });
});

app.get('/api/areas', (req, res) => {
  res.json(db.prepare(`
    SELECT city, district, COUNT(*) AS courts FROM courts
    WHERE active = 1 AND district <> '' GROUP BY lower(city), lower(district) ORDER BY city, district`).all());
});

app.get('/api/court-photos/:id/file', (req, res) => {
  const p = db.prepare('SELECT filename, mime FROM court_photos WHERE id = ?').get(Number(req.params.id));
  if (!p || !uploads.send(res, COURT_PHOTO_DIR, p.filename, p.mime, { cache: 'public, max-age=86400' })) return fail(res, 404, 'Không tìm thấy ảnh');
});

// "10.7297, 106.7219" → { lat, lng }
function parseLatLng(text) {
  const m = String(text).match(/(-?\d{1,2}(?:\.\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (!(lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) || (lat === 0 && lng === 0)) return null;
  return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };
}

// Full Google Maps links carry the position as "!3d<lat>!4d<lng>" (the pin), "@<lat>,<lng>" (the view)
// or "?q=<lat>,<lng>". Short links (maps.app.goo.gl) don't, so those need coordinates typed in.
function coordsFromMapUrl(url) {
  const pin = url.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
  if (pin) return parseLatLng(`${pin[1]},${pin[2]}`);
  const at = url.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (at) return parseLatLng(`${at[1]},${at[2]}`);
  const q = url.match(/[?&](?:q|query|ll|destination)=(-?\d+\.\d+)(?:,|%2C)\s*(-?\d+\.\d+)/i);
  if (q) return parseLatLng(`${q[1]},${q[2]}`);
  return null;
}

app.put('/api/admin/courts/:id/info', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM courts WHERE id = ?').get(id)) return fail(res, 404, 'Sân không tồn tại');
  const description = String(req.body?.description ?? '').trim().slice(0, 1500);
  const address = String(req.body?.address ?? '').trim().slice(0, 300);
  const mapUrl = String(req.body?.map_url ?? '').trim().slice(0, 500);
  if (mapUrl && !/^https:\/\/[^\s]+$/i.test(mapUrl)) return fail(res, 400, 'Link bản đồ phải bắt đầu bằng https:// (VD link “Chia sẻ” từ Google Maps)');
  const amenities = [...new Set((Array.isArray(req.body?.amenities) ? req.body.amenities : []).filter((a) => AMENITIES.includes(a)))];
  // tidy spacing so "quận  7" and "Quận 7" group together in the filter
  const tidy = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  // reuse the spelling already used by another court ("quận 7" → "Quận 7")
  const canonical = (col, v) => (v && db.prepare(`SELECT ${col} AS v FROM courts WHERE lower(${col}) = lower(?) AND id <> ? LIMIT 1`).get(v, id)?.v) || v;
  const district = canonical('district', tidy(req.body?.district));
  const city = canonical('city', tidy(req.body?.city));
  // coordinates: explicit "lat, lng" wins; otherwise read them from a full Google Maps link
  let coords = null;
  const raw = String(req.body?.coords ?? '').trim();
  if (raw) {
    coords = parseLatLng(raw);
    if (!coords) return fail(res, 400, 'Tọa độ không hợp lệ — nhập dạng "10.7297, 106.7219" (vĩ độ, kinh độ)');
  } else if (mapUrl) {
    coords = coordsFromMapUrl(mapUrl);
  }
  db.prepare('UPDATE courts SET description = ?, address = ?, map_url = ?, amenities = ?, district = ?, city = ?, lat = ?, lng = ? WHERE id = ?')
    .run(description, address, mapUrl, JSON.stringify(amenities), district, city, coords?.lat ?? null, coords?.lng ?? null, id);
  notify.broadcast({ event: 'court.info' });
  res.json({ ok: true, lat: coords?.lat ?? null, lng: coords?.lng ?? null });
});

// Body is the raw image (JPG / PNG / WEBP, max 5MB)
app.post('/api/admin/courts/:id/photos', requireAdmin, express.raw({ type: () => true, limit: 5 * 1024 * 1024 }), (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM courts WHERE id = ?').get(id)) return fail(res, 404, 'Sân không tồn tại');
  const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const type = uploads.sniff(buf);
  if (!type || type.mime === 'application/pdf') return fail(res, 400, 'Chỉ nhận ảnh JPG, PNG hoặc WEBP');
  if (db.prepare('SELECT COUNT(*) AS n FROM court_photos WHERE court_id = ?').get(id).n >= MAX_COURT_PHOTOS) {
    return fail(res, 400, `Tối đa ${MAX_COURT_PHOTOS} ảnh mỗi sân`);
  }
  const filename = uploads.store(COURT_PHOTO_DIR, buf, type.ext);
  const sort = (db.prepare('SELECT MAX(sort) AS m FROM court_photos WHERE court_id = ?').get(id).m ?? -1) + 1;
  const { lastInsertRowid } = db.prepare('INSERT INTO court_photos (court_id, filename, mime, size, sort) VALUES (?, ?, ?, ?, ?)')
    .run(id, filename, type.mime, buf.length, sort);
  res.status(201).json({ id: lastInsertRowid });
});

app.delete('/api/admin/court-photos/:id', requireAdmin, (req, res) => {
  const p = db.prepare('SELECT * FROM court_photos WHERE id = ?').get(Number(req.params.id));
  if (!p) return fail(res, 404, 'Không tìm thấy ảnh');
  db.prepare('DELETE FROM court_photos WHERE id = ?').run(p.id);
  uploads.remove(COURT_PHOTO_DIR, p.filename);
  res.json({ ok: true });
});

// Make a photo the cover (first in the gallery)
app.post('/api/admin/court-photos/:id/cover', requireAdmin, (req, res) => {
  const p = db.prepare('SELECT * FROM court_photos WHERE id = ?').get(Number(req.params.id));
  if (!p) return fail(res, 404, 'Không tìm thấy ảnh');
  const min = db.prepare('SELECT MIN(sort) AS m FROM court_photos WHERE court_id = ?').get(p.court_id).m;
  db.prepare('UPDATE court_photos SET sort = ? WHERE id = ?').run(min - 1, p.id);
  res.json({ ok: true });
});

// Per-court figures for a date range (default: last 30 days up to today)
app.get('/api/admin/courts/stats', requireAdmin, (req, res) => {
  const to = isDate(req.query.to) ? req.query.to : localDate();
  const from = isDate(req.query.from) ? req.query.from : localDate(new Date(Date.now() - 29 * 86_400_000));
  if (from > to) return fail(res, 400, 'Khoảng ngày không hợp lệ');
  const days = Math.round((new Date(`${to}T00:00:00`) - new Date(`${from}T00:00:00`)) / 86_400_000) + 1;
  if (days > 366) return fail(res, 400, 'Tối đa 1 năm');
  const rows = db.prepare(`
    SELECT c.id, c.name, c.active, c.open_hour, c.close_hour,
      COUNT(CASE WHEN b.purpose = 'play' AND b.status = 'confirmed' THEN 1 END) AS bookings,
      COALESCE(SUM(CASE WHEN b.purpose = 'play' AND b.status = 'confirmed' THEN b.end_hour - b.start_hour END), 0) AS play_hours,
      COALESCE(SUM(CASE WHEN b.purpose = 'class' THEN b.end_hour - b.start_hour END), 0) AS class_hours,
      COALESCE(SUM(CASE WHEN b.purpose = 'play' AND b.status = 'confirmed' THEN COALESCE(b.price, c.price) END), 0) AS revenue,
      COALESCE(SUM(CASE WHEN b.purpose = 'play' THEN b.paid_amount END), 0) AS paid,
      COUNT(CASE WHEN b.status = 'pending' THEN 1 END) AS pending
    FROM courts c LEFT JOIN bookings b ON b.court_id = c.id AND b.date BETWEEN ? AND ?
    GROUP BY c.id ORDER BY c.id`).all(from, to);
  const upcoming = db.prepare("SELECT court_id, COUNT(*) AS n FROM bookings WHERE date >= ? AND status = 'confirmed' GROUP BY court_id").all(localDate());
  res.json({
    from, to, days,
    courts: rows.map((r) => {
      const openHours = (r.close_hour - r.open_hour) * days;
      return { ...r, open_hours: openHours, occupancy: openHours ? Math.round(((r.play_hours + r.class_hours) / openHours) * 100) : 0,
               upcoming: upcoming.find((u) => u.court_id === r.id)?.n || 0 };
    }),
  });
});

// Only a court with no history can be deleted; otherwise it should be switched off
app.delete('/api/admin/courts/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM courts WHERE id = ?').get(id)) return fail(res, 404, 'Sân không tồn tại');
  const used = db.prepare('SELECT 1 FROM bookings WHERE court_id = ? LIMIT 1').get(id)
    || db.prepare('SELECT 1 FROM courses WHERE court_id = ? LIMIT 1').get(id)
    || db.prepare('SELECT 1 FROM class_sessions WHERE court_id = ? LIMIT 1').get(id);
  if (used) return fail(res, 409, 'Sân đã có lịch sử đặt sân/lớp học nên không xóa được — hãy bỏ tick “Hoạt động” để ẩn sân');
  const photos = db.prepare('SELECT filename FROM court_photos WHERE court_id = ?').all(id);
  tx(() => {
    db.prepare('DELETE FROM court_prices WHERE court_id = ?').run(id);
    db.prepare('DELETE FROM court_photos WHERE court_id = ?').run(id);
    db.prepare('DELETE FROM courts WHERE id = ?').run(id);
  });
  for (const p of photos) uploads.remove(COURT_PHOTO_DIR, p.filename);
  notify.broadcast({ event: 'prices.updated' });
  res.json({ ok: true });
});

// Lock / unlock an account (not admins, not yourself)
app.put('/api/admin/users/:id/lock', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const u = db.prepare('SELECT id, role, name FROM users WHERE id = ?').get(id);
  if (!u) return fail(res, 404, 'Không tìm thấy người dùng');
  if (u.id === req.user.id || u.role === 'admin') return fail(res, 400, 'Không thể khóa tài khoản quản trị viên');
  const locked = req.body?.locked === true;
  db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(locked ? new Date().toISOString() : null, id);
  if (locked) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id); // signs them out everywhere
  res.json({ ok: true, locked });
});

app.get('/api/admin/prices', requireAdmin, (req, res) => {
  res.json(db.prepare(`
    SELECT p.id, c.name AS court, c.active, p.days, p.start_hour, p.end_hour, p.price
    FROM court_prices p JOIN courts c ON c.id = p.court_id
    ORDER BY c.id, CASE p.days WHEN 'weekday' THEN 0 WHEN 'weekend' THEN 1 ELSE 2 END, p.start_hour`).all());
});

// ---------- Google Sheet sync ----------
class UserError extends Error {}

async function fetchSheetCsv(id, tab) {
  let res;
  try {
    res = await fetch(sheet.csvUrl(SHEETS_ORIGIN, id, tab), { signal: AbortSignal.timeout(15000) });
  } catch {
    throw new UserError('Không kết nối được tới Google Sheets, kiểm tra mạng rồi thử lại');
  }
  const type = res.headers.get('content-type') || '';
  if (res.status === 404) throw new UserError('Không tìm thấy Google Sheet — kiểm tra lại link');
  if (!res.ok || type.includes('text/html')) {
    throw new UserError('Không đọc được Google Sheet. Hãy bấm "Chia sẻ" → "Bất kỳ ai có đường liên kết" → quyền "Người xem"');
  }
  return res.text();
}

// Downloads both tabs and compares them with the current database
async function loadSheet(url) {
  const id = sheet.sheetIdFromUrl(url);
  if (!id) throw new UserError('Link không hợp lệ — cần link dạng https://docs.google.com/spreadsheets/d/...');
  const [courtsCsv, pricesCsv] = await Promise.all([fetchSheetCsv(id, sheet.SHEET_COURTS), fetchSheetCsv(id, sheet.SHEET_PRICES)]);
  const parsed = sheet.parseWorkbook({ courtsCsv, pricesCsv });

  const existing = db.prepare('SELECT id, name, price, open_hour, close_hour, active FROM courts').all();
  const byName = new Map(existing.map((c) => [c.name.toLowerCase(), c]));
  const inSheet = new Set(parsed.courts.map((c) => c.name.toLowerCase()));
  const changes = parsed.courts.map((c) => {
    const cur = byName.get(c.name.toLowerCase());
    if (!cur) return { name: c.name, action: 'add' };
    const same = cur.price === c.price && cur.open_hour === c.open && cur.close_hour === c.close && !!cur.active === c.active;
    return { name: c.name, action: same ? 'same' : 'update' };
  });
  for (const c of existing) {
    if (c.active && !inSheet.has(c.name.toLowerCase())) changes.push({ name: c.name, action: 'deactivate' });
  }
  return { id, ...parsed, changes };
}

const sheetStatus = () => ({
  url: getSetting('sheet_url'),
  synced_at: getSetting('sheet_synced_at'),
  summary: getSetting('sheet_summary'),
});

app.get('/api/admin/sheet', requireAdmin, (req, res) => res.json(sheetStatus()));

app.post('/api/admin/sheet/preview', requireAdmin, async (req, res) => {
  try {
    const { courts, prices, errors, changes } = await loadSheet(req.body?.url);
    res.json({ courts, prices, errors, changes });
  } catch (err) {
    if (err instanceof UserError) return fail(res, 400, err.message);
    throw err;
  }
});

// Re-downloads the sheet (never trusts a client-side preview) and replaces courts' hours + price table
app.post('/api/admin/sheet/apply', requireAdmin, async (req, res) => {
  let data;
  try {
    data = await loadSheet(req.body?.url);
  } catch (err) {
    if (err instanceof UserError) return fail(res, 400, err.message);
    throw err;
  }
  if (data.errors.length) return fail(res, 400, `Sheet còn ${data.errors.length} lỗi, hãy sửa rồi xem trước lại`);

  const summary = tx(() => {
    const ids = new Map();
    const find = db.prepare('SELECT id FROM courts WHERE lower(name) = lower(?)');
    const update = db.prepare('UPDATE courts SET name = ?, price = ?, open_hour = ?, close_hour = ?, active = ? WHERE id = ?');
    const insert = db.prepare('INSERT INTO courts (name, price, open_hour, close_hour, active) VALUES (?, ?, ?, ?, ?)');
    for (const c of data.courts) {
      const row = find.get(c.name);
      if (row) {
        update.run(c.name, c.price, c.open, c.close, c.active ? 1 : 0, row.id);
        ids.set(c.name, row.id);
      } else {
        ids.set(c.name, insert.run(c.name, c.price, c.open, c.close, c.active ? 1 : 0).lastInsertRowid);
      }
    }
    // Courts missing from the sheet are hidden, not deleted (their bookings are kept)
    const keep = [...ids.values()];
    db.prepare(`UPDATE courts SET active = 0 WHERE id NOT IN (${keep.map(() => '?').join(',')})`).run(...keep);

    db.exec('DELETE FROM court_prices');
    const addPrice = db.prepare('INSERT INTO court_prices (court_id, days, start_hour, end_hour, price) VALUES (?, ?, ?, ?, ?)');
    for (const p of data.prices) addPrice.run(ids.get(p.court), p.days, p.start, p.end, p.price);

    const s = `${data.courts.length} sân, ${data.prices.length} dòng giá`;
    setSetting('sheet_url', String(req.body.url).trim());
    setSetting('sheet_synced_at', new Date().toISOString());
    setSetting('sheet_summary', s);
    return s;
  });
  notify.broadcast({ event: 'prices.updated' });
  res.json({ ok: true, summary, ...sheetStatus() });
});

app.get('/api/admin/bookings', requireAdmin, (req, res) => {
  const { date } = req.query;
  if (!isDate(date)) return fail(res, 400, 'Ngày không hợp lệ');
  res.json(db.prepare(`
    SELECT b.id, b.court_id, b.start_hour, b.end_hour, c.name AS court, COALESCE(b.price, c.price) AS price,
           b.status, b.deposit, b.paid_amount, b.purpose, b.label,
           u.name AS user, u.email, u.phone, m.type, m.level, (SELECT COUNT(*) FROM match_players mp WHERE mp.match_id = m.id) AS players
    FROM bookings b
    JOIN courts c ON c.id = b.court_id
    JOIN users u ON u.id = b.user_id
    LEFT JOIN matches m ON m.booking_id = b.id
    WHERE b.date = ? ORDER BY b.start_hour, c.id`).all(date)
    .map((r) => ({ ...r, max: r.type ? MATCH_SIZE[r.type] : null })));
});

app.get('/api/admin/users', requireAdmin, (req, res) => {
  res.json(db.prepare(`
    SELECT u.id, u.name, u.email, u.phone, u.level, u.role, u.created_at, u.disabled_at,
           (SELECT status FROM teacher_profiles tp WHERE tp.user_id = u.id) AS teacher_status,
           (SELECT COUNT(*) FROM students s WHERE s.parent_id = u.id) AS students,
           (SELECT COUNT(*) FROM bookings b WHERE b.user_id = u.id) AS bookings
    FROM users u ORDER BY u.id DESC`).all());
});

// ---------- admin: notifications ----------
const isChatId = (s) => /^-?\d{3,20}$/.test(s) || /^@[A-Za-z0-9_]{5,32}$/.test(s);
function isHttpUrl(s) {
  try { return ['http:', 'https:'].includes(new URL(s).protocol); } catch { return false; }
}
const clean = (v) => String(v ?? '').trim();

function notifyStatus() {
  const token = notify.telegramToken();
  return {
    telegram_token_set: !!token,
    telegram_token_hint: token ? `••••${token.slice(-4)}` : null,
    telegram_chat: getSetting('notify_telegram_chat') || '',
    webhook_url: getSetting('notify_webhook_url') || '',
    webhook_secret: notify.webhookSecret(),
    courts: db.prepare('SELECT id, name, active, telegram_chat_id, webhook_url FROM courts ORDER BY id').all(),
    log: db.prepare(`
      SELECT id, event, channel, target, scope, status, attempts, last_error, created_at, sent_at
      FROM notifications ORDER BY id DESC LIMIT 40`).all(),
  };
}

app.get('/api/admin/notify', requireAdmin, (req, res) => res.json(notifyStatus()));

app.put('/api/admin/notify', requireAdmin, (req, res) => {
  const b = req.body || {};
  const token = clean(b.telegram_bot_token);
  const chat = clean(b.telegram_chat);
  const url = clean(b.webhook_url);
  if (token && !/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) return fail(res, 400, 'Bot token không đúng định dạng (VD 123456789:AA...)');
  if (chat && !isChatId(chat)) return fail(res, 400, 'Chat ID không hợp lệ (dạng số, VD -1001234567890, hoặc @tenkenh)');
  if (url && !isHttpUrl(url)) return fail(res, 400, 'Webhook URL phải bắt đầu bằng http:// hoặc https://');
  if (token) setSetting('telegram_bot_token', token); // empty = keep the saved token
  if (b.clear_telegram_token) setSetting('telegram_bot_token', '');
  setSetting('notify_telegram_chat', chat);
  setSetting('notify_webhook_url', url);
  if (b.regenerate_secret) setSetting('webhook_secret', '');
  res.json(notifyStatus());
});

app.put('/api/admin/notify/courts/:id', requireAdmin, (req, res) => {
  const chat = clean(req.body?.telegram_chat_id);
  const url = clean(req.body?.webhook_url);
  if (chat && !isChatId(chat)) return fail(res, 400, 'Chat ID không hợp lệ (dạng số, VD -1001234567890, hoặc @tenkenh)');
  if (url && !isHttpUrl(url)) return fail(res, 400, 'Webhook URL phải bắt đầu bằng http:// hoặc https://');
  const { changes } = db.prepare('UPDATE courts SET telegram_chat_id = ?, webhook_url = ? WHERE id = ?')
    .run(chat || null, url || null, Number(req.params.id));
  if (!changes) return fail(res, 404, 'Sân không tồn tại');
  res.json({ ok: true });
});

app.post('/api/admin/notify/test', requireAdmin, (req, res) => {
  const channel = req.body?.channel;
  const target = clean(req.body?.target);
  if (channel === 'telegram') {
    if (!notify.telegramToken()) return fail(res, 400, 'Hãy lưu Telegram bot token trước');
    if (!isChatId(target)) return fail(res, 400, 'Nhập chat ID trước khi gửi thử');
  } else if (channel === 'webhook') {
    if (!isHttpUrl(target)) return fail(res, 400, 'Nhập webhook URL hợp lệ trước khi gửi thử');
  } else {
    return fail(res, 400, 'Kênh không hợp lệ');
  }
  notify.sendTest(channel, target);
  res.json({ ok: true });
});

app.post('/api/admin/notify/:id/retry', requireAdmin, (req, res) => {
  notify.retry(Number(req.params.id));
  res.json({ ok: true });
});

app.get('/api/admin/notify/telegram-chats', requireAdmin, async (req, res) => {
  try {
    res.json(await notify.recentTelegramChats());
  } catch (err) {
    fail(res, 400, err.message);
  }
});

// Helps set TRUST_PROXY after deploying: shows the address the server sees and the proxy chain
app.get('/api/admin/whoami-ip', requireAdmin, (req, res) => {
  res.json({ ip: req.ip, trust_proxy: app.get('trust proxy'), x_forwarded_for: req.get('x-forwarded-for') || null, secure: req.secure, host: req.get('host') });
});

// ---------- errors ----------
app.use('/api', (req, res) => fail(res, 404, 'Không tìm thấy API'));
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') return fail(res, 413, 'File quá lớn (tối đa 5MB)');
  if (err.type === 'entity.parse.failed') return fail(res, 400, 'Dữ liệu gửi lên không hợp lệ');
  console.error(err);
  fail(res, 500, 'Lỗi máy chủ');
});

// expired sessions, old one-time codes, analytics and notification logs (cleanup.js)
require('./cleanup').startCleanup();

const server = app.listen(PORT, () => {
  console.log(`🏸 Server chạy tại http://localhost:${PORT}`);
  const resumed = notify.resumePending();
  if (resumed) console.log(`[notify] gửi lại ${resumed} thông báo chưa hoàn tất`);
});

// Cloud Run sends SIGTERM before stopping an instance: finish requests, then close the database
// cleanly so the backup (Litestream) has every last write
function shutdown(signal) {
  console.log(`[${signal}] đang dừng server...`);
  server.close(() => { try { db.close(); } catch { /* already closed */ } process.exit(0); });
  server.closeAllConnections?.(); // SSE streams would otherwise keep it open
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
