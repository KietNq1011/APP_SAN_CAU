// Cancelling a booking that was paid online: it is recorded, the admin sees it in the refund list,
// marks it refunded, and the customer is told. Steps run in order and share the same server.
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { startServer, loginAdmin, signup, setPolicy, setPayments, vnpayPaid, runNode, iso } = require('./helpers');

describe('hoàn tiền khi hủy lượt đã thanh toán online', () => {
  let srv; let admin; let user; let db;
  const notices = async (c) => (await c('/api/notifications')).body.items;
  const refunds = async () => (await admin('/api/admin/refunds')).body;
  const book = (date, { weeks = 1, court = 1 } = {}) => user('/api/bookings', 'POST', { court_id: court, date, start_hour: 18, end_hour: 19, repeat_weeks: weeks });
  const logged = (court, date) => db.prepare('SELECT refund_status FROM booking_cancellations WHERE court_id = ? AND date = ?').get(court, date);

  before(async () => {
    srv = await startServer();
    admin = await loginAdmin(srv.url);
    await setPolicy(admin, { cancel_hours: 0 });
    const pay = await setPayments(admin, true);
    assert.equal(pay.active, true);
    user = await signup(srv.url, 'Nguyễn Khách');
    db = new DatabaseSync(srv.dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000');
  });
  after(async () => { db?.close(); await srv?.stop(); });

  let b1; let p1;
  test('lượt lẻ: thanh toán xong thì được xác nhận', async () => {
    b1 = (await book(iso(5))).body;
    assert.ok(b1.pay_url, JSON.stringify(b1));
    p1 = await vnpayPaid(srv.url, { payUrl: b1.pay_url });
    assert.equal(p1.RspCode, '00');
    const mine = (await user('/api/my')).body.find((x) => x.id === b1.id);
    assert.equal(mine.status, 'confirmed');
    assert.equal(mine.paid_amount, b1.deposit);
  });

  test('khách hủy → trả về số tiền cần hoàn, admin thấy trong danh sách và được báo', async () => {
    const c = await user(`/api/bookings/${b1.id}`, 'DELETE');
    assert.equal(c.status, 200);
    assert.equal(c.body.refund_amount, b1.deposit);
    const { pending } = await refunds();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].txn_refs, p1.txnRef);
    assert.equal(pending[0].customer, 'Nguyễn Khách');
    assert.equal(pending[0].by_admin, 0);
    assert.equal((await notices(admin))[0]?.type, 'refund.needed');
  });

  test('admin bấm "Đã hoàn tiền" → chuyển sang mục đã hoàn, khách được báo', async () => {
    const id = (await refunds()).pending[0].id;
    assert.equal((await admin(`/api/admin/refunds/${id}`, 'PUT', { note: 'Đã chuyển khoản VCB' })).status, 200);
    const { pending, done } = await refunds();
    assert.equal(pending.length, 0);
    assert.equal(done.length, 1);
    assert.equal(done[0].refund_note, 'Đã chuyển khoản VCB');
    assert.equal(done[0].refunded_by_name, 'Quản trị viên');
    const n = (await notices(user))[0];
    assert.equal(n?.type, 'refund.done');
    assert.ok(n.body.includes('Đã chuyển khoản VCB'), n.body);
    assert.equal((await admin(`/api/admin/refunds/${id}`, 'PUT', {})).status, 400, 'không đánh dấu hoàn 2 lần');
  });

  test('không phải admin thì không xem được danh sách hoàn tiền', async () => {
    assert.equal((await user('/api/admin/refunds')).status, 403);
  });

  test('lịch cố định 3 tuần trả 1 lần, hủy cả lịch → 3 dòng cùng mã GD, admin nhận 1 thông báo', async () => {
    const before = (await notices(admin)).length;
    const s = (await book(iso(6), { weeks: 3, court: 2 })).body;
    const ps = await vnpayPaid(srv.url, { payUrl: s.pay_url });
    assert.equal(ps.RspCode, '00');
    const c = await user(`/api/series/${s.series_id}`, 'DELETE');
    assert.equal(c.body.cancelled, 3);
    assert.equal(c.body.refund_amount, s.deposit);
    const { pending } = await refunds();
    assert.equal(pending.length, 3);
    assert.ok(pending.every((k) => k.txn_refs === ps.txnRef));
    const after = await notices(admin);
    assert.equal(after.length, before + 1);
    assert.ok(after[0].title.includes(s.deposit.toLocaleString('vi-VN')), after[0].title);
  });

  test('admin hủy lượt đã trả của khách → ghi người hủy, khách được báo sẽ hoàn, admin không tự báo mình', async () => {
    const b = (await book(iso(8), { court: 3 })).body;
    await vnpayPaid(srv.url, { payUrl: b.pay_url });
    const adminBefore = (await notices(admin)).length;
    const c = await admin(`/api/bookings/${b.id}`, 'DELETE');
    assert.equal(c.body.refund_amount, b.deposit);
    const k = (await refunds()).pending.find((x) => x.court === 'Sân 3' && x.date === iso(8));
    assert.equal(k?.by_admin, 1);
    assert.equal(k.cancelled_by_name, 'Quản trị viên');
    const u = (await notices(user)).find((n) => n.type === 'booking.cancelled');
    assert.ok(u?.body.includes('sân sẽ liên hệ hoàn tiền'), u?.body);
    assert.equal((await notices(admin)).length, adminBefore);
  });

  test('hủy lượt đang giữ chỗ (chưa trả) → không ghi gì', async () => {
    const b = (await book(iso(9), { court: 4 })).body;
    assert.equal(b.status, 'pending');
    const c = await user(`/api/bookings/${b.id}`, 'DELETE');
    assert.equal(c.body.refund_amount, 0);
    assert.equal(logged(4, iso(9)), undefined);
  });

  test('tắt thanh toán online: hủy lượt chưa trả → ghi lại nhưng không cần hoàn', async () => {
    await setPayments(admin, false);
    const b = (await book(iso(10), { court: 4 })).body;
    assert.equal(b.status, 'confirmed');
    const c = await user(`/api/bookings/${b.id}`, 'DELETE');
    assert.equal(c.body.refund_amount, 0);
    assert.equal(logged(4, iso(10))?.refund_status, 'none');
    assert.ok(!(await refunds()).pending.some((k) => k.date === iso(10)));
  });
});

test('tin Telegram khi hủy lượt đã trả ghi "cần hoàn tiền cho khách"', () => {
  const snap = {
    booking: {
      id: 9, date: iso(5), start_hour: 18, end_hour: 19, hours: 1, price: 150000, discount: 0, paid_amount: 150000, series: null,
      court: { name: 'Sân 1' }, customer: { name: 'A', phone: '0912345678' },
    },
    match: null,
  };
  const r = runNode(`const { telegramText } = require('./notify');
    console.log(JSON.stringify(telegramText('booking.cancelled', { ...${JSON.stringify(snap)}, cancelled_by: 'customer' })));`);
  assert.equal(r.status, 0, r.out);
  assert.ok(r.out.includes('Đã thanh toán online: 150.000đ — <b>cần hoàn tiền cho khách</b>'), r.out);
});
