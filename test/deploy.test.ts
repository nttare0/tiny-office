// CI checks the project without deploying; the optional Cloudflare deploy script checks its credentials and its dry run.
import { test, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { yaml } from './yaml.ts';

const root = join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const SECRETS = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'NPM_TOKEN'];

interface Workflow {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, { steps: { run?: string }[] }>;
}

test('CI has read-only permissions and cannot deploy or publish', () => {
  const files = readdirSync(join(root, '.github/workflows'));
  expect(files).toEqual(['ci.yml']);
  const ci = yaml(read('.github/workflows/ci.yml')) as Workflow;
  expect(ci.permissions).toEqual({ contents: 'read' });
  const runs = ci.jobs.check.steps.map((step) => step.run ?? '').join('\n');
  expect(runs).not.toMatch(/npm (?:run deploy|publish)|wrangler (?:deploy|d1 migrations apply)/);
});

test('the optional mirror build keeps its explicit settings', () => {
  const scripts = JSON.parse(read('package.json')).scripts as Record<string, string>;
  expect(scripts['build:mirror']).toBe('VITE_SITE_URL=https://aboard-io.github.io/tinylittleoffice/ VITE_CSP_META=1 VITE_CARDS=0 VITE_TINIER=https://tinier.tinylittleoffice.com/ npm run build');
});

test('every action a workflow uses is pinned by its full commit hash, with its version beside it, never by a tag', () => {
  const dir = join(root, '.github/workflows');
  let seen = 0;
  for (const f of readdirSync(dir)) {
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
      const m = /^\s*(?:-\s+)?uses:\s*(.*)$/.exec(line);
      if (!m) continue;
      seen++;
      if (m[1].startsWith('./')) continue;
      expect(m[1], `${f}: ${line.trim()}`).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    }
  }
  expect(seen).toBeGreaterThanOrEqual(2);
});

test('CI runs on pushes to main and on pull requests, with no secret', () => {
  const ci = yaml(read('.github/workflows/ci.yml')) as Workflow;
  expect(ci.on).toEqual({ push: { branches: ['main'] }, pull_request: null });
  expect(read('.github/workflows/ci.yml')).not.toMatch(/secrets\./);
});

/**
 * The deploy script, `--dry-run`, in an empty folder (no .env of this checkout's) with `env` and none of the three
 * secrets from this process. With `stub`, the folder is a git repository with one commit, and `npx`, `npm` and `node`
 * first on PATH are a stub that writes its command line and its environment to a log and runs nothing; `npx wrangler
 * secret list` prints `stub.list` (or fails when it is null). The log is returned as one entry per command.
 */
function deploy(files: Record<string, string>, env: Record<string, string> = {}, stub?: { list: string | null }) {
  const dir = mkdtempSync(join(tmpdir(), 'tlo-deploy-'));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    // Neither the secrets nor the runner's own identity (ACTIONS_ID_TOKEN_REQUEST_URL on GitHub, which turns provenance on) reach the dry run unless a test passes them.
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRETS.includes(k) && !k.startsWith('ACTIONS_')));
    let PATH = clean.PATH ?? '';
    const log = join(dir, '..', `${dir.split('/').at(-1)}.log`);
    if (stub) {
      const git = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir });
      git('init', '-q');
      git('add', '-A');
      git('commit', '-q', '--allow-empty', '-m', 'a commit');
      const bin = join(dir, '.stub');
      mkdirSync(bin);
      const list = stub.list === null ? 'echo "Authentication error [code: 10000]" >&2; exit 1' : `printf '%s' '${stub.list}'`;
      for (const name of ['npx', 'npm', 'node'])
        writeFileSync(join(bin, name), `#!/bin/sh\n{ echo "=== ${name} $*"; env; } >> '${log}'\ncase "${name} $*" in "npx wrangler secret list"*) ${list};; esac\nexit 0\n`, { mode: 0o755 });
      PATH = `${bin}:${PATH}`;
    }
    const r = spawnSync(process.execPath, [join(root, 'scripts/deploy.mjs'), '--dry-run'], { cwd: dir, env: { ...clean, ...env, PATH }, encoding: 'utf8' });
    let calls: { cmd: string; env: string }[] = [];
    try {
      calls = readFileSync(log, 'utf8')
        .split(/^=== /m)
        .filter(Boolean)
        .map((c) => ({ cmd: c.slice(0, c.indexOf('\n')), env: c.slice(c.indexOf('\n')) }));
    } catch {
      calls = [];
    }
    rmSync(log, { force: true });
    return { ...r, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the deploy refuses, before any check, with a sentence naming each secret it needs and does not have', () => {
  const none = deploy({});
  expect(none.status).toBe(1);
  expect(none.stdout).not.toMatch(/▸/);
  expect(none.stderr).toMatch(/^Not deployed: CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are not set\. /);
  // While the command line's package is private there is nothing for npm, and no NPM_TOKEN is asked for.
  expect(none.stderr).not.toMatch(/NPM_TOKEN/);

  // The environment first, this checkout's .env second; a published package needs NPM_TOKEN too. No value is printed.
  const pkg = JSON.stringify({ name: 'tinylittleoffice', version: '1.0.0' });
  const one = deploy({ '.env': 'CLOUDFLARE_API_TOKEN="cf-token-from-dotenv"\n', 'packages/doc/package.json': pkg }, { CLOUDFLARE_ACCOUNT_ID: 'an-account' });
  expect(one.status).toBe(1);
  expect(one.stderr).toMatch(/^Not deployed: NPM_TOKEN is not set\. /);
  expect(one.stderr).toMatch(/repository secret/);
  expect(one.stderr).toMatch(/\.env/);
  expect(one.stdout + one.stderr).not.toMatch(/cf-token-from-dotenv|an-account/);
});

/** Stub values for the three secrets, and a command line's package that is published. */
const STUB = { CLOUDFLARE_API_TOKEN: 'stub-cf-token', CLOUDFLARE_ACCOUNT_ID: 'stub-cf-account', NPM_TOKEN: 'stub-npm-token' };
const PUBLISHED = { 'packages/doc/package.json': JSON.stringify({ name: 'tinylittleoffice', version: '1.0.0' }) };

test('the secrets are out of the environment of every check, and reach Wrangler alone', () => {
  const r = deploy(PUBLISHED, STUB, { list: '[{"name":"BRAKE_KEY","type":"secret_text"}]' });
  expect(r.status, r.stderr).toBe(0);
  const checks = r.calls.filter((c) => /^(npm run|node) /.test(c.cmd));
  const wrangler = r.calls.filter((c) => c.cmd.startsWith('npx wrangler '));
  // Every check ran: the types, the strings, the unit and browser tests, the smoke run, the policy and the version.
  expect(checks.map((c) => c.cmd)).toEqual(['npm run -s typecheck', 'npm run -s i18n:check', 'npm run -s test:unit', 'npm run -s test:browser', 'node scripts/check-build.ts']);
  expect(r.calls.some((c) => c.cmd.startsWith('npx playwright test'))).toBe(true);
  for (const c of r.calls.filter((c) => !c.cmd.startsWith('npx wrangler '))) for (const k of SECRETS) expect(c.env, `${c.cmd}: ${k}`).not.toMatch(new RegExp(`^${k}=`, 'm'));
  expect(wrangler.map((c) => c.cmd)).toEqual(['npx wrangler secret list -c tinier/wrangler.jsonc --format json', 'npx wrangler secret list -c wrangler.jsonc --format json']);
  expect(wrangler[0].env).toMatch(/^CLOUDFLARE_API_TOKEN=stub-cf-token$/m);
  expect(wrangler[0].env).toMatch(/^CLOUDFLARE_ACCOUNT_ID=stub-cf-account$/m);
  expect(wrangler[0].env).not.toMatch(/^NPM_TOKEN=/m);
  expect(r.stdout + r.stderr).not.toMatch(/stub-cf-token|stub-cf-account|stub-npm-token/);
});

test('the deploy stops before any check when a Worker has no BRAKE_KEY, or its secrets cannot be listed', () => {
  const none = deploy({}, STUB, { list: '[]' });
  expect(none.status).toBe(1);
  expect(none.stderr).toMatch(/^Not deployed: the shortener has no BRAKE_KEY\. /);
  expect(none.stdout.split('the shortener has its BRAKE_KEY\n')[1] ?? '').not.toMatch(/▸/);
  expect(none.calls.map((c) => c.cmd)).toEqual(['npx wrangler secret list -c tinier/wrangler.jsonc --format json']);

  const failed = deploy({}, STUB, { list: null });
  expect(failed.status).toBe(1);
  expect(failed.stderr).toMatch(/^Not deployed: Wrangler could not list the shortener's secrets with this token and account \(Authentication error \[code: 10000\]\)\./);
  expect(failed.calls).toHaveLength(1);
});

test("a dry run lists the shipping: the shortener's migrations before either Worker, and npm with provenance only on a runner", () => {
  const list = '[{"name":"BRAKE_KEY"}]';
  const here = deploy(PUBLISHED, STUB, { list });
  expect(here.status, here.stderr).toBe(0);
  const lines = here.stdout.slice(here.stdout.indexOf('Dry run:')).split('\n');
  const at = (s: string) => lines.findIndex((l) => l.includes(s));
  expect(at("the shortener's tables: npx wrangler d1 migrations apply tinier --remote -c tinier/wrangler.jsonc")).toBeGreaterThan(0);
  expect(at("the shortener's tables:")).toBeLessThan(at('the site: npx wrangler deploy'));
  expect(at("the shortener's tables:")).toBeLessThan(at('the shortener: npx wrangler deploy -c tinier/wrangler.jsonc'));
  expect(here.stdout).toMatch(/the command line, on npm: tinylittleoffice 1\.0\.0, if npm has not that version: npm publish --access public --provenance=false$/m);

  const runner = deploy(PUBLISHED, { ...STUB, ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.example/' }, { list });
  expect(runner.status, runner.stderr).toBe(0);
  expect(runner.stdout).toMatch(/npm publish --access public --provenance=true$/m);
});
