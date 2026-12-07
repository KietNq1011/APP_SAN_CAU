// Phone verification (sign-up, password reset, phone change). Two modes, chosen by SMS_PROVIDER:
//
// test (default): no SMS is sent — the code is printed in the server log and returned to the
//   browser as `dev_code`, so every flow can be tried on a laptop.
// firebase: the browser asks Firebase Authentication to text the code; after the person types it,
//   Firebase gives the browser an ID token that proves they own the number. The server checks that
//   token here (signature, project, phone number, freshness) and never sees the code itself.
//   Needs FIREBASE_WEB_CONFIG (the web app config JSON from the Firebase console).
const crypto = require('node:crypto');
const { db } = require('./db');

const PROVIDER = process.env.SMS_PROVIDER || 'test';
const PROVIDERS = ['test', 'firebase'];
if (!PROVIDERS.includes(PROVIDER)) {
  throw new Error(`SMS_PROVIDER="${PROVIDER}" không hợp lệ — chỉ hỗ trợ: ${PROVIDERS.join(', ')}`);
}
// Test mode hands the code to the browser (dev_code): on a live site anyone could then reset any
// account's password from its phone number. Refuse to start unless explicitly allowed (demo/staging).
if (PROVIDER === 'test' && process.env.NODE_ENV === 'production') {
  if (process.env.ALLOW_TEST_OTP !== '1') {
    throw new Error('Chạy production cần SMS_PROVIDER=firebase (chế độ OTP thử trả mã về trình duyệt). '
      + 'Chỉ cho bản demo/staging: đặt ALLOW_TEST_OTP=1 để cố ý bật chế độ thử.');
  }
  console.warn('[otp] ⚠️ ALLOW_TEST_OTP=1: production đang dùng OTP thử — mã được trả về trình duyệt, KHÔNG dùng cho web thật');
}
const TTL_MS = 5 * 60 * 1000;
const RESEND_AFTER_MS = 60 * 1000;
const MAX_PER_HOUR = 5;
const MAX_ATTEMPTS = 5;
const TOKEN_MAX_AGE_S = 10 * 60; // a Firebase sign-in older than this is not accepted as proof

class OtpError extends Error {}

const hash = (phone, purpose, code) => crypto.createHash('sha256').update(`${phone}|${purpose}|${code}`).digest('hex');

// ---------- firebase ----------
function firebaseConfig() {
  if (PROVIDER !== 'firebase') return null;
  let cfg;
  try { cfg = JSON.parse(process.env.FIREBASE_WEB_CONFIG || ''); } catch { cfg = null; }
  if (!cfg?.apiKey || !cfg?.projectId) throw new Error('SMS_PROVIDER=firebase cần biến FIREBASE_WEB_CONFIG (JSON cấu hình web app lấy từ Firebase console)');
  return { apiKey: cfg.apiKey, authDomain: cfg.authDomain || `${cfg.projectId}.firebaseapp.com`, projectId: cfg.projectId, appId: cfg.appId };
}

let adminAuth = null;
function firebaseAuth() {
  if (!adminAuth) {
    const { initializeApp, getApps } = require('firebase-admin/app');
    const { getAuth } = require('firebase-admin/auth');
    // Verifying ID tokens only needs the project id (Google's public keys are fetched automatically)
    const app = getApps()[0] || initializeApp({ projectId: firebaseConfig().projectId });
    adminAuth = getAuth(app);
  }
  return adminAuth;
}

// What the browser needs to know to run the right flow
function clientConfig() {
  if (PROVIDER !== 'firebase') return { provider: 'test' };
  return { provider: 'firebase', firebase: firebaseConfig(), emulator: process.env.FIREBASE_AUTH_EMULATOR_HOST ? `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}` : null };
}

// "0912345678" → "+84912345678" (Firebase wants E.164)
const toE164 = (phone) => `+84${String(phone).replace(/^0/, '')}`;

async function verifyFirebaseToken(phone, purpose, token) {
  if (typeof token !== 'string' || token.length < 20) throw new OtpError('Hãy bấm “Gửi mã” và nhập mã 6 số gửi tới số điện thoại');
  let decoded;
  try {
    decoded = await firebaseAuth().verifyIdToken(token);
  } catch {
    throw new OtpError('Không xác minh được mã, hãy gửi lại mã mới');
  }
  if (decoded.phone_number !== toE164(phone)) throw new OtpError('Số điện thoại vừa xác minh không khớp với số đã nhập');
  if (Date.now() / 1000 - decoded.auth_time > TOKEN_MAX_AGE_S) throw new OtpError('Mã xác thực đã quá hạn, hãy gửi lại mã mới');
  // each proof works once, for any purpose (stored like a used code)
  const h = hash(phone, 'firebase-proof', `fb:${decoded.uid}:${decoded.auth_time}`);
  if (db.prepare('SELECT 1 FROM otp_codes WHERE code_hash = ?').get(h)) throw new OtpError('Mã này đã được dùng, hãy gửi lại mã mới');
  const now = Date.now();
  db.prepare('INSERT INTO otp_codes (phone, purpose, code_hash, expires_at, created_at, used_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(phone, purpose, h, now + TOKEN_MAX_AGE_S * 1000, now, now);
}

// ---------- test mode ----------
async function sendSms(phone, text) {
  if (PROVIDER === 'test') {
    console.log(`[otp:test] ${phone}: ${text}`);
    return;
  }
  throw new OtpError(`Nhà cung cấp SMS "${PROVIDER}" chưa được cài đặt`);
}

// Returns { expires_in, dev_code? } — or { firebase: true } when the browser sends the SMS through Firebase
async function sendCode(phone, purpose) {
  if (PROVIDER === 'firebase') return { firebase: true };
  const now = Date.now();
  const last = db.prepare('SELECT created_at FROM otp_codes WHERE phone = ? AND purpose = ? ORDER BY id DESC LIMIT 1').get(phone, purpose);
  if (last && now - last.created_at < RESEND_AFTER_MS) {
    throw new OtpError(`Vui lòng đợi ${Math.ceil((RESEND_AFTER_MS - (now - last.created_at)) / 1000)} giây rồi gửi lại mã`);
  }
  const recent = db.prepare('SELECT COUNT(*) AS n FROM otp_codes WHERE phone = ? AND created_at > ?').get(phone, now - 3600_000).n;
  if (recent >= MAX_PER_HOUR) throw new OtpError('Đã gửi quá nhiều mã trong 1 giờ, vui lòng thử lại sau');

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  db.prepare('INSERT INTO otp_codes (phone, purpose, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(phone, purpose, hash(phone, purpose, code), now + TTL_MS, now);
  await sendSms(phone, `SanCau: ma xac thuc cua ban la ${code}. Ma het han sau 5 phut. Khong chia se ma nay.`);
  return { expires_in: TTL_MS / 1000, ...(PROVIDER === 'test' ? { dev_code: code } : {}) };
}

function verifyTestCode(phone, purpose, code) {
  const row = db.prepare('SELECT * FROM otp_codes WHERE phone = ? AND purpose = ? AND used_at IS NULL ORDER BY id DESC LIMIT 1').get(phone, purpose);
  if (!row || row.expires_at < Date.now()) throw new OtpError('Mã đã hết hạn hoặc chưa được gửi, hãy bấm gửi lại mã');
  if (row.attempts >= MAX_ATTEMPTS) throw new OtpError('Nhập sai quá nhiều lần, hãy gửi lại mã mới');
  db.prepare('UPDATE otp_codes SET attempts = attempts + 1 WHERE id = ?').run(row.id);
  const given = Buffer.from(hash(phone, purpose, String(code || '').trim()));
  if (!crypto.timingSafeEqual(given, Buffer.from(row.code_hash))) {
    const left = MAX_ATTEMPTS - row.attempts - 1;
    throw new OtpError(left > 0 ? `Mã không đúng, còn ${left} lần thử` : 'Nhập sai quá nhiều lần, hãy gửi lại mã mới');
  }
  db.prepare('UPDATE otp_codes SET used_at = ? WHERE id = ?').run(Date.now(), row.id);
}

// Checks the proof from the request body: { code } in test mode, { firebase_token } in firebase mode.
// Throws OtpError with a user-facing message when it is not valid.
async function verify(phone, purpose, body = {}) {
  if (PROVIDER === 'firebase') return verifyFirebaseToken(phone, purpose, body.firebase_token);
  return verifyTestCode(phone, purpose, body.code);
}

if (PROVIDER === 'firebase') firebaseConfig(); // fail fast at startup on a missing config

module.exports = { OtpError, sendCode, verify, clientConfig, PROVIDER };
