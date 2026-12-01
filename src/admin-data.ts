import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, constants, copyFile, lstat, mkdir, open, readFile, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { configuredDatabase, display, existingFile, hasTable, OperatorError, primaryDatabase, withLocalReader } from './admin-operator.js'
import { operatorHome, protectWindowsPath } from './admin-key-file.js'
import { inspectOfflinePrimary, managementDatabasePath } from './api/http/admin/rbac-storage.js'
import { LocalSqliteProcessClient } from './storage/sqlite/local-process-client.js'

// Fixed file names are never taken from a manifest. Business files can be large: hash by streaming.
const mainFile='engine.db', adminFile=mainFile+'.admin.sqlite', manifestFile='manifest.json', names=[mainFile,adminFile] as const
const idPattern=/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[0-9a-f-]{36}$/
interface Stamp {bytes:number; sha256:string}
interface Manifest {format:'aether-db-pair/v1'; id:string; createdAt:string; files:Record<typeof names[number],Stamp>}
const command='node dist/admin-cli.js data'
const scope='范围：引擎主库和管理库。文件型会话、工作区及附件、配置、密钥文件与加密密钥需另行备份。'
const newId=()=>new Date().toISOString().replaceAll(':','-')+'-'+randomUUID()
async function rootFor(primary:string,area:'backups'|'restored') {
  const path=await realpath(primary).catch((err:NodeJS.ErrnoException)=>{if(err.code!=='ENOENT') throw err;return resolve(primary)})
  const id=createHash('sha256').update(process.platform==='win32'?path.toLowerCase():path).digest('hex').slice(0,24)
  return join(operatorHome(),area,id)
}
async function privateDir(base:string,id:string) {
  await mkdir(base,{recursive:true,mode:0o700})
  if (!(await lstat(base)).isDirectory()) throw new OperatorError('备份位置不是普通目录。')
  const dir=join(base,id);await mkdir(dir,{mode:0o700});try {await protectWindowsPath(dir,true)} catch(e){await rmdir(dir);throw e}return dir
}
async function discardIncomplete(dir:string) {
  // Only known database files in the new, exclusively allocated directory; never recursively remove anything.
  const artifacts=[...names,...names.flatMap(name=>[name+'-wal',name+'-shm']),manifestFile]
  for (const name of artifacts) await unlink(join(dir,name)).catch((e:NodeJS.ErrnoException)=>{if(e.code!=='ENOENT') throw e})
  await rmdir(dir)
}
async function stamp(path:string):Promise<Stamp> {
  const hash=createHash('sha256');let bytes=0
  for await(const chunk of createReadStream(path)){bytes+=chunk.length;hash.update(chunk)}
  return {bytes,sha256:hash.digest('hex')}
}
async function copyPrivate(from:string,to:string) {
  if (!await existingFile(from)) throw new OperatorError('数据文件缺失。')
  await copyFile(from,to,constants.COPYFILE_EXCL);await chmod(to,0o600)
  const handle=await open(to,'r+');try {await handle.sync()} finally {await handle.close()}
}
async function removeValidationArtifacts(dir:string) {
  for (const name of names.flatMap(value=>[value+'-wal',value+'-shm'])) await unlink(join(dir,name)).catch((e:NodeJS.ErrnoException)=>{if(e.code!=='ENOENT') throw e})
}
async function readManifest(dir:string):Promise<Manifest> {
  if (!(await lstat(dir)).isDirectory()) throw new OperatorError('备份来源必须是普通目录。')
  const file=join(dir,manifestFile), stat=await lstat(file)
  if (!stat.isFile() || stat.size>8192) throw new OperatorError('备份清单无效。')
  const m=JSON.parse(await readFile(file,'utf8')) as Manifest
  if (m?.format!=='aether-db-pair/v1' || typeof m.id!=='string' || !idPattern.test(m.id) || typeof m.createdAt!=='string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(m.createdAt) || !names.every(n=>Number.isSafeInteger(m.files?.[n]?.bytes) && m.files[n].bytes>0 && /^[a-f0-9]{64}$/.test(m.files[n].sha256))) throw new OperatorError('备份清单格式无效。')
  return m
}
async function snapshots(base:string) {
  let dirs
  try {dirs=await readdir(base,{withFileTypes:true})} catch(e){if ((e as NodeJS.ErrnoException).code==='ENOENT') return [];throw e}
  const result:{dir:string;manifest:Manifest}[]=[]
  for(const d of dirs.filter(d=>d.isDirectory() && idPattern.test(d.name)).sort((a,b)=>b.name.localeCompare(a.name))) {
    const dir=join(base,d.name);if (!await existingFile(join(dir,manifestFile))) continue // A crash before publication is not a backup.
    const manifest=await readManifest(dir);if (manifest.id!==d.name) throw new OperatorError('备份目录与清单不符。');result.push({dir,manifest})
  }
  return result
}
async function validatePair(dir:string) {
  for(const name of names) await withLocalReader(join(dir,name),async db=>{
    const rows=(await db.execute('PRAGMA quick_check')).rows
    if (rows.length!==1 || rows[0].quick_check!=='ok') throw new OperatorError('数据库完整性检查失败。')
    if(name===adminFile && (!await hasTable(db,'admin_members') || !await hasTable(db,'admin_credentials') || !await hasTable(db,'admin_audit'))) throw new OperatorError('备份中缺少管理库结构。')
  })
  await inspectOfflinePrimary(join(dir,mainFile))
}
async function walLength(file:string) {
  try {const s=await lstat(file+'-wal');if(!s.isFile()) throw new OperatorError('WAL 文件异常。');return s.size} catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT') return 0;throw e}
}
/** Checkpoint before taking BOTH write reservations. A writer racing either checkpoint leaves
 * a non-empty WAL: fail rather than copying a stale main file. Keep locks across both byte copies.
 * Unlike a SQL dump/VACUUM this preserves physical rowids as well as committed data. */
async function copyPair(main:string,side:string,dir:string) {
  const client=(p:string)=>new LocalSqliteProcessClient({url:'file:'+encodeURIComponent(p)}, {preserveJournalMode:true,busyTimeoutMs:2000,cacheKb:1024,mmapBytes:0})
  const admin=client(side), db=client(main)
  const busy=()=>new OperatorError('数据库仍有写入或长事务。请暂停写入或停止服务后重试；没有发布不完整备份。')
  try {
    for (const c of [admin,db]) if(Number((await c.execute('PRAGMA wal_checkpoint(TRUNCATE)')).rows[0]?.busy)!==0) throw busy()
    const a=await admin.transaction('write')
    try {const b=await db.transaction('write')
      try {
        if (await walLength(main) || await walLength(side)) throw busy()
        await copyPrivate(main,join(dir,mainFile));await copyPrivate(side,join(dir,adminFile))
      } finally {try{await b.rollback()}finally{b.close()}}
    } finally {try{await a.rollback()}finally{a.close()}}
  } catch(e){if (['SQLITE_BUSY','SQLITE_LOCKED'].includes((e as {code?:string}).code??'')) throw busy();throw e}
  finally {const closed=await Promise.all([admin.closeWithReceipt(),db.closeWithReceipt()]);if(closed.some(r=>!r.healthy)) throw new OperatorError('未确认释放备份连接。')}
}
export async function backupPair(primary:string):Promise<string> {
  await inspectOfflinePrimary(primary)
  const side=managementDatabasePath(primary)
  if (!await existingFile(side)) throw new OperatorError('此位置没有管理库。请核对当前实例；全新部署请先运行 admin setup。')
  const id=newId(),dir=await privateDir(await rootFor(primary,'backups'),id)
  try {
    await copyPair(primary,side,dir);await validatePair(dir);await removeValidationArtifacts(dir)
    const manifest:Manifest={format:'aether-db-pair/v1',id,createdAt:new Date().toISOString(),files:{[mainFile]:await stamp(join(dir,mainFile)),[adminFile]:await stamp(join(dir,adminFile))}}
    const m=await open(join(dir,manifestFile),'wx',0o600);try{await m.writeFile(JSON.stringify(manifest)+'\n');await m.sync()}finally{await m.close()}
    return dir
  } catch(e){await discardIncomplete(dir);throw e}
}
export async function restorePair(from:string,base:string):Promise<string> {
  const m=await readManifest(from),dir=await privateDir(base,newId())
  try {
    for(const name of names){const dest=join(dir,name);await copyPrivate(join(from,name),dest);const got=await stamp(dest),expected=m.files[name];if(got.bytes!==expected.bytes || got.sha256!==expected.sha256)throw new OperatorError('备份校验失败，未恢复。请检查备份来源或选择其他快照。')}
    await validatePair(dir);await removeValidationArtifacts(dir);return dir
  } catch(e){await discardIncomplete(dir);throw e}
}

export type DataAction='paths'|'backup'|'backups'|'restore'
export async function runData(action:DataAction,args:readonly string[]):Promise<number> {
  let data:string|undefined,from:string|undefined
  for(let i=0;i<args.length;i+=2){const flag=args[i],v=args[i+1];if(v?.trim()&&!v.startsWith('--')){if(flag==='--data'&&!data){data=v;continue}if(flag==='--from'&&!from&&action==='restore'){from=resolve(v);continue}}process.stderr.write('参数无效，见 --help。\n');return 2}
  try {
    const selected=await configuredDatabase(data)
    if(action==='paths') {
      const {resolveRuntimeLaunchConfig,resolveRuntimeWorkspaceRoot}=await import('./core/runtime-profile.js'),cfg=resolveRuntimeLaunchConfig({workspaceRoot:resolveRuntimeWorkspaceRoot()})
      for(const [name,value] of [['主库',selected],['管理库',selected+'.admin.sqlite'],['全局配置目录',cfg.storage.globalDir],['历史存储位置',cfg.storage.historyDataDir],['工作区',cfg.workspaceRoot],['私有密钥目录',cfg.storage.secretsDir],['数据库备份目录',await rootFor(selected,'backups')]]) process.stdout.write(`${name}：${display(value)}\n`)
      process.stdout.write(scope+' 不同工作区或外部卷请分别纳入部署备份。\n');return 0
    }
    if(action==='backup') {const dir=await backupPair(await primaryDatabase(data));process.stdout.write(`双库备份已完成并校验：${display(dir)}\n在线业务数据未删除；为生成一致快照，数据库已完成一次 WAL 检查点。\n${scope}\n请将备份另存至受控的异机存储。\n`);return 0}
    const base=await rootFor(selected,'backups'), rows=from?[]:await snapshots(base)
    if(action==='backups') {
      if(!rows.length) process.stdout.write(`当前实例尚无已完成的双库备份。创建：${command} backup\n`)
      for(const {dir,manifest:m} of rows) process.stdout.write(`${m.createdAt}\t${display(dir)}\n`)
      return 0
    }
    const source=from??rows[0]?.dir
    if(!source) throw new OperatorError(`未找到本实例的备份。如有异机备份，用 ${command} restore --from 指定其目录。`)
    const dir=await restorePair(source,await rootFor(selected,'restored'))
    process.stdout.write(`备份来源：${display(source)}\n双库已恢复并校验：${display(dir)}\n当前服务未切换、原数据库未被替换。验收副本后，先停止引擎，在原启动环境将实际主库路径指向 ${display(join(dir,mainFile))} 再启动；同目录管理库随主库使用。\n${scope}\n`);return 0
  } catch(error){process.stderr.write((error instanceof OperatorError ? error.message : '数据操作未完成。请检查引擎数据路径、可信备份清单、磁盘空间及目录权限。')+'\n');return 1}
}
