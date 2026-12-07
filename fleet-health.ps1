param(
  [switch]$Force,
  [switch]$Test
)
$ErrorActionPreference = 'Continue'

$url = 'https://39-107-32-117.sslip.io/fleet/health'
$stateFile = 'C:\Users\user\.dsh\fleet-health.state'
$logFile = 'C:\Users\user\.dsh\fleet-health.log'
$cli = 'C:\Users\user\.dsh\profiles\web\node_modules\.bin\dsh-wechat-send.CMD'

function Write-Log([string]$message) {
  try {
    Add-Content -Path $logFile -Value ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message) -Encoding utf8
    if ((Get-Item -LiteralPath $logFile).Length -gt 200000) {
      Get-Content -LiteralPath $logFile -Tail 400 | Set-Content -LiteralPath $logFile -Encoding utf8
    }
  } catch { }
}

function Send-WeChat([string]$message) {
  try {
    & $cli $message | Out-Null
    Write-Log ("wechat exit={0} msg={1}" -f $LASTEXITCODE, $message)
    return $LASTEXITCODE
  } catch {
    Write-Log ("wechat failed: {0}" -f $_.Exception.Message)
    return -1
  }
}

function Probe-Relay {
  for ($i = 1; $i -le 2; $i++) {
    try {
      $response = Invoke-RestMethod -Uri $url -TimeoutSec 14
      if ($response.ok -eq $true) { return $true }
    } catch { }
    if ($i -lt 2) { Start-Sleep -Seconds 20 }
  }
  return $false
}

if ($Test) {
  $code = Send-WeChat ('✅ DSH 集群健康检查已启用：每 5 分钟探测一次 ' + $url + '，中转不可达时会在这里通知你。')
  exit $code
}

$up = Probe-Relay
$previous = ''
if (Test-Path -LiteralPath $stateFile) {
  $previous = (Get-Content -LiteralPath $stateFile -Raw).Trim()
}

if ($Force) {
  $up = $false
  $previous = 'up'
}

Write-Log ("probe up={0} previous={1}" -f $up, $previous)

$stamp = Get-Date -Format 'yyyy-MM-dd HH:mm'
if (-not $up) {
  if ($previous -ne 'down') {
    $code = Send-WeChat ("⚠️ DSH 集群中转不可达：" + $url + " 时间 " + $stamp)
    if ($code -eq 0 -or $code -eq 3) { 'down' | Set-Content -LiteralPath $stateFile -Encoding ascii }
  } else {
    'down' | Set-Content -LiteralPath $stateFile -Encoding ascii
  }
} else {
  if ($previous -eq 'down') {
    Send-WeChat ("✅ DSH 集群中转已恢复：" + $url + " 时间 " + $stamp) | Out-Null
  }
  'up' | Set-Content -LiteralPath $stateFile -Encoding ascii
}
