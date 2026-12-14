# Changelog

## 1.0.0 — 2026-12-14

- Read-only folder scan with category/safety classification (cache,
  dependencies, build output, logs, temp, installers, archives, media,
  documents, code, version control), largest files/folders, empty folders,
  unreadable-entry and symlink reporting.
- Exact-duplicate detection: size grouping, then SHA-256 of candidates only.
- Dry-run cleanup plans filtered by category, safety, size and age, with a
  reason per file and a transparent priority order.
- Quarantine apply: moves planned files with a SHA-256 manifest; restore
  moves them back and never overwrites. Nothing is permanently deleted.
- Snapshots and diffs (added/removed/grown/shrunk, net change).
- Volume capacity plus a linear fill-up forecast from recorded history.
- Local web studio (127.0.0.1, read-only + planning) and a read-only MCP
  stdio server with 5 tools.
- Custom classification rules via a JSON file. Zero dependencies, Node 18+.
