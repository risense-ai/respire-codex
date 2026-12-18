// 独立于插件执行。只读 Codex 会话元数据及归档回执，不提交记忆或更改钩子信任。
import { execFileSync, spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { keyOf } from '../lib/state.js'

const home = process.env.CODEX_HOME || join(homedir(), '.codex')
const expected = ['sessionStart', 'userPromptSubmit', 'preToolUse', 'stop']

/** 用当前桌面应用的真实钩子清单判定信任，不从开关或配置哈希猜测。 */
async function desktopHooks() {
  // 1. Windows 需跳过 PATH 中插件自己的 app-server，避免查错版本。
  const exe = process.platform === 'win32'
    ? execFileSync('where.exe', ['codex.exe'], { windowsHide: true, encoding: 'utf8' })
      .split(/\r?\n/).find(path => /WindowsApps\\OpenAI\.Codex_/i.test(path))
    : 'codex'
  if (!exe) throw new Error('未定位桌面版 Codex')
  const app = spawn(exe, ['app-server', '--listen', 'stdio://'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const timer = setTimeout(() => app.kill(), 25000)
  const lines = createInterface({ input: app.stdout })
  const send = request => app.stdin.write(JSON.stringify(request) + '\n')
  try {
    // 2. 只查询当前工作区，不加载或接管任何会话。
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'respire_audit', title: 'Respire audit', version: '1' }, capabilities: { experimentalApi: true } } })
    for await (const line of lines) {
      const reply = JSON.parse(line)
      if (reply.error) throw new Error('钩子清单读取失败')
      if (reply.id === 1) {
        send({ method: 'initialized', params: {} })
        send({ id: 2, method: 'hooks/list', params: { cwds: [process.cwd()] } })
      }
      if (reply.id === 2) return reply.result.data[0].hooks
    }
    throw new Error('桌面版未返回清单')
  } finally {
    clearTimeout(timer)
    lines.close()
    app.stdin.end()
    app.kill()
  }
}

/** 每个事件分别检查，任一失信或缺失都要提示，避免仅看启用开关。 */
export function hookAlerts(hooks) {
  const issues = []
  for (const event of expected) {
    const matches = hooks.filter(hook => hook.pluginId === 'respire@rsrsai' && hook.eventName === event)
    // 缺失与重复注册都无法可靠判断实际执行者，交由用户核对。
    if (matches.length !== 1) issues.push(event + ' 注册数 ' + matches.length)
    // 某个事件已关闭或签名有变就独立列出，其他事件的信任状态不能代替它。
    else if (!matches[0].enabled || matches[0].trustStatus !== 'trusted') {
      // 仅提示审核，不代为修改信任。
      issues.push(event + ' ' + (matches[0].enabled ? matches[0].trustStatus : '已关闭'))
    }
  }
  return issues
}

/** 无回执仅为待核。插件保留最近 32 回合，缺失可能是轮换，不能据此直接补写。 */
export function reviewReason(turn) {
  if (!turn) return '无回执，可能未触发或已轮换'
  // 用户显式跳过、敏感输入和内部续答不应自动转成补录请求。
  if (turn.continuation || turn.reminded) return
  // 旧版可能在前台确认存储；当前版本仍须检查实际归档回执。
  if (turn.stored && !turn.archive) return
  const a = turn.archive
  if (!a) return turn.ready ? '未见 Stop 回执' : '未进入归档，核对召回或跳过原因'
  // 超过检查宽限的后台运行、失败及未确认写入均先查库。
  if (a.status !== 'completed') return a.status === 'running' ? '归档仍在运行' : '结果未确认，先查库'
  // 明确请求保存却只做了读取或没有可存结果时，标出待核项，不能按成功处理。
  if (a.result === 'nothing-to-store' || a.result === 'read-only') {
    return turn.storePending ? '明确保存请求未写入，先核对原记录' : undefined
  }
  const checked = new Set(a.checkedRecords || [])
  if (a.result === 'already-stored' && checked.size) return
  // 新写入必须有逐个核对的 ID；即便有回执也不据此推断正文正确。
  if (a.result === 'stored' && a.records?.length && a.records.every(id => checked.has(id))) return
  return '回执缺少核验信息'
}

/** 扫描单个主会话的完成事件。只保留会话、回合、时间，丢弃原文和工具输出。 */
async function sessionGaps(file, start, end, gaps) {
  // 1. 跳过未发生变化的历史文件和子任务，避免重复计入并行工作。
  if ((await stat(file)).mtimeMs < start) return
  const input = createReadStream(file, { encoding: 'utf8' })
  const lines = createInterface({ input, crlfDelay: Infinity })
  let session, turns, began
  try {
    for await (const line of lines) {
      const head = line.slice(0, 240)
      if (head.includes('"type":"session_meta"')) {
        const meta = JSON.parse(line).payload
        if (meta.source?.subagent || meta.source === 'subagent' || meta.agent_role) return
        session = meta.id
        continue
      }
      // 2. 只检查区间内开始并结束的完整回合，排除中止或仍在进行的操作。
      if (!session || !head.includes('"type":"event_msg"') || !/"(task_started|task_complete|turn_aborted)"/.test(head)) continue
      const { timestamp, payload } = JSON.parse(line)
      const time = Date.parse(timestamp)
      if (payload.type === 'task_started') began = time >= start ? payload.turn_id : undefined
      if (payload.type === 'turn_aborted') began = undefined
      if (!began || payload.type !== 'task_complete' || payload.turn_id !== began || time > end) continue
      // 3. 每个会话只读一次对应文件。无文件也要保留缺口，不能误报全部正常。
      if (!turns) {
        const path = join(home, 'plugins', 'data', 'respire-rsrsai', 'sessions', keyOf(session) + '.json')
        const raw = await readFile(path, 'utf8').catch(error => {
          if (error.code === 'ENOENT') return '{}'
          throw error
        })
        turns = JSON.parse(raw).turns || {}
      }
      const reason = reviewReason(turns[keyOf(began)])
      // 同一会话和回合只列一次，不复制消息内容、凭据或记忆正文。
      if (reason) gaps.set(session + '/' + began, [timestamp, session, began, reason])
    }
  } finally {
    input.destroy()
  }
}

/** 查询指定区间，默认过去一天，给异步收尾保留至少十分钟。输出供本机筛查，禁止自动重放。 */
async function main() {
  // 1. 限制时间窗口，避免扫描尚在收尾的任务。
  const until = Date.now() - 600000
  const start = process.argv[2] ? Date.parse(process.argv[2]) : until - 86400000
  const end = process.argv[3] ? Math.min(until, Date.parse(process.argv[3])) : until
  if (!(start < end)) throw new Error('请使用含时区的起止时间')
  // 2. 插件失信时自身无法报警，必须由独立的桌面清单检查。
  const issues = await desktopHooks().then(hookAlerts, () => ['无法读取桌面钩子状态'])
  if (issues.length) console.log('请核对 /hooks 下的 Respire', issues.join('，'))
  else console.log('Respire 四个钩子已启用且已信任')
  // 3. 目录归属由 Codex 管理，新旧位置同时出现时按完整 ID 去重。
  const gaps = new Map()
  for (const dir of ['sessions', 'archived_sessions']) {
    const folder = join(home, dir)
    const files = await readdir(folder, { recursive: true }).catch(error => {
      if (dir === 'archived_sessions' && error.code === 'ENOENT') return []
      throw error
    })
    for (const path of files) {
      if (/^rollout-.*\.jsonl$/.test(path.split(/[\\/]/).at(-1))) await sessionGaps(join(folder, path), start, end, gaps)
    }
  }
  console.log('待核对的回合数', gaps.size, '（先查库，禁止自动补写）')
  for (const row of [...gaps.values()].sort()) console.log(row.join('\t'))
}

if (import.meta.main) await main()
