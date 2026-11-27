' Opens the ZCode Accounts window without a console window.
' Extra arguments are passed on (Start with Windows uses --tray: tray icon only, no window).
Set sh = CreateObject("WScript.Shell")
here = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
args = ""
For Each a In WScript.Arguments
	args = args & " """ & a & """"
Next
sh.Run "node """ & here & "\accounts-app.mjs""" & args, 0, False
