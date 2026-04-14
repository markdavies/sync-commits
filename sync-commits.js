#!/usr/bin/env node

'use strict';

const { execSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function run(cmd, cwd, { silent = false } = {}) {
  try {
    return execSync(cmd, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    if (!silent) {
      const stderr = err.stderr ? err.stderr.toString().trim() : '';
      throw new Error(`Command failed in ${cwd}:\n  ${cmd}\n${stderr}`);
    }
    return null;
  }
}

function ok(msg)   { console.log(`  \x1b[32m✓\x1b[0m ${msg}`); }
function fail(msg) { console.error(`  \x1b[31m✗\x1b[0m ${msg}`); }
function info(msg) { console.log(`  ${msg}`); }

function abort(msg) {
  console.error(`\n\x1b[31mAborted:\x1b[0m ${msg}\n`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

const HELP = `
Usage:
  sync-commits [options] <source> <dest> <start-commit> [end-commit]

Arguments:
  source          Path to the source git repo
  dest            Path to the destination git repo
  start-commit    SHA of the last common commit (exclusive — commits after this are synced)
  end-commit      SHA of the last commit to sync (inclusive, optional — defaults to HEAD)

Options:
  --dry-run       Show which commits would be applied without making any changes
  --help          Show this help text and exit

Examples:
  # Sync all commits after abc1234 on source to dest
  node sync-commits.js ~/work/my-repo ~/clients/their-repo abc1234

  # Sync only up to and including def5678
  node sync-commits.js ~/work/my-repo ~/clients/their-repo abc1234 def5678

  # Preview what would be applied without making changes
  node sync-commits.js --dry-run ~/work/my-repo ~/clients/their-repo abc1234
`.trim();

// ---------------------------------------------------------------------------
// Arg parsing
// ---------------------------------------------------------------------------

const rawArgs = process.argv.slice(2);

if (rawArgs.includes('--help') || rawArgs.includes('-h')) {
  console.log(HELP);
  process.exit(0);
}

const dryRun = rawArgs.includes('--dry-run');
const positional = rawArgs.filter(a => !a.startsWith('--'));

if (positional.length < 3) {
  console.error('Error: missing required arguments.\n');
  console.error(HELP);
  process.exit(1);
}

const [sourceArg, destArg, startCommitArg, endCommitArg] = positional;

const sourcePath = path.resolve(sourceArg.replace(/^~/, process.env.HOME));
const destPath   = path.resolve(destArg.replace(/^~/, process.env.HOME));

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

console.log('\nValidating repos...');

// 1. Paths exist and are git repos
for (const [label, p] of [['Source', sourcePath], ['Dest', destPath]]) {
  if (!fs.existsSync(p)) abort(`${label} path does not exist: ${p}`);
  if (!fs.existsSync(path.join(p, '.git'))) abort(`${label} path is not a git repo: ${p}`);
  ok(`${label} repo found: ${p}`);
}

// 2. Resolve start commit
const startFull = run(`git rev-parse --verify "${startCommitArg}"`, sourcePath, { silent: true });
if (!startFull) abort(`start-commit not found in source repo: ${startCommitArg}`);
ok(`start-commit resolved: ${startFull.slice(0, 12)}`);

// 3. Resolve end commit (or default to HEAD)
let endRef;
if (endCommitArg) {
  const endFull = run(`git rev-parse --verify "${endCommitArg}"`, sourcePath, { silent: true });
  if (!endFull) abort(`end-commit not found in source repo: ${endCommitArg}`);
  // Verify it's reachable after start commit
  const between = run(
    `git log --oneline "${startFull}..${endFull}" 2>/dev/null`,
    sourcePath, { silent: true }
  );
  if (between === null || between === '') {
    abort(`end-commit ${endCommitArg} is not reachable after start-commit ${startCommitArg}`);
  }
  endRef = endFull;
  ok(`end-commit resolved: ${endFull.slice(0, 12)}`);
} else {
  endRef = run('git rev-parse HEAD', sourcePath);
  ok(`end-commit defaulting to source HEAD: ${endRef.slice(0, 12)}`);
}

// 4. Dest must have a clean working tree
const destStatus = run('git status --porcelain', destPath);
if (destStatus !== '') {
  abort(`Destination repo has uncommitted changes. Please commit or stash them first.\n\n${destStatus}`);
}
ok('Destination working tree is clean');

// 5. Compare tree SHAs at start-commit (source) vs HEAD (dest)
//    Git tree SHAs are content-addressed, so identical content = identical SHA across repos.
console.log('\nComparing codebase state at sync point...');

const sourceTreeSha = run(`git rev-parse "${startFull}^{tree}"`, sourcePath);
const destTreeSha   = run('git rev-parse "HEAD^{tree}"', destPath);

info(`Source tree SHA at start-commit : ${sourceTreeSha}`);
info(`Dest tree SHA at HEAD           : ${destTreeSha}`);

if (sourceTreeSha !== destTreeSha) {
  // Give a helpful diff to show what's different
  console.error('');
  fail('Tree SHAs do not match — repos are not in the same state at the sync point.');
  console.error('\nTo help diagnose the difference, here is a file-level diff:\n');

  // Extract both trees into temp dirs and diff
  const tmp = require('os').tmpdir();
  const srcTmp  = path.join(tmp, `sync-src-${Date.now()}`);
  const dstTmp  = path.join(tmp, `sync-dst-${Date.now()}`);
  fs.mkdirSync(srcTmp);
  fs.mkdirSync(dstTmp);

  try {
    run(`git archive "${startFull}" | tar -x -C "${srcTmp}"`, sourcePath);
    run(`git archive HEAD | tar -x -C "${dstTmp}"`, destPath);
    const diff = spawnSync('diff', ['-rq', '--exclude=.git', srcTmp, dstTmp], { encoding: 'utf8' });
    if (diff.stdout) process.stderr.write(diff.stdout);
  } catch (_) {
    // diff failed or tar unavailable — skip the diagnostic
  } finally {
    fs.rmSync(srcTmp, { recursive: true, force: true });
    fs.rmSync(dstTmp, { recursive: true, force: true });
  }

  abort('Fix the differences above before running sync.');
}

ok('Tree SHAs match — repos are in the same state');

// ---------------------------------------------------------------------------
// Gather commits to apply
// ---------------------------------------------------------------------------

const logOutput = run(
  `git log --format="%H %s" "${startFull}..${endRef}"`,
  sourcePath
);

if (!logOutput) {
  console.log('\nNothing to apply — no commits between start and end.\n');
  process.exit(0);
}

// git log outputs newest-first; reverse so we apply oldest-first
const commits = logOutput
  .split('\n')
  .filter(Boolean)
  .map(line => {
    const space = line.indexOf(' ');
    return { sha: line.slice(0, space), subject: line.slice(space + 1) };
  })
  .reverse();

console.log(`\nCommits to apply (${commits.length}):`);
for (const c of commits) {
  info(`${c.sha.slice(0, 8)}  ${c.subject}`);
}

if (dryRun) {
  console.log('\n\x1b[33mDry run — no changes made.\x1b[0m\n');
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Apply commits
// ---------------------------------------------------------------------------

console.log('\nApplying commits...');

// Generate patches from source and pipe into git am on dest
// We use a temp file to avoid issues with pipe buffering on large patch sets
const os = require('os');
const patchFile = path.join(os.tmpdir(), `sync-patches-${Date.now()}.patch`);

try {
  run(`git format-patch --stdout "${startFull}..${endRef}" > "${patchFile}"`, sourcePath);

  const amResult = spawnSync(
    'git',
    ['am', '--keep-cr', patchFile],
    { cwd: destPath, encoding: 'utf8', stdio: 'pipe' }
  );

  if (amResult.status !== 0) {
    // Find out which commit failed
    const failedSha = run('git am --show-current-patch=raw 2>/dev/null | git log --format=%H -1 ORIG_HEAD 2>/dev/null', destPath, { silent: true });
    console.error('\n' + (amResult.stderr || amResult.stdout || ''));
    fail(`git am failed${failedSha ? ` at commit ${failedSha.slice(0, 8)}` : ''}`);
    run('git am --abort', destPath, { silent: true });
    console.error('\n\x1b[33mRolled back — destination is unchanged.\x1b[0m');
    abort('Resolve the conflict and re-run, or apply commits manually.');
  }

} finally {
  fs.rmSync(patchFile, { force: true });
}

console.log('');
for (const c of commits) {
  ok(`${c.sha.slice(0, 8)}  ${c.subject}`);
}

console.log(`\n\x1b[32m${commits.length} commit${commits.length === 1 ? '' : 's'} applied.\x1b[0m`);
console.log('Run `git log` in dest to verify.\n');
