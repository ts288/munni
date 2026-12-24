import type { MunniApi } from '../shared/desktop-api'

declare global {
  interface Window { munni: MunniApi }
}
