export interface TerminalOutput {
  sessionId: string
  sequence: number
  data: string
}

export interface ReplaySize {
  offset: number
  cols: number
  rows: number
}

export interface Attachment {
  sequence: number
  history: string
  historySizes?: ReplaySize[]
  cols: number
  rows: number
}

export type Connection = 'connecting' | 'connected' | 'disconnected'

export interface ConnectionState {
  status: Connection
  serverBuild?: string
  error?: string
}

export interface TextRun {
  text: string
  width: number
  fg: number
  bg: number
  flags: number
}

export interface TerminalFrame {
  lines: TextRun[][]
  x: number
  y: number
  cursor: boolean
  background: number
  total: number
  offset: number
}

export type TerminalInput =
  | { kind: 'key'; code: string; text: string; mods: number }
  | { kind: 'wheel'; delta: number; x: number; y: number; mods: number }

export type Theme = 'light' | 'dark'
export interface ServerSettings { message: string; detail: string; notification?: string }
