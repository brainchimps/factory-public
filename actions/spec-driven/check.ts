// The hard gates of pack spec-driven (ADR 16, section 3), run by the action beside it from a stub in every repository
// that has the product's facts for it, .factory/spec-driven.json. Whether the pack is on is the project's setting in
// Factory (ADR 16); CI never asks Factory, so the file holds what the gates need, and nothing more. Plain Node (24 strips the types): no dependencies, no build.
// It reads the repository it runs in, and another repository of the product only through GitHub's API with the
// repository's own read-only secret SPEC_READ_TOKEN, when it has one (ADR 16, section 3). Never anything of Factory's.
// Without it, what lies in another repository is noted for the agents that review the pull request.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'

export interface Pack {
  /** The spec home: "." for this repository, else owner/repo. */
  specs: string
  /** In the spec home: the short names its tags use for the product's repositories, each with the branch its work
   * lands on when that is not its default branch. */
  repos: Record<string, { repo: string; branch?: string }>
}
/** What another repository of the product says, through GitHub; null when it cannot be asked (no token). */
export interface Remote {
  exists(repo: string, path: string, ref?: string): Promise<boolean | null>
}
export interface Findings {
  errors: string[]
  /** What CI leaves to the reviewing agents: references into another repository it could not ask about. */
  notes: string[]
}
export interface Context {
  root: string
  /** owner/repo of the repository the check runs in. */
  repository: string
  /** The pull request's description, or null when the run is not for a pull request. */
  body: string | null
  /** The pull request's branch, for a spec change in another repository on the same branch name. */
  headRef?: string
  remote: Remote
  /** Runs openspec validate in the spec home; returns its failure, or null when it passed. */
  validate: (root: string, version: string) => string | null
}

export const PACK = 'spec-driven'

/** The file a repository keeps the gates' facts in: the spec home, and in the spec home its repositories. */
export const FACTS = '.factory/spec-driven.json'

export function readPack(root: string): Pack | null {
  const file = join(root, FACTS)
  // The old switch (ADR 16, before packs were switched in Factory) is no switch: a repository that still has it would
  // lose its gate without a word, so it fails and says what to do.
  if (!existsSync(file) && existsSync(join(root, '.factory', 'packs.json'))) throw new Error(`.factory/packs.json is no switch any more: the pack is switched on for the project in Factory. Move what the gates need to ${FACTS} ({ "specs": …, "repos": … }) and remove .factory/packs.json (skill spec-driven-setup).`)
  if (!existsSync(file)) return null
  const pack = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  const specs = pack.specs
  if (typeof specs !== 'string' || !(specs === '.' || /^[\w.-]+\/[\w.-]+$/.test(specs))) throw new Error(`${FACTS}: specs must be "." or "<owner>/<repo>"`)
  const repos: Record<string, { repo: string; branch?: string }> = {}
  const bad = (name: string) => new Error(`${FACTS}: repos.${name} must be "<owner>/<repo>" or { "repo": "<owner>/<repo>", "branch": "<branch>" }`)
  for (const [name, entry] of Object.entries((pack.repos ?? {}) as Record<string, unknown>)) {
    const { repo, branch } = typeof entry === 'string' ? { repo: entry, branch: undefined } : ((entry ?? {}) as { repo?: unknown; branch?: unknown })
    if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw bad(name)
    if (branch !== undefined && (typeof branch !== 'string' || !BRANCH.test(branch))) throw bad(name)
    repos[name] = branch ? { repo, branch } : { repo }
  }
  return { specs, repos }
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
/** A branch name: letters, digits, "-", "_", ".", "/", no "..". */
const BRANCH = /^(?!.*\.\.)[\w][\w./-]*$/
/** A change's name, as OpenSpec makes them: no "." or "..", nothing that leaves openspec/changes/. */
export const CHANGE_NAME = /^[A-Za-z0-9][\w.-]*$/
/** A path inside a repository: relative, no "..", no empty segment. What comes from a pull request never leaves it. */
export const safePath = (path: string) => !path.startsWith('/') && !path.includes('\\') && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
/** Whether a file is in the checkout, links followed: a link in a pull request must not reach the runner's files. */
const inside = (root: string, path: string) => {
  if (!existsSync(join(root, path))) return false
  const base = realpathSync(root)
  const full = realpathSync(join(root, path))
  return full === base || full.startsWith(base + sep)
}
const isHome = (pack: Pack, repository: string) => pack.specs === '.' || same(pack.specs, repository)

function filesUnder(dir: string, skip: (path: string) => boolean = () => false): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name)
    if (skip(path)) continue
    if (statSync(path).isDirectory()) out.push(...filesUnder(path, skip))
    else if (name.endsWith('.md')) out.push(path)
  }
  return out
}

/** The changes in flight: openspec/changes/<name>, not the archive. */
export function openChanges(root: string): string[] {
  const dir = join(root, 'openspec', 'changes')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => name !== 'archive' && statSync(join(dir, name)).isDirectory())
    .sort()
}

const skipsSpecs = (changeDir: string) => {
  const meta = join(changeDir, '.openspec.yaml')
  return existsSync(meta) && /^\s*skip_specs\s*:\s*true\s*$/m.test(readFileSync(meta, 'utf8'))
}

/** The gates of the spec home: specs valid, each change with its flow impact and a delta, every Q registered, tests there. */
export async function checkHome(ctx: Context, pack: Pack, found: Findings): Promise<void> {
  const { root } = ctx
  const openspec = join(root, 'openspec')
  if (!existsSync(openspec)) {
    found.errors.push(`This repository is the spec home (${FACTS}), but it has no openspec/ folder.`)
    return
  }

  const version = openspecVersion(root)
  if (!version) found.errors.push('package.json must pin @fission-ai/openspec at an exact version (a devDependency): the gate validates with it.')
  else {
    const failed = ctx.validate(root, version)
    if (failed) found.errors.push(`openspec validate --all --strict failed:\n${failed}`)
  }

  for (const name of openChanges(root)) {
    const dir = join(openspec, 'changes', name)
    const proposal = join(dir, 'proposal.md')
    if (!existsSync(proposal)) found.errors.push(`Change ${name} has no proposal.md.`)
    else if (!/^##\s+User flow impact\b/im.test(readFileSync(proposal, 'utf8'))) found.errors.push(`Change ${name}: proposal.md has no "## User flow impact" section. Write it first (skill spec-driven).`)
    if (!skipsSpecs(dir) && filesUnder(join(dir, 'specs')).length === 0) found.errors.push(`Change ${name} has no spec delta (specs/<capability>/spec.md). A change without behaviour says skip_specs: true in .openspec.yaml.`)
  }

  const register = join(openspec, 'open-questions.md')
  const rows = new Set(existsSync(register) ? [...readFileSync(register, 'utf8').matchAll(/^\|\s*(Q-\d{3,})\s*\|/gm)].map((m) => m[1] as string) : [])
  const archive = join(openspec, 'changes', 'archive')
  const used = new Map<string, string>()
  for (const file of [...filesUnder(join(openspec, 'specs')), ...filesUnder(join(openspec, 'user-flows')), ...filesUnder(join(openspec, 'changes'), (p) => p === archive)]) {
    for (const m of readFileSync(file, 'utf8').matchAll(/\bQ-\d{3,}\b/g)) if (!used.has(m[0])) used.set(m[0], file.slice(root.length + 1))
  }
  const missing = [...used].filter(([id]) => !rows.has(id))
  if (missing.length) found.errors.push(`Not in openspec/open-questions.md: ${missing.map(([id, file]) => `${id} (${file})`).join(', ')}. Every [assumption Q-nnn] and [question Q-nnn] has a row (skill spec-driven-clarify).`)

  for (const { file, ref } of testRefs(root)) {
    const [alias, path] = ref.includes(':') ? [ref.slice(0, ref.indexOf(':')), ref.slice(ref.indexOf(':') + 1)] : [null, ref]
    const where = `${file}: [test ${ref}]`
    if (!path) {
      found.errors.push(`${where} names no file.`)
      continue
    }
    if (!safePath(path)) {
      found.errors.push(`${where}: a test is named by its path in its repository, without "..", "." or a leading "/".`)
      continue
    }
    const entry = alias === null ? { repo: ctx.repository } : pack.repos[alias]
    const repo = entry?.repo
    if (!entry || !repo) {
      found.errors.push(`${where}: "${alias}" is not one of the repositories in ${FACTS} (repos).`)
      continue
    }
    if (same(repo, ctx.repository)) {
      if (!inside(root, path)) found.errors.push(`${where}: no such file.`)
      continue
    }
    // The pull request's own branch name first (code and spec change share it), then the branch the repository's work
    // lands on (the manifest's), then its default branch.
    const refs = [...new Set([ctx.headRef, entry.branch, undefined])]
    let there: boolean | null = false
    for (const ref of refs) {
      there = await ctx.remote.exists(repo, path, ref)
      if (there !== false) break
    }
    const tried = refs.map((ref) => ref ?? 'the default branch').join(', ')
    if (there === null) found.notes.push(`${where}: in ${repo}, which CI could not read (no SPEC_READ_TOKEN, or GitHub did not answer); the reviewing agent checks it.`)
    else if (!there) found.errors.push(`${where}: no such file in ${repo} on ${tried} (or SPEC_READ_TOKEN cannot read ${repo}).`)
  }
}

/** Every [test <ref>] with a path, in specs, user flows and open changes. A bare [test] is allowed (ADR 16). */
export function testRefs(root: string): { file: string; ref: string }[] {
  const openspec = join(root, 'openspec')
  const archive = join(openspec, 'changes', 'archive')
  const out: { file: string; ref: string }[] = []
  for (const file of [...filesUnder(join(openspec, 'specs')), ...filesUnder(join(openspec, 'user-flows')), ...filesUnder(join(openspec, 'changes'), (p) => p === archive)]) {
    for (const m of readFileSync(file, 'utf8').matchAll(/\[test ([^\]]+)\]/g)) {
      for (const ref of (m[1] as string).split(/[\s,]+/).filter(Boolean)) out.push({ file: file.slice(root.length + 1), ref: ref.replace(/(#|::).*$/, '') })
    }
  }
  return out
}

export function openspecVersion(root: string): string | null {
  const file = join(root, 'package.json')
  if (!existsSync(file)) return null
  const pkg = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Record<string, string> | undefined>
  const version = pkg.devDependencies?.['@fission-ai/openspec'] ?? pkg.dependencies?.['@fission-ai/openspec']
  return version && /^\d+\.\d+\.\d+$/.test(version) ? version : null
}

/** What the pull request's description declares: the one line of the template that the gate reads. */
export function declaration(body: string): { kind: 'change' | 'none'; value: string } | null {
  const text = body.replace(/<!--[\s\S]*?-->/g, '')
  const m = text.match(/^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?(Spec change|No behaviou?r change)(?:\*\*)?[ \t]*:(?:\*\*)?[ \t]*(.*)$/im)
  if (!m) return null
  return { kind: /^spec/i.test(m[1] as string) ? 'change' : 'none', value: (m[2] as string).trim() }
}

/** The gate every repository runs on a pull request: it says which spec change it is, or that it changes no behaviour. */
export async function checkPullRequest(ctx: Context, pack: Pack, found: Findings): Promise<void> {
  if (ctx.body === null) return
  const said = declaration(ctx.body)
  const how = 'Write one line in the description: "Spec change: openspec/changes/<name>" (with "<owner>/<repo>#<n>" of the spec pull request before it when the change is in another repository), or "No behaviour change: <why>" (skill spec-driven-pr).'
  if (!said || !said.value) {
    found.errors.push(`The pull request declares no spec. ${how}`)
    return
  }
  if (said.kind === 'none') return

  const home = isHome(pack, ctx.repository) ? ctx.repository : pack.specs
  const path = said.value.match(/openspec\/changes\/([\w.-]+)/)
  if (path && !CHANGE_NAME.test(path[1] as string)) {
    found.errors.push(`"Spec change: ${said.value}": "${path[1]}" is not the name of a change. ${how}`)
    return
  }
  const pr = said.value.match(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/) ?? said.value.match(/\b([\w.-]+\/[\w.-]+)#(\d+)\b/)
  if (!path && !pr) {
    found.errors.push(`"Spec change: ${said.value}" names no change. ${how}`)
    return
  }
  if (path) {
    const name = path[1] as string
    if (isHome(pack, ctx.repository)) {
      const archived = existsSync(join(ctx.root, 'openspec/changes/archive')) && readdirSync(join(ctx.root, 'openspec/changes/archive')).some((d) => d.endsWith(`-${name}`))
      if (!existsSync(join(ctx.root, 'openspec/changes', name)) && !archived) found.errors.push(`Spec change openspec/changes/${name} is not in this repository.`)
    } else {
      let there = ctx.headRef ? await ctx.remote.exists(home, `openspec/changes/${name}/proposal.md`, ctx.headRef) : false
      if (there === false) there = await ctx.remote.exists(home, `openspec/changes/${name}/proposal.md`)
      if (there === null) found.notes.push(`Spec change openspec/changes/${name} is in ${home}, which CI could not read (no SPEC_READ_TOKEN, or GitHub did not answer); the reviewing agent checks it.`)
      else if (!there) found.errors.push(`Spec change openspec/changes/${name} is not in ${home}, neither on branch ${ctx.headRef ?? '(none)'} nor on its default branch (or SPEC_READ_TOKEN cannot read ${home}).`)
    }
  }
  if (pr) {
    const [repo, number] = [pr[1] as string, Number(pr[2])]
    if (same(repo, ctx.repository)) {
      if (!path) found.errors.push(`"Spec change: ${said.value}" names this pull request's own repository: name the change (openspec/changes/<name>).`)
      return
    }
    // Only the product's own repositories: a spec pull request elsewhere is not one of its specs.
    const product = [home, ...Object.values(pack.repos).map((e) => e.repo)]
    if (!product.some((r) => same(r, repo))) {
      found.errors.push(`Spec pull request ${repo}#${number} is not in the product's spec home (${home}) or its repositories in ${FACTS}.`)
      return
    }
    // The change's path is what is checked (with Contents: read alone), so a pull request is named with it.
    if (!path) found.errors.push(`"Spec change: ${said.value}": name the change beside the pull request, "openspec/changes/<name>", so it can be checked. ${how}`)
  }
}

export async function check(ctx: Context): Promise<Findings & { on: boolean }> {
  const found: Findings = { errors: [], notes: [] }
  let pack: Pack | null
  try {
    pack = readPack(ctx.root)
  } catch (error) {
    found.errors.push((error as Error).message)
    return { ...found, on: true }
  }
  if (!pack) return { ...found, on: false }
  if (isHome(pack, ctx.repository)) await checkHome(ctx, pack, found)
  await checkPullRequest(ctx, pack, found)
  return { ...found, on: true }
}

/** GitHub's API with SPEC_READ_TOKEN: null when there is none, or when it does not let us read. */
export function github(token: string | undefined, api = 'https://api.github.com'): Remote {
  const get = async (path: string): Promise<boolean | null> => {
    if (!token) return null
    try {
      const res = await fetch(`${api}/${path}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } })
      if (res.ok) return true
      if (res.status === 404) return false
      return null
    } catch {
      // The network, not the answer: as for a refusal, the reviewing agent checks it.
      return null
    }
  }
  const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/')
  const REPO = /^[\w.-]+\/[\w.-]+$/
  return {
    // Never a path that could leave repos/<repo>/contents/: what is asked comes from a pull request.
    exists: async (repo, path, ref) => (REPO.test(repo) && safePath(path) ? get(`repos/${repo}/contents/${enc(path)}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`) : false),
  }
}

/**
 * OpenSpec at the pinned version, installed into a folder of its own (so no .npmrc of the pull request is read) without
 * install scripts, and run with an environment of its own: no SPEC_READ_TOKEN, no GitHub token, nothing but what it needs.
 */
export function validateWithCli(root: string, version: string): string | null {
  const prefix = mkdtempSync(join(tmpdir(), 'openspec-'))
  const env = { PATH: process.env.PATH ?? '', HOME: prefix, OPENSPEC_TELEMETRY: '0', npm_config_userconfig: join(prefix, 'npmrc') }
  const install = spawnSync('npm', ['install', '--prefix', prefix, '--ignore-scripts', '--no-audit', '--no-fund', '--no-save', `@fission-ai/openspec@${version}`], { cwd: prefix, encoding: 'utf8', env })
  if (install.status !== 0) return `npm install @fission-ai/openspec@${version} failed: ${`${install.stdout ?? ''}${install.stderr ?? ''}`.trim().slice(-2000)}`
  const bin = join(prefix, 'node_modules', '@fission-ai', 'openspec', 'bin', 'openspec.js')
  const run = spawnSync(process.execPath, [existsSync(bin) ? bin : join(prefix, 'node_modules', '.bin', 'openspec'), 'validate', '--all', '--strict', '--no-interactive'], { cwd: root, encoding: 'utf8', env })
  return run.status === 0 ? null : `${run.stdout ?? ''}${run.stderr ?? ''}`.trim().slice(-4000) || `exit ${run.status}`
}

async function main() {
  const env = process.env
  const event = env.GITHUB_EVENT_PATH && existsSync(env.GITHUB_EVENT_PATH) ? (JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) as { pull_request?: { body?: string | null; head?: { ref?: string } } }) : {}
  const pr = event.pull_request
  const result = await check({
    root: env.GITHUB_WORKSPACE ?? process.cwd(),
    repository: env.GITHUB_REPOSITORY ?? '',
    body: pr ? (pr.body ?? '') : null,
    headRef: pr?.head?.ref,
    remote: github(env.SPEC_READ_TOKEN || undefined),
    validate: validateWithCli,
  })
  const esc = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
  if (!result.on) console.log(`This repository has no ${FACTS}: nothing to check.`)
  for (const n of result.notes) console.log(`::notice title=spec-driven::${esc(n)}`)
  for (const e of result.errors) console.log(`::error title=spec-driven::${esc(e)}`)
  if (env.GITHUB_STEP_SUMMARY) {
    const verdict = !result.on ? '- Not on in this repository.' : result.errors.length ? `- ❌ ${result.errors.length} gate(s) failed.` : '- ✅ All gates passed.'
    // The notes always, also when all passed: they are what the reviewing agent still has to check.
    const lines = [`## Pack ${PACK}`, '', verdict, ...result.errors.map((e) => `- ❌ ${e}`), ...result.notes.map((n) => `- ↗ For the reviewing agent: ${n}`)]
    const { appendFileSync } = await import('node:fs')
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`)
  }
  if (result.errors.length) process.exit(1)
  if (result.on) console.log('All gates of pack spec-driven passed.')
}

if (import.meta.main ?? process.argv[1]?.endsWith('check.ts')) await main()
