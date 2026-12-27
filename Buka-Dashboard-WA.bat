@echo off
node "C:\Users\naafi\wa-mcp\scripts\ensure-daemon.mjs" >nul 2>&1
start "" "http://127.0.0.1:8765"
