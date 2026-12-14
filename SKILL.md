---
name: sw9-storage-sweep
description: Find where disk space went in a folder, explain reclaimable files by safety level, find exact duplicates, diff snapshots, and build a dry-run cleanup plan. Use when a user asks why a disk/folder is full, what can be cleaned, or where duplicates are. Never deletes; applying a plan quarantines files and needs a human-run CLI command.
---

# SW-9 storage sweep

Zero-dependency Node.js 18+ tool. From the SW-9 folder:

```bash
node src/cli.js scan <folder> [--duplicates] [--json]
node src/cli.js plan <folder> [--categories cache,log] [--safety safe] \
  [--min-size 10MB] [--min-age 30d] [--duplicates] --out plan.json
node src/cli.js disk <folder> [--history history.jsonl]
node src/cli.js snapshot <folder> --out snap.json
node src/cli.js diff <before.json> <after.json>
```

Or run the MCP server (`node src/mcp.js`) and call `sw9_scan`, `sw9_plan`,
`sw9_disk`, `sw9_classify`, `sw9_diff` — all read-only.

## Rules for agents

- Report `safe` and `review` bytes separately; never present review items
  (e.g. `node_modules/`, installers, duplicates) as risk-free.
- Quote the per-file reason when recommending a cleanup.
- Do not run `apply` yourself. Hand the user the exact command:
  `node src/cli.js apply plan.json --quarantine <folder>` and the matching
  `restore` command. Applying moves files to quarantine; SW-9 never
  permanently deletes.
- Sizes are logical bytes, not allocated blocks; say so if precision matters.
