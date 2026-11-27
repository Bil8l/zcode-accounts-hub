' Opens the ZCode Accounts window without a console window.
Set sh = CreateObject("WScript.Shell")
here = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
sh.Run "node """ & here & "\accounts-app.mjs""", 0, False
