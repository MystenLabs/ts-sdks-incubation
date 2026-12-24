---
'@mysten-incubation/walrus-console-mcp': patch
---

`download_file` with `overwrite: true` can now replace a read-only file on Windows, as it already could elsewhere. It failed with `EPERM`, because Windows refuses to rename over a file with the read-only attribute. The replacement stays read-only. Saving an editor's MCP config that is read-only works the same way.
