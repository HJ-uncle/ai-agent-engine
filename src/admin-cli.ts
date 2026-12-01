import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { instanceTokenState } from './auth/instance-token.js'

const usage = `服务器管理：node dist/admin-cli.js <命令>（使用与引擎相同的服务账号、目录和启动环境）
  首次创建   admin setup                一次准备后台管理员和默认租户管理员，重跑不轮换
  日常查看   admin status / admin show   查看状态 / 在交互终端显示匹配的私有备份
             admin list / tenant list   管理成员 / 租户与账号目录
             admin audit                查看后台审计。以上三份目录可用 --page 翻页
  恢复访问   admin recover [owner|tenant]  只补缺少有效备份的凭据，先说明影响再确认
  定期换钥   admin rotate owner / admin rotate tenant   指定一种身份，确认后轮换
             多位后台主管理员可交互选择，或用 --member 指定成员 ID
  数据管理   data paths / data backup / data backups    查看存储位置 / 备份双库 / 列出备份
             data restore [--from <备份目录>]   校验并恢复到新目录，不覆盖原库
  兼容创建   admin create [--out <新私有文件>] [--name <姓名>] / tenant init [--out <新私有文件>]
  实例令牌   token status / token show / token generate   查看配置状态 / 明文显示 / 生成候选值
账号与数据库命令自动使用本实例；自定义主库可加 --data <主数据库>。实例令牌诊断不读取其他进程或桌面临时令牌。\n`
const managementActions = {status:'status',list:'list',audit:'audit',show:'show',recover:'recover',rotate:'rotate'} as const
const dataActions = {paths:'paths',backup:'backup',backups:'backups',restore:'restore'} as const

async function readStartupToken(): Promise<{ desktop: true } | { desktop: false; value: string | undefined }> {
  // Use main's .env parser, including its rule that an inherited empty value is authoritative.
  await import('./env.js')
  if (process.env.AETHER_DESKTOP_OWNED === '1') return { desktop: true }

  // Configuration diagnostics may contain fragments of a malformed secret file. The CLI
  // runs in its own process: disable logs and the pretty-printer before loading the reader.
  process.env.LOG_LEVEL = 'silent'
  process.env.NODE_ENV = 'production'
  const { loadAetherConfig, loadManagedConfig, applyAetherConfigToEnv } = await import('./core/aether-config.js')
  const { resolveRuntimeWorkspaceRoot } = await import('./core/runtime-profile.js')
  applyAetherConfigToEnv(loadAetherConfig(resolveRuntimeWorkspaceRoot()))
  // AETHER_INSTANCE_TOKEN is a TRUSTED_STARTUP_KEY: the server skips it during DB hydration.
  applyAetherConfigToEnv(loadManagedConfig(), true)
  return { desktop: false, value: process.env.AETHER_INSTANCE_TOKEN }
}

export async function runAdminCli(args: readonly string[]): Promise<number> {
  const [group, action, ...options] = args
  const mode = group === 'admin' ? (action === 'setup' ? 'setup' : action === 'create' ? 'owner' : null)
    : group === 'tenant' && action === 'init' ? 'tenant' : null
  const mgmt = group==='admin' && Object.hasOwn(managementActions,action) ? managementActions[action as keyof typeof managementActions]
    : group==='tenant' && action==='list' ? 'tenants' : undefined
  const data = group==='data' && Object.hasOwn(dataActions,action) ? dataActions[action as keyof typeof dataActions] : undefined
  if (['-h','--help','help'].includes(args.at(-1) ?? '') && (args.length === 1 || (['token','admin','tenant','data'].includes(group) && args.length === 2) || ((mode || mgmt || data) && options.length === 1))) {
    process.stdout.write(usage); return 0
  }
  if (mode) return (await import('./admin-provision.js')).runProvision(mode, options)
  if (mgmt) return (await import('./admin-management.js')).runManagement(mgmt,options)
  if (data) return (await import('./admin-data.js')).runData(data,options)
  if (args.length !== 2 || group !== 'token' || !['status', 'show', 'generate'].includes(action)) {
    process.stderr.write(usage) // Arguments may contain an accidentally pasted credential.
    return 2
  }
  try {
    if (action === 'generate') {
      process.stdout.write(randomBytes(32).toString('hex') + '\n')
      return 0
    }
    const config = await readStartupToken()
    if (config.desktop) {
      process.stderr.write('此命令仅用于独立部署。桌面内置引擎的临时令牌由桌面管理。\n')
      return 1
    }
    const state = instanceTokenState(config.value)
    if (action === 'status') {
      process.stdout.write(state + '\n')
      return 0
    }
    if (state !== 'configured' || config.value === undefined) {
      process.stderr.write(state === 'empty' ? '实例令牌已设置为空，无法显示。\n' : '未设置实例令牌。\n')
      return 1
    }
    // Never allow configuration input to emit terminal controls or extra output lines.
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(config.value)) {
      process.stderr.write('实例令牌含有不能安全显示的控制字符；请在服务启动配置中更换。\n')
      return 1
    }
    process.stdout.write(config.value + '\n')
    return 0
  } catch {
    process.stderr.write('无法处理本地实例令牌，请检查此引擎的启动目录和配置。\n')
    return 1
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await runAdminCli(process.argv.slice(2))
}
