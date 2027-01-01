import { readFileSync } from 'node:fs'
import { writeJson } from '../runtime/json-file'
import type { QuickSettings, QuickPosition } from '../shared/quick'

export function validateQuickSettings(value: QuickSettings): QuickSettings {
  if ((value?.agent !== 'codex' && value?.agent !== 'claude') ||
    !['bottom-left', 'bottom-center', 'bottom-right'].includes(value.position)) {
    throw new Error('빠른 세션 설정을 확인해 주세요.')
  }
  return { agent: value.agent, position: value.position,
    ...(value.prediction === true ? { prediction: true, shareDraft: value.shareDraft === true } : {}) }
}

export class QuickPreferences {
  value: QuickSettings = { agent: 'codex', position: 'bottom-center' }

  constructor(private file: string) {
    try { this.value = validateQuickSettings(JSON.parse(readFileSync(file, 'utf8'))) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Could not load quick settings', error)
    }
  }

  save(input: QuickSettings) {
    const next = validateQuickSettings(input)
    writeJson(this.file, next)
    return this.value = next
  }
}

// Electron display coordinates are already in device-independent pixels.
export function quickBounds(area: Electron.Rectangle, position: QuickPosition, size = { width: 460, height: 510 }) {
  const gap = Math.min(20, Math.floor(Math.min(area.width, area.height) / 4))
  const width = Math.min(size.width, area.width - 2 * gap)
  const height = Math.min(size.height, area.height - 2 * gap)
  const left = position === 'bottom-left' ? gap : position === 'bottom-right'
    ? area.width - width - gap : Math.round((area.width - width) / 2)
  return { x: area.x + left, y: area.y + area.height - gap - height, width, height }
}

// Kept by the desktop process across quick window lifetimes, never written to preferences.
export class QuickPlacement {
  private applied?: Electron.Rectangle
  private adjusted?: Electron.Rectangle
  private displayId?: number

  remember(bounds: Electron.Rectangle, displayId: number) {
    const last = this.applied
    if (last && last.x === bounds.x && last.y === bounds.y &&
        last.width === bounds.width && last.height === bounds.height) return
    this.applied = this.adjusted = bounds
    this.displayId = displayId
  }

  // Selecting a preset replaces the manual position but keeps the chosen size.
  usePreset() {
    this.displayId = undefined
  }

  bounds(area: Electron.Rectangle, position: QuickPosition, displays: Pick<Electron.Display, 'id' | 'workArea'>[]) {
    const saved = this.adjusted
    const pinned = displays.find(d => d.id === this.displayId)?.workArea
    if (saved && pinned) {
      // Keep a moved window reachable if the monitor's work area has shrunk.
      const width = Math.min(saved.width, pinned.width)
      const height = Math.min(saved.height, pinned.height)
      const x = Math.max(pinned.x, Math.min(saved.x, pinned.x + pinned.width - width))
      const y = Math.max(pinned.y, Math.min(saved.y, pinned.y + pinned.height - height))
      this.applied = { x, y, width, height }
    } else {
      this.applied = quickBounds(area, position, saved)
    }
    return this.applied
  }
}
