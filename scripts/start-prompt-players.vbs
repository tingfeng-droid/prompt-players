' Prompt Players portable launcher.
' Starts the local Node backend hidden, then opens the desktop overlay.
' Keep this file ASCII-only and save with CRLF line endings for VBScript.
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
ps1Path = fso.BuildPath(scriptDir, "start-backend.ps1")

Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1Path & """ -LaunchUi", 0, False
