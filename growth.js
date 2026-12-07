// Growth features: vouchers (discount codes) and refer-a-friend rewards.
const crypto = require('node:crypto');

const limiter = require('./ratelimit');

module.exports = function mountGrowth(app, deps) {
  const { db, tx, fail, requireAuth, requireAdmin, notify, localDate, getSetting, setSetting, isDate } = deps;

  class VoucherError extends Error {
    constructor(message, status = 400) { super(message); this.status = status; }
  }
  // Guessing codes: 15 wrong/unusable codes per account in 10 minutes → wait
  const voucherMisses = limiter({ windowMs: 10 * 60_000, max: 15 });
  const clean = (v, max) => String(v ?? '').trim().slice(0, max);
  const money = (n) => `${Number(n).toLocaleString('vi-VN')}đ`;
  const normCode = (c) => String(c || '').trim().toUpperCase().replace(/\s+/g, '');

  // ---------- vouchers ----------
  const usedTotal = (vid) => db.prepare('SELECT COUNT(*) AS n FROM voucher_redemptions WHERE voucher_id = ?').get(vid).n;
  const usedByUser = (vid, uid) => db.prepare('SELECT COUNT(*) AS n FROM voucher_redemptions WHERE voucher_id = ? AND user_id = ?').get(vid, uid).n;
  // "first booking" = no normal booking (paid, pending or past) on this account yet
  const hasBooked = (uid) => !!db.prepare("SELECT 1 FROM bookings WHERE user_id = ? AND purpose = 'play' LIMIT 1").get(uid);

  function describe(v) {
    const what = v.type === 'percent' ? `Giảm ${v.value}%${v.max_discount ? ` (tối đa ${money(v.max_discount)})` : ''}` : `Giảm ${money(v.value)}`;
    const cond = [
      v.min_amount ? `đơn từ ${money(v.min_amount)}` : '',
      v.first_booking_only ? 'lượt đặt đầu tiên' : '',
      v.applies_to === 'course' ? 'học phí' : v.applies_to === 'booking' ? 'đặt sân' : '',
      v.valid_to ? `đến ${v.valid_to.split('-').reverse().join('/')}` : '',
    ].filter(Boolean).join(' · ');
    return cond ? `${what} · ${cond}` : what;
  }

  /**
   * Returns { voucher, discount } for `amount` or throws VoucherError with a customer-facing message.
   * kind: 'booking' | 'course'
   */
  function validateVoucher(args) {
    const key = String(args.userId);
    if (voucherMisses.blocked(key)) throw new VoucherError(`Bạn nhập sai mã quá nhiều lần, vui lòng thử lại sau ${voucherMisses.retryMinutes(key)} phút`, 429);
    try {
      return checkVoucher(args);
    } catch (err) {
      if (err instanceof VoucherError) voucherMisses.hit(key);
      throw err;
    }
  }

  function checkVoucher({ code, userId, amount, kind }) {
    const c = normCode(code);
    if (!c) throw new VoucherError('Nhập mã giảm giá');
    const v = db.prepare('SELECT * FROM vouchers WHERE code = ?').get(c);
    if (!v || !v.active) throw new VoucherError('Mã giảm giá không tồn tại hoặc đã ngừng');
    if (v.owner_id && v.owner_id !== userId) throw new VoucherError('Mã này là mã riêng của tài khoản khác');
    const today = localDate();
    if (v.valid_from && today < v.valid_from) throw new VoucherError(`Mã có hiệu lực từ ${v.valid_from.split('-').reverse().join('/')}`);
    if (v.valid_to && today > v.valid_to) throw new VoucherError('Mã đã hết hạn');
    if (v.applies_to !== 'all' && v.applies_to !== kind) throw new VoucherError(kind === 'course' ? 'Mã này chỉ dùng cho đặt sân' : 'Mã này chỉ dùng cho học phí');
    if (v.usage_limit && usedTotal(v.id) >= v.usage_limit) throw new VoucherError('Mã đã hết lượt sử dụng');
    if (v.per_user_limit && usedByUser(v.id, userId) >= v.per_user_limit) throw new VoucherError('Bạn đã dùng hết lượt của mã này');
    if (v.first_booking_only && hasBooked(userId)) throw new VoucherError('Mã chỉ áp dụng cho lượt đặt sân đầu tiên');
    if (amount < v.min_amount) throw new VoucherError(`Mã áp dụng cho đơn từ ${money(v.min_amount)}`);
    // percent discounts are rounded down to whole thousands of dong
    let discount = v.type === 'percent' ? Math.floor((amount * v.value) / 100 / 1000) * 1000 : v.value;
    if (v.type === 'percent' && v.max_discount) discount = Math.min(discount, v.max_discount);
    discount = Math.max(0, Math.min(discount, amount));
    return { voucher: v, discount };
  }

  function redeem(voucher, userId, amount, { bookingId = null, seriesId = null, enrollmentId = null }) {
    db.prepare('INSERT INTO voucher_redemptions (voucher_id, user_id, booking_id, series_id, enrollment_id, amount) VALUES (?, ?, ?, ?, ?, ?)')
      .run(voucher.id, userId, bookingId, seriesId, enrollmentId, amount);
  }

  // A redemption is given back when nothing it paid for exists any more (cancelled / hold expired)
  function releaseRedemptions() {
    db.exec(`
      DELETE FROM voucher_redemptions WHERE
        (booking_id IS NOT NULL AND booking_id NOT IN (SELECT id FROM bookings))
        OR (series_id IS NOT NULL AND series_id NOT IN (SELECT series_id FROM bookings WHERE series_id IS NOT NULL))
        OR (enrollment_id IS NOT NULL AND enrollment_id IN (SELECT id FROM enrollments WHERE status = 'cancelled'))`);
  }

  // Spread a discount over several bookings in proportion to their price, in whole thousands
  // of dong; the remainder goes to the last one (never more than a booking's own price)
  function spread(discount, prices) {
    const total = prices.reduce((a, b) => a + b, 0);
    if (!discount || !total) return prices.map(() => 0);
    const parts = prices.map((p) => Math.min(p, Math.floor((discount * p) / total / 1000) * 1000));
    let rest = discount - parts.reduce((a, b) => a + b, 0);
    for (let i = parts.length - 1; i >= 0 && rest > 0; i--) {
      const add = Math.min(rest, prices[i] - parts[i]);
      parts[i] += add;
      rest -= add;
    }
    return parts;
  }

  app.post('/api/vouchers/check', requireAuth, (req, res) => {
    const amount = Math.max(0, Number(req.body?.amount) || 0);
    const kind = req.body?.kind === 'course' ? 'course' : 'booking';
    try {
      const { voucher, discount } = validateVoucher({ code: req.body?.code, userId: req.user.id, amount, kind });
      res.json({ ok: true, code: voucher.code, discount, total: amount - discount, description: voucher.description || describe(voucher) });
    } catch (err) {
      if (err instanceof VoucherError) return fail(res, err.status, err.message);
      throw err;
    }
  });

  // Offers the player can use right now: their personal codes + publicly listed ones
  app.get('/api/me/vouchers', requireAuth, (req, res) => {
    const today = localDate();
    const rows = db.prepare(`
      SELECT * FROM vouchers WHERE active = 1 AND (owner_id = ? OR (owner_id IS NULL AND listed = 1))
        AND (valid_from IS NULL OR valid_from <= ?) AND (valid_to IS NULL OR valid_to >= ?)
      ORDER BY owner_id IS NULL, id DESC`).all(req.user.id, today, today);
    const booked = hasBooked(req.user.id);
    res.json(rows
      .filter((v) => (!v.usage_limit || usedTotal(v.id) < v.usage_limit) && (!v.per_user_limit || usedByUser(v.id, req.user.id) < v.per_user_limit))
      .filter((v) => !(v.first_booking_only && booked))
      .map((v) => ({ code: v.code, applies_to: v.applies_to, personal: !!v.owner_id, description: v.description || describe(v) })));
  });

  // ---------- admin: vouchers ----------
  function parseVoucher(b) {
    const code = normCode(b?.code);
    if (!/^[A-Z0-9_-]{3,24}$/.test(code)) return { error: 'Mã gồm 3–24 ký tự chữ, số, - hoặc _' };
    const type = b?.type === 'percent' ? 'percent' : 'fixed';
    const value = Number(b?.value);
    if (!Number.isInteger(value) || value <= 0 || (type === 'percent' && value > 100)) return { error: type === 'percent' ? 'Phần trăm giảm từ 1 đến 100' : 'Số tiền giảm phải lớn hơn 0' };
    const n = (k) => Math.max(0, Math.floor(Number(b?.[k]) || 0));
    const from = b?.valid_from || null;
    const to = b?.valid_to || null;
    if ((from && !isDate(from)) || (to && !isDate(to)) || (from && to && from > to)) return { error: 'Thời hạn không hợp lệ' };
    return {
      code, type, value, description: clean(b?.description, 200),
      max_discount: n('max_discount'), min_amount: n('min_amount'), usage_limit: n('usage_limit'), per_user_limit: n('per_user_limit'),
      applies_to: ['booking', 'course', 'all'].includes(b?.applies_to) ? b.applies_to : 'booking',
      first_booking_only: b?.first_booking_only ? 1 : 0, listed: b?.listed ? 1 : 0, active: b?.active === false ? 0 : 1,
      valid_from: from, valid_to: to,
    };
  }

  app.get('/api/admin/vouchers', requireAdmin, (req, res) => {
    res.json(db.prepare(`
      SELECT v.*, u.name AS owner_name,
             (SELECT COUNT(*) FROM voucher_redemptions r WHERE r.voucher_id = v.id) AS used,
             (SELECT COALESCE(SUM(amount), 0) FROM voucher_redemptions r WHERE r.voucher_id = v.id) AS discounted
      FROM vouchers v LEFT JOIN users u ON u.id = v.owner_id
      ORDER BY v.owner_id IS NOT NULL, v.id DESC LIMIT 300`).all().map((v) => ({ ...v, summary: describe(v) })));
  });

  app.post('/api/admin/vouchers', requireAdmin, (req, res) => {
    const v = parseVoucher(req.body);
    if (v.error) return fail(res, 400, v.error);
    if (db.prepare('SELECT 1 FROM vouchers WHERE code = ?').get(v.code)) return fail(res, 409, 'Mã này đã tồn tại');
    const { lastInsertRowid } = db.prepare(`
      INSERT INTO vouchers (code, description, type, value, max_discount, min_amount, applies_to, first_booking_only,
                            valid_from, valid_to, usage_limit, per_user_limit, listed, active)
      VALUES (@code, @description, @type, @value, @max_discount, @min_amount, @applies_to, @first_booking_only,
              @valid_from, @valid_to, @usage_limit, @per_user_limit, @listed, @active)`).run(v);
    res.status(201).json({ id: lastInsertRowid });
  });

  app.put('/api/admin/vouchers/:id', requireAdmin, (req, res) => {
    const v = parseVoucher(req.body);
    if (v.error) return fail(res, 400, v.error);
    if (db.prepare('SELECT 1 FROM vouchers WHERE code = ? AND id <> ?').get(v.code, Number(req.params.id))) return fail(res, 409, 'Mã này đã tồn tại');
    const { changes } = db.prepare(`
      UPDATE vouchers SET code = @code, description = @description, type = @type, value = @value, max_discount = @max_discount,
        min_amount = @min_amount, applies_to = @applies_to, first_booking_only = @first_booking_only, valid_from = @valid_from,
        valid_to = @valid_to, usage_limit = @usage_limit, per_user_limit = @per_user_limit, listed = @listed, active = @active
      WHERE id = @id`).run({ ...v, id: Number(req.params.id) });
    if (!changes) return fail(res, 404, 'Không tìm thấy mã');
    res.json({ ok: true });
  });

  app.delete('/api/admin/vouchers/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    if (usedTotal(id)) {
      db.prepare('UPDATE vouchers SET active = 0 WHERE id = ?').run(id); // keep history
      return res.json({ ok: true, deactivated: true });
    }
    db.prepare('DELETE FROM vouchers WHERE id = ?').run(id);
    res.json({ ok: true });
  });

  // ---------- refer a friend ----------
  const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
  const randomCode = (n) => Array.from(crypto.randomBytes(n), (x) => REF_ALPHABET[x % REF_ALPHABET.length]).join('');
  const referralCfg = () => ({
    enabled: getSetting('referral_enabled') === '1',
    friend_amount: Number(getSetting('referral_friend_amount')) || 0,
    referrer_amount: Number(getSetting('referral_referrer_amount')) || 0,
    valid_days: Number(getSetting('referral_valid_days')) || 30,
  });

  function refCodeOf(userId) {
    const cur = db.prepare('SELECT ref_code FROM users WHERE id = ?').get(userId)?.ref_code;
    if (cur) return cur;
    for (;;) {
      const code = randomCode(6);
      try { db.prepare('UPDATE users SET ref_code = ? WHERE id = ?').run(code, userId); return code; } catch { /* collision → retry */ }
    }
  }

  function personalVoucher(ownerId, amount, prefix, source, firstOnly) {
    const cfg = referralCfg();
    const until = localDate(new Date(Date.now() + cfg.valid_days * 86_400_000));
    for (;;) {
      const code = `${prefix}-${randomCode(5)}`;
      try {
        db.prepare(`INSERT INTO vouchers (code, description, type, value, applies_to, first_booking_only, valid_to, usage_limit, per_user_limit, owner_id, source)
                    VALUES (?, ?, 'fixed', ?, 'booking', ?, ?, 1, 1, ?, ?)`)
          .run(code, source === 'referral_friend' ? `Quà chào mừng: giảm ${money(amount)} lượt đặt đầu tiên` : `Quà cảm ơn giới thiệu: giảm ${money(amount)}`,
            amount, firstOnly ? 1 : 0, until, ownerId, source);
        return { code, until };
      } catch { /* collision → retry */ }
    }
  }

  // Called from /api/register after the account exists
  function onRegistered(newUserId, refCode) {
    const cfg = referralCfg();
    const code = normCode(refCode);
    if (!cfg.enabled || !code) return;
    const referrer = db.prepare('SELECT id, name FROM users WHERE ref_code = ? AND disabled_at IS NULL').get(code);
    if (!referrer || referrer.id === newUserId) return;
    tx(() => {
      db.prepare('UPDATE users SET referred_by = ? WHERE id = ?').run(referrer.id, newUserId);
      db.prepare('INSERT OR IGNORE INTO referrals (referrer_id, friend_id) VALUES (?, ?)').run(referrer.id, newUserId);
    });
    if (cfg.friend_amount > 0) {
      const v = personalVoucher(newUserId, cfg.friend_amount, 'WELCOME', 'referral_friend', true);
      notify.notifyUsers([newUserId], { type: 'voucher.gift', view: 'book', title: `🎁 ${referrer.name} tặng bạn mã giảm ${money(cfg.friend_amount)}`, body: `Mã ${v.code} cho lượt đặt sân đầu tiên, dùng đến ${v.until.split('-').reverse().join('/')}.` });
    }
    notify.notifyUsers([referrer.id], { type: 'referral.joined', view: 'mine', title: '👋 Bạn bè đã tham gia qua link của bạn', body: cfg.referrer_amount ? `Bạn sẽ nhận mã giảm ${money(cfg.referrer_amount)} khi bạn ấy đặt sân lần đầu.` : '' });
  }

  // Called whenever a booking becomes confirmed; rewards the referrer on the friend's first one
  function onBookingConfirmed(userId) {
    const cfg = referralCfg();
    const r = db.prepare("SELECT * FROM referrals WHERE friend_id = ? AND status = 'joined'").get(userId);
    if (!r) return;
    db.prepare("UPDATE referrals SET status = 'rewarded', rewarded_at = CURRENT_TIMESTAMP WHERE id = ?").run(r.id);
    if (!cfg.enabled || cfg.referrer_amount <= 0) return;
    const friend = db.prepare('SELECT name FROM users WHERE id = ?').get(userId);
    const v = personalVoucher(r.referrer_id, cfg.referrer_amount, 'THANKS', 'referral_reward', false);
    notify.notifyUsers([r.referrer_id], { type: 'voucher.reward', view: 'book', title: `🎉 Bạn nhận mã giảm ${money(cfg.referrer_amount)}!`, body: `${friend?.name || 'Bạn bè'} vừa đặt sân lần đầu. Mã ${v.code}, dùng đến ${v.until.split('-').reverse().join('/')}.` });
  }

  app.get('/api/me/referral', requireAuth, (req, res) => {
    const cfg = referralCfg();
    const stats = db.prepare("SELECT COUNT(*) AS joined, SUM(status = 'rewarded') AS rewarded FROM referrals WHERE referrer_id = ?").get(req.user.id);
    res.json({ ...cfg, code: refCodeOf(req.user.id), joined: stats.joined || 0, rewarded: stats.rewarded || 0 });
  });

  // Public: lets the sign-up form say who invited you
  app.get('/api/referral/:code', (req, res) => {
    const cfg = referralCfg();
    const u = db.prepare('SELECT name FROM users WHERE ref_code = ? AND disabled_at IS NULL').get(normCode(req.params.code));
    if (!cfg.enabled || !u) return fail(res, 404, 'Mã giới thiệu không hợp lệ');
    res.json({ name: u.name, friend_amount: cfg.friend_amount });
  });

  app.get('/api/admin/referral', requireAdmin, (req, res) => {
    const top = db.prepare(`
      SELECT u.name, COUNT(*) AS joined, SUM(r.status = 'rewarded') AS rewarded
      FROM referrals r JOIN users u ON u.id = r.referrer_id GROUP BY r.referrer_id ORDER BY joined DESC LIMIT 10`).all();
    res.json({ ...referralCfg(), top });
  });

  app.put('/api/admin/referral', requireAdmin, (req, res) => {
    const b = req.body || {};
    const n = (k, max) => { const v = Math.floor(Number(b[k]) || 0); return v < 0 || v > max ? null : v; };
    const friend = n('friend_amount', 10_000_000);
    const referrer = n('referrer_amount', 10_000_000);
    const days = n('valid_days', 365);
    if (friend == null || referrer == null || !days) return fail(res, 400, 'Giá trị không hợp lệ (số tiền ≥ 0, thời hạn 1–365 ngày)');
    setSetting('referral_enabled', b.enabled ? '1' : '0');
    setSetting('referral_friend_amount', String(friend));
    setSetting('referral_referrer_amount', String(referrer));
    setSetting('referral_valid_days', String(days));
    res.json(referralCfg());
  });

  return { validateVoucher, redeem, releaseRedemptions, spread, VoucherError, onRegistered, onBookingConfirmed };
};
