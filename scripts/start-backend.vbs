' DSH stage backend - silent launcher
' Scheduled task calls this file; wscript then calls PowerShell hidden so no console flashes.
' Note: keep this file ASCII-only and CRLF line endings - VBScript breaks on LF-only files.
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
ps1Path = fso.BuildPath(scriptDir, "start-backend.ps1")

Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1Path & """", 0, False
