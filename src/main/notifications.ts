import { randomUUID } from 'node:crypto'
import type { Notification as NativeNotification } from 'electron'
import type { ServerEvent } from '../shared/protocol'

type Notice = { title: string; body: string; paneId?: string }
const waitingTitle = '입력 또는 권한 승인 필요'

// A macOS click can arrive in another process. Only encode the opaque pane
// UUID and a unique delivery ID, never the workspace name or terminal output.
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const paneNotice = new RegExp('^munni[.](' + uuid + ')[.]' + uuid + '$')

export function notificationLaunch(info: unknown) {
  if (!info || typeof info !== 'object' || !('identifier' in info)) return
  if ('actionIdentifier' in info && (typeof info.actionIdentifier !== 'string' ||
      !info.actionIdentifier.endsWith('UNNotificationDefaultActionIdentifier'))) return
  const { identifier } = info
  if (typeof identifier === 'string' && paneNotice.test(identifier)) return { identifier }
}

export function terminalNotice(event: ServerEvent): Notice | undefined {
  if (event.event !== 'agent.state' && event.event !== 'shell.state') return
  const { state, paneId, workspace, name } = event
  if (state !== 'waiting' && state !== 'done' && state !== 'error') return
  const agent = event.event === 'agent.state' ? event.agent === 'codex' ? 'Codex' : 'Claude Code' : undefined
  return {
    paneId,
    title: state === 'waiting' ? waitingTitle : state === 'error' ? '에이전트 작업 실패' : agent ? '답변 완료' : '터미널 작업 완료',
    body: [workspace, agent, name].filter(Boolean).join(' · '),
  }
}

export class TerminalNotifications {
  // Retain the native objects for activation and asynchronous failure callbacks.
  private live = new Map<string, NativeNotification>()
  private restored = new Map<string, NativeNotification>()
  private activated = new Set<string>()
  private latest?: { id: string; title: string; at: number; result: string }

  constructor(private readonly Notification: typeof NativeNotification,
    private readonly activate: (paneId?: string) => void,
    private readonly report: (message: string) => void,
    private readonly mac = process.platform === 'darwin') {}

  receive(event: ServerEvent) {
    const notice = terminalNotice(event)
    if (!notice) return
    const id = this.mac && notice.paneId ? 'munni.' + notice.paneId + '.' + randomUUID() : randomUUID()
    const latest = { id, title: notice.title, at: Date.now(), result: '감지됨 · 전송 중' }
    this.latest = latest
    void this.send(notice, latest.id).then(result => { latest.result = result })
  }

  get status() {
    const item = this.latest
    if (!item) return '이번 실행에서 감지한 터미널 알림이 없어요.'
    return [new Date(item.at).toLocaleTimeString(), item.title, item.result].join(' · ')
  }

  async test(kind: unknown): Promise<string> {
    if (kind !== 'waiting' && kind !== 'done') throw new Error('Unknown notification type')
    return this.send({ title: kind === 'waiting' ? waitingTitle : '터미널 작업 완료',
      body: 'Munni · 테스트 알림' }, randomUUID())
  }

  openLaunch(info: unknown) {
    const launch = notificationLaunch(info)
    if (!launch) return false
    this.open(launch.identifier, paneNotice.exec(launch.identifier)![1])
    return true
  }

  private open(id: string, paneId?: string) {
    // A live click and a launch forwarded by another copy can describe one click.
    if (this.activated.has(id)) return
    this.activated.add(id)
    if (this.activated.size > 64) this.activated.delete(this.activated.values().next().value!)
    this.live.delete(id)
    this.restored.delete(id)
    this.activate(paneId)
  }

  async restore() {
    if (!this.mac || !this.Notification.isSupported()) return
    try { await this.history() }
    catch (error) { console.warn('Could not restore terminal notifications', error) }
  }

  private async history() {
    // Electron creates separate native objects when reading delivery receipts.
    // Any of them can receive the click, including after an app restart.
    const delivered = await this.Notification.getHistory()
    const restored = new Map<string, NativeNotification>()
    for (const notice of delivered) {
      const { id } = notice
      const paneId = paneNotice.exec(id)?.[1]
      if (!paneId || this.activated.has(id) || this.live.get(id) === notice) continue
      if (this.restored.get(id) !== notice) notice.once('click', () => this.open(id, paneId))
      restored.set(id, notice)
    }
    this.restored = restored
    return delivered
  }

  private async delivery(id: string) {
    if (!this.mac) return '시스템에 알림을 보냈어요.'
    // Electron's show event alone does not prove a banner was visible.
    try {
      for (const delay of [250, 750]) {
        await new Promise(resolve => setTimeout(resolve, delay))
        const delivered = await this.history()
        if (delivered.some(item => item.id === id)) {
          return 'macOS 알림 센터에서 수신을 확인했어요. 배너가 보이지 않으면 데스크탑 표시와 집중 모드를 확인해 주세요.'
        }
      }
    } catch (error) {
      console.warn('Could not verify notification delivery', error)
    }
    return '알림을 보냈지만 알림 센터에서 확인하지 못했어요. 시스템 설정 → 알림 → Munni를 확인해 주세요.'
  }

  private send({ title, body, paneId }: Notice, id: string): Promise<string> {
    return new Promise(resolve => {
      let settled = false
      const forget = () => { this.live.delete(id) }
      const timer = setTimeout(() => fail('알림 서비스 응답 시간 초과'), 15000)
      const fail = (reason: string) => {
        forget()
        clearTimeout(timer)
        if (settled) return
        settled = true
        const message = 'Munni 알림을 표시하지 못했어요 · ' + reason +
          (this.mac ? ' — 시스템 설정 → 알림 → Munni에서 알림 권한을 확인해 주세요.' : '')
        this.report(message)
        resolve(message)
      }
      try {
        if (!this.Notification.isSupported()) return fail('시스템 알림을 사용할 수 없어요.')
        const notice = new this.Notification({ id, title, body })
        this.live.set(id, notice)
        if (this.live.size > 64) this.live.delete(this.live.keys().next().value!)
        notice.once('failed', (_, error) => fail(error))
        notice.once('close', forget)
        notice.once('click', () => this.open(id, paneId))
        notice.once('show', () => {
          clearTimeout(timer)
          settled = true
          resolve(this.delivery(id))
        })
        notice.show()
      } catch (error) { fail(String(error)) }
    })
  }
}
