# Đưa SânCầu lên Firebase + Google Cloud

> ⚠️ Các bước dưới đây **chưa được chạy thử trên project thật** (lúc viết chưa có project Firebase).
> Code và script đã kiểm tra trên máy (xem mục 9), còn tên menu trong Firebase/Google Cloud Console,
> bảng giá và hạn mức miễn phí có thể khác — hãy đối chiếu tài liệu chính thức khi làm.

## Cách hệ thống chạy

```
Khách ──HTTPS──► Firebase Hosting (tên miền, SSL)
                     │ chuyển mọi request
                     ▼
               Cloud Run "sancau" (1 máy luôn bật)
               ├─ Node server (server.js)
               ├─ SQLite  /data/data.db ──Litestream (mỗi ~1 giây)──► bucket  <project>-sancau-db
               └─ /uploads (ảnh sân, minh chứng) ═ gắn thẳng bucket  <project>-sancau-uploads
Trình duyệt ──► Firebase Authentication: gửi SMS mã OTP, server kiểm tra "ID token"
```

- **Chỉ 1 máy chạy** (min = max = 1): SQLite chỉ có 1 nơi được ghi. Khi máy khởi động lại,
  database được khôi phục từ bucket. Nếu máy sập đột ngột, có thể mất vài giây dữ liệu cuối.
- Cookie đăng nhập tên `__session`: Firebase Hosting chỉ chuyển tiếp cookie có tên này.

## 1. Cài công cụ (một lần)

```powershell
# Google Cloud CLI: tải bộ cài tại https://cloud.google.com/sdk/docs/install rồi mở PowerShell mới
gcloud auth login
npm install -g firebase-tools
firebase login
```

## 2. Tạo project Firebase

1. Vào <https://console.firebase.google.com> → **Add project** → đặt tên, ghi lại **Project ID** (VD: `sancau-prod`).
2. Chuyển sang gói **Blaze** (trả theo mức dùng). Cloud Run và SMS xác thực cần gói này.
   → Nên đặt **cảnh báo ngân sách** (Google Cloud Console → Billing → Budgets & alerts).
3. **Authentication → Sign-in method → Phone → Enable.**
4. **Authentication → Settings → Authorized domains**: kiểm tra đã có `<project-id>.web.app`;
   thêm tên miền riêng của anh nếu có.
5. Nên làm để đỡ tốn tiền SMS:
   - Nếu có mục *SMS region policy*: chỉ cho phép **Việt Nam (+84)**.
   - Mục *Phone numbers for testing*: thêm vài số + mã cố định để thử mà không gửi SMS thật.
6. **Project settings → Your apps → Web (</>)** → tạo web app → copy khối `firebaseConfig`.

## 3. Điền cấu hình

```powershell
Copy-Item deploy\env.example.yaml deploy\env.yaml
notepad deploy\env.yaml
```

Điền `PUBLIC_BASE_URL`, `LITESTREAM_BUCKET` (đổi `YOUR-PROJECT-ID`), `ADMIN_EMAIL`, và dán
`FIREBASE_WEB_CONFIG` (dạng JSON một dòng). File này **không** được đưa lên git.

## 4. Triển khai

```powershell
# lần đầu: bật dịch vụ, tạo 2 bucket, lưu mật khẩu admin vào Secret Manager, cấp quyền, rồi deploy
.\deploy\deploy.ps1 -ProjectId sancau-prod

# các lần cập nhật code sau
.\deploy\deploy.ps1 -ProjectId sancau-prod -SkipSetup
```

Nếu Windows chặn chạy script: `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

Nếu `firebase.json` báo sai project: `firebase use --add` rồi chọn project vừa tạo.

## 5. Sau khi lên mạng — kiểm tra 6 việc

1. Mở `https://<project-id>.web.app` và đăng nhập bằng `ADMIN_EMAIL` + mật khẩu vừa nhập.
2. Mở `https://<project-id>.web.app/api/admin/whoami-ip`: trường `ip` phải là **IP thật của máy anh**.
   Nếu ra IP của Google, tăng `TRUST_PROXY` trong `env.yaml` (1 → 2) rồi deploy lại với `-SkipSetup`.
   (IP sai sẽ làm chức năng chống dò mật khẩu chặn nhầm mọi người cùng lúc.)
3. **Quản trị → Cài đặt → Quy định**: bật "Bắt buộc xác thực số điện thoại (OTP)".
4. Đăng ký thử bằng số điện thoại thật → nhận SMS → nhập mã.
5. **Quản trị → Cài đặt → Thanh toán**: điền "Địa chỉ website" = `PUBLIC_BASE_URL` (VNPay cần địa chỉ này).
6. Thêm một ảnh sân, rồi ở Cloud Run bấm **Edit & deploy new revision** (khởi động lại) → ảnh và dữ liệu vẫn còn.

## 6. Tên miền riêng

Firebase console → **Hosting → Add custom domain** → làm theo hướng dẫn thêm bản ghi DNS.
Sau đó cập nhật `PUBLIC_BASE_URL`, thêm tên miền vào *Authorized domains* (bước 2.4), rồi deploy lại.

## 7. Sao lưu & khôi phục

- Litestream giữ lịch sử **7 ngày** trong bucket `<project>-sancau-db` (có thể khôi phục về một thời điểm).
- Khôi phục thủ công về máy (cần cài Litestream):
  ```
  litestream restore -o data.db gcs://<project>-sancau-db/sancau-db
  ```
- Server tự dọn dữ liệu cũ (30 giây sau khi khởi động, rồi mỗi 6 giờ — xem `cleanup.js`): phiên đăng nhập
  hết hạn, mã OTP > 1 ngày, thống kê truy cập > 400 ngày, nhật ký Telegram/webhook > 90 ngày, thông báo
  đã đọc > 90 ngày (chưa đọc > 365 ngày). Đặt sân, thanh toán, học phí, đánh giá **không bao giờ bị xóa**.
  Đổi thời hạn bằng biến `KEEP_ANALYTICS_DAYS` (tối thiểu 180), `KEEP_NOTIFY_LOG_DAYS`,
  `KEEP_READ_NOTICES_DAYS`, `KEEP_NOTICES_DAYS`.
- Dữ liệu trên máy hiện tại (`data.db`, đang có **dữ liệu mẫu**) **không** tự chuyển lên.
  Web trên mạng bắt đầu với database trống. Cần chuyển dữ liệu thật thì báo em.

## 8. Chạy thử Firebase OTP trên máy (không tốn SMS)

```powershell
npx firebase-tools emulators:start --only auth --project demo-sancau      # cửa sổ 1
$env:SMS_PROVIDER='firebase'; $env:FIREBASE_AUTH_EMULATOR_HOST='127.0.0.1:9099'
$env:FIREBASE_WEB_CONFIG='{"apiKey":"demo-key","projectId":"demo-sancau"}'
npm run dev                                                               # cửa sổ 2
```

Mã OTP hiện ngay dưới ô nhập ("Firebase giả lập trên máy"). Không đặt các biến này thì app dùng
chế độ OTP thử như trước.

> 🔒 Với `NODE_ENV=production` (Docker/Cloud Run đặt sẵn), server **không khởi động** ở chế độ OTP thử,
> vì chế độ này trả mã về trình duyệt (ai cũng đặt lại được mật khẩu của người khác). Bản demo/staging
> cố ý dùng OTP thử thì đặt thêm `ALLOW_TEST_OTP=1` — không dùng cho web thật.

## 9. Đã kiểm tra / chưa kiểm tra

| | Trạng thái |
|---|---|
| OTP qua Firebase (đăng ký, quên mật khẩu, chặn token giả / của số khác / dùng lại) | ✅ trên Firebase Auth Emulator, 11/11 case |
| Toàn bộ chức năng cũ sau khi đổi cookie & OTP | ✅ 64/64 test API, 14/14 test giao diện, các bộ test cũ |
| Bộ test tự động trong repo: `npm test` (OTP, luật đặt sân, dọn dữ liệu, hoàn tiền, VNPay, nâng cấp CSDL cũ, nhập Google Sheet) | ✅ 65/65 trên máy (Windows, Node 24); GitHub Actions chạy lại trên Node 22 & 24 mỗi lần push/PR |
| `scripts/start.sh` (không có Litestream), `/healthz`, API không bị cache, production bắt buộc có mật khẩu admin | ✅ trên máy |
| Build Docker, Litestream, gắn bucket, Cloud Run, Firebase Hosting | ❌ chưa chạy (máy chưa có Docker/gcloud, chưa có project) |
| Gửi SMS thật, luồng realtime (SSE) khi đi qua Firebase Hosting | ❌ chưa chạy |

## 10. Chi phí (tự kiểm tra)

Cloud Run 1 máy **luôn bật**, Cloud Storage, SMS xác thực tính theo từng tin, và Firebase Hosting
đều có thể phát sinh phí. Xem bảng giá hiện hành của Google Cloud / Firebase trước khi bật,
và đặt cảnh báo ngân sách (bước 2.2).
