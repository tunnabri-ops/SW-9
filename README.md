# SW-9

**Find where your disk space went, plan a cleanup by safety level, and
quarantine files instead of deleting them.**

Disk cleaners usually ask you to trust a big red "Clean" button. SW-9 does
the opposite: it scans read-only, explains every reclaimable file in plain
words ("inside cache folder `.cache/` — regenerable"), builds a dry-run
plan you can read first, and when you do act it **moves** files into a
quarantine folder with a SHA-256 manifest. Changed your mind? One command
puts everything back. Nothing is ever permanently deleted.

Cross-platform (macOS, Linux, Windows), zero dependencies, Node.js 18+.

Inspired by [Lunarion31/Sweep](https://github.com/Lunarion31/Sweep).

## Quick start

```bash
git clone https://github.com/tunnabri-ops/SW-9.git
cd SW-9
node src/cli.js demo                 # throwaway messy folder, full tour
node src/cli.js scan ~/projects      # where did the space go?
node src/cli.js scan ~/Downloads --duplicates
```

Build a plan, read it, then quarantine:

```bash
node src/cli.js plan ~/projects --min-age 30d --out plan.json
node src/cli.js apply plan.json --quarantine ~/sw9-quarantine
node src/cli.js restore ~/sw9-quarantine/sw9-<timestamp>/sw9-manifest.json
```

Tip: alias it once — `alias sw9='node /path/to/SW-9/src/cli.js'` — and every
command below reads as `sw9 …`.

## How it classifies

Every file gets a category, a safety level, and a human-readable reason:

| Safety | Meaning | Examples |
|---|---|---|
| `safe` | Regenerable or junk by construction | `.cache/`, `__pycache__`, `.next/`, old logs, `*.tmp`, `.DS_Store`, partial downloads |
| `review` | Probably reclaimable, glance first | `node_modules/`, `dist/`, `target/`, installers in Downloads, archives, exact duplicates |
| `keep` | Never planned | source code, documents, media, anything inside `.git/` |

Plans filter by `--categories cache,log`, `--safety safe`, `--min-size 10MB`
and `--min-age 30d`, and sort by a transparent priority (size × safety
weight × age factor). Add your own rules with `--rules rules.json` — see
[`examples/rules.json`](examples/rules.json); custom rules win over the
built-ins, including marking a folder `keep` forever.

## Duplicates, snapshots, forecast

```bash
sw9 scan ~/photos --duplicates     # size-grouped, then SHA-256 of candidates only
sw9 snapshot ~/projects --out before.json
# … a week later …
sw9 snapshot ~/projects --out after.json
sw9 diff before.json after.json    # added / removed / grown / shrunk, net change
sw9 disk ~ --history history.jsonl # capacity + "full in about N days" trend
```

Duplicate groups keep the shortest path and list the wasted bytes. The
forecast is a plain linear fit over your recorded readings — useful as a
trend, not a promise.

## Web studio and MCP

```bash
node src/cli.js serve              # http://127.0.0.1:4179
```

The studio shows category and folder bars, largest files with reasons,
duplicate groups, and a checkbox plan builder. It binds to `127.0.0.1` only
and is read-only: applying a plan stays a deliberate CLI action.

For AI agents there is a read-only MCP stdio server with five tools
(`sw9_scan`, `sw9_plan`, `sw9_disk`, `sw9_classify`, `sw9_diff`):

```bash
node src/mcp.js
```

An agent can investigate and propose a plan; a human still runs `apply`.

## Safety model

- Scanning never modifies anything and does not follow symlinks unless you
  pass `--follow-symlinks`. Unreadable entries are counted, not hidden.
- A plan is data. `apply` re-checks every path: it must be a regular file
  inside the scanned folder, the quarantine must live outside that folder,
  and plans rooted at `/` or your home folder are refused.
- Cross-device moves are copy → SHA-256 verify → remove source, so a failed
  copy never loses the original.
- `restore` never overwrites a file that now exists at the original path.

## Honest limits

- Classification is path- and age-based heuristics, not content analysis.
  A `dist/` folder you ship from by hand is `review`, not `safe`, for
  exactly that reason — read the plan.
- Sizes are logical file sizes, not allocated disk blocks; sparse files and
  filesystem compression can make real savings differ.
- Duplicate detection is exact (SHA-256). Near-duplicate photos or videos
  are out of scope.
- It does not clean OS system areas, browser profiles, or app sandboxes
  with special permissions — point it at folders you own.
- The fill-up forecast assumes the recent trend continues linearly.

## Development

```bash
npm test        # node --test, no dependencies to install
```

## License

MIT — see [LICENSE](LICENSE).
