# Triển khai SânCầu lên Google Cloud Run + Firebase Hosting.
# Cách dùng (PowerShell, trong thư mục dự án):
#   .\deploy\deploy.ps1 -ProjectId ten-project-cua-anh            # lần đầu: tạo bucket, secret, quyền rồi deploy
#   .\deploy\deploy.ps1 -ProjectId ten-project-cua-anh -SkipSetup  # các lần sau: chỉ deploy code mới
# Cần: gcloud CLI và firebase CLI đã đăng nhập (xem DEPLOY.md).
param(
  [Parameter(Mandatory = $true)][string]$ProjectId,
  [string]$Region = 'asia-southeast1',
  [string]$Service = 'sancau',
  [switch]$SkipSetup
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not (Test-Path 'deploy/env.yaml')) { throw 'Chưa có deploy/env.yaml — sao chép deploy/env.example.yaml thành deploy/env.yaml và điền giá trị.' }
$dbBucket = "$ProjectId-sancau-db"
$uploadBucket = "$ProjectId-sancau-uploads"

gcloud config set project $ProjectId | Out-Null
$projectNumber = (gcloud projects describe $ProjectId --format='value(projectNumber)')
$runAccount = "$projectNumber-compute@developer.gserviceaccount.com"

if (-not $SkipSetup) {
  Write-Host '== Bật các dịch vụ Google Cloud cần dùng'
  gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com storage.googleapis.com

  Write-Host '== Tạo bucket (bỏ qua nếu đã có)'
  foreach ($b in $dbBucket, $uploadBucket) {
    gcloud storage buckets describe "gs://$b" 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { gcloud storage buckets create "gs://$b" --location=$Region --uniform-bucket-level-access --public-access-prevention }
    gcloud storage buckets add-iam-policy-binding "gs://$b" --member="serviceAccount:$runAccount" --role='roles/storage.objectAdmin' | Out-Null
  }

  Write-Host '== Mật khẩu tài khoản admin (lưu trong Secret Manager, không nằm trong code)'
  gcloud secrets describe sancau-admin-password 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) {
    $pw = Read-Host 'Nhập mật khẩu admin (tối thiểu 10 ký tự)' -AsSecureString
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($pw))
    if ($plain.Length -lt 10) { throw 'Mật khẩu admin quá ngắn' }
    $tmp = New-TemporaryFile
    [IO.File]::WriteAllText($tmp, $plain)
    gcloud secrets create sancau-admin-password --data-file=$tmp --replication-policy=automatic
    Remove-Item $tmp -Force
  }
  gcloud secrets add-iam-policy-binding sancau-admin-password --member="serviceAccount:$runAccount" --role='roles/secretmanager.secretAccessor' | Out-Null
}

Write-Host '== Build + deploy Cloud Run (1 máy luôn chạy: SQLite chỉ có 1 nơi ghi)'
gcloud run deploy $Service `
  --source . `
  --region $Region `
  --execution-environment gen2 `
  --min-instances 1 --max-instances 1 `
  --no-cpu-throttling `
  --memory 512Mi --cpu 1 `
  --timeout 3600 `
  --allow-unauthenticated `
  --env-vars-file deploy/env.yaml `
  --set-secrets "ADMIN_PASSWORD=sancau-admin-password:latest" `
  --add-volume "name=uploads,type=cloud-storage,bucket=$uploadBucket" `
  --add-volume-mount "volume=uploads,mount-path=/uploads"

Write-Host '== Firebase Hosting (tên miền + HTTPS, chuyển mọi request tới Cloud Run)'
firebase deploy --only hosting --project $ProjectId

Write-Host "Xong. Mở https://$ProjectId.web.app"
