' SCRIPT: REUSABLE | Purpose: launch an internal LibCal command without a console window | Run: managed by libcal.mjs auto; do not call directly
Option Explicit
Dim sh, cmd, i
Set sh = CreateObject("WScript.Shell")
If WScript.Arguments.Count < 3 Then WScript.Quit 2
cmd = Chr(34) & WScript.Arguments(0) & Chr(34)
For i = 1 To WScript.Arguments.Count - 1
  cmd = cmd & " " & Chr(34) & WScript.Arguments(i) & Chr(34)
Next
sh.Run cmd, 0, False
