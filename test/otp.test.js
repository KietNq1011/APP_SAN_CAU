// Start-up guard in otp.js: test OTP mode (code returned to the browser) must not run in production by accident
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runNode } = require('./helpers');

const load = (env) => runNode("const o = require('./otp'); console.log('PROVIDER=' + o.PROVIDER)", env);
const PROD = { NODE_ENV: 'production', ADMIN_PASSWORD: 'mat-khau-admin-thu' }; // db.js needs it in production

test('máy dev: mặc định dùng OTP thử', () => {
  const r = load({});
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /PROVIDER=test/);
});

test('production + OTP thử: từ chối khởi động', () => {
  const r = load(PROD);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /Chạy production cần SMS_PROVIDER=firebase/);
});

test('production + ALLOW_TEST_OTP=1: chạy được nhưng có cảnh báo', () => {
  const r = load({ ...PROD, ALLOW_TEST_OTP: '1' });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /ALLOW_TEST_OTP=1: production đang dùng OTP thử/);
});

test('production + firebase có cấu hình: chạy được', () => {
  const r = load({ ...PROD, SMS_PROVIDER: 'firebase', FIREBASE_WEB_CONFIG: '{"apiKey":"k","projectId":"sancau-test"}' });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /PROVIDER=firebase/);
});

test('firebase thiếu FIREBASE_WEB_CONFIG: từ chối khởi động', () => {
  const r = load({ SMS_PROVIDER: 'firebase' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /cần biến FIREBASE_WEB_CONFIG/);
});

test('SMS_PROVIDER gõ sai: từ chối khởi động', () => {
  const r = load({ SMS_PROVIDER: 'twilio' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /SMS_PROVIDER="twilio" không hợp lệ/);
});
