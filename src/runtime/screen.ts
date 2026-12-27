import type { TerminalFrame, TerminalMouse, WaitKind } from '../shared/types'

export type ProgramStatus = 'idle' | 'working' | 'blocked' | 'done' | 'error' | 'clear'

export interface Screen {
  write(text: string, onStatus?: (state: ProgramStatus, app: string, kind?: WaitKind) => void): string
  title(): string
  snapshot(): string | undefined
  resize(cols: number, rows: number, cellWidth: number, cellHeight: number): string
  input(code: string, text: string, mods: number): string
  pointer(action: TerminalMouse['action'], button: TerminalMouse['button'], x: number, y: number, mods: number): string
  wheel(delta: number, x: number, y: number, mods: number): string
  frame(): TerminalFrame
  dispose(): void
}

export const { Screen }: { Screen: new (headless?: boolean) => Screen } = require('./vt.node')
