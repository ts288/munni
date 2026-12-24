import type { TerminalFrame } from '../shared/types'

export interface Screen {
  write(text: string): string
  title(): string
  snapshot(): string | undefined
  resize(cols: number, rows: number, cellWidth: number, cellHeight: number): string
  input(code: string, text: string, mods: number): string
  wheel(delta: number, x: number, y: number, mods: number): string
  frame(): TerminalFrame
  dispose(): void
}

export const { Screen }: { Screen: new (headless?: boolean) => Screen } = require('./vt.node')
