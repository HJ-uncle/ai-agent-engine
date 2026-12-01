import { resolve } from 'node:path'
import { bootstrapCredential, type BootstrapResult } from './admin-bootstrap.js'
import { adminCommand, display, label, primaryDatabase, title, OperatorError } from './admin-operator.js'
import type { KeyFileName } from './admin-key-file.js'
import { readEngineListenAddress } from './server-listen.js'

export type ProvisionMode = 'setup' | 'owner' | 'tenant'
function report(kind: KeyFileName, result: BootstrapResult): boolean {
  if (result.state === 'blocked') {
    process.stdout.write(`${title[kind]}：未创建。本实例已有管理员记录，未验证到另一项管理员身份的有效备份，不能按首次部署补建。\n\n`)
    return false
  }
  const lines = [`${title[kind]}：${result.state === 'created' ? '已创建' : '已存在初始化记录（未修改账号和密钥）'}`]
  if (result.file) {
    if (process.stdin.isTTY && process.stdout.isTTY) lines.push(`${label[kind]}：${result.file.key}`)
    lines.push(`密钥文件：${display(result.file.path)}`)
  } else {
    lines.push('未找到与本实例匹配的本地备份；保存在其他位置的有效原件仍可登录。')
  }
  process.stdout.write(lines.join('\n')+'\n\n')
  return !!result.file
}

export function quickStart(owner: boolean, tenant: boolean, retryTenant = false): void {
  if (!owner && !tenant) {
    process.stderr.write(`下一步：已有原件可直接登录；如需恢复访问，在服务器终端执行 ${adminCommand} admin recover。首次创建命令不会替换密钥。\n`)
    return
  }
  const { host, port } = readEngineListenAddress()
  const loopback = ['0.0.0.0','127.0.0.1','localhost'].includes(host) ? '127.0.0.1' : ['::','::1'].includes(host) ? '[::1]' : undefined
  const url = loopback && port > 0 && port <= 65535 ? `（服务器本机：http://${loopback}:${port}/admin/）` : ''
  const key = owner ? label.admin : label['default-tenant-admin']
  const steps = [`登录后台：打开引擎启动日志中的「管理后台」地址${url}。把「${key}」粘贴到「管理员密钥」，点「连接」。仅在服务已配置时填写「实例令牌」；远程访问请用 HTTPS。`]
  if (tenant) steps.push('登录默认租户：在 Aether「设置 → 引擎管理」连接同一服务，再到「个人账号 → 登录已有账号」，把「默认租户 API Key」粘贴到「恢复码」。',
    '给新用户开户：在后台进入「租户与账号 → 一键创建租户」，只交付该用户自己的恢复凭证。')
  if (retryTenant) steps.push('默认租户尚未就绪。保留已生成的后台管理员密钥文件，处理上述问题后再运行同一条命令。')
  process.stdout.write('使用说明\n' + steps.map((step, i) => `${i + 1}. ${step}`).join('\n') + '\n请将管理员凭据分别备份到安全位置，不要分享终端截图。\n')
}

function parseOptions(mode: ProvisionMode, args: readonly string[]) {
  const values: {data?: string; out?: string; name?: string} = {}
  for (let i=0; i<args.length; i+=2) {
    const flag=args[i], value=args[i+1]
    if (!value?.trim() || value.startsWith('--')) return null
    if (flag==='--data' && !values.data) values.data=value
    else if (mode!=='setup' && flag==='--out' && !values.out) values.out=resolve(value)
    else if (mode==='owner' && flag==='--name' && !values.name) values.name=value
    else return null
  }
  return values
}

export async function runProvision(mode: ProvisionMode, args: readonly string[]): Promise<number> {
  const options = parseOptions(mode, args)
  if (!options) { process.stderr.write('参数无效。首次部署请运行 node dist/admin-cli.js admin setup；高级选项见 --help。\n'); return 2 }
  let owner = false, tenant = false, blocked = false, incomplete = false
  try {
    const primary = await primaryDatabase(options.data)
    if (mode !== 'tenant') {
      const result = await bootstrapCredential(primary, 'admin', options.out, options.name)
      owner = report('admin', result); blocked = result.state === 'blocked'; incomplete ||= result.state === 'blocked' || (result.state === 'existing' && !result.file)
    }
    if (mode !== 'owner') {
      const result = await bootstrapCredential(primary, 'default-tenant-admin', options.out)
      tenant = report('default-tenant-admin', result); blocked ||= result.state === 'blocked'; incomplete ||= result.state === 'blocked' || (result.state === 'existing' && !result.file)
    }
    if ((owner || tenant) && !(process.stdin.isTTY && process.stdout.isTTY)) process.stdout.write('当前输出不是交互终端，不显示密钥明文。请使用列出的私有文件。\n\n')
    if ((owner || tenant) && ((mode !== 'tenant' && !owner) || (mode !== 'owner' && !tenant))) process.stdout.write(`缺少另一项凭据的本地备份？在服务器终端执行 ${adminCommand} admin recover。\n`)
    quickStart(owner, tenant)
    return !blocked && !incomplete && (owner || tenant) ? 0 : 1
  } catch (error) {
    const partial = mode === 'setup' && owner
    const message = partial ? '后台管理员已就绪，但默认租户未完成。保留现有凭据，检查数据库与密钥目录权限后，再运行同一条命令即可继续。'
      : (error as NodeJS.ErrnoException)?.code === 'EEXIST' ? '输出文件已存在，本次没有覆盖。请使用新的 --out 文件名。'
      : error instanceof OperatorError ? error.message
      : '无法完成初始化。请先启动一次引擎，再在相同的安装目录和启动环境中执行，检查数据库与密钥目录权限；自定义数据库可用 --data 指定。'
    process.stderr.write(message+'\n')
    if (partial) quickStart(true, false, true)
    return 1
  }
}
