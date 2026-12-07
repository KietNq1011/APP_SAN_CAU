// Phone verification in the browser. In "firebase" mode Firebase Authentication texts the code and
// returns an ID token that the server checks; in "test" mode the server makes the code itself.
// The Firebase SDK is only downloaded when someone actually asks for a code.
const FIREBASE_SDK = 'https://www.gstatic.com/firebasejs/10.12.2';
const phoneAuth = { sdk: null, auth: null, verifier: null, pending: {} }; // pending[kind] = confirmation result

const otpMode = () => bookingPolicy.otp?.provider || 'test';
const toE164 = (phone) => `+84${VNPhone.normalize(phone).replace(/^0/, '')}`;

const FIREBASE_ERRORS = {
  'auth/invalid-verification-code': 'Mã không đúng, hãy kiểm tra lại',
  'auth/code-expired': 'Mã đã hết hạn, hãy gửi lại mã mới',
  'auth/too-many-requests': 'Thao tác quá nhiều lần, vui lòng thử lại sau ít phút',
  'auth/quota-exceeded': 'Hệ thống tạm hết lượt gửi SMS, vui lòng thử lại sau',
  'auth/invalid-phone-number': 'Số điện thoại không hợp lệ',
  'auth/captcha-check-failed': 'Không xác minh được bạn không phải robot, hãy tải lại trang và thử lại',
  'auth/network-request-failed': 'Không kết nối được máy chủ xác thực, kiểm tra mạng rồi thử lại',
};
const firebaseMessage = (e) => FIREBASE_ERRORS[e?.code] || 'Không gửi/kiểm tra được mã, vui lòng thử lại';

async function firebaseReady() {
  if (phoneAuth.auth) return phoneAuth;
  const cfg = bookingPolicy.otp;
  const [{ initializeApp }, sdk] = await Promise.all([import(`${FIREBASE_SDK}/firebase-app.js`), import(`${FIREBASE_SDK}/firebase-auth.js`)]);
  phoneAuth.sdk = sdk;
  phoneAuth.auth = sdk.getAuth(initializeApp(cfg.firebase));
  phoneAuth.auth.languageCode = 'vi';
  if (cfg.emulator) {
    sdk.connectAuthEmulator(phoneAuth.auth, cfg.emulator, { disableWarnings: true });
    phoneAuth.auth.settings.appVerificationDisabledForTesting = true; // no reCAPTCHA against the local emulator
  }
  return phoneAuth;
}

function resetVerifier() {
  try { phoneAuth.verifier?.clear(); } catch { /* already cleared */ }
  phoneAuth.verifier = null;
  document.querySelector('#recaptcha-box')?.remove();
}

// Asks Firebase to text the code (called after the server said the number may be used)
async function firebaseSend(kind, phone) {
  const { sdk, auth } = await firebaseReady();
  // a reCAPTCHA verifier is single-use: reusing one for a second code left the request hanging
  resetVerifier();
  const box = document.createElement('div');
  box.id = 'recaptcha-box';
  document.body.append(box);
  phoneAuth.verifier = new sdk.RecaptchaVerifier(auth, box, { size: 'invisible' });
  try {
    phoneAuth.pending[kind] = await sdk.signInWithPhoneNumber(auth, toE164(phone), phoneAuth.verifier);
  } catch (e) {
    throw new Error(firebaseMessage(e));
  } finally {
    resetVerifier();
  }
  // local emulator only: it does not send SMS, the code can be read back for testing
  if (bookingPolicy.otp.emulator) {
    const r = await fetch(`${bookingPolicy.otp.emulator}/emulator/v1/projects/${bookingPolicy.otp.firebase.projectId}/verificationCodes`).then((x) => x.json()).catch(() => ({}));
    const hit = (r.verificationCodes || []).filter((c) => c.phoneNumber === toE164(phone)).pop();
    return hit ? { dev_code: hit.code, emulator: true } : {};
  }
  return {};
}

// Extra fields a form must send to prove the phone: {} in test mode (the code field is enough),
// { firebase_token } in firebase mode.
async function otpProof(kind, form) {
  if (otpMode() !== 'firebase') return {};
  const code = form.code.value.trim();
  const pending = phoneAuth.pending[kind];
  if (!pending) throw new Error('Hãy bấm “Gửi mã” và nhập mã 6 số gửi tới số điện thoại');
  if (!/^\d{6}$/.test(code)) throw new Error('Mã xác thực gồm 6 chữ số');
  let token;
  try {
    const cred = await pending.confirm(code);
    token = await cred.user.getIdToken();
  } catch (e) {
    throw new Error(firebaseMessage(e));
  }
  delete phoneAuth.pending[kind];
  phoneAuth.sdk.signOut(phoneAuth.auth).catch(() => {}); // the site keeps its own login; the Firebase session is not needed
  return { firebase_token: token, code: undefined };
}
