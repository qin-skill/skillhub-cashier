@echo off
setlocal
set USERPROFILE=C:\Users\Administrator
set HOME=C:\Users\Administrator
set PORT=8787
cd /d C:\skillhub-cashier
"C:\Program Files\nodejs\node.exe" "C:\skillhub-cashier\server.mjs" >> "C:\skillhub-cashier\service.log" 2>&1
