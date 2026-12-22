import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DesktopCuaHelperError,
  invokeDesktopCuaHelper,
  PACKAGED_DESKTOP_CUA_SHA256,
  resetDesktopCuaHelperCache,
  resolveDesktopCuaHelper,
  runDesktopCuaSelfTest,
} from '../helper-client.js'

const isWin32 = process.platform === 'win32'
const CSC_PATH = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  resetDesktopCuaHelperCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup race on Windows.
    }
  }
})

describe.skipIf(!isWin32)('desktop CUA helper client (Windows)', () => {
  it('verifies packaged aether-desktop-cua.exe SHA-256 and runs self_test', async () => {
    const exePath = resolveDesktopCuaHelper()
    const digest = createHash('sha256').update(fs.readFileSync(exePath)).digest('hex')
    expect(digest).toBe(PACKAGED_DESKTOP_CUA_SHA256)

    const selfTest = await runDesktopCuaSelfTest()
    expect(selfTest.ok).toBe(true)
    expect(selfTest.protocolVersion).toBe(1)
    expect(selfTest.helper).toBe('aether-desktop-cua')
    expect(selfTest.inputStructSize).toBe(40)
    expect(selfTest.virtualScreen.width).toBeGreaterThan(0)
    expect(selfTest.virtualScreen.height).toBeGreaterThan(0)
    expect(Array.isArray(selfTest.monitors)).toBe(true)
    expect(selfTest.monitors.length).toBeGreaterThan(0)
  })

  it('throws DESKTOP_CUA_INTEGRITY_FAILED when binary is missing', () => {
    const dir = makeTempDir('aether-cua-missing-')
    const missingExe = path.join(dir, 'aether-desktop-cua.exe')

    expect(() => resolveDesktopCuaHelper({ executablePath: missingExe })).toThrowError(DesktopCuaHelperError)
    try {
      resolveDesktopCuaHelper({ executablePath: missingExe })
    } catch (error) {
      expect(error).toBeInstanceOf(DesktopCuaHelperError)
      expect((error as DesktopCuaHelperError).code).toBe('DESKTOP_CUA_INTEGRITY_FAILED')
    }
  })

  it('throws DESKTOP_CUA_INTEGRITY_FAILED when .sha256 checksum file is missing', () => {
    const dir = makeTempDir('aether-cua-nosha-')
    const exeCopy = path.join(dir, 'aether-desktop-cua.exe')
    fs.copyFileSync(resolveDesktopCuaHelper(), exeCopy)

    try {
      resolveDesktopCuaHelper({ executablePath: exeCopy })
      expect.unreachable('Should reject helper without .sha256 file')
    } catch (error) {
      expect(error).toBeInstanceOf(DesktopCuaHelperError)
      expect((error as DesktopCuaHelperError).code).toBe('DESKTOP_CUA_INTEGRITY_FAILED')
    }
  })

  it('throws DESKTOP_CUA_INTEGRITY_FAILED when helper binary is tampered by 1 byte', () => {
    const dir = makeTempDir('aether-cua-tampered-')
    const exeCopy = path.join(dir, 'aether-desktop-cua.exe')
    const shaCopy = path.join(dir, 'aether-desktop-cua.sha256')
    const bytes = Buffer.from(fs.readFileSync(resolveDesktopCuaHelper()))
    fs.writeFileSync(shaCopy, `${PACKAGED_DESKTOP_CUA_SHA256}  aether-desktop-cua.exe\n`, 'utf8')

    // Tamper the last byte of the binary
    bytes[bytes.length - 1] ^= 0xff
    fs.writeFileSync(exeCopy, bytes)

    try {
      resolveDesktopCuaHelper({ executablePath: exeCopy, sha256Path: shaCopy })
      expect.unreachable('Should reject tampered binary')
    } catch (error) {
      expect(error).toBeInstanceOf(DesktopCuaHelperError)
      expect((error as DesktopCuaHelperError).code).toBe('DESKTOP_CUA_INTEGRITY_FAILED')
    }
  })

  it('throws DESKTOP_CUA_INTEGRITY_FAILED when .sha256 file is malformed', () => {
    const dir = makeTempDir('aether-cua-badsha-')
    const exeCopy = path.join(dir, 'aether-desktop-cua.exe')
    const shaCopy = path.join(dir, 'aether-desktop-cua.sha256')
    fs.copyFileSync(resolveDesktopCuaHelper(), exeCopy)
    fs.writeFileSync(shaCopy, 'not-a-valid-sha256-digest\n', 'utf8')

    try {
      resolveDesktopCuaHelper({ executablePath: exeCopy, sha256Path: shaCopy })
      expect.unreachable('Should reject malformed checksum file')
    } catch (error) {
      expect(error).toBeInstanceOf(DesktopCuaHelperError)
      expect((error as DesktopCuaHelperError).code).toBe('DESKTOP_CUA_INTEGRITY_FAILED')
    }
  })

  it('rejects immediately with DESKTOP_CUA_ABORTED when AbortSignal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(
      invokeDesktopCuaHelper({ op: 'self_test' }, { signal: controller.signal }),
    ).rejects.toMatchObject({
      code: 'DESKTOP_CUA_ABORTED',
    })
  })

  it.skipIf(!fs.existsSync(CSC_PATH))(
    'kills a hanging helper on timeoutMs and on mid-flight AbortSignal',
    async () => {
      const dir = makeTempDir('aether-cua-sleep-')
      const srcPath = path.join(dir, 'sleep-helper.cs')
      const exePath = path.join(dir, 'sleep-helper.exe')
      const shaPath = path.join(dir, 'sleep-helper.sha256')

      fs.writeFileSync(
        srcPath,
        'using System.Threading; class P { static void Main() { Thread.Sleep(15000); } }\n',
        'utf8',
      )
      const compiled = spawnSync(
        CSC_PATH,
        ['/nologo', '/platform:x64', '/target:exe', `/out:${exePath}`, srcPath],
        { windowsHide: true },
      )
      expect(compiled.status).toBe(0)

      const digest = createHash('sha256').update(fs.readFileSync(exePath)).digest('hex')
      fs.writeFileSync(shaPath, `${digest}  sleep-helper.exe\n`, 'utf8')

      // 1. Timeout hard kill
      await expect(
        invokeDesktopCuaHelper(
          { op: 'self_test' },
          { executablePath: exePath, sha256Path: shaPath, timeoutMs: 120 },
        ),
      ).rejects.toMatchObject({
        code: 'DESKTOP_CUA_TIMEOUT',
      })

      // 2. Mid-flight AbortSignal hard kill
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 100)
      await expect(
        invokeDesktopCuaHelper(
          { op: 'self_test' },
          { executablePath: exePath, sha256Path: shaPath, timeoutMs: 5_000, signal: controller.signal },
        ),
      ).rejects.toMatchObject({
        code: 'DESKTOP_CUA_ABORTED',
      })
    },
  )
})
