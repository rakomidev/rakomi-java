#!/usr/bin/env node
// The Maven Central half of publish.yml: bundle the signed artifacts the Gradle build staged, upload the bundle
// through the Central Portal publisher API, wait for the deployment, then read the artifacts back from
// repo1.maven.org and compare them with what was built (bytes, published checksum, signature).
//
//   node .github/scripts/maven-central.mjs bundle    --staging <dir> --version <v> --out <zip>
//   node .github/scripts/maven-central.mjs upload    --bundle <zip> --name <name>      (prints the deployment id)
//   node .github/scripts/maven-central.mjs await     --id <deployment id>
//   node .github/scripts/maven-central.mjs read-back --staging <dir> --version <v>
//
// Credentials are read only from MAVEN_CENTRAL_USERNAME / MAVEN_CENTRAL_PASSWORD (upload and await) and are
// never printed. read-back needs RELEASE_KEY_FINGERPRINT (the full fingerprint of the release signing key, which
// VERIFY.md also names) and a `gpg` that holds that public key. Every failure is fail-closed (exit 1).
//
// Node built-ins only: this runs in the public repository's workflow with no install step.
import { Blob } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const GROUP_PATH = 'com/rakomi'
export const ARTIFACTS = Object.freeze(['rakomi-jvm', 'rakomi-android', 'rakomi-android-compose'])
export const PORTAL = 'https://central.sonatype.com/api/v1/publisher'
export const CENTRAL = 'https://repo1.maven.org/maven2'
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

export class CentralError extends Error {}

/** The main file of an artifact: the AAR for an Android module, the JAR otherwise. */
export function mainExtension(artifact) {
  return artifact.startsWith('rakomi-android') ? 'aar' : 'jar'
}

/** The files a published artifact version must carry (without signatures and checksums). */
export function requiredFiles(artifact, version) {
  const base = `${artifact}-${version}`
  return [`${base}.pom`, `${base}.${mainExtension(artifact)}`, `${base}-sources.jar`, `${base}-javadoc.jar`]
}

/**
 * Pure: what is missing in a staged Maven repository listing (paths relative to its root, POSIX).
 * Every required file needs a `.asc` signature and the `.sha1` and `.md5` checksums Central requires.
 * @param {string[]} paths
 * @param {string} version
 * @returns {string[]} violations
 */
export function bundleViolations(paths, version) {
  const v = []
  if (!VERSION_RE.test(String(version))) return [`not a release version: ${JSON.stringify(version)}`]
  const have = new Set(paths)
  for (const artifact of ARTIFACTS) {
    const dir = `${GROUP_PATH}/${artifact}/${version}`
    for (const f of requiredFiles(artifact, version)) {
      for (const suffix of ['', '.asc', '.sha1', '.md5']) {
        if (!have.has(`${dir}/${f}${suffix}`)) v.push(`${dir}/${f}${suffix} is missing`)
      }
    }
  }
  for (const p of paths) {
    if (!ARTIFACTS.some((a) => p.startsWith(`${GROUP_PATH}/${a}/`))) v.push(`${p} is not under ${GROUP_PATH}/<artifact>/`)
  }
  return v
}

/** The Central Portal credential header value; never logged. */
export function bearer(username, password) {
  return `Bearer ${Buffer.from(`${username}:${password}`).toString('base64')}`
}

/**
 * Pure: the verdict on a deployment state reported by the Portal.
 * @param {string} state
 * @returns {'done'|'wait'|'failed'}
 */
export function deploymentOutcome(state) {
  if (state === 'PUBLISHED') return 'done'
  if (state === 'FAILED') return 'failed'
  if (['PENDING', 'VALIDATING', 'VALIDATED', 'PUBLISHING'].includes(state)) return 'wait'
  return 'failed'
}

/** The URL of a file of an artifact version on repo1.maven.org. */
export function centralUrl(artifact, version, file, base = CENTRAL) {
  return `${base}/${GROUP_PATH}/${artifact}/${version}/${file}`
}

/**
 * Pure: the fingerprint of a good signature in `gpg --status-fd` output, or null.
 * @param {string} status
 */
export function validSignatureFingerprint(status) {
  const good = /^\[GNUPG:\] GOODSIG /m.test(status)
  const m = /^\[GNUPG:\] VALIDSIG ([0-9A-Fa-f]{40})\b/m.exec(status)
  return good && m ? m[1].toUpperCase() : null
}

export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export function sha1(buf) {
  return createHash('sha1').update(buf).digest('hex')
}

function listFiles(root, dir = root) {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...listFiles(root, p))
    else out.push(relative(root, p).split(sep).join('/'))
  }
  return out.sort()
}

function arg(argv, name) {
  const i = argv.indexOf(`--${name}`)
  const v = i >= 0 ? argv[i + 1] : undefined
  if (!v) throw new CentralError(`missing --${name}`)
  return v
}

function credentials(env) {
  const u = env.MAVEN_CENTRAL_USERNAME
  const p = env.MAVEN_CENTRAL_PASSWORD
  if (!u || !p) throw new CentralError('MAVEN_CENTRAL_USERNAME / MAVEN_CENTRAL_PASSWORD are not set')
  return bearer(u, p)
}

export function bundle({ staging, version, out }) {
  if (!existsSync(staging)) throw new CentralError('the staging repository does not exist')
  const paths = listFiles(staging)
  const bad = bundleViolations(paths, version)
  if (bad.length) throw new CentralError(`the staged repository is incomplete:\n${bad.join('\n')}`)
  const r = spawnSync('zip', ['-q', '-r', out, GROUP_PATH], { cwd: staging, stdio: ['ignore', 'inherit', 'inherit'] })
  if (r.status !== 0) throw new CentralError('zip failed')
  return paths.length
}

export async function upload({ bundlePath, name }, { env = process.env, fetchFn = fetch } = {}) {
  const auth = credentials(env)
  const form = new globalThis.FormData()
  form.append('bundle', new Blob([readFileSync(bundlePath)]), 'bundle.zip')
  const res = await fetchFn(`${PORTAL}/upload?name=${encodeURIComponent(name)}&publishingType=AUTOMATIC`, { method: 'POST', headers: { Authorization: auth }, body: form })
  const text = (await res.text()).trim()
  if (!res.ok) throw new CentralError(`the upload was refused (HTTP ${res.status})`)
  if (!/^[0-9A-Za-z-]+$/.test(text)) throw new CentralError('the upload answer is not a deployment id')
  return text
}

export async function awaitDeployment({ id, intervalMs = 15000, maxMs = 45 * 60000 }, { env = process.env, fetchFn = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.error } = {}) {
  const auth = credentials(env)
  const until = Date.now() + maxMs
  for (;;) {
    const res = await fetchFn(`${PORTAL}/status?id=${encodeURIComponent(id)}`, { method: 'POST', headers: { Authorization: auth } })
    if (!res.ok) throw new CentralError(`the status read failed (HTTP ${res.status})`)
    const state = String((await res.json()).deploymentState)
    const o = deploymentOutcome(state)
    log(`deployment ${id}: ${state}`)
    if (o === 'done') return state
    if (o === 'failed') throw new CentralError(`the deployment ended in state ${state}`)
    if (Date.now() > until) throw new CentralError('the deployment did not finish in time')
    await sleep(intervalMs)
  }
}

function gpgVerify(sigPath, filePath, run = spawnSync) {
  const r = run('gpg', ['--batch', '--status-fd', '1', '--verify', sigPath, filePath], { encoding: 'utf8' })
  return validSignatureFingerprint(`${r.stdout ?? ''}`)
}

/**
 * Read every published file back from Central and compare it with the staged one. Waits for Central to carry
 * the version (up to maxMs), then requires: identical bytes, the published `.sha1` equal to the SHA-1 of the
 * bytes, and a good signature by the key whose fingerprint is `fingerprint`.
 */
export async function readBack({ staging, version, fingerprint, intervalMs = 30000, maxMs = 90 * 60000 }, { fetchFn = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), verify = gpgVerify, log = console.error } = {}) {
  if (!/^[0-9A-Fa-f]{40}$/.test(String(fingerprint ?? ''))) throw new CentralError('RELEASE_KEY_FINGERPRINT is not a full 40-hex fingerprint')
  const want = fingerprint.toUpperCase()
  const work = mkdtempSync(join(tmpdir(), 'read-back-'))
  const until = Date.now() + maxMs
  try {
    let checked = 0
    for (const artifact of ARTIFACTS) {
      for (const f of requiredFiles(artifact, version)) {
        const local = readFileSync(join(staging, GROUP_PATH, artifact, version, f))
        const get = async (file) => {
          for (;;) {
            const res = await fetchFn(centralUrl(artifact, version, file))
            if (res.ok) return Buffer.from(await res.arrayBuffer())
            if (res.status !== 404) throw new CentralError(`reading ${artifact} ${file} failed (HTTP ${res.status})`)
            if (Date.now() > until) throw new CentralError(`${artifact} ${file} is not on Central in time`)
            log(`${artifact} ${file}: not on Central yet`)
            await sleep(intervalMs)
          }
        }
        const remote = await get(f)
        if (sha256(remote) !== sha256(local)) throw new CentralError(`${artifact} ${f}: the published bytes differ from the build`)
        const published = (await get(`${f}.sha1`)).toString('utf8').trim().split(/\s+/)[0].toLowerCase()
        if (published !== sha1(remote)) throw new CentralError(`${artifact} ${f}: the published SHA-1 does not match the file`)
        const sig = await get(`${f}.asc`)
        const sigPath = join(work, 'sig.asc')
        const filePath = join(work, 'file')
        writeFileSync(sigPath, sig)
        writeFileSync(filePath, remote)
        const signer = verify(sigPath, filePath)
        if (signer !== want) throw new CentralError(`${artifact} ${f}: the signature is not a good signature by the release key`)
        checked++
      }
    }
    return checked
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const cmd = argv[0]
  try {
    if (cmd === 'bundle') {
      const n = bundle({ staging: arg(argv, 'staging'), version: arg(argv, 'version'), out: arg(argv, 'out') })
      console.error(`bundled ${n} file(s)`)
    } else if (cmd === 'upload') {
      const id = await upload({ bundlePath: arg(argv, 'bundle'), name: arg(argv, 'name') }, { env })
      console.log(id)
      if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `deployment-id=${id}\n`)
    } else if (cmd === 'await') {
      await awaitDeployment({ id: arg(argv, 'id') }, { env })
    } else if (cmd === 'read-back') {
      const n = await readBack({ staging: arg(argv, 'staging'), version: arg(argv, 'version'), fingerprint: env.RELEASE_KEY_FINGERPRINT })
      console.error(`read back ${n} file(s) from Central: bytes, checksums and signatures verified`)
    } else {
      throw new CentralError('usage: bundle | upload | await | read-back')
    }
    return 0
  } catch (e) {
    if (e instanceof CentralError) {
      console.error(`maven-central: ${e.message}`)
      return 1
    }
    throw e
  }
}

// Real paths on both sides: a string compare silently no-ops when the script is reached through a symlink.
const isCliEntry = (() => {
  const argv1 = process.argv[1]
  if (!argv1) return false
  const real = (p) => { try { return realpathSync(p) } catch { return p } }
  try { return real(argv1) === real(fileURLToPath(import.meta.url)) } catch { return false }
})()
if (isCliEntry) process.exit(await main())
