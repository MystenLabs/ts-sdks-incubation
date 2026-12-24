---
'@mysten-incubation/walrus-console-mcp': patch
---

Allowed folders work on Windows once a config file exists. The server checks each folder's parents up to the drive root, and reading that root in its `\\?\C:\` form failed, so every workspace, environment and saved folder was dropped and uploads and downloads were refused.
