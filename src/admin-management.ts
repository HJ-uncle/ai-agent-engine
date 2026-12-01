import { createInterface } from 'node:readline'
import { adminCommand, display, existingFile, hasTable, label, OperatorError, primaryDatabase, title, withLocalReader, type Reader } from './admin-operator.js'
import { accessPlan, inventory, type Inventory, type Reissue } from './admin-inventory.js'
import type { KeyFile, KeyFileName } from './admin-key-file.js'
import { inspectOfflinePrimary, managementDatabasePath } from './api/http/admin/rbac-storage.js'
import { quickStart } from './admin-provision.js'
import { reissue } from './admin-reissue.js'

const kinds = ['admin','default-tenant-admin'] as const
const out = (line: string) => process.stdout.write(line+'\n')
const interactive = () => !!(process.stdin.isTTY && process.stdout.isTTY)
function answer(prompt: string): Promise<string> {
  if (!interactive()) return Promise.resolve('')
  const rl=createInterface({input:process.stdin,output:process.stdout})
  return new Promise(resolve => {
    rl.once('close',() => resolve('')); rl.once('SIGINT',() => rl.close())
    rl.question(prompt, value => {resolve(value.trim()); rl.close()})
  })
}
function showFile(kind:KeyFileName,file:KeyFile) {
  if (interactive()) out(`${label[kind]}：${file.key}`)
  out(`${title[kind]}密钥文件：${display(file.path)}`)
}
async function withInventory<T>(primary:string, work:(inv:Inventory,admin:Reader|undefined,main:Reader)=>Promise<T>) {
  await inspectOfflinePrimary(primary)
  return withLocalReader(primary, async main => {
    const file=managementDatabasePath(primary)
    const read=async (admin?:Reader) => work(await inventory(admin,main),admin,main)
    return await existingFile(file) ? withLocalReader(file,read) : read()
  })
}

export type OperatorAction = 'status'|'list'|'tenants'|'audit'|'show'|'recover'|'rotate'
interface Options {data?:string; member?:string; only?:KeyFileName; page:number}
function optionsFor(action:OperatorAction, args:readonly string[]):Options|undefined {
  const opts:Options={page:1}, seen=new Set<string>()
  for (let i=0;i<args.length;i++) {
    const flag=args[i]
    if (seen.has(flag)) return; seen.add(flag)
    if (['owner','tenant'].includes(flag) && ['recover','show','rotate'].includes(action) && !opts.only) { opts.only=flag==='owner'?'admin':'default-tenant-admin'; continue }
    const value=args[++i]; if (!value?.trim() || value.startsWith('--')) return
    if (flag==='--data') opts.data=value
    else if (flag==='--page' && ['list','tenants','audit'].includes(action) && /^[1-9]\d{0,6}$/.test(value)) opts.page=Number(value)
    else if (flag==='--member' && ['recover','rotate','show'].includes(action) && /^[\w.:-]{1,128}$/.test(value)) opts.member=value
    else return
  }
  if (opts.member && opts.only==='default-tenant-admin') return
  if (opts.member && action !== 'recover') opts.only='admin'
  if (action==='rotate' && !opts.only) return
  return opts
}

async function directory(action:'list'|'tenants'|'audit',db:Reader|undefined,page:number) {
  const table = {list:'admin_members',tenants:'users',audit:'admin_audit'}[action], size=50
  if (!db || !await hasTable(db,table)) {out('暂无记录。');return}
  const sql=action==='list' ? `SELECT m.id,m.name,r.name AS role,CASE m.enabled WHEN 1 THEN '启用' ELSE '停用' END AS state,
    (SELECT count(*) FROM admin_credentials c WHERE c.member_id=m.id AND c.revoked_at IS NULL) AS keys FROM admin_members m JOIN admin_roles r ON r.id=m.role_id ORDER BY m.id`
    : action==='tenants' ? `SELECT u.tenant_id,u.id,${await hasTable(db,'account_children') ? "CASE WHEN EXISTS(SELECT 1 FROM account_children c WHERE c.child_id=u.id) THEN '子账号' ELSE '主账号' END" : "'主账号'"} AS kind FROM users u ORDER BY u.tenant_id,u.id`
    : 'SELECT at,actor_name,action,outcome,reason,target_id FROM admin_audit ORDER BY id DESC'
  const r=await db.execute({sql:sql+' LIMIT ? OFFSET ?',args:[size+1,(page-1)*size]})
  out({list:'成员 ID\t姓名\t角色\t状态\t未撤销密钥数',tenants:'租户 ID\t账号 ID\t类型',audit:'时间\t操作者\t操作\t结果\t原因\t对象'}[action])
  for(const row of r.rows.slice(0,size)) out(r.columns.map(c=>display(row[c])).join('\t'))
  if (!r.rows.length) out('本页没有记录。')
  if (r.rows.length>size) out(`下一页：在本条命令末尾加 --page ${page+1}`)
}

export async function runManagement(action:OperatorAction, args:readonly string[]):Promise<number> {
  const opts=optionsFor(action,args)
  if (!opts) {process.stderr.write('参数无效。定期轮换请选择 admin rotate owner 或 admin rotate tenant；其他用法见 --help。\n');return 2}
  try {
    const primary=await primaryDatabase(opts.data), rotating=action==='rotate', writing=rotating||action==='recover'
    const state=await withInventory(primary,async (inv,admin,main) => {
      if (action==='list'||action==='tenants'||action==='audit') {await directory(action,action==='tenants'?main:admin,opts.page); return undefined}
      return inv
    })
    if (!state) return 0
    out(`引擎主库：${display(primary)}`)
    if (action==='status') out(`管理库：${display(managementDatabasePath(primary))}\n已启用的主管理员：${state.owners.length}`)
    const changes:Reissue[]=[], ready=new Set<KeyFileName>(); let selected=opts.member, skipped=false
    for (const kind of opts.only ? [opts.only] : kinds) {
      let plan=await accessPlan(state,kind,rotating,selected)
      if (plan.state==='choose' && writing && interactive()) {
        out('有多位主管理员，请选择本次操作的成员。其他成员不变。')
        plan.owners.forEach((o,i)=>out(`${i+1}. ${display(o.name)}（${display(o.id)}）`))
        const choice=await answer('成员序号（回车取消）：')
        if (!/^[1-9]\d*$/.test(choice) || !plan.owners[Number(choice)-1]) {out('已取消，未更改任何凭据。');return 1}
        selected=plan.owners[Number(choice)-1].id; plan=await accessPlan(state,kind,rotating,selected)
      }
      if (plan.state==='saved') {
        out(`${title[kind]}：已就绪，已匹配有效的本机备份。`); ready.add(kind)
        if (action!=='status') showFile(kind,plan.file)
      } else if (plan.state==='skip' || plan.state==='choose') {
        skipped=true;out(`${title[kind]}：${plan.state==='skip'?plan.reason:'有多位主管理员。运行 admin list 查看成员，恢复时可在终端选择。'}`)
      } else {
        changes.push(plan.change)
        if (!writing) out(`${title[kind]}：${plan.change.id===null?'没有已启用的主管理员':'账号存在，未找到有效的本机备份'}。`)
      }
    }
    if (!writing) {
      if (changes.length || skipped) out(`创建尚未初始化的账号：${adminCommand} admin setup\n已有账号丢失凭据：${adminCommand} admin recover`)
      return action==='show' && !ready.size ? 1 : 0
    }
    if (!changes.length) {out(ready.size?'已有可用凭据，无需重签。':'没有可重签的凭据。');return skipped?1:0}
    out('\n本次变更：')
    for(const c of changes) out(c.kind==='admin' ? c.id===null ? '• 创建一位新的应急主管理员；不启用任何已停用的成员。' : `• 后台成员「${display(c.name)}」(${display(c.id)})：签发新密钥，撤销该成员现有的 ${c.hashes.length} 把有效密钥。` : `• 默认租户 (${display(c.id)})：签发新的 API Key${c.hashes.length?'，原 API Key 将失效':''}。现有独立登录会话不变。`)
    out('不会删除账号或业务数据，不影响其他成员和租户的凭据。')
    if (!interactive()) {out('未更改。请在服务器交互终端执行此命令并确认；不接受管道代答。');return 1}
    if (!/^(?:y|yes|是)$/i.test(await answer('确认执行以上变更？[y/N] '))) {out('已取消，未更改任何凭据。');return 1}
    for (const c of changes) {
      const file=await reissue(primary,c,rotating,c.kind==='admin'?selected:undefined)
      ready.add(c.kind);out(`${title[c.kind]}：已签发`);showFile(c.kind,file)
    }
    quickStart(ready.has('admin'),ready.has('default-tenant-admin'));return skipped?1:0
  } catch (error) {
    process.stderr.write((error instanceof OperatorError ? error.message : '操作未完成。请核对引擎启动环境、数据库及私有目录权限。')+`\n已签发的凭据不会因后续步骤失败而撤回；可运行 ${adminCommand} admin status 核对。\n`);return 1
  }
}
