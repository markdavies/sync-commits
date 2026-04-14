# sync-commits

A Node.js CLI script for mirroring commits from one git repo to another — useful when working across a personal repo and a client repo that share the same codebase.

## How it works

Given a start commit (the last common point between the two repos), the script:

1. Validates both repos are in the same state at the sync point
2. Lists all commits on the source after the start point
3. Applies them to the destination in order, preserving author, date, and commit message
4. Does **not** push — you review and push manually

Commits are transferred using `git format-patch | git am`, which handles binary files and preserves full commit metadata.

## Usage

```bash
node sync-commits.js [options] <source> <dest> <start-commit> [end-commit]
```

### Arguments

| Argument | Description |
|---|---|
| `source` | Path to the source git repo |
| `dest` | Path to the destination git repo |
| `start-commit` | SHA of the last common commit (exclusive — commits after this are synced) |
| `end-commit` | Optional. SHA of the last commit to sync (inclusive). Defaults to `HEAD` |

### Options

| Flag | Description |
|---|---|
| `--dry-run` | Preview which commits would be applied without making any changes |
| `--help` | Show usage information |

### Examples

```bash
# Sync all commits after abc1234 on source to dest
node sync-commits.js ~/work/my-repo ~/clients/their-repo abc1234

# Sync only up to and including a specific commit
node sync-commits.js ~/work/my-repo ~/clients/their-repo abc1234 def5678

# Preview what would be applied without making changes
node sync-commits.js --dry-run ~/work/my-repo ~/clients/their-repo abc1234
```

## Safety checks

Before applying any commits, the script verifies:

- Both paths exist and are valid git repos
- The start (and end) commit SHAs resolve in the source repo
- The destination has a clean working tree
- The source tree at `start-commit` and the destination tree at `HEAD` have identical content — checked by comparing git tree SHAs, which are content-addressed and comparable across repos

If the trees don't match, the script aborts and prints a file-level diff to help identify the discrepancy.

## Requirements

- Node.js (no npm dependencies — uses built-ins only)
- Git
