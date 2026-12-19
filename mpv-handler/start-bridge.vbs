Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
mpvDir = fso.GetParentFolderName(scriptDir)
denoExe = mpvDir & "\deno.exe"
bridgeScript = scriptDir & "\mpv-bridge.ts"

cmd = """" & denoExe & """ run --allow-net=127.0.0.1:47832 --allow-run --allow-env """ & bridgeScript & """"
shell.Run cmd, 0, False
