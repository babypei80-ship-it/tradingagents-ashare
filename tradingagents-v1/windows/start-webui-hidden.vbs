Option Explicit
Dim shell, processEnv, fs, root, script, powershell, command
Set shell = CreateObject("WScript.Shell")
Set processEnv = shell.Environment("PROCESS")
Set fs = CreateObject("Scripting.FileSystemObject")
root = fs.GetParentFolderName(WScript.ScriptFullName)
script = fs.BuildPath(root, "start-webui.ps1")
powershell = fs.BuildPath(shell.ExpandEnvironmentStrings("%WINDIR%"), "System32\WindowsPowerShell\v1.0\powershell.exe")
If Not fs.FileExists(script) Then WScript.Quit 1
If Not fs.FileExists(powershell) Then WScript.Quit 1
processEnv("TA_WEBUI_EXE") = powershell
processEnv("TA_WEBUI_MAIN") = script
command = """%TA_WEBUI_EXE%"" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File ""%TA_WEBUI_MAIN%"" -Port 8787 -NoBrowser"
shell.CurrentDirectory = root
WScript.Quit shell.Run(command, 0, True)
