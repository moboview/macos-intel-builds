#!/usr/bin/env node
/**
 * Build an unsigned x86_64 Hermes Desktop (bootstrap shell) release archive
 * from an upstream NousResearch/hermes-agent tag checkout without mutating
 * tracked upstream files.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

const UPSTREAM_REPO = 'NousResearch/hermes-agent'
const BUNDLE_ID = 'com.nousresearch.hermes'

const VALID_CHANNELS = new Set(['stable', 'main'])

export function validateInputs({ channel = 'stable', tag, commit, version, releaseTag, repo }) {
  if (!VALID_CHANNELS.has(channel)) {
    throw new Error(`Invalid --channel (expected stable or main): ${channel}`)
  }
  if (!/^[0-9a-f]{40}$/.test(commit || '')) {
    throw new Error(`Invalid --commit (expected 40-char lowercase hex SHA): ${commit}`)
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo || '')) {
    throw new Error(`Invalid --repo (expected owner/repo): ${repo}`)
  }
  if (channel === 'stable') {
    if (!/^v\d+\.\d+\.\d+$/.test(tag || '')) {
      throw new Error(`Invalid --tag (expected vX.Y.Z): ${tag}`)
    }
    if (!/^\d+\.\d+\.\d+$/.test(version || '')) {
      throw new Error(`Invalid --version (expected X.Y.Z): ${version}`)
    }
    if (version !== tag.slice(1)) {
      throw new Error(`--version (${version}) must match --tag (${tag})`)
    }
    if (!/^hermes-v\d+\.\d+\.\d+$/.test(releaseTag || '')) {
      throw new Error(`Invalid --release-tag (expected hermes-vX.Y.Z): ${releaseTag}`)
    }
  } else {
    if (tag !== undefined && tag !== '') {
      throw new Error(`--tag must be empty when --channel=main (got ${tag})`)
    }
    if (!/^\d+\.\d+\.\d+-main\.[0-9a-f]{7,12}$/.test(version || '')) {
      throw new Error(`Invalid --version for main (expected X.Y.Z-main.<sha>): ${version}`)
    }
    if (!/^hermes-main-[0-9a-f]{7,12}$/.test(releaseTag || '')) {
      throw new Error(`Invalid --release-tag for main (expected hermes-main-<sha>): ${releaseTag}`)
    }
  }
}

export function buildSanitizedEnv(baseEnv, { channel = 'stable', commit, tag, version }) {
  const env = { ...baseEnv }
  for (const key of Object.keys(env)) {
    if (key.startsWith('APPLE_') || key.startsWith('CSC_')) {
      delete env[key]
    }
  }
  delete env.GITHUB_REF_NAME
  delete env.GITHUB_HEAD_REF
  delete env.HERMES_DESKTOP_VARIANT
  delete env.CLOUDFLARE_R2_PUBLIC_URL
  delete env.HERMES_PAYLOAD_TAG
  delete env.HERMES_PAYLOAD_VERSION
  delete env.HERMES_BUILD_COMMIT
  delete env._HERMES_CHANNEL_REQUEST_JSON

  env.CSC_IDENTITY_AUTO_DISCOVERY = 'false'
  env.GITHUB_SHA = commit
  env.HERMES_PAYLOAD_VERSION = version
  if (channel === 'stable' && tag) {
    env.HERMES_PAYLOAD_TAG = tag
  }
  env.CI = '1'
  return env
}

export function patchStampForExternalCi(stamp, { channel = 'stable', commit, version, tag }) {
  if (!stamp || typeof stamp !== 'object' || Array.isArray(stamp)) {
    throw new Error('install-stamp.json must be a JSON object')
  }
  if (stamp.commit !== commit) {
    throw new Error(`install-stamp commit mismatch: expected ${commit}, got ${stamp.commit}`)
  }
  if (stamp.dirty !== false) {
    throw new Error(`install-stamp dirty must be false, got ${stamp.dirty}`)
  }
  if (stamp.payload !== 'bootstrap') {
    throw new Error(`install-stamp payload must be bootstrap, got ${stamp.payload}`)
  }
  const expectedBase = channel === 'stable' ? version : version.split('-')[0]
  if (stamp.baseVersion !== expectedBase) {
    throw new Error(`install-stamp baseVersion mismatch: expected ${expectedBase}, got ${stamp.baseVersion}`)
  }
  if (stamp.displayVersion !== version) {
    throw new Error(`install-stamp displayVersion mismatch: expected ${version}, got ${stamp.displayVersion}`)
  }
  const expectedTag = channel === 'stable' ? tag : null
  if (stamp.tag !== expectedTag) {
    throw new Error(`install-stamp tag mismatch: expected ${expectedTag}, got ${stamp.tag}`)
  }

  return {
    ...stamp,
    branch: null,
    updateMechanism: 'external',
    distribution: 'intel-ci-release'
  }
}

export function buildManifest({ channel = 'stable', version, tag, commit, repo, releaseTag, asset, sha256, size, builtAt }) {
  return {
    schema: 1,
    app: 'hermes',
    channel,
    version,
    upstream_repo: UPSTREAM_REPO,
    upstream_tag: tag || null,
    release_tag: releaseTag,
    commit,
    arch: 'x64',
    bundle_id: BUNDLE_ID,
    asset,
    download_url: `https://github.com/${repo}/releases/download/${releaseTag}/${asset}`,
    sha256,
    size,
    built_at: builtAt
  }
}

function run(cmd, args, opts = {}) {
  console.log(`[build-hermes] + ${cmd} ${args.join(' ')}`)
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

function findNodeBindings(dir) {
  if (!fs.existsSync(dir)) return []
  const found = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      found.push(...findNodeBindings(full))
    } else if (entry.name.endsWith('.node')) {
      found.push(full)
    }
  }
  return found
}

function findBuiltApp(releaseDir) {
  const candidates = [
    path.join(releaseDir, 'mac', 'Hermes.app'),
    path.join(releaseDir, 'mac-x64', 'Hermes.app')
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error(`Could not locate built Hermes.app under ${releaseDir}`)
}

function verifyBuiltApp(appPath, { channel = 'stable', version, tag, commit }) {
  const executable = path.join(appPath, 'Contents', 'MacOS', 'Hermes')
  const infoPlist = path.join(appPath, 'Contents', 'Info.plist')
  const stampFile = path.join(appPath, 'Contents', 'Resources', 'install-stamp.json')
  const nodePtyDir = path.join(
    appPath,
    'Contents',
    'Resources',
    'app.asar.unpacked',
    'dist',
    'node_modules',
    'node-pty'
  )

  const fileOut = capture('file', [executable])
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

  const expectedTag = channel === 'stable' ? tag : null
  const packagedStamp = JSON.parse(fs.readFileSync(stampFile, 'utf8'))
  if (
    packagedStamp.commit !== commit ||
    packagedStamp.displayVersion !== version ||
    packagedStamp.tag !== expectedTag ||
    packagedStamp.updateMechanism !== 'external' ||
    packagedStamp.distribution !== 'intel-ci-release' ||
    packagedStamp.payload !== 'bootstrap'
  ) {
    throw new Error(`Packaged install-stamp.json failed validation: ${JSON.stringify(packagedStamp)}`)
  }

  const nodeBindings = findNodeBindings(nodePtyDir)
  if (nodeBindings.length === 0) {
    throw new Error(`No .node native bindings found under ${nodePtyDir}`)
  }

  console.log(
    `[build-hermes] verified ${appPath}: arch=x86_64 version=${shortVersion} bundleId=${bundleId} nodePty=${nodeBindings.length}`
  )
}

function runSelfTest() {
  const tag = 'v0.23.6'
  const version = '0.23.6'
  const commit = 'a6d60eda2aa6d0bf59189a79647ca8e35600a141'
  const repo = 'moboview/macos-intel-builds'
  const releaseTag = 'hermes-v0.23.6'

  validateInputs({ channel: 'stable', tag, commit, version, releaseTag, repo })

  assert.throws(() => validateInputs({ channel: 'beta', tag, commit, version, releaseTag, repo }))
  assert.throws(() => validateInputs({ channel: 'stable', tag: '0.23.6', commit, version, releaseTag, repo }))
  assert.throws(() => validateInputs({ channel: 'stable', tag, commit: 'abc', version, releaseTag, repo }))
  assert.throws(() => validateInputs({ channel: 'stable', tag, commit, version: '0.23.5', releaseTag, repo }))

  const env = buildSanitizedEnv(
    {
      PATH: '/usr/bin',
      CSC_LINK: 'secret',
      APPLE_API_KEY: 'secret',
      GITHUB_REF_NAME: 'main',
      GITHUB_HEAD_REF: 'feature',
      HERMES_DESKTOP_VARIANT: 'bundled',
      CLOUDFLARE_R2_PUBLIC_URL: 'https://example.com',
      HERMES_BUILD_COMMIT: commit,
      _HERMES_CHANNEL_REQUEST_JSON: '{}'
    },
    { channel: 'stable', commit, tag, version }
  )
  assert.equal(env.CSC_LINK, undefined)
  assert.equal(env.APPLE_API_KEY, undefined)
  assert.equal(env.GITHUB_REF_NAME, undefined)
  assert.equal(env.GITHUB_HEAD_REF, undefined)
  assert.equal(env.HERMES_DESKTOP_VARIANT, undefined)
  assert.equal(env.CLOUDFLARE_R2_PUBLIC_URL, undefined)
  assert.equal(env.HERMES_BUILD_COMMIT, undefined)
  assert.equal(env._HERMES_CHANNEL_REQUEST_JSON, undefined)
  assert.equal(env.CSC_IDENTITY_AUTO_DISCOVERY, 'false')
  assert.equal(env.GITHUB_SHA, commit)
  assert.equal(env.HERMES_PAYLOAD_TAG, tag)
  assert.equal(env.HERMES_PAYLOAD_VERSION, version)

  const patched = patchStampForExternalCi(
    {
      schemaVersion: 1,
      commit,
      branch: 'main',
      builtAt: '2026-12-02T12:00:00.000Z',
      dirty: false,
      source: 'ci',
      commitDate: null,
      baseVersion: version,
      displayVersion: version,
      distance: null,
      payload: 'bootstrap',
      distribution: 'desktop-app',
      updateMechanism: 'self',
      tag
    },
    { channel: 'stable', commit, version, tag }
  )
  assert.equal(patched.branch, null)
  assert.equal(patched.updateMechanism, 'external')
  assert.equal(patched.distribution, 'intel-ci-release')
  assert.equal(patched.commit, commit)

  const manifest = buildManifest({
    channel: 'stable',
    version,
    tag,
    commit,
    repo,
    releaseTag,
    asset: 'Hermes-0.23.6-mac-x64.zip',
    sha256: '0'.repeat(64),
    size: 12345,
    builtAt: '2026-12-02T12:00:00.000Z'
  })
  assert.equal(
    manifest.download_url,
    'https://github.com/moboview/macos-intel-builds/releases/download/hermes-v0.23.6/Hermes-0.23.6-mac-x64.zip'
  )
  assert.equal(manifest.channel, 'stable')
  assert.equal(manifest.release_tag, releaseTag)
  assert.equal(manifest.bundle_id, BUNDLE_ID)
  assert.equal(manifest.arch, 'x64')

  const mainCommit = 'db0a32df79f155f1e13002c5c5e78108cbd49fd7'
  const mainVersion = '0.23.6-main.db0a32d'
  const mainReleaseTag = 'hermes-main-db0a32d'

  validateInputs({
    channel: 'main',
    tag: '',
    commit: mainCommit,
    version: mainVersion,
    releaseTag: mainReleaseTag,
    repo
  })
  assert.throws(() =>
    validateInputs({
      channel: 'main',
      tag: 'v0.23.6',
      commit: mainCommit,
      version: mainVersion,
      releaseTag: mainReleaseTag,
      repo
    })
  )
  assert.throws(() =>
    validateInputs({
      channel: 'main',
      tag: '',
      commit: mainCommit,
      version: '0.23.6+main.db0a32d',
      releaseTag: mainReleaseTag,
      repo
    })
  )

  const mainEnv = buildSanitizedEnv(
    { PATH: '/usr/bin', HERMES_PAYLOAD_TAG: 'v0.23.6' },
    { channel: 'main', commit: mainCommit, tag: '', version: mainVersion }
  )
  assert.equal(mainEnv.HERMES_PAYLOAD_TAG, undefined)
  assert.equal(mainEnv.HERMES_PAYLOAD_VERSION, mainVersion)
  assert.equal(mainEnv.GITHUB_SHA, mainCommit)

  const mainPatched = patchStampForExternalCi(
    {
      schemaVersion: 1,
      commit: mainCommit,
      branch: 'main',
      builtAt: '2026-12-02T14:00:00.000Z',
      dirty: false,
      source: 'ci',
      commitDate: null,
      baseVersion: '0.23.6',
      displayVersion: mainVersion,
      distance: null,
      payload: 'bootstrap',
      distribution: 'desktop-app',
      updateMechanism: 'self',
      tag: null
    },
    { channel: 'main', commit: mainCommit, version: mainVersion, tag: '' }
  )
  assert.equal(mainPatched.branch, null)
  assert.equal(mainPatched.updateMechanism, 'external')
  assert.equal(mainPatched.distribution, 'intel-ci-release')
  assert.equal(mainPatched.tag, null)

  const mainManifest = buildManifest({
    channel: 'main',
    version: mainVersion,
    tag: '',
    commit: mainCommit,
    repo,
    releaseTag: mainReleaseTag,
    asset: `Hermes-${mainVersion}-mac-x64.zip`,
    sha256: '1'.repeat(64),
    size: 23456,
    builtAt: '2026-12-02T14:00:00.000Z'
  })
  assert.equal(mainManifest.channel, 'main')
  assert.equal(mainManifest.upstream_tag, null)
  assert.equal(mainManifest.release_tag, mainReleaseTag)
  assert.equal(
    mainManifest.download_url,
    'https://github.com/moboview/macos-intel-builds/releases/download/hermes-main-db0a32d/Hermes-0.23.6-main.db0a32d-mac-x64.zip'
  )

  console.log('[build-hermes] self-test passed')
}

function main() {
  const { values } = parseArgs({
    options: {
      upstream: { type: 'string' },
      channel: { type: 'string', default: 'stable' },
      tag: { type: 'string' },
      commit: { type: 'string' },
      version: { type: 'string' },
      'out-dir': { type: 'string' },
      repo: { type: 'string', default: 'moboview/macos-intel-builds' },
      'release-tag': { type: 'string' },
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
  const channel = values.channel || 'stable'
  const tag = values.tag || ''
  const commit = values.commit || ''
  const version = values.version || (channel === 'stable' && tag.startsWith('v') ? tag.slice(1) : '')
  const repo = values.repo
  const releaseTag =
    values['release-tag'] ||
    (channel === 'main' && /^[0-9a-f]{40}$/.test(commit) ? `hermes-main-${commit.slice(0, 7)}` : `hermes-${tag}`)
  const outDir = path.resolve(values['out-dir'] || 'dist-release')

  if (!values.upstream) {
    throw new Error('--upstream is required')
  }
  validateInputs({ channel, tag, commit, version, releaseTag, repo })

  const desktopDir = path.join(upstream, 'apps', 'desktop')
  if (!fs.existsSync(desktopDir)) {
    throw new Error(`Desktop directory not found at ${desktopDir}`)
  }

  const env = buildSanitizedEnv(process.env, { channel, commit, tag, version })

  run(process.execPath, [path.join(desktopDir, 'scripts', 'assert-root-install.mjs')], { cwd: desktopDir, env })
  const electronRuntimeScript = path.join(upstream, 'scripts', 'build', 'electron-runtime.mjs')
  if (fs.existsSync(electronRuntimeScript)) {
    run(process.execPath, [electronRuntimeScript, '--source', upstream], { cwd: upstream, env })
  }
  run(process.execPath, [path.join(desktopDir, 'scripts', 'write-build-stamp.mjs')], { cwd: desktopDir, env })

  const stampPath = path.join(desktopDir, 'build', 'install-stamp.json')
  const rawStamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'))
  const patchedStamp = patchStampForExternalCi(rawStamp, { channel, commit, version, tag })
  fs.writeFileSync(stampPath, JSON.stringify(patchedStamp, null, 2) + '\n', 'utf8')
  console.log('[build-hermes] patched build/install-stamp.json (updateMechanism=external, distribution=intel-ci-release)')

  run(process.execPath, [path.join(desktopDir, 'scripts', 'stage-native-deps.mjs')], { cwd: desktopDir, env })
  run(
    process.execPath,
    [
      path.join(upstream, 'scripts', 'build', 'desktop.mjs'),
      '--source',
      upstream,
      '--icons',
      upstream,
      '--stamp',
      stampPath,
      '--native-deps',
      path.join(desktopDir, 'build', 'native-deps'),
      '--out',
      path.join(desktopDir, 'dist')
    ],
    { cwd: desktopDir, env }
  )

  run(
    process.execPath,
    [
      path.join(desktopDir, 'scripts', 'run-electron-builder.mjs'),
      '--mac',
      '--x64',
      '--dir',
      '--publish',
      'never',
      `-c.extraMetadata.version=${version}`
    ],
    { cwd: desktopDir, env }
  )

  const appPath = findBuiltApp(path.join(desktopDir, 'release'))
  verifyBuiltApp(appPath, { channel, version, tag, commit })

  fs.mkdirSync(outDir, { recursive: true })
  const asset = `Hermes-${version}-mac-x64.zip`
  const zipPath = path.join(outDir, asset)
  fs.rmSync(zipPath, { force: true })

  run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', appPath, zipPath])

  const sha256 = sha256File(zipPath)
  const size = fs.statSync(zipPath).size
  const builtAt = new Date().toISOString()

  fs.writeFileSync(path.join(outDir, `${asset}.sha256`), `${sha256}  ${asset}\n`, 'utf8')
  const manifest = buildManifest({
    channel,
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

  console.log(`[build-hermes] packaged ${zipPath} (${size} bytes, sha256=${sha256})`)
}

main()
