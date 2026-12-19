Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
mpvDir = fso.GetParentFolderName(scriptDir)
denoExe = mpvDir & "\deno.exe"
If Not fso.FileExists(denoExe) Then
    denoExe = fso.GetParentFolderName(mpvDir) & "\deno.exe"
End If
bridgeScript = scriptDir & "\mpv-bridge.ts"

cmd = """" & denoExe & """ run --allow-net=127.0.0.1:47832 --allow-run --allow-env --allow-read --allow-write """ & bridgeScript & """"
shell.Run cmd, 0, False
