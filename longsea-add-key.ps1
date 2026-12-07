# 在 longsea 上运行一次：允许这台 Mac（Hermes 主机）免密 SSH 登录。
# 用法：在 longsea 上开 PowerShell —— 如果 longsea 是管理员账户，请「以管理员身份运行」——
#       然后执行本文件：  powershell -ExecutionPolicy Bypass -File .\longsea-add-key.ps1
# 幂等：重复运行不会写入重复的 key。

$key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIN2Qz1aI1WCDuXQkNLDQkiXrmTCZptO5H1SzUX3DKdsg'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)

if ($isAdmin) {
    # 管理员账户走 Windows OpenSSH 的特殊路径
    $dir = "$env:ProgramData\ssh"
    $file = Join-Path $dir 'administrators_authorized_keys'
} else {
    $dir = Join-Path $env:USERPROFILE '.ssh'
    $file = Join-Path $dir 'authorized_keys'
}

New-Item -ItemType Directory -Force -Path $dir | Out-Null

if (-not (Test-Path $file)) { New-Item -ItemType File -Path $file | Out-Null }
if (-not (Select-String -Path $file -SimpleMatch $key -Quiet)) {
    Add-Content -Path $file -Value $key -Encoding ascii
    Write-Host "key added -> $file"
} else {
    Write-Host "key already present -> $file"
}

if ($isAdmin) {
    # administrators_authorized_keys 必须是只有 Administrators + SYSTEM 可写，否则 sshd 忽略它
    icacls $file /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F' | Out-Null
}

# sshd 必须运行
$svc = Get-Service sshd -ErrorAction SilentlyContinue
if ($svc -and $svc.Status -ne 'Running') { Start-Service sshd; $svc = Get-Service sshd }
Write-Host ("sshd status: " + $(if ($svc) { $svc.Status } else { 'NOT INSTALLED' }))
Write-Host "--- authorized_keys 内容 ---"
Get-Content $file
