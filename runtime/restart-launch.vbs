' restart-launch.vbs
'
' Started by the plugin via explorer.exe -> a .lnk pointing at wscript.exe.
' wscript is a GUI subsystem program, so it never creates a console window.
' Launching powershell directly - even with -WindowStyle Hidden - still makes
' Windows allocate a conhost first, which shows up as a black window on every
' restart.
'
' The worker sits next to this file, so the whole folder can be deployed
' anywhere; nothing here is machine-specific.

Option Explicit

Dim shell, fso, here, worker, ps
Set shell = CreateObject("WScript.Shell")
Set fso   = CreateObject("Scripting.FileSystemObject")

here   = fso.GetParentFolderName(WScript.ScriptFullName)
worker = fso.BuildPath(here, "restart-worker.ps1")

If Not fso.FileExists(worker) Then
    WScript.Quit 1
End If

ps = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & worker & """"

' 0 = hidden window. wscript has no console to inherit, so the child powershell
' gets a hidden console that is created and immediately masked.
shell.Run ps, 0, False
