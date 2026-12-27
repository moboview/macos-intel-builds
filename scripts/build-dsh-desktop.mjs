#!/usr/bin/env node
/**
 * Build an unsigned x86_64 DeepSeek Harness desktop archive from an upstream
 * deepseek-ai/deepseek-harness tag checkout using official client branding,
 * staged official Apple-signed CUA helper binaries, and a generic app-update.yml
 * feed without mutating tracked upstream files.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const UPSTREAM_REPO = 'deepseek-ai/deepseek-harness'
const BUNDLE_ID = 'com.deepseek.harness'
const APP_NAME = 'DeepSeek Harness.app'
const EXECUTABLE_NAME = 'DeepSeek Harness'
const TAG_RE = /^dsh-v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/
const CUA_MACOS_PKG = '@deepseek-ai/dsh-cua-macos'
const CUA_REGISTRY_URL = 'https://registry.npmjs.org/@deepseek-ai/dsh-cua-macos'
const CUA_APP_NAME = 'DSH Computer Use.app'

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

export function buildUpdateFeedUrl(repo) {
  return `https://github.com/${repo}/releases/download/dsh-latest`
}

export function buildElectronUpdaterYml({ version, downloadUrl, sha512, size, releaseDate }) {
  if (!version || /[\r\n]/.test(version)) {
    throw new Error(`Invalid version for updater YAML: ${version}`)
  }
  if (!downloadUrl || !downloadUrl.startsWith('https://') || /[\r\n]/.test(downloadUrl)) {
    throw new Error(`Invalid downloadUrl for updater YAML: ${downloadUrl}`)
  }
  if (!sha512 || !/^[A-Za-z0-9+/=]+$/.test(sha512)) {
    throw new Error(`Invalid sha512 for updater YAML: ${sha512}`)
  }
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error(`Invalid size for updater YAML: ${size}`)
  }
  if (!releaseDate || /[\r\n']/.test(releaseDate)) {
    throw new Error(`Invalid releaseDate for updater YAML: ${releaseDate}`)
  }
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${downloadUrl}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
    `path: ${downloadUrl}`,
    `sha512: ${sha512}`,
    `releaseDate: '${releaseDate}'`,
    ''
  ].join('\n')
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

function hashFile(filePath, algorithm, encoding) {
  const hash = createHash(algorithm)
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
  return hash.digest(encoding)
}

function sha256File(filePath) {
  return hashFile(filePath, 'sha256', 'hex')
}

function sha512Base64File(filePath) {
  return hashFile(filePath, 'sha512', 'base64')
}

function readAsarEntry(asarPath, entryParts) {
  const buf = fs.readFileSync(asarPath)
  const headerSize = buf.readUInt32LE(12)
  const header = JSON.parse(buf.subarray(16, 16 + headerSize).toString('utf8'))
  const payloadOffset = 8 + buf.readUInt32LE(4)
  let node = header
  for (const part of entryParts) {
    if (!node?.files || !Object.hasOwn(node.files, part)) {
      throw new Error(`Missing ASAR entry ${entryParts.join('/')} in ${asarPath}`)
    }
    node = node.files[part]
  }
  if (node?.unpacked === true) {
    throw new Error(`Expected packed ASAR entry ${entryParts.join('/')} but found unpacked=true`)
  }
  if (typeof node?.offset !== 'string' || typeof node?.size !== 'number') {
    throw new Error(`ASAR entry ${entryParts.join('/')} is not a regular file in ${asarPath}`)
  }
  const start = payloadOffset + Number.parseInt(node.offset, 10)
  return buf.subarray(start, start + node.size).toString('utf8')
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'macos-intel-builds/1.0' },
    signal: AbortSignal.timeout(30_000)
  })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`)
  }
  return res.json()
}

async function downloadFile(url, destPath) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'macos-intel-builds/1.0' },
    signal: AbortSignal.timeout(120_000)
  })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`)
  }
  const buf = Buffer.from(await res.arrayBuffer())
  fs.writeFileSync(destPath, buf)
}

function cleanStagedCuaHelper(upstream) {
  const cuaPkgDir = path.join(upstream, 'packages', 'experimental', 'cua-macos')
  fs.rmSync(path.join(cuaPkgDir, 'native', 'bin'), { recursive: true, force: true })
  fs.rmSync(path.join(cuaPkgDir, 'cua-helper.json'), { force: true })
}

/**
 * Fetch DeepSeek's Apple-signed and notarized CUA helper payload from the public npm
 * registry and verify/stage it via upstream's sourceDigest-checked scripts/cua-helper/stage.ts.
 */
async function stageOfficialCuaHelper(upstream, version, env) {
  const metadata = await fetchJson(CUA_REGISTRY_URL)
  const versions = metadata?.versions && typeof metadata.versions === 'object' ? metadata.versions : {}
  const distTags = metadata?.['dist-tags'] && typeof metadata['dist-tags'] === 'object' ? metadata['dist-tags'] : {}

  const candidates = []
  const seen = new Set()
  const addCandidate = (ver) => {
    if (typeof ver !== 'string' || ver === '' || seen.has(ver)) return
    if (!Object.hasOwn(versions, ver)) return
    seen.add(ver)
    candidates.push(ver)
  }

  addCandidate(version)
  for (const tagName of ['alpha', 'latest', 'next']) {
    addCandidate(distTags[tagName])
  }
  const allVersions = Object.keys(versions)
  for (const ver of allVersions.slice(-3).reverse()) {
    addCandidate(ver)
  }

  if (candidates.length === 0) {
    throw new Error(`No candidate versions found in npm metadata for ${CUA_MACOS_PKG}`)
  }

  cleanStagedCuaHelper(upstream)
  const failures = []

  for (const candidateVer of candidates) {
    const verMeta = versions[candidateVer]
    const tarballUrl = verMeta?.dist?.tarball
    const integrity = verMeta?.dist?.integrity
    if (typeof tarballUrl !== 'string' || !tarballUrl.startsWith('https://registry.npmjs.org/')) {
      failures.push(`${candidateVer}: invalid tarball URL ${String(tarballUrl)}`)
      continue
    }
    if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) {
      failures.push(`${candidateVer}: missing sha512 dist.integrity (${String(integrity)})`)
      continue
    }

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cua-helper-'))
    try {
      const tgzPath = path.join(tmpRoot, 'pkg.tgz')
      const extractDir = path.join(tmpRoot, 'extracted')
      fs.mkdirSync(extractDir, { recursive: true })

      await downloadFile(tarballUrl, tgzPath)
      const actualIntegrity = `sha512-${sha512Base64File(tgzPath)}`
      if (actualIntegrity !== integrity) {
        failures.push(`${candidateVer}: integrity mismatch (expected ${integrity}, got ${actualIntegrity})`)
        continue
      }

      execFileSync('/usr/bin/tar', ['-xzf', tgzPath, '-C', extractDir], { stdio: 'inherit' })
      const packageDir = path.join(extractDir, 'package')
      if (!fs.existsSync(path.join(packageDir, 'cua-helper.json'))) {
        failures.push(`${candidateVer}: tarball lacks cua-helper.json`)
        continue
      }

      cleanStagedCuaHelper(upstream)
      const stageRes = spawnSync('pnpm', ['exec', 'tsx', 'scripts/cua-helper/stage.ts', '--from', packageDir], {
        cwd: upstream,
        env,
        encoding: 'utf8'
      })
      if (stageRes.status === 0) {
        if (stageRes.stdout) process.stdout.write(stageRes.stdout)
        const gitDirty = capture('git', ['-C', upstream, 'status', '--porcelain', '--untracked-files=normal'])
        if (gitDirty !== '') {
          throw new Error(`Staging CUA helper left dirty git status in ${upstream}:\n${gitDirty}`)
        }
        console.log(`[build-dsh] staged official CUA helper from ${CUA_MACOS_PKG}@${candidateVer}`)
        return
      }

      const reason = (stageRes.stderr || stageRes.stdout || `exit ${stageRes.status}`).trim()
      failures.push(`${candidateVer}: ${reason}`)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  }

  throw new Error(
    `No published ${CUA_MACOS_PKG} package matched upstream CUA helper sourceDigest:\n  - ${failures.join('\n  - ')}`
  )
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

function verifyBuiltApp(appPath, { version, updateFeedUrl }) {
  const executable = path.join(appPath, 'Contents', 'MacOS', EXECUTABLE_NAME)
  const infoPlist = path.join(appPath, 'Contents', 'Info.plist')
  const appAsar = path.join(appPath, 'Contents', 'Resources', 'app.asar')
  const runtimeVersions = path.join(appPath, 'Contents', 'Resources', 'runtime', 'versions.json')
  const appUpdateYmlPath = path.join(appPath, 'Contents', 'Resources', 'app-update.yml')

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

  if (!fs.existsSync(appUpdateYmlPath)) {
    throw new Error(`Missing packaged app-update.yml at ${appUpdateYmlPath}`)
  }
  const appUpdateYml = fs.readFileSync(appUpdateYmlPath, 'utf8')
  for (const expectedFragment of [
    'provider: generic',
    `url: ${updateFeedUrl}`,
    'channel: stable',
    'updaterCacheDirName:'
  ]) {
    if (!appUpdateYml.includes(expectedFragment)) {
      throw new Error(`app-update.yml missing ${JSON.stringify(expectedFragment)}:\n${appUpdateYml}`)
    }
  }

  const cuaBinRoot = path.join(
    appPath,
    'Contents',
    'Resources',
    'app.asar.unpacked',
    'dsh',
    'node_modules',
    '@deepseek-ai',
    'dsh-cua-macos',
    'native',
    'bin',
    'darwin-x64'
  )
  const cuaCurrentPath = path.join(cuaBinRoot, 'current.json')
  if (!fs.existsSync(cuaCurrentPath)) {
    throw new Error(`Missing unpacked CUA current.json at ${cuaCurrentPath}`)
  }
  const cuaCurrent = JSON.parse(fs.readFileSync(cuaCurrentPath, 'utf8'))
  if (typeof cuaCurrent?.bundle !== 'string' || !/^[a-f0-9]{64}$/.test(cuaCurrent.bundle)) {
    throw new Error(`Invalid CUA current.json payload: ${JSON.stringify(cuaCurrent)}`)
  }
  const cuaAppPath = path.join(cuaBinRoot, cuaCurrent.bundle, CUA_APP_NAME)
  const cuaNativeBin = path.join(cuaAppPath, 'Contents', 'MacOS', 'dsh-cua-native')
  if (!fs.existsSync(cuaNativeBin)) {
    throw new Error(`Missing unpacked CUA native binary at ${cuaNativeBin}`)
  }
  const cuaArchOut = capture('/usr/bin/file', [cuaNativeBin])
  if (!cuaArchOut.includes('x86_64')) {
    throw new Error(`Unpacked CUA native binary is not x86_64: ${cuaArchOut}`)
  }
  const cuaSignRes = spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', cuaAppPath], { encoding: 'utf8' })
  if (cuaSignRes.status !== 0) {
    throw new Error(
      `CUA helper codesign verification failed for ${cuaAppPath}: ${(cuaSignRes.stderr || cuaSignRes.stdout || '').trim()}`
    )
  }

  const clientLayoutJs = readAsarEntry(appAsar, [
    'dsh',
    'node_modules',
    '@deepseek-ai',
    'dsh-client-ui-layout',
    'lib',
    'client.js'
  ])
  if (clientLayoutJs.includes('{}.DSH_CLIENT_TITLE')) {
    throw new Error('Bundled dsh-client-ui-layout still contains unreplaced {}.DSH_CLIENT_TITLE (local build profile)')
  }
  if (!/["'`]DeepSeek Harness["'`]/.test(clientLayoutJs)) {
    throw new Error('Bundled dsh-client-ui-layout does not contain official "DeepSeek Harness" title')
  }

  const signRes = spawnSync('/usr/bin/codesign', ['--verify', appPath], { encoding: 'utf8' })
  if (signRes.status !== 0) {
    throw new Error(
      `Outer app codesign verification failed for ${appPath} (exit=${String(signRes.status)}): ${(signRes.stderr || signRes.stdout || '').trim()}`
    )
  }

  console.log(
    `[build-dsh] verified ${appPath}: arch=x86_64 version=${shortVersion} bundleId=${bundleId} branding=official appUpdate=present cuaHelper=signed(${cuaCurrent.bundle.slice(0, 12)}) codesign=valid`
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

  const feedUrl = buildUpdateFeedUrl(repo)
  assert.equal(feedUrl, 'https://github.com/moboview/macos-intel-builds/releases/download/dsh-latest')

  const asset = `DeepSeek-Harness-${version}-mac-x64.zip`
  const builtAt = '2026-12-02T14:50:00.000Z'
  const manifest = buildManifest({
    version,
    tag,
    commit,
    repo,
    releaseTag,
    asset,
    sha256: 'a'.repeat(64),
    size: 380000000,
    builtAt
  })
  assert.equal(manifest.app, 'dsh')
  assert.equal(manifest.channel, 'latest')
  assert.equal(manifest.bundle_id, BUNDLE_ID)
  assert.equal(manifest.app_name, APP_NAME)
  assert.equal(
    manifest.download_url,
    'https://github.com/moboview/macos-intel-builds/releases/download/dsh-v0.2.3-alpha.3/DeepSeek-Harness-0.2.3-alpha.3-mac-x64.zip'
  )

  const sampleSha512 = 'YWJjZGVmMTIzNDU2'
  const yml = buildElectronUpdaterYml({
    version,
    downloadUrl: manifest.download_url,
    sha512: sampleSha512,
    size: 380000000,
    releaseDate: builtAt
  })
  assert.ok(yml.includes(`version: ${version}\n`))
  assert.ok(yml.includes(`  - url: ${manifest.download_url}\n`))
  assert.ok(yml.includes(`    sha512: ${sampleSha512}\n`))
  assert.ok(yml.includes('    size: 380000000\n'))
  assert.ok(yml.includes(`path: ${manifest.download_url}\n`))
  assert.ok(yml.includes(`sha512: ${sampleSha512}\n`))
  assert.ok(yml.includes(`releaseDate: '${builtAt}'\n`))
  assert.throws(() =>
    buildElectronUpdaterYml({
      version,
      downloadUrl: 'http://insecure.example/test.zip',
      sha512: sampleSha512,
      size: 100,
      releaseDate: builtAt
    })
  )

  console.log('[build-dsh] self-test passed')
}

async function main() {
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

  const baseEnv = buildSanitizedEnv(process.env, { cacheDir })
  const buildEnv = {
    ...baseEnv,
    DSH_DESKTOP_APP_ID: BUNDLE_ID,
    DSH_DESKTOP_UNSIGNED: '1',
    DSH_DESKTOP_BUILD_VERSION: version,
    DSH_DESKTOP_BUILD_COMMIT: commit,
    DSH_DESKTOP_BUILD_DIRTY: '0'
  }
  const targetEnv = {
    ...buildEnv,
    DSH_DESKTOP_MACOS_SKIP_NOTARIZATION: '0',
    DSH_DESKTOP_TARGET_PLATFORM: 'darwin',
    DSH_DESKTOP_TARGET_ARCH: 'x64'
  }

  const targetRoot = path.join(desktopDir, '.desktop-build', 'targets', 'mac-x64')
  const packedDsh = path.join(targetRoot, 'packed', 'dsh')
  const packedVendor = path.join(targetRoot, 'packed', 'vendor')
  const packedLandlock = path.join(targetRoot, 'packed', 'landlock')
  const artifactsDir = path.join(targetRoot, 'unsigned-artifacts')
  const updateFeedUrl = buildUpdateFeedUrl(repo)

  await stageOfficialCuaHelper(upstream, version, buildEnv)

  run('pnpm', ['run', 'build:official'], { cwd: upstream, env: { ...buildEnv, DSH_SKIP_CUA_HELPER_BUILD: '1' } })
  run('pnpm', ['run', 'build:native', '--arch', 'x64'], { cwd: desktopDir, env: buildEnv })
  run('pnpm', ['run', 'release:pack', '--family', 'dsh', '--out', packedDsh, '--concurrency', '4'], {
    cwd: upstream,
    env: buildEnv
  })
  run('pnpm', ['--dir', 'apps/desktop-host', 'pack', '--pack-destination', packedDsh], {
    cwd: upstream,
    env: buildEnv
  })
  run('pnpm', ['run', 'release:pack', '--family', 'vendor', '--out', packedVendor, '--concurrency', '4'], {
    cwd: upstream,
    env: buildEnv
  })

  fs.rmSync(packedLandlock, { recursive: true, force: true })
  fs.mkdirSync(packedLandlock, { recursive: true })
  run('pnpm', ['--dir', 'native/system', 'run', 'build:ts'], { cwd: upstream, env: buildEnv })
  run('pnpm', ['--dir', 'native/system/packages/entry', 'pack', '--pack-destination', packedLandlock], {
    cwd: upstream,
    env: buildEnv
  })

  run('pnpm', ['run', 'prepare:runtime'], { cwd: desktopDir, env: targetEnv })
  run('pnpm', ['run', 'prepare:packages'], { cwd: desktopDir, env: targetEnv })
  run('pnpm', ['run', 'prepare:dsh', '--defer-runtime-smoke'], { cwd: desktopDir, env: targetEnv })

  const ebConfigUrl = pathToFileURL(path.join(desktopDir, 'scripts', 'electron-builder-config.mjs')).href
  const macUpdaterConfigUrl = pathToFileURL(path.join(desktopDir, 'scripts', 'macos-app-update-config.mjs')).href
  const ebTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-eb-config-'))
  try {
    const tempConfigPath = path.join(ebTmp, 'electron-builder.intel.config.mjs')
    const configSource = [
      `import { createElectronBuilderConfig } from ${JSON.stringify(ebConfigUrl)}`,
      `import { writeMacOSAppUpdateConfig } from ${JSON.stringify(macUpdaterConfigUrl)}`,
      '',
      "const base = createElectronBuilderConfig(process.env, 'darwin', 'x64')",
      `const feed = { publicUrl: ${JSON.stringify(updateFeedUrl)}, channel: 'stable' }`,
      'const origAfterPack = base.afterPack',
      '',
      'export default {',
      '  ...base,',
      "  publish: [{ provider: 'generic', url: feed.publicUrl, channel: feed.channel }],",
      '  afterPack: async (context) => {',
      '    if (origAfterPack) await origAfterPack(context)',
      '    const resourcesDir = context.packager.getResourcesDir(context.appOutDir)',
      '    await writeMacOSAppUpdateConfig(resourcesDir, feed, context.packager.appInfo.updaterCacheDirName)',
      '  }',
      '}',
      ''
    ].join('\n')
    fs.writeFileSync(tempConfigPath, configSource, 'utf8')
    run(
      'pnpm',
      ['exec', 'electron-builder', '--config', tempConfigPath, '--mac', '--x64', '--publish', 'never', '--dir'],
      { cwd: desktopDir, env: targetEnv }
    )
  } finally {
    fs.rmSync(ebTmp, { recursive: true, force: true })
  }

  const maxSmokeAttempts = 3
  for (let attempt = 1; attempt <= maxSmokeAttempts; attempt++) {
    try {
      console.log(`[build-dsh] running smoke-packaged-runtime (attempt ${attempt}/${maxSmokeAttempts})`)
      run('pnpm', ['exec', 'tsx', 'scripts/smoke-packaged-runtime.ts', '--unsigned'], {
        cwd: desktopDir,
        env: targetEnv
      })
      break
    } catch (err) {
      if (attempt === maxSmokeAttempts) throw err
      console.warn(
        `[build-dsh] smoke-packaged-runtime attempt ${attempt}/${maxSmokeAttempts} failed; retrying in 3s...`
      )
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 3000))
    }
  }

  const appPath = findBuiltApp(artifactsDir)
  verifyBuiltApp(appPath, { version, updateFeedUrl })

  fs.mkdirSync(outDir, { recursive: true })
  const asset = `DeepSeek-Harness-${version}-mac-x64.zip`
  const zipPath = path.join(outDir, asset)
  fs.rmSync(zipPath, { force: true })

  run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', appPath, zipPath])

  const sha256 = sha256File(zipPath)
  const sha512 = sha512Base64File(zipPath)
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

  const updaterYml = buildElectronUpdaterYml({
    version,
    downloadUrl: manifest.download_url,
    sha512,
    size,
    releaseDate: builtAt
  })
  fs.writeFileSync(path.join(outDir, 'stable-mac.yml'), updaterYml, 'utf8')
  fs.writeFileSync(path.join(outDir, 'nightly-mac.yml'), updaterYml, 'utf8')

  console.log(`[build-dsh] packaged ${zipPath} (${size} bytes, sha256=${sha256})`)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err))
  process.exitCode = 1
})
