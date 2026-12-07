// VNPay payment gateway (API v2.1.0): build the payment URL and verify VNPay's callbacks.
//
// NOTE: written from the publicly described VNPay v2.1.0 flow (sorted params, URL-encoded with
// spaces as "+", HMAC-SHA512 with the merchant hash secret). Verify against the official
// documentation and test with your sandbox TMN code before going live.
const crypto = require('node:crypto');
const { getSetting } = require('./db');

const PAY_URLS = {
  sandbox: 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html',
  production: 'https://pay.vnpay.vn/vpcpay.html',
};

function config() {
  const mode = getSetting('vnpay_mode') === 'production' ? 'production' : 'sandbox';
  return {
    tmnCode: getSetting('vnpay_tmn_code') || process.env.VNPAY_TMN_CODE || '',
    secret: getSetting('vnpay_hash_secret') || process.env.VNPAY_HASH_SECRET || '',
    mode,
    payUrl: process.env.VNPAY_PAY_URL || PAY_URLS[mode], // env override is for local testing
  };
}

const configured = () => { const c = config(); return !!(c.tmnCode && c.secret); };

const encode = (v) => encodeURIComponent(String(v)).replace(/%20/g, '+');
const signData = (params) => Object.keys(params).sort().map((k) => `${encode(k)}=${encode(params[k])}`).join('&');
const hmac = (data, secret) => crypto.createHmac('sha512', secret).update(Buffer.from(data, 'utf-8')).digest('hex');

// yyyyMMddHHmmss in Vietnam time (GMT+7), as VNPay expects
function vnTime(date) {
  return new Date(date.getTime() + 7 * 3600_000).toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

function buildPayUrl({ txnRef, amount, orderInfo, ipAddr, returnUrl, expireAt }) {
  const c = config();
  const now = new Date();
  const params = {
    vnp_Version: '2.1.0',
    vnp_Command: 'pay',
    vnp_TmnCode: c.tmnCode,
    vnp_Amount: Math.round(amount) * 100, // VNPay amounts are in 1/100 VND
    vnp_CurrCode: 'VND',
    vnp_TxnRef: txnRef,
    vnp_OrderInfo: orderInfo, // ASCII only, no special characters
    vnp_OrderType: 'other',
    vnp_Locale: 'vn',
    vnp_ReturnUrl: returnUrl,
    vnp_IpAddr: ipAddr || '127.0.0.1',
    vnp_CreateDate: vnTime(now),
    vnp_ExpireDate: vnTime(expireAt),
  };
  const query = signData(params);
  return `${c.payUrl}?${query}&vnp_SecureHash=${hmac(query, c.secret)}`;
}

// True when the vnp_* query parameters carry a valid signature from VNPay
function verify(query) {
  const { secret } = config();
  const given = String(query.vnp_SecureHash || '').toLowerCase();
  if (!secret || !given) return false;
  const params = {};
  for (const [k, v] of Object.entries(query)) {
    if (k.startsWith('vnp_') && k !== 'vnp_SecureHash' && k !== 'vnp_SecureHashType') params[k] = v;
  }
  const expected = hmac(signData(params), secret);
  return expected.length === given.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}

// ResponseCode 00 + TransactionStatus 00 = paid
const isSuccess = (q) => q.vnp_ResponseCode === '00' && (q.vnp_TransactionStatus == null || q.vnp_TransactionStatus === '00');

// A few common VNPay response codes, shown to the customer
const RESPONSE_TEXT = {
  '07': 'Giao dịch bị nghi ngờ gian lận',
  '09': 'Thẻ/tài khoản chưa đăng ký Internet Banking',
  10: 'Xác thực thông tin thẻ sai quá 3 lần',
  11: 'Hết thời gian chờ thanh toán',
  12: 'Thẻ/tài khoản bị khóa',
  13: 'Nhập sai mã OTP',
  24: 'Bạn đã hủy giao dịch',
  51: 'Tài khoản không đủ số dư',
  65: 'Tài khoản vượt hạn mức giao dịch trong ngày',
  75: 'Ngân hàng đang bảo trì',
  79: 'Nhập sai mật khẩu thanh toán quá số lần quy định',
};

module.exports = { config, configured, buildPayUrl, verify, isSuccess, RESPONSE_TEXT, signData, hmac, vnTime };
