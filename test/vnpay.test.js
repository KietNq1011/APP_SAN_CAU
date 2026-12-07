// vnpay.js: payment URL signing and callback verification
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { tmpDir, removeDir, VNPAY_SECRET } = require('./helpers');

describe('VNPay', () => {
  const dir = tmpDir('vnpay');
  let V; let db;

  before(() => {
    // this file runs in its own process: config falls back to env when the database has no VNPay settings
    process.env.DB_PATH = path.join(dir, 'test.db');
    process.env.VNPAY_TMN_CODE = 'TESTCODE';
    process.env.VNPAY_HASH_SECRET = VNPAY_SECRET;
    delete process.env.VNPAY_PAY_URL;
    ({ db } = require('../db'));
    V = require('../vnpay');
  });
  after(() => { db?.close(); removeDir(dir); });

  const payUrl = () => new URL(V.buildPayUrl({
    txnRef: 'B12T1700000000', amount: 150000, orderInfo: 'Thanh toan dat san SanCau ma 12', ipAddr: '1.2.3.4',
    returnUrl: 'https://sancau.example/api/payments/vnpay/return', expireAt: new Date(Date.now() + 15 * 60_000),
  }));

  test('signData sắp xếp khóa và mã hóa dấu cách thành "+"', () => {
    assert.equal(V.signData({ b: 'x y', a: '1', c: 'a&b' }), 'a=1&b=x+y&c=a%26b');
  });

  test('vnTime theo giờ Việt Nam (GMT+7)', () => {
    assert.equal(V.vnTime(new Date('2026-01-01T17:30:05Z')), '20260102003005');
  });

  test('URL thanh toán: sandbox, số tiền ×100, chữ ký hợp lệ', () => {
    assert.equal(V.configured(), true);
    const u = payUrl();
    assert.equal(`${u.origin}${u.pathname}`, 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html');
    const q = Object.fromEntries(u.searchParams);
    assert.equal(q.vnp_Amount, '15000000');
    assert.equal(q.vnp_TmnCode, 'TESTCODE');
    assert.match(q.vnp_CreateDate, /^\d{14}$/);
    assert.ok(V.verify(q), 'chữ ký do chính mình tạo phải kiểm tra được');
  });

  test('verify từ chối khi bị sửa số tiền, sai khóa, thiếu chữ ký', () => {
    const q = Object.fromEntries(payUrl().searchParams);
    assert.equal(V.verify({ ...q, vnp_Amount: '100' }), false);
    assert.equal(V.verify({ ...q, vnp_SecureHash: q.vnp_SecureHash.toUpperCase() }), true, 'chữ hoa/thường của mã băm không quan trọng');
    const { vnp_SecureHash, ...unsigned } = q;
    assert.equal(V.verify({ ...unsigned, vnp_SecureHash: V.hmac(V.signData(unsigned), 'KHOA-KHAC') }), false, 'ký bằng khóa khác');
    assert.equal(V.verify(unsigned), false);
    assert.equal(V.verify({ ...q, vnp_SecureHash: 'abc' }), false);
  });

  test('isSuccess: chỉ khi ResponseCode 00 và TransactionStatus 00 (hoặc không có)', () => {
    assert.equal(V.isSuccess({ vnp_ResponseCode: '00', vnp_TransactionStatus: '00' }), true);
    assert.equal(V.isSuccess({ vnp_ResponseCode: '00' }), true);
    assert.equal(V.isSuccess({ vnp_ResponseCode: '24', vnp_TransactionStatus: '02' }), false);
    assert.equal(V.isSuccess({ vnp_ResponseCode: '00', vnp_TransactionStatus: '02' }), false);
  });
});
