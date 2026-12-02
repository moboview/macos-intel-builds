#!/usr/bin/env node
/**
 * Build an unsigned x86_64 DeepSeek Harness desktop archive from an upstream
 * deepseek-ai/deepseek-harness tag checkout without mutating tracked upstream files.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

const UPSTREAM_REPO = 'deepseek-ai/deepseek-harness'
const BUNDLE_ID = 'com.deepseek.harness'
const APP_NAME = 'DeepSeek Harness.app'
const EXECUTABLE_NAME = 'DeepSeek Harness'
const TAG_RE = /^dsh-v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/

export function validateInputs({ tag, commit, version, releaseTag, repo }) {
  const tagMatch = TAG_RE.exec(tag || '')
  if (!tagMatch) {
    throw new Error(`Invalid --tag (expected dsh-vX.Y.Z[-suffix]): ${tag}`)
  }
  const expectedVersion = tagMatch[1]
  if (version !== expectedVersion) {
    throw new Error(`--version (${version}) must match --tag (${tag}, expected ${expectedVersion})`)
  }
  if (!/^[0-9a-f]{40}$/.test(commit || '')) {
    throw new Error(`Invalid --commit (expected 40-char lowercase hex SHA): ${commit}`)
  }
  if (!TAG_RE.test(releaseTag || '') || releaseTag !== tag) {
    throw new Error(`Invalid --release-tag (expected ${tag}): ${releaseTag}`)
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo || '')) {
    throw new Error(`Invalid --repo (expected owner/repo): ${repo}`)
  }
}

export function buildSanitizedEnv(baseEnv, { cacheDir } = {}) {
  const env = { ...baseEnv }
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('APPLE_') ||
      key.startsWith('CSC_') ||
      key.startsWith('WIN_CSC_') ||
      key.startsWith('DSH_DESKTOP_') ||
      key.startsWith('DOWNLOAD_TEST_') ||
      key.startsWith('DOWNLOAD_PROD_')
    ) {
      delete env[key]
    }
  }

  env.CI = '1'
  env.DSH_TELEMETRY_DISABLED = '1'
  env.CSC_IDENTITY_AUTO_DISCOVERY = 'false'
  if (typeof cacheDir === 'string' && cacheDir.trim() !== '') {
    if (!path.isAbsolute(cacheDir)) {
      throw new Error(`--cache-dir must be an absolute path: ${cacheDir}`)
    }
    env.DSH_DESKTOP_PACKAGE_CACHE_DIR = cacheDir
  }
  return env
}

export function buildManifest({ version, tag, commit, repo, releaseTag, asset, sha256, size, builtAt }) {
  return {
    schema: 1,
    app: 'dsh',
    channel: 'latest',
    version,
    upstream_repo: UPSTREAM_REPO,
    upstream_tag: tag,
    release_tag: releaseTag,
    commit,
    arch: 'x64',
    bundle_id: BUNDLE_ID,
    app_name: APP_NAME,
    asset,
    download_url: `https://github.com/${repo}/releases/download/${releaseTag}/${asset}`,
    sha256,
    size,
    built_at: builtAt
  }
}

function run(cmd, args, opts = {}) {
  console.log(`[build-dsh] + ${cmd} ${args.join(' ')}`)
  return execFileSync(cmd, args, { stdio: 'inherit', ...opts })
}

function capture(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim()
}

function sha256File(filePath) {
  const hash = createHash('sha256')
  const fd = fs.openSync(filePath, 'r')
  const buf = Buffer.allocUnsafe(1024 * 1024)
  try {
    let bytesRead
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

function findBuiltApp(artifactsDir) {
  const candidates = [
    path.join(artifactsDir, 'mac', APP_NAME),
    path.join(artifactsDir, 'mac-x64', APP_NAME)
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error(`Could not locate built ${APP_NAME} under ${artifactsDir}`)
}

function verifyBuiltApp(appPath, { version }) {
  const executable = path.join(appPath, 'Contents', 'MacOS', EXECUTABLE_NAME)
  const infoPlist = path.join(appPath, 'Contents', 'Info.plist')
  const appAsar = path.join(appPath, 'Contents', 'Resources', 'app.asar')
  const runtimeVersions = path.join(appPath, 'Contents', 'Resources', 'runtime', 'versions.json')

  const fileOut = capture('/usr/bin/file', [executable])
  if (!fileOut.includes('x86_64')) {
    throw new Error(`Built binary is not x86_64: ${fileOut}`)
  }

  const shortVersion = capture('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', infoPlist])
  if (shortVersion !== version) {
    throw new Error(`CFBundleShortVersionString mismatch: expected ${version}, got ${shortVersion}`)
  }

  const bundleId = capture('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', infoPlist])
  if (bundleId !== BUNDLE_ID) {
    throw new Error(`CFBundleIdentifier mismatch: expected ${BUNDLE_ID}, got ${bundleId}`)
  }

  if (!fs.existsSync(appAsar)) {
    throw new Error(`Missing packaged app.asar at ${appAsar}`)
  }
  if (!fs.existsSync(runtimeVersions)) {
    throw new Error(`Missing packaged runtime/versions.json at ${runtimeVersions}`)
  }

  const signRes = spawnSync('/usr/bin/codesign', ['--verify', appPath], { encoding: 'utf8' })
  const signNote =
    signRes.status === 0
      ? 'valid'
      : `exit=${String(signRes.status)} (${(signRes.stderr || signRes.stdout || '').trim() || 'unsigned'})`

  console.log(
    `[build-dsh] verified ${appPath}: arch=x86_64 version=${shortVersion} bundleId=${bundleId} codesign=${signNote}`
  )
}

function runSelfTest() {
  const tag = 'dsh-v0.2.3-alpha.3'
  const version = '0.2.3-alpha.3'
  const commit = '841f76d3c51966375ebed9b25512ebce4ac02079'
  const repo = 'moboview/macos-intel-builds'
  const releaseTag = 'dsh-v0.2.3-alpha.3'

  validateInputs({ tag, commit, version, releaseTag, repo })
  validateInputs({
    tag: 'dsh-v0.3.0',
    commit,
    version: '0.3.0',
    releaseTag: 'dsh-v0.3.0',
    repo
  })

  assert.throws(() => validateInputs({ tag: 'v0.2.3-alpha.3', commit, version, releaseTag, repo }))
  assert.throws(() => validateInputs({ tag, commit: 'abc', version, releaseTag, repo }))
  assert.throws(() => validateInputs({ tag, commit, version: '0.2.2-rc.5', releaseTag, repo }))
  assert.throws(() => validateInputs({ tag, commit, version, releaseTag: 'other-tag', repo }))

  const env = buildSanitizedEnv(
    {
      PATH: '/usr/bin',
      APPLE_API_KEY: 'secret',
      CSC_LINK: 'secret',
      WIN_CSC_LINK: 'secret',
      DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Company',
      DSH_DESKTOP_UNSIGNED: '0',
      DOWNLOAD_TEST_SECRET: 'secret',
      DOWNLOAD_PROD_SECRET: 'secret'
    },
    { cacheDir: '/tmp/dsh-cache' }
  )
  assert.equal(env.APPLE_API_KEY, undefined)
  assert.equal(env.CSC_LINK, undefined)
  assert.equal(env.WIN_CSC_LINK, undefined)
  assert.equal(env.DSH_DESKTOP_MACOS_SIGNING_IDENTITY, undefined)
  assert.equal(env.DSH_DESKTOP_UNSIGNED, undefined)
  assert.equal(env.DOWNLOAD_TEST_SECRET, undefined)
  assert.equal(env.DOWNLOAD_PROD_SECRET, undefined)
  assert.equal(env.CI, '1')
  assert.equal(env.DSH_TELEMETRY_DISABLED, '1')
  assert.equal(env.CSC_IDENTITY_AUTO_DISCOVERY, 'false')
  assert.equal(env.DSH_DESKTOP_PACKAGE_CACHE_DIR, '/tmp/dsh-cache')
  assert.throws(() => buildSanitizedEnv({}, { cacheDir: 'relative/cache' }))

  const asset = `DeepSeek-Harness-${version}-mac-x64.zip`
  const manifest = buildManifest({
    version,
    tag,
    commit,
    repo,
    releaseTag,
    asset,
    sha256: 'a'.repeat(64),
    size: 380000000,
    builtAt: '2026-12-02T14:50:00.000Z'
  })
  assert.equal(manifest.app, 'dsh')
  assert.equal(manifest.channel, 'latest')
  assert.equal(manifest.bundle_id, BUNDLE_ID)
  assert.equal(manifest.app_name, APP_NAME)
  assert.equal(
    manifest.download_url,
    'https://github.com/moboview/macos-intel-builds/releases/download/dsh-v0.2.3-alpha.3/DeepSeek-Harness-0.2.3-alpha.3-mac-x64.zip'
  )

  console.log('[build-dsh] self-test passed')
}

function main() {
  const { values } = parseArgs({
    options: {
      upstream: { type: 'string' },
      tag: { type: 'string' },
      commit: { type: 'string' },
      version: { type: 'string' },
      'out-dir': { type: 'string' },
      repo: { type: 'string', default: 'moboview/macos-intel-builds' },
      'release-tag': { type: 'string' },
      'cache-dir': { type: 'string' },
      'self-test': { type: 'boolean', default: false }
    }
  })

  if (values['self-test']) {
    runSelfTest()
    return
  }

  if (process.platform !== 'darwin' || process.arch !== 'x64') {
    throw new Error(`Expected darwin-x64 host, got ${process.platform}-${process.arch}`)
  }

  const upstream = path.resolve(values.upstream || '')
  const tag = values.tag || ''
  const commit = values.commit || ''
  const version = values.version || (tag.startsWith('dsh-v') ? tag.slice('dsh-v'.length) : '')
  const repo = values.repo
  const releaseTag = values['release-tag'] || tag
  const outDir = path.resolve(values['out-dir'] || 'dist-release')
  const cacheDir = values['cache-dir'] ? path.resolve(values['cache-dir']) : undefined

  if (!values.upstream) {
    throw new Error('--upstream is required')
  }
  validateInputs({ tag, commit, version, releaseTag, repo })

  const rootPkg = JSON.parse(fs.readFileSync(path.join(upstream, 'package.json'), 'utf8'))
  const desktopDir = path.join(upstream, 'apps', 'desktop')
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(desktopDir, 'package.json'), 'utf8'))
  if (rootPkg.version !== version) {
    throw new Error(`Upstream root package.json version (${rootPkg.version}) does not match ${version}`)
  }
  if (desktopPkg.version !== version) {
    throw new Error(`Upstream apps/desktop/package.json version (${desktopPkg.version}) does not match ${version}`)
  }

  const env = buildSanitizedEnv(process.env, { cacheDir })
  run('pnpm', ['--filter', '@deepseek-ai/dsh-desktop', 'run', 'package:mac:x64:unsigned', '--', '--dir'], {
    cwd: upstream,
    env
  })

  const artifactsDir = path.join(desktopDir, '.desktop-build', 'targets', 'mac-x64', 'unsigned-artifacts')
  const appPath = findBuiltApp(artifactsDir)
  verifyBuiltApp(appPath, { version })

  fs.mkdirSync(outDir, { recursive: true })
  const asset = `DeepSeek-Harness-${version}-mac-x64.zip`
  const zipPath = path.join(outDir, asset)
  fs.rmSync(zipPath, { force: true })

  run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', appPath, zipPath])

  const sha256 = sha256File(zipPath)
  const size = fs.statSync(zipPath).size
  const builtAt = new Date().toISOString()

  fs.writeFileSync(path.join(outDir, `${asset}.sha256`), `${sha256}  ${asset}\n`, 'utf8')
  const manifest = buildManifest({
    version,
    tag,
    commit,
    repo,
    releaseTag,
    asset,
    sha256,
    size,
    builtAt
  })
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')

  console.log(`[build-dsh] packaged ${zipPath} (${size} bytes, sha256=${sha256})`)
}

main()
