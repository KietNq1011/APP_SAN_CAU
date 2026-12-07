// VNPay callbacks: signature/amount checks, late payments for bookings that no longer exist, and the
// upgrade of old databases whose booking ids could be reused (a late payment must never confirm a stranger's booking)
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  startServer, loginAdmin, signup, setPayments, vnpaySign, vnpayPaid, runNode, tmpDir, removeDir, sleep, iso, VNPAY_SECRET,
} = require('./helpers');

async function ipn(base, params, secret = VNPAY_SECRET) {
  const p = { vnp_TmnCode: 'TESTCODE', vnp_ResponseCode: '00', vnp_TransactionStatus: '00', vnp_TransactionNo: '1', vnp_BankCode: 'NCB', ...params };
  return (await fetch(`${base}/api/payments/vnpay/ipn?${new URLSearchParams({ ...p, vnp_SecureHash: vnpaySign(p, secret) })}`)).json();
}

describe('IPN của VNPay', () => {
  let srv; let A; let B; let db;
  const book = (c, court, date) => c('/api/bookings', 'POST', { court_id: court, date, start_hour: 18, end_hour: 19 });
  const row = (id) => db.prepare('SELECT id, user_id, status, paid_amount FROM bookings WHERE id = ?').get(id);
  const orphans = () => db.prepare("SELECT COUNT(*) AS n FROM user_notifications WHERE type = 'payment.orphan'").get().n;

  before(async () => {
    srv = await startServer();
    await setPayments(await loginAdmin(srv.url), true);
    A = await signup(srv.url, 'Khách A');
    B = await signup(srv.url, 'Khách B');
    db = new DatabaseSync(srv.dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
  });
  after(async () => { db?.close(); await srv?.stop(); });

  test('chữ ký sai → 97, mã GD lạ → 01, sai số tiền → 04', async () => {
    const b = (await book(A, 1, iso(3))).body;
    const q = Object.fromEntries(new URL(b.pay_url).searchParams);
    assert.equal((await ipn(srv.url, { vnp_TxnRef: q.vnp_TxnRef, vnp_Amount: q.vnp_Amount }, 'SAI-KHOA')).RspCode, '97');
    assert.equal((await ipn(srv.url, { vnp_TxnRef: 'KHONGCO', vnp_Amount: q.vnp_Amount })).RspCode, '01');
    assert.equal((await ipn(srv.url, { vnp_TxnRef: q.vnp_TxnRef, vnp_Amount: String(Number(q.vnp_Amount) - 100) })).RspCode, '04');
    assert.equal(row(b.id).status, 'pending');
    assert.equal((await vnpayPaid(srv.url, { payUrl: b.pay_url })).RspCode, '00');
    assert.equal(row(b.id).status, 'confirmed');
    assert.equal((await vnpayPaid(srv.url, { payUrl: b.pay_url })).RspCode, '02', 'báo trùng lần 2 không cộng tiền lần nữa');
    assert.equal(row(b.id).paid_amount, b.deposit);
  });

  test('A hủy lượt đang giữ chỗ, B đặt sau, tiền của A về muộn → lượt của B không bị đụng, admin được báo', async () => {
    const a = (await book(A, 1, iso(5))).body;
    await A(`/api/bookings/${a.id}`, 'DELETE');
    const b = (await book(B, 2, iso(5))).body;
    const before = orphans();
    await vnpayPaid(srv.url, { payUrl: a.pay_url });
    assert.deepEqual({ ...row(b.id) }, { id: b.id, user_id: B.user.id, status: 'pending', paid_amount: 0 });
    assert.equal(orphans(), before + 1);
  });

  test('lượt của A hết giờ giữ chỗ, B đặt sau, tiền của A về muộn → lượt của B không bị đụng, admin được báo', async () => {
    const a = (await book(A, 3, iso(6))).body;
    db.prepare('UPDATE bookings SET hold_until = 1 WHERE id = ?').run(a.id); // force expiry
    for (let i = 0; i < 50 && row(a.id); i++) await sleep(100);
    assert.equal(row(a.id), undefined, 'hết giờ giữ chỗ → lượt bị xóa');
    const b = (await book(B, 4, iso(6))).body;
    assert.notEqual(b.id, a.id, 'ID lượt đặt không bị dùng lại');
    const before = orphans();
    assert.equal((await vnpayPaid(srv.url, { payUrl: a.pay_url })).RspCode, '00');
    assert.equal(row(b.id).status, 'pending');
    assert.equal(row(b.id).paid_amount, 0);
    assert.equal(orphans(), before + 1);

    assert.equal((await vnpayPaid(srv.url, { payUrl: b.pay_url })).RspCode, '00');
    assert.equal(row(b.id).status, 'confirmed', 'B tự thanh toán lượt của mình vẫn bình thường');
    assert.equal(row(b.id).paid_amount, b.deposit);
  });
});

describe('nâng cấp CSDL cũ: bảng bookings sang AUTOINCREMENT', () => {
  const dir = tmpDir('migrate');
  const dbPath = path.join(dir, 'old.db');
  let srv; let db; let old; let snapshot;
  const closeQuietly = (d) => { try { d?.close(); } catch { /* already closed */ } };
  const dump = (d) => ({
    bookings: d.prepare('SELECT * FROM bookings ORDER BY id').all(),
    matches: d.prepare('SELECT * FROM matches ORDER BY id').all(),
    players: d.prepare('SELECT * FROM match_players ORDER BY match_id, user_id').all(),
  });

  before(async () => {
    // A database as the previous release left it: current schema, but bookings without AUTOINCREMENT
    const init = runNode("require('./db')", { DB_PATH: dbPath });
    assert.equal(init.status, 0, init.out);
    old = new DatabaseSync(dbPath, { enableForeignKeyConstraints: false });
    const { sql } = old.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bookings'").get();
    const extras = old.prepare("SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND tbl_name = 'bookings' AND sql IS NOT NULL").all();
    old.exec(`PRAGMA legacy_alter_table = ON; BEGIN;
      ALTER TABLE bookings RENAME TO bookings_ai;
      ${sql.replace(/\s+AUTOINCREMENT/i, '')};
      INSERT INTO bookings SELECT * FROM bookings_ai;
      DROP TABLE bookings_ai;
      ${extras.map((e) => `${e.sql};`).join('\n')}
      DELETE FROM sqlite_sequence WHERE name IN ('bookings', 'bookings_ai');
      COMMIT;`);
    assert.doesNotMatch(old.prepare("SELECT sql FROM sqlite_master WHERE name = 'bookings'").get().sql, /AUTOINCREMENT/);

    const user = (name) => Number(old.prepare("INSERT INTO users (name, email, password_hash, level) VALUES (?, ?, 'x', 'beginner')")
      .run(name, `${name}@example.com`).lastInsertRowid);
    const u1 = user('cu1'); const u2 = user('cu2');
    const addBooking = (court, date, uid) => Number(old.prepare("INSERT INTO bookings (court_id, user_id, date, start_hour, end_hour, price, status) VALUES (?, ?, ?, 9, 10, 90000, 'confirmed')")
      .run(court, uid, date).lastInsertRowid);
    addBooking(1, '2027-03-01', u1);
    const withMatch = addBooking(2, '2027-03-01', u1);
    addBooking(3, '2027-03-01', u2);
    const m = Number(old.prepare("INSERT INTO matches (booking_id, host_id, type, level) VALUES (?, ?, 'double', 'beginner')").run(withMatch, u1).lastInsertRowid);
    old.prepare('INSERT INTO match_players (match_id, user_id) VALUES (?, ?), (?, ?)').run(m, u1, m, u2);
    // a payment for a booking that was deleted long ago: its id (150) must never be handed out again
    old.prepare("INSERT INTO payments (booking_id, provider, txn_ref, amount, created_at) VALUES (150, 'vnpay', 'GONE150', 90000, '2026-01-01 00:00:00')").run();
    // the damage the old schema allowed: a payment started for booking #100 long ago, and a later booking got id 100
    old.prepare("INSERT INTO payments (booking_id, provider, txn_ref, amount, created_at) VALUES (100, 'vnpay', 'LEGACY100', 50000, '2026-01-01 00:00:00')").run();
    old.prepare("INSERT INTO bookings (id, court_id, user_id, date, start_hour, end_hour, price, status, hold_until, deposit) VALUES (100, 4, ?, '2027-03-02', 9, 10, 50000, 'pending', ?, 50000)")
      .run(u2, Date.now() + 3600_000);
    assert.equal(old.prepare('PRAGMA foreign_key_check').all().length, 0);
    snapshot = dump(old);
    closeQuietly(old);

    srv = await startServer({ dbPath });
    await setPayments(await loginAdmin(srv.url), true);
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
  });
  after(async () => { closeQuietly(old); closeQuietly(db); await srv?.stop(); removeDir(dir); });

  test('server báo đã nâng cấp, bảng có AUTOINCREMENT, không còn bảng tạm', () => {
    assert.match(srv.logs(), /bảng bookings đã chuyển sang ID không dùng lại/);
    assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'bookings'").get().sql, /id INTEGER PRIMARY KEY AUTOINCREMENT/);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'bookings_new'").get(), undefined);
  });

  test('dữ liệu lượt đặt, kèo, người chơi giữ nguyên từng cột', () => assert.deepEqual(dump(db), snapshot));

  test('index và liên kết khóa ngoại còn nguyên', () => {
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_bookings_date'").get());
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  });

  test('bộ đếm ID ≥ mọi ID lượt đặt từng được nhắc tới (kể cả trong payments)', () => {
    assert.ok(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'bookings'").get().seq >= 150);
  });

  test('ID cũ đã dùng lại: tiền về muộn của LEGACY100 không vào lượt #100 tạo sau, admin được báo', async () => {
    const before = db.prepare("SELECT COUNT(*) AS n FROM user_notifications WHERE type = 'payment.orphan'").get().n;
    assert.equal((await vnpayPaid(srv.url, { txnRef: 'LEGACY100', amount: 50000 })).RspCode, '00');
    assert.deepEqual({ ...db.prepare('SELECT status, paid_amount FROM bookings WHERE id = 100').get() }, { status: 'pending', paid_amount: 0 });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM user_notifications WHERE type = 'payment.orphan'").get().n, before + 1);
  });

  test('UNIQUE (sân, ngày, giờ) vẫn chặn trùng; xóa lượt đặt vẫn xóa kèo theo', () => {
    const b0 = snapshot.bookings[0];
    assert.throws(() => db.prepare('INSERT INTO bookings (court_id, user_id, date, start_hour, end_hour) VALUES (?, ?, ?, ?, ?)')
      .run(b0.court_id, b0.user_id, b0.date, b0.start_hour, b0.end_hour), /UNIQUE/);
    const m = snapshot.matches[0];
    db.prepare('DELETE FROM bookings WHERE id = ?').run(m.booking_id);
    assert.equal(db.prepare('SELECT 1 FROM matches WHERE id = ?').get(m.id), undefined);
    assert.equal(db.prepare('SELECT 1 FROM match_players WHERE match_id = ?').get(m.id), undefined);
  });

  test('ID mới không dùng lại ID vừa xóa', () => {
    const add = (date) => Number(db.prepare('INSERT INTO bookings (court_id, user_id, date, start_hour, end_hour) VALUES (3, ?, ?, 9, 10)')
      .run(snapshot.bookings[0].user_id, date).lastInsertRowid);
    const temp = add('2027-04-01');
    db.prepare('DELETE FROM bookings WHERE id = ?').run(temp);
    const fresh = add('2027-04-02');
    assert.ok(temp > 150, `ID mới ${temp} phải lớn hơn 150`);
    assert.ok(fresh > temp, `ID ${fresh} sau khi xóa ${temp}`);
  });

  test('khởi động lại không nâng cấp lần nữa', async () => {
    await srv.stop();
    srv = await startServer({ dbPath });
    assert.doesNotMatch(srv.logs(), /bảng bookings đã chuyển/);
    assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'bookings'").get().sql, /AUTOINCREMENT/);
  });
});
