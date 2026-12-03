' start-shim-hidden.vbs
' Launches all shim relays hidden at logon (no console windows).
'   - start-shim-opencode-glm.cmd (AutoClaw <-> OpenCode Go GLM relay, port 8793)
'   - start-shim-opencode-qwen.cmd (AutoClaw <-> OpenCode Go qwen relay, port 8795)
'   - start-shim-opencode-minimax31.cmd (AutoClaw <-> OpenCode Go MiniMax M3.1 Flash relay, port 8800)
'   - start-shim-opencode-dsv41-flash.cmd (AutoClaw <-> OpenCode Go DeepSeek V4.1 Flash relay, port 8798)
'   - start-ollama-bridge.cmd (Ollama VRAM-optimized restart + bridge on 8801 for gemma4)
'   - start-img-mcp.cmd          (img-recognition MCP server, port 19690)
'
' NOTE: set-reasoning is intentionally NOT auto-run here: it rewrites
' AutoClaw config files and must only run while AutoClaw is closed.
' Run it manually:  node set-reasoning.mjs --dry-run   (preview)
'                   node set-reasoning.mjs             (apply, AutoClaw closed)
'
' Usage: place this file (or a shortcut to it) in shell:startup.

Set WshShell = CreateObject("WScript.Shell")
Dim fso, baseDir
Set fso = CreateObject("Scripting.FileSystemObject")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
WshShell.Run Chr(34) & fso.BuildPath(baseDir, "start-shim-opencode-glm.cmd") & Chr(34), 0, False
WshShell.Run Chr(34) & fso.BuildPath(baseDir, "start-shim-opencode-kimi.cmd") & Chr(34), 0, False
WshShell.Run Chr(34) & fso.BuildPath(baseDir, "start-shim-opencode-qwen.cmd") & Chr(34), 0, False
WshShell.Run Chr(34) & fso.BuildPath(baseDir, "start-shim-opencode-glm53.cmd") & Chr(34), 0, False
WshShell.Run Chr(34) & fso.BuildPath(baseDir, "start-shim-opencode-dsv41-flash.cmd") & Chr(34), 0, False
WshShell.Run Chr(34) & fso.BuildPath(baseDir, "start-shim-opencode-hy4-flash.cmd") & Chr(34), 0, False
WshShell.Run Chr(34) & fso.BuildPath(baseDir, "start-shim-opencode-minimax31.cmd") & Chr(34), 0, False
WshShell.Run Chr(34) & fso.BuildPath(baseDir, "start-img-mcp.cmd") & Chr(34), 0, False
WshShell.Run Chr(34) & fso.BuildPath(baseDir, "start-ollama-bridge.cmd") & Chr(34), 0, False
WshShell.Run Chr(34) & fso.BuildPath(baseDir, "start-shim-beam-free.cmd") & Chr(34), 0, False
WshShell.Run Chr(34) & fso.BuildPath(baseDir, "start-shim-qwen4-max.cmd") & Chr(34), 0, False
WshShell.Run Chr(34) & fso.BuildPath(baseDir, "start-shim-opencode-haiku.cmd") & Chr(34), 0, False
Set WshShell = Nothing
Set fso = Nothing

