#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const CONFIG_PATH = '.github/sibling-sync.json';
const MAX_DIFF_CHARS = 45_000;
const CODEX_TIMEOUT_MS = 300_000;
const IGNORED_SUBJECT_RE = /^(chore\(release\)|(?:chore|fix|docs)\(sync\):|chore:\s*(sibling backport|backport updates|sync from upstream)|docs:\s*cross-link)/i;
const VALID_REPO_RE = /^Cap-go\/[A-Za-z0-9._-]+$/;
const VALID_REF_RE = /^[A-Za-z0-9._/-]+$/;

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', maxBuffer: 20 * 1024 * 1024, ...opts });
}

function tryRun(cmd, args, opts = {}) {
  try {
    return { ok: true, stdout: run(cmd, args, opts) };
  } catch (err) {
    return { ok: false, stdout: err.stdout?.toString?.() ?? '', stderr: err.stderr?.toString?.() ?? err.message };
  }
}

function isSafeRef(ref) {
  return Boolean(ref) && VALID_REF_RE.test(ref) && !ref.startsWith('-') && !ref.includes('..');
}

function slugify(repo) {
  return repo.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function buildPrompt({ config, peer, commits, diff }) {
  const scope = (peer.sharedScope ?? []).map((s) => `- ${s}`).join('\n') || '- Shared plugin functionality';
  const outOfScope = (peer.outOfScope ?? []).map((s) => `- ${s}`).join('\n') || '- None specified';
  const commitList = commits.map((c) => `- ${c.sha.slice(0, 8)} ${c.subject}`).join('\n');

  return [
    `You are backporting relevant fixes/improvements from sibling Capacitor plugin ${peer.peerPlugin} (${peer.peerRepo}) into ${config.selfPlugin} (${config.selfRepo}).`,
    `Relationship role: ${peer.role || 'sibling'}.`,
    '',
    'Shared scope:',
    scope,
    '',
    'Out of scope (DO NOT backport):',
    outOfScope,
    '',
    'Rules:',
    '1. Inspect the peer commits below. Backport ONLY genuine bug fixes, platform compatibility fixes, or improvements within shared scope that apply cleanly to this repository.',
    '2. Never copy unrelated features, package names, bundle/class names, version bumps, CHANGELOG edits, or README marketing changes.',
    '3. Never modify .github/workflows/ or .github/scripts/.',
    '4. If you apply changes, run `bun install` and `bun run build` (if a build script exists) to verify compilation.',
    '5. If none of the peer commits apply to this repository, make NO file edits and leave the working tree clean.',
    '',
    'Candidate peer commits:',
    commitList,
    '',
    'Peer diff (truncated if large):',
    '```diff',
    diff,
    '```',
  ].join('\n');
}

function ensureLabels(repo, env) {
  const labels = [
    ['sibling-backport', '1d76db', 'Automated backport from a sibling Capgo plugin'],
    ['automated', '0e8a16', 'Fully automated workflow-managed change'],
  ];
  for (const [name, color, description] of labels) {
    if (!tryRun('gh', ['api', `repos/${repo}/labels/${name}`], { env }).ok) {
      tryRun('gh', ['label', 'create', name, '--repo', repo, '--color', color, '--description', description], { env });
    }
  }
}

function restoreProtectedPaths() {
  for (const p of ['.github/workflows', '.github/scripts', CONFIG_PATH]) {
    tryRun('git', ['checkout', '--', p]);
    tryRun('git', ['clean', '-fd', '--', p]);
  }
}

function resetToBase(baseBranch) {
  run('git', ['checkout', '-f', baseBranch]);
  run('git', ['reset', '--hard', 'HEAD']);
  run('git', ['clean', '-fd']);
}

function main() {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.log(`No ${CONFIG_PATH} found; skipping.`);
    return;
  }

  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const selfRepo = process.env.GITHUB_REPOSITORY || config.selfRepo;
  const dryRun = process.env.DRY_RUN === 'true';
  const peerFilter = (process.env.PEER_FILTER || '').trim();
  const model = (process.env.BACKPORT_MODEL || 'gpt-5.4').trim() || 'gpt-5.4';
  const ghToken = process.env.GH_TOKEN || '';
  const openAiKey = process.env.OPENAI_API_KEY || '';
  const baseBranch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']).trim() || 'main';
  const ghEnv = { ...process.env, GH_TOKEN: ghToken };

  const peers = (config.peers ?? []).filter((p) => !peerFilter || p.peerRepo === peerFilter);
  if (peers.length === 0) {
    console.log('No matching peers configured.');
    return;
  }

  run('git', ['config', '--local', 'user.name', 'github-actions[bot]']);
  run('git', ['config', '--local', 'user.email', 'github-actions[bot]@users.noreply.github.com']);

  for (const peer of peers) {
    const peerRepo = peer.peerRepo;
    const peerBranch = peer.peerBranch || 'main';
    if (!VALID_REPO_RE.test(peerRepo) || !isSafeRef(peerBranch)) {
      console.warn(`Skipping invalid peer config: ${peerRepo} (${peerBranch})`);
      continue;
    }

    const peerSlug = slugify(peerRepo.replace(/^Cap-go\//, ''));
    const peerRef = `refs/remotes/peer/${peerSlug}`;
    const prBranch = `chore/sibling-backport-${peerSlug}`;
    console.log(`\n=== Checking peer ${peerRepo} (${peerBranch}) ===`);

    const fetchRes = tryRun('git', ['fetch', '--no-tags', '--depth=50', `https://github.com/${peerRepo}.git`, `${peerBranch}:${peerRef}`]);
    if (!fetchRes.ok) {
      console.error(`Failed to fetch ${peerRepo}: ${fetchRes.stderr}`);
      continue;
    }

    const peerHead = run('git', ['rev-parse', peerRef]).trim();
    if (peer.lastReviewedPeerSha && peer.lastReviewedPeerSha === peerHead) {
      console.log(`Already up to date at ${peerHead.slice(0, 8)}.`);
      continue;
    }

    let range = tryRun('git', ['rev-parse', `${peerRef}~10`]).ok ? `${peerRef}~10..${peerRef}` : peerRef;
    if (peer.lastReviewedPeerSha && isSafeRef(peer.lastReviewedPeerSha)) {
      if (tryRun('git', ['merge-base', '--is-ancestor', peer.lastReviewedPeerSha, peerRef]).ok) {
        range = `${peer.lastReviewedPeerSha}..${peerRef}`;
      }
    }

    const logRes = tryRun('git', ['log', '--no-merges', '--reverse', '--format=%H%x09%s', range]);
    if (!logRes.ok) {
      console.error(`git log failed for ${peerRepo}: ${logRes.stderr}`);
      continue;
    }

    const commits = logRes.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha, ...rest] = line.split('\t');
        return { sha, subject: rest.join('\t') };
      })
      .filter((c) => !IGNORED_SUBJECT_RE.test(c.subject));

    if (commits.length === 0) {
      console.log('No relevant non-chore commits found.');
      continue;
    }

    console.log(`Found ${commits.length} candidate commit(s):`);
    for (const c of commits) console.log(`  - ${c.sha.slice(0, 8)} ${c.subject}`);

    if (dryRun) continue;

    if (ghToken) {
      const existing = tryRun('gh', ['pr', 'list', '--repo', selfRepo, '--state', 'open', '--head', prBranch, '--json', 'number', '-q', '.[0].number'], { env: ghEnv });
      if (existing.ok && existing.stdout.trim()) {
        console.log(`Open PR #${existing.stdout.trim()} already exists for ${prBranch}; skipping.`);
        continue;
      }
    }

    if (!openAiKey) {
      console.error('OPENAI_API_KEY is not set; skipping AI backport.');
      process.exitCode = 1;
      continue;
    }

    const diffRaw = commits
      .map((c) => tryRun('git', ['show', '--stat', '--patch', c.sha, '--', '.', ':!package-lock.json', ':!bun.lock', ':!CHANGELOG.md']).stdout)
      .join('\n');
    const diff = diffRaw.length > MAX_DIFF_CHARS ? `${diffRaw.slice(0, MAX_DIFF_CHARS)}\n... [truncated]` : diffRaw;
    const prompt = buildPrompt({ config, peer, commits, diff });

    const codexEnv = {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || '',
      TMPDIR: process.env.TMPDIR || '/tmp',
      OPENAI_API_KEY: openAiKey,
    };

    console.log(`Running Codex (${model}) for ${peerRepo}...`);
    const codexRes = tryRun(
      'bunx',
      ['--bun', '@openai/codex', 'exec', '--full-auto', '--sandbox', 'workspace-write', '-m', model, '-'],
      { input: prompt, env: codexEnv, timeout: CODEX_TIMEOUT_MS },
    );

    if (!codexRes.ok) {
      console.error(`Codex failed for ${peerRepo}: ${codexRes.stderr}`);
      resetToBase(baseBranch);
      process.exitCode = 1;
      continue;
    }

    restoreProtectedPaths();
    const status = run('git', ['status', '--porcelain']).trim();
    if (!status) {
      console.log(`Codex found no applicable changes from ${peerRepo}.`);
      continue;
    }

    // Update watermark in sibling-sync.json
    const updatedConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const targetPeer = (updatedConfig.peers ?? []).find((p) => p.peerRepo === peerRepo);
    if (targetPeer) {
      targetPeer.lastReviewedPeerSha = peerHead;
      targetPeer.recordedAt = new Date().toISOString();
      fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(updatedConfig, null, 2)}\n`);
    }

    run('git', ['checkout', '-B', prBranch]);
    run('git', ['add', '-A']);
    const title = `chore: backport updates from ${peerRepo} (${peerHead.slice(0, 7)})`;
    run('git', ['commit', '-m', title]);

    if (!ghToken) {
      console.error('GH_TOKEN is not set; cannot push or open PR.');
      resetToBase(baseBranch);
      process.exitCode = 1;
      continue;
    }

    const authHeader = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${ghToken}`).toString('base64')}`;
    tryRun('git', ['-c', `http.https://github.com/.extraheader=${authHeader}`, 'fetch', '--no-tags', 'origin', `refs/heads/${prBranch}:refs/remotes/origin/${prBranch}`]);
    run('git', ['-c', `http.https://github.com/.extraheader=${authHeader}`, 'push', '--force-with-lease', 'origin', `HEAD:refs/heads/${prBranch}`]);

    ensureLabels(selfRepo, ghEnv);
    const body = [
      '## What',
      `- Backports relevant changes from [${peerRepo}](https://github.com/${peerRepo}) up to \`${peerHead.slice(0, 8)}\`.`,
      `- Updates \`lastReviewedPeerSha\` in \`${CONFIG_PATH}\`.`,
      '',
      '## Why',
      `- Keeps sibling plugin \`${config.selfPlugin}\` aligned with fixes and improvements from \`${peer.peerPlugin}\`.`,
      '',
      '## How',
      `- Reviewed ${commits.length} peer commit(s) via automated Codex sibling-backport workflow:`,
      ...commits.map((c) => `  - \`${c.sha.slice(0, 8)}\` ${c.subject}`),
      '',
      '## Testing',
      '- Automated build check executed during workflow (if applicable); CI checks will validate full platform builds.',
      '',
      '## Not Tested',
      '- On-device iOS/Android verification pending maintainer review and CI.',
    ].join('\n');

    const prRes = tryRun(
      'gh',
      ['pr', 'create', '--repo', selfRepo, '--base', baseBranch, '--head', prBranch, '--title', title, '--body', body, '--label', 'sibling-backport', '--label', 'automated'],
      { env: ghEnv },
    );
    if (!prRes.ok) {
      run('gh', ['pr', 'create', '--repo', selfRepo, '--base', baseBranch, '--head', prBranch, '--title', title, '--body', body], { env: ghEnv });
    }
    console.log(`Opened backport PR for ${peerRepo}.`);
    resetToBase(baseBranch);
  }
}

main();
