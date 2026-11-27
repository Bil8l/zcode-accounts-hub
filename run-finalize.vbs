' Hidden launcher for the T3 zcode-subagent patch waiter (no console flash).
CreateObject("Wscript.Shell").Run _
	"""C:\Program Files\nodejs\node.exe"" ""C:\Users\Workstation\AppData\Roaming\t3code-zcode-patch\patch-t3-nightly.mjs"" --wait", 0, False
