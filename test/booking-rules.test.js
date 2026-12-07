// Booking rules through the real API: time slots, overlaps, and the max_days_ahead window for weekly series
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, loginAdmin, signup, setPolicy, iso } = require('./helpers');

describe('đặt sân', () => {
  let srv; let admin; let user;
  // court 1–4 are seeded, open 6h–22h; payments are off, so bookings are confirmed at once
  const book = (who, { court = 1, date, start = 18, end = start + 1, weeks }) => who('/api/bookings', 'POST', {
    court_id: court, date, start_hour: start, end_hour: end, ...(weeks && { repeat_weeks: weeks }),
  });

  before(async () => {
    srv = await startServer();
    admin = await loginAdmin(srv.url);
    await setPolicy(admin, { max_days_ahead: 30 });
    user = await signup(srv.url, 'Người Thử');
  });
  after(() => srv?.stop());

  test('chưa đăng nhập thì không đặt được', async () => {
    const r = await fetch(`${srv.url}/api/bookings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ court_id: 1, date: iso(3), start_hour: 18 }),
    });
    assert.equal(r.status, 401);
  });

  test('khung giờ ngược (kết thúc ≤ bắt đầu) bị từ chối', async () => {
    const r = await book(user, { date: iso(3), start: 18, end: 18 });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /Khung giờ không hợp lệ/);
  });

  test('ngày đã qua bị từ chối', async () => {
    const r = await book(user, { date: iso(-1) });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /đã qua/);
  });

  test('ngoài giờ mở cửa bị từ chối', async () => {
    const r = await book(user, { date: iso(3), start: 5, end: 6 });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /chỉ mở 6h–22h/);
  });

  test('sân không tồn tại → 404', async () => {
    const r = await book(user, { court: 999, date: iso(3) });
    assert.equal(r.status, 404);
  });

  test('đặt được, rồi khung giờ chồng lên bị chặn (409)', async () => {
    const ok = await book(user, { court: 2, date: iso(4), start: 18, end: 20 });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.dates.length, 1);
    const clash = await book(admin, { court: 2, date: iso(4), start: 19, end: 21 });
    assert.equal(clash.status, 409);
    assert.match(clash.body.error, /đã có người đặt/);
    const next = await book(admin, { court: 2, date: iso(4), start: 20, end: 21 }); // end is exclusive
    assert.equal(next.status, 201, JSON.stringify(next.body));
  });

  describe('giới hạn 30 ngày cho lịch cố định hằng tuần', () => {
    // a series starting at +10 lands on +10, +17, +24, +31: only 3 weeks fit inside 30 days
    test('+10 ngày, 4 tuần (buổi cuối +31) bị chặn, gợi ý tối đa 3 tuần', async () => {
      const r = await book(user, { court: 1, date: iso(10), weeks: 4 });
      assert.equal(r.status, 400);
      assert.match(r.body.error, /tối đa 3 tuần/);
    });

    test('+10 ngày, 3 tuần (buổi cuối +24) được đặt', async () => {
      const r = await book(user, { court: 1, date: iso(10), weeks: 3 });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.equal(r.body.dates.length, 3);
    });

    test('+31 ngày, 1 buổi bị chặn', async () => {
      const r = await book(user, { court: 3, date: iso(31) });
      assert.equal(r.status, 400);
      assert.match(r.body.error, /trong vòng 30 ngày/);
    });

    test('+30 ngày, 1 buổi được đặt', async () => {
      const r = await book(user, { court: 3, date: iso(30) });
      assert.equal(r.status, 201, JSON.stringify(r.body));
    });

    test('+24 ngày, 2 tuần (buổi cuối +31) bị chặn, chỉ đặt lẻ được', async () => {
      const r = await book(user, { court: 4, date: iso(24), weeks: 2 });
      assert.equal(r.status, 400);
      assert.match(r.body.error, /chỉ đặt lẻ được/);
    });

    test('+23 ngày, 2 tuần (buổi cuối +30) được đặt', async () => {
      const r = await book(user, { court: 4, date: iso(23), weeks: 2 });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.equal(r.body.dates.length, 2);
    });

    test('admin không bị giới hạn: +10 ngày, 12 tuần', async () => {
      const r = await book(admin, { court: 1, date: iso(10), start: 8, weeks: 12 });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.equal(r.body.dates.length, 12);
    });
  });
});
