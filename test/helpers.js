// Shared test helpers: run the real server on a free port with its own temporary database,
// an HTTP client that keeps the login cookie, sign-up through the test OTP, and VNPay callbacks
// signed the way VNPay signs them. Every test file gets its own server, so files can run in parallel.
process.env.TZ = 'Asia/Ho_Chi_Minh'; // dates below must match the server's "today"
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const NODE_FLAGS = ['--disable-warning=ExperimentalWarning']; // node:sqlite
const VNPAY_SECRET = 'TESTSECRETKEY0123456789';
const ADMIN = { email: 'admin@sancau.local', password: 'admin123' }; // seeded outside production

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `sancau-${name}-`));
const removeDir = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may still hold a file */ } };

// YYYY-MM-DD, n days from today in Vietnam time
function iso(n = 0) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

// The test process's environment without settings that would change how the app starts
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of ['NODE_ENV', 'SMS_PROVIDER', 'ALLOW_TEST_OTP', 'FIREBASE_WEB_CONFIG', 'PUBLIC_BASE_URL', 'TRUST_PROXY', 'COOKIE_SECURE']) delete env[k];
  for (const k of Object.keys(env)) if (k.startsWith('KEEP_') || k.startsWith('VNPAY_')) delete env[k];
  return { ...env, ...extra };
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  }).on('error', reject);
});

// Starts server.js in a child process. Returns { url, dbPath, logs(), stop() }.
async function startServer({ env = {}, dbPath } = {}) {
  const dir = tmpDir('srv');
  const port = await freePort();
  const db = dbPath || path.join(dir, 'test.db');
  const child = spawn(process.execPath, [...NODE_FLAGS, 'server.js'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: cleanEnv({
      DB_PATH: db,
      UPLOAD_ROOT: path.join(dir, 'uploads'),
      UPLOAD_DIR: path.join(dir, 'uploads', 'teacher-docs'),
      PORT: String(port),
      HOLD_CHECK_MS: '200', // expired payment holds are released within a fraction of a second
      CLEANUP_FIRST_MS: '3600000', // keep the cleanup job out of the way unless a test runs it
      ...env,
    }),
  });
  let out = '';
  child.stdout.on('data', (b) => { out += b; });
  child.stderr.on('data', (b) => { out += b; });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    if (child.exitCode !== null) throw new Error(`Server thoát khi khởi động:\n${out}`);
    try { if ((await fetch(`${url}/healthz`)).ok) break; } catch { /* not listening yet */ }
    if (i > 150) { child.kill(); throw new Error(`Server không khởi động sau 15 giây:\n${out}`); }
    await sleep(100);
  }
  return {
    url,
    dbPath: db,
    logs: () => out,
    stop: () => new Promise((resolve) => {
      const done = () => { removeDir(dir); resolve(); };
      if (child.exitCode !== null) return done();
      child.once('exit', done);
      child.kill();
    }),
  };
}

// Runs a short script with the app's modules in a fresh process (for start-up checks)
function runNode(code, env = {}) {
  const dir = tmpDir('run');
  const r = spawnSync(process.execPath, [...NODE_FLAGS, '-e', code], {
    cwd: ROOT, encoding: 'utf8',
    env: cleanEnv({ DB_PATH: path.join(dir, 'test.db'), UPLOAD_ROOT: path.join(dir, 'uploads'), ...env }),
  });
  removeDir(dir);
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

// fetch wrapper that keeps the session cookie; returns { status, body }
function client(base) {
  let cookie = '';
  return async (p, method = 'GET', body) => {
    const res = await fetch(base + p, {
      method, redirect: 'manual',
      headers: { 'Content-Type': 'application/json', ...(cookie && { cookie }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}

async function loginAdmin(base) {
  const c = client(base);
  const r = await c('/api/login', 'POST', ADMIN);
  assert.equal(r.status, 200, `đăng nhập admin: ${JSON.stringify(r.body)}`);
  return c;
}

// New player account through the test OTP (code comes back as dev_code)
let seq = 0;
async function signup(base, name = 'Người Thử') {
  const c = client(base);
  seq += 1;
  const phone = `0912${String(seq).padStart(6, '0')}`;
  const otp = await c('/api/register/otp', 'POST', { phone });
  assert.ok(otp.body?.dev_code, `gửi OTP: ${JSON.stringify(otp.body)}`);
  const r = await c('/api/register', 'POST', {
    name, email: `user${seq}@example.com`, phone, password: 'matkhau123', level: 'beginner', accept_terms: true, code: otp.body.dev_code,
  });
  assert.equal(r.status, 200, `đăng ký: ${JSON.stringify(r.body)}`);
  c.user = r.body.user;
  return c;
}

async function setPolicy(admin, policy) {
  const r = await admin('/api/admin/policy', 'PUT', { cancel_hours: 0, max_active: 0, max_hours: 0, max_days_ahead: 60, ...policy });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

async function setPayments(admin, enabled = true) {
  const r = await admin('/api/admin/payment', 'PUT', {
    tmn_code: 'TESTCODE', hash_secret: VNPAY_SECRET, mode: 'sandbox', deposit_percent: 100, hold_minutes: 15, public_base_url: '', enabled,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

// VNPay signs the sorted, URL-encoded params (spaces as "+") with HMAC-SHA512
const enc = (v) => encodeURIComponent(String(v)).replace(/%20/g, '+');
const vnpaySign = (params, secret = VNPAY_SECRET) => crypto.createHmac('sha512', secret)
  .update(Object.keys(params).sort().map((k) => `${enc(k)}=${enc(params[k])}`).join('&')).digest('hex');

// VNPay's server-to-server call saying the payment behind payUrl (or txnRef+amount) succeeded
async function vnpayPaid(base, { payUrl, txnRef, amount }) {
  const q = payUrl ? Object.fromEntries(new URL(payUrl).searchParams) : { vnp_TxnRef: txnRef, vnp_Amount: String(amount * 100), vnp_TmnCode: 'TESTCODE' };
  const p = {
    vnp_TxnRef: q.vnp_TxnRef, vnp_Amount: q.vnp_Amount, vnp_TmnCode: q.vnp_TmnCode,
    vnp_ResponseCode: '00', vnp_TransactionStatus: '00', vnp_TransactionNo: '14000001', vnp_BankCode: 'NCB',
  };
  const res = await fetch(`${base}/api/payments/vnpay/ipn?${new URLSearchParams({ ...p, vnp_SecureHash: vnpaySign(p) })}`);
  return { ...(await res.json()), txnRef: q.vnp_TxnRef };
}

module.exports = {
  ROOT, NODE_FLAGS, VNPAY_SECRET, sleep, tmpDir, removeDir, iso, cleanEnv,
  startServer, runNode, client, loginAdmin, signup, setPolicy, setPayments, vnpaySign, vnpayPaid,
};
