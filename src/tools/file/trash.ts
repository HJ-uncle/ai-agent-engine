import { execFile } from 'node:child_process'

export interface TrashOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export interface BatchTrashItemResult {
  path: string
  ok: boolean
  error?: string
}

export const DEFAULT_TRASH_TIMEOUT_MS = 30_000
export const MAX_BATCH_TRASH_TIMEOUT_MS = 180_000

export function computeTrashTimeoutMs(count: number, override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.floor(override)
  }
  const safeCount = Math.max(1, Math.floor(count))
  return Math.min(MAX_BATCH_TRASH_TIMEOUT_MS, Math.max(DEFAULT_TRASH_TIMEOUT_MS, safeCount * 2_000))
}

/**
 * 把单个文件/目录移入操作系统回收站（不永久删除）。
 *
 * 为什么不引 npm 包：引擎是独立 Node 进程，没有 Electron 的 shell.trashItem；
 * 直接用系统自带命令实现，避免新增依赖。
 *
 * 失败时抛错，由调用方决定是否降级（本工具选择：回收站失败就直接失败，
 * 不静默退化成永久删除——避免「以为能找回，实际删没了」的误导）。
 */
export async function moveToSystemTrash(targetPath: string, options?: TrashOptions): Promise<void> {
  const results = await moveManyToSystemTrash([targetPath], options)
  const first = results[0]
  if (!first || !first.ok) {
    throw new Error(first?.error || `Failed to move to trash: ${targetPath}`)
  }
}

/**
 * 批量把多个文件/目录移入操作系统回收站（不永久删除）。
 * Windows 下单次启动一个 PowerShell 进程并通过 UTF-8 stdin JSON 传入路径列表，
 * 避免每删一个文件冷启动一次 PowerShell + 加载 .NET 程序集。
 */
export async function moveManyToSystemTrash(
  targetPaths: string[],
  options?: TrashOptions,
): Promise<BatchTrashItemResult[]> {
  if (targetPaths.length === 0) return []
  switch (process.platform) {
    case 'win32':
      return trashWindowsBatch(targetPaths, options)
    case 'darwin':
      return trashMacBatch(targetPaths, options)
    default:
      return trashLinuxBatch(targetPaths, options)
  }
}

const WINDOWS_BATCH_TRASH_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$utf8 = [System.Text.UTF8Encoding]::new($false)',
  '[Console]::OutputEncoding = $utf8',
  'Add-Type -AssemblyName Microsoft.VisualBasic',
  '$fs = [Microsoft.VisualBasic.FileIO.FileSystem]',
  '$reader = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)',
  '$raw = $reader.ReadToEnd()',
  '$reader.Dispose()',
  '$items = ConvertFrom-Json -InputObject $raw',
  'if ($null -eq $items) { $items = @() }',
  'elseif ($items -is [string]) { $items = @($items) }',
  '$results = foreach ($p in $items) {',
  '  $target = [string]$p',
  '  try {',
  '    $item = Get-Item -LiteralPath $target -Force',
  '    $isReparse = [bool]($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)',
  '    if ($item.PSIsContainer) {',
  '      if ($isReparse) {',
  '        [System.IO.Directory]::Delete($target, $false)',
  '      } else {',
  "        $fs::DeleteDirectory($target, 'OnlyErrorDialogs', 'SendToRecycleBin')",
  '      }',
  '    } else {',
  "      $fs::DeleteFile($target, 'OnlyErrorDialogs', 'SendToRecycleBin')",
  '    }',
  '    [pscustomobject]@{ path = $target; ok = $true; error = $null }',
  '  } catch {',
  '    [pscustomobject]@{ path = $target; ok = $false; error = $_.Exception.Message }',
  '  }',
  '}',
  'ConvertTo-Json -InputObject @($results) -Compress -Depth 3',
].join('\n')

// Windows：PowerShell + VisualBasic.FileIO.FileSystem（唯一原生「进回收站」的 API）。
// Remove-Item 是永久删除，不能用。FileSystem.DeleteFile/DeleteDirectory 的
// RecycleOption.SendToRecycleBin 会把路径进回收站。
async function trashWindowsBatch(targetPaths: string[], options?: TrashOptions): Promise<BatchTrashItemResult[]> {
  const timeoutMs = computeTrashTimeoutMs(targetPaths.length, options?.timeoutMs)
  const stdout = await run(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_BATCH_TRASH_SCRIPT],
    {
      stdin: JSON.stringify(targetPaths),
      timeoutMs,
      signal: options?.signal,
      maxBuffer: Math.max(1024 * 1024, targetPaths.length * 2048),
    },
  )
  const trimmed = stdout.trim()
  if (!trimmed) {
    throw new Error('Windows recycle bin helper returned empty output')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (err) {
    throw new Error(`Windows recycle bin helper returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`)
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  return targetPaths.map((targetPath, index) => {
    const row = rows[index] as { ok?: unknown; error?: unknown } | undefined
    if (!row || typeof row !== 'object') {
      return { path: targetPath, ok: false, error: 'Missing recycle bin result entry' }
    }
    return row.ok === true
      ? { path: targetPath, ok: true }
      : { path: targetPath, ok: false, error: typeof row.error === 'string' && row.error.trim() ? row.error.trim() : 'Failed to move to recycle bin' }
  })
}

// macOS：Finder 的 delete 语义就是进回收站（通过 argv 批量传入，避免每个文件启动一次 osascript）
async function trashMacBatch(targetPaths: string[], options?: TrashOptions): Promise<BatchTrashItemResult[]> {
  const timeoutMs = computeTrashTimeoutMs(targetPaths.length, options?.timeoutMs)
  if (targetPaths.length === 1) {
    const targetPath = targetPaths[0]
    try {
      const script = `tell application "Finder" to delete POSIX file "${targetPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
      await run('osascript', ['-e', script], { timeoutMs, signal: options?.signal })
      return [{ path: targetPath, ok: true }]
    } catch (err) {
      return [{ path: targetPath, ok: false, error: err instanceof Error ? err.message : String(err) }]
    }
  }
  const script = [
    'on run argv',
    '  set results to {}',
    '  tell application "Finder"',
    '    repeat with p in argv',
    '      try',
    '        delete POSIX file (p as text)',
    '        set end of results to "OK"',
    '      on error errMsg',
    '        set end of results to "ERR:" & errMsg',
    '      end try',
    '    end repeat',
    '  end tell',
    '  set AppleScript\'s text item delimiters to linefeed',
    '  return results as text',
    'end run',
  ].join('\n')
  const stdout = await run('osascript', ['-e', script, '--', ...targetPaths], {
    timeoutMs,
    signal: options?.signal,
    maxBuffer: Math.max(1024 * 1024, targetPaths.length * 1024),
  })
  const lines = stdout.replace(/\r\n/g, '\n').split('\n')
  return targetPaths.map((targetPath, index) => {
    const line = (lines[index] ?? '').trim()
    if (line === 'OK') return { path: targetPath, ok: true }
    return {
      path: targetPath,
      ok: false,
      error: line.startsWith('ERR:') ? line.slice(4).trim() || 'Finder delete failed' : 'Missing Finder trash result',
    }
  })
}

// Linux：优先 gio trash（支持一次传多个路径），失败时回退逐项报告精确错误或 gvfs-trash。
async function trashLinuxBatch(targetPaths: string[], options?: TrashOptions): Promise<BatchTrashItemResult[]> {
  const timeoutMs = computeTrashTimeoutMs(targetPaths.length, options?.timeoutMs)
  try {
    await run('gio', ['trash', '--', ...targetPaths], { timeoutMs, signal: options?.signal })
    return targetPaths.map(targetPath => ({ path: targetPath, ok: true }))
  } catch (err) {
    if (options?.signal?.aborted) throw err
    const useGvfs = err instanceof Error && /ENOENT|not found/i.test(err.message)
    if (useGvfs) {
      try {
        await run('gvfs-trash', ['--', ...targetPaths], { timeoutMs, signal: options?.signal })
        return targetPaths.map(targetPath => ({ path: targetPath, ok: true }))
      } catch (gvfsErr) {
        if (options?.signal?.aborted || targetPaths.length === 1) {
          return targetPaths.map(targetPath => ({
            path: targetPath,
            ok: false,
            error: gvfsErr instanceof Error ? gvfsErr.message : String(gvfsErr),
          }))
        }
      }
    } else if (targetPaths.length === 1) {
      return [{ path: targetPaths[0], ok: false, error: err instanceof Error ? err.message : String(err) }]
    }
    const perFileTimeout = computeTrashTimeoutMs(1, options?.timeoutMs)
    const command = useGvfs ? 'gvfs-trash' : 'gio'
    const results: BatchTrashItemResult[] = []
    for (const targetPath of targetPaths) {
      if (options?.signal?.aborted) {
        results.push({ path: targetPath, ok: false, error: 'Aborted' })
        continue
      }
      try {
        const args = command === 'gio' ? ['trash', '--', targetPath] : ['--', targetPath]
        await run(command, args, { timeoutMs: perFileTimeout, signal: options?.signal })
        results.push({ path: targetPath, ok: true })
      } catch (itemErr) {
        results.push({ path: targetPath, ok: false, error: itemErr instanceof Error ? itemErr.message : String(itemErr) })
      }
    }
    return results
  }
}

interface RunOptions {
  stdin?: string
  timeoutMs: number
  signal?: AbortSignal
  maxBuffer?: number
}

function run(command: string, args: string[], options: RunOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        windowsHide: true,
        timeout: options.timeoutMs,
        signal: options.signal,
        maxBuffer: options.maxBuffer ?? 1024 * 1024,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error) {
          if (error.name === 'AbortError') {
            reject(error)
            return
          }
          const timedOut = (error as NodeJS.ErrnoException & { killed?: boolean }).killed === true
            && (error as NodeJS.ErrnoException & { signal?: string }).signal !== undefined
            && !options.signal?.aborted
          if (timedOut) {
            reject(new Error(`Move to recycle bin timed out after ${options.timeoutMs}ms`))
            return
          }
          reject(new Error(stderr?.trim() || error.message))
          return
        }
        resolve(stdout)
      },
    )
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE when child exits early; execFile callback reports the exit error.
      })
      child.stdin.end(options.stdin, 'utf8')
    }
  })
}
