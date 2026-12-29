# =====================================================================
# Let's Speak — LOCAL TEST NETWORK SETUP (laptop + phones on the SAME Wi-Fi)
#
# Run in the backend folder, in PowerShell AS ADMINISTRATOR:
#     powershell -ExecutionPolicy Bypass -File .\dev-network.ps1
#
# What it does:
#   1. finds your laptop's Wi-Fi IP (it changes when you change Wi-Fi / hotspot)
#   2. opens the Windows firewall for 5001 (API) + 7880/7881 TCP + 7882 & 50000-60000 UDP (LiveKit audio)
#   3. removes old USB "adb reverse" tunnels (they confuse the audio connection)
#   4. writes LIVEKIT_URL=ws://<IP>:7880 into .env
#   5. prints the exact lines for the apps + the LiveKit start command
# It does NOT touch any server — only this laptop.
# =====================================================================

$ErrorActionPreference = "Stop"

# 1) laptop Wi-Fi IPv4
$ip = (Get-NetIPAddress -AddressFamily IPv4 |
       Where-Object { $_.InterfaceAlias -match "Wi-?Fi|Wireless|WLAN" -and $_.IPAddress -notmatch "^169\.254" } |
       Select-Object -First 1).IPAddress
if (-not $ip) { Write-Host "❌ No Wi-Fi IP found. Connect the laptop to Wi-Fi / hotspot first." -ForegroundColor Red; exit 1 }
Write-Host "✅ Laptop Wi-Fi IP: $ip" -ForegroundColor Green

# 2) firewall (needs Administrator)
try {
  Get-NetFirewallRule -DisplayName "LetsSpeak dev*" -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  New-NetFirewallRule -DisplayName "LetsSpeak dev TCP" -Direction Inbound -Protocol TCP -LocalPort 5001,7880,7881 -Action Allow -Profile Any | Out-Null
  New-NetFirewallRule -DisplayName "LetsSpeak dev UDP" -Direction Inbound -Protocol UDP -LocalPort 7882,50000-60000 -Action Allow -Profile Any | Out-Null
  Write-Host "✅ Firewall open: TCP 5001, 7880, 7881 • UDP 7882, 50000-60000" -ForegroundColor Green
} catch {
  Write-Host "⚠️  Firewall not changed — run PowerShell as Administrator." -ForegroundColor Yellow
}

# 3) remove old USB tunnels (all connected phones)
$adb = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
if (Test-Path $adb) {
  & $adb devices | Select-String "`tdevice$" | ForEach-Object {
    $id = ($_ -split "`t")[0]
    & $adb -s $id reverse --remove-all 2>$null
    Write-Host "✅ USB tunnel removed: $id" -ForegroundColor Green
  }
}

# 4) .env LIVEKIT_URL
if (Test-Path ".env") {
  $envText = Get-Content ".env" -Raw
  if ($envText -match "(?m)^LIVEKIT_URL=.*$") {
    $envText = $envText -replace "(?m)^LIVEKIT_URL=.*$", "LIVEKIT_URL=ws://${ip}:7880"
  } else {
    $envText = $envText.TrimEnd() + "`r`nLIVEKIT_URL=ws://${ip}:7880`r`n"
  }
  Set-Content ".env" $envText -NoNewline
  Write-Host "✅ .env → LIVEKIT_URL=ws://${ip}:7880" -ForegroundColor Green
} else {
  Write-Host "⚠️  .env not found — run this inside the backend folder." -ForegroundColor Yellow
}

# 5) what to do next
Write-Host ""
Write-Host "================ NEXT ================" -ForegroundColor Cyan
Write-Host "A) LiveKit terminal (Ctrl+C first):"
Write-Host "   cd C:\livekit"
Write-Host "   .\livekit-server.exe --dev --bind 0.0.0.0 --node-ip $ip" -ForegroundColor White
Write-Host "B) Backend terminal: type  rs  and Enter"
Write-Host "C) Trainer app  lib/Api/Apiend_points.dart:"
Write-Host "   static const String baseUrl = `"http://${ip}:5001/api`";" -ForegroundColor White
Write-Host "D) Student app  ApiEndpoints:"
Write-Host "   static const String baseUrl = `"http://${ip}:5001/api`";" -ForegroundColor White
Write-Host "   static const String socketUrl = `"http://${ip}:5001`";" -ForegroundColor White
Write-Host "E) Phones: connect to the SAME Wi-Fi as this laptop, mobile data OFF."
Write-Host "   Test in phone Chrome:  http://${ip}:5001/api/class-mode   and   http://${ip}:7880  (shows OK)"
Write-Host "======================================" -ForegroundColor Cyan
