// cleanup.js: what the periodic job deletes, what it must keep, and that the server actually schedules it
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { tmpDir, removeDir, runNode, startServer, sleep } = require('./helpers');

const DAY = 86_400_000;
const utc = (daysAgo) => new Date(Date.now() - daysAgo * DAY).toISOString().slice(0, 19).replace('T', ' ');
const local = (daysAgo) => { const d = new Date(Date.now() - daysAgo * DAY); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };

describe('runCleanup', () => {
  const dir = tmpDir('cleanup');
  let db; let runCleanup; let removed;
  const col = (sql) => db.prepare(sql).all().map((r) => Object.values(r)[0]);

  before(() => {
    // this file runs in its own process: point the app's db.js at a fresh database before loading it
    process.env.DB_PATH = path.join(dir, 'test.db');
    for (const k of Object.keys(process.env)) if (k.startsWith('KEEP_')) delete process.env[k];
    ({ db } = require('../db'));
    ({ runCleanup } = require('../cleanup'));

    const uid = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
    const ins = (sql, ...a) => db.prepare(sql).run(...a);
    ins('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)', 'expired', uid, Date.now() - 1000);
    ins('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)', 'valid', uid, Date.now() + DAY);
    ins("INSERT INTO otp_codes (phone, purpose, code_hash, expires_at, created_at) VALUES ('0912345678', 'register', 'old', 0, ?)", Date.now() - 2 * DAY);
    ins("INSERT INTO otp_codes (phone, purpose, code_hash, expires_at, created_at) VALUES ('0912345678', 'register', 'new', 0, ?)", Date.now());
    ins("INSERT INTO analytics_visitors (visitor_id, first_seen) VALUES ('visitorOld000000001', ?)", utc(401));
    ins("INSERT INTO analytics_visitors (visitor_id, first_seen) VALUES ('visitorOldActive0001', ?)", utc(401));
    ins("INSERT INTO analytics_visitors (visitor_id, first_seen) VALUES ('visitorNew000000001', ?)", utc(0));
    ins("INSERT INTO analytics_events (visitor_id, type, day) VALUES ('visitorOld000000001', 'pageview', ?)", local(401));
    ins("INSERT INTO analytics_events (visitor_id, type, day) VALUES ('visitorOldActive0001', 'pageview', ?)", local(401));
    ins("INSERT INTO analytics_events (visitor_id, type, day) VALUES ('visitorOldActive0001', 'pageview', ?)", local(10));
    for (const [status, days] of [['sent', 91], ['pending', 91], ['failed', 10]]) {
      ins("INSERT INTO notifications (event, channel, target, scope, payload, status, created_at) VALUES ('test', 'telegram', '1', 'x', '{}', ?, ?)", status, utc(days));
    }
    for (const [read, days] of [[true, 91], [false, 91], [false, 366], [true, 10]]) {
      ins('INSERT INTO user_notifications (user_id, type, title, read_at, created_at) VALUES (?, ?, ?, ?, ?)',
        uid, 't', `${read ? 'read' : 'unread'}-${days}`, read ? utc(days) : null, utc(days));
    }
    // business records are never touched, however old
    const b = ins('INSERT INTO bookings (court_id, user_id, date, start_hour, end_hour, price, created_at) VALUES (1, ?, ?, 8, 9, 80000, ?)', uid, local(730), utc(730));
    ins("INSERT INTO payments (booking_id, provider, txn_ref, amount, created_at) VALUES (?, 'vnpay', 'old-ref', 80000, ?)", b.lastInsertRowid, utc(730));

    removed = runCleanup();
  });
  after(() => { db?.close(); removeDir(dir); });

  test('xóa phiên đăng nhập hết hạn, giữ phiên còn hạn', () => assert.deepEqual(col('SELECT token FROM sessions ORDER BY token'), ['valid']));
  test('xóa mã OTP cũ hơn 1 ngày', () => assert.deepEqual(col('SELECT code_hash FROM otp_codes'), ['new']));
  test('xóa sự kiện thống kê cũ hơn 400 ngày', () => assert.deepEqual(col('SELECT day FROM analytics_events'), [local(10)]));
  test('xóa khách truy cập cũ không còn sự kiện nào', () => {
    assert.deepEqual(col('SELECT visitor_id FROM analytics_visitors ORDER BY visitor_id'), ['visitorNew000000001', 'visitorOldActive0001']);
  });
  test('xóa nhật ký gửi Telegram/webhook cũ hơn 90 ngày (mọi trạng thái)', () => assert.deepEqual(col('SELECT status FROM notifications'), ['failed']));
  test('thông báo chuông: xóa cái đã đọc > 90 ngày và mọi cái > 365 ngày', () => {
    assert.deepEqual(col('SELECT title FROM user_notifications ORDER BY id'), ['unread-91', 'read-10']);
  });
  test('lượt đặt & thanh toán 2 năm trước vẫn còn', () => {
    assert.deepEqual(col('SELECT COUNT(*) FROM bookings'), [1]);
    assert.deepEqual(col('SELECT COUNT(*) FROM payments'), [1]);
  });
  test('trả về số dòng đã xóa từng bảng', () => {
    assert.deepEqual(removed, { sessions: 1, otp_codes: 1, analytics_events: 2, analytics_visitors: 1, notifications: 2, user_notifications: 2 });
  });
  test('chạy lần 2 không xóa thêm gì', () => assert.equal(Object.values(runCleanup()).reduce((a, b) => a + b, 0), 0));
});

test('KEEP_*: giá trị quá nhỏ bị nâng lên mức tối thiểu, giá trị hợp lệ được dùng', () => {
  const show = "console.log(JSON.stringify(require('./cleanup').KEEP))";
  const low = runNode(show, { KEEP_ANALYTICS_DAYS: '10', KEEP_NOTIFY_LOG_DAYS: '1', KEEP_READ_NOTICES_DAYS: '1', KEEP_NOTICES_DAYS: '1' });
  assert.equal(low.status, 0, low.out);
  assert.deepEqual(JSON.parse(low.out.trim().split('\n').pop()), { analytics: 180, notifyLog: 2, readNotices: 7, notices: 30 });
  const set = runNode(show, { KEEP_ANALYTICS_DAYS: '500', KEEP_NOTIFY_LOG_DAYS: 'abc' });
  assert.deepEqual(JSON.parse(set.out.trim().split('\n').pop()), { analytics: 500, notifyLog: 90, readNotices: 90, notices: 365 });
});

test('server tự chạy dọn dẹp sau khi khởi động', async () => {
  const dir = tmpDir('cleanup-srv');
  const dbPath = path.join(dir, 'test.db');
  try {
    const prep = runNode(`const { db } = require('./db');
      db.prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES ('old', (SELECT id FROM users LIMIT 1), 1)").run();`, { DB_PATH: dbPath });
    assert.equal(prep.status, 0, prep.out);
    const srv = await startServer({ dbPath, env: { CLEANUP_FIRST_MS: '100' } });
    try {
      for (let i = 0; i < 50 && !srv.logs().includes('[cleanup]'); i++) await sleep(100);
      assert.match(srv.logs(), /\[cleanup\] đã xóa: sessions 1/);
    } finally { await srv.stop(); }
  } finally { removeDir(dir); }
});
