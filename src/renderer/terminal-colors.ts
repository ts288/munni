// The server sends resolved Ghostty RGB values, including for already open
// terminals. Let CSS switch existing lines without replaying or resetting a PTY.
// Zenbones Light with readable muted text.
// The resolved white value is also the terminal's default foreground.
const lightPalette = new Map<number, string>([
  [0x282c34, '#f0edec'], [0x1e1e2e, '#e8e4e2'], [0xf38ba8, '#a8334c'],
  [0xa6e3a1, '#4f6c31'], [0xf9e2af, '#944927'], [0x89b4fa, '#286486'],
  [0xcba6f7, '#88507d'], [0x94e2d5, '#3b8992'], [0xcdd6f4, '#2c363c'],
  [0x9399b2, '#4f5e68'], [0xff9eb6, '#94253e'], [0xb5edb1, '#3f5a22'],
  [0xffebc2, '#803d1c'], [0xa3c7ff, '#1d5573'], [0xdebaff, '#7b3b70'],
  [0xa6f0e4, '#2b747c'], [0xffffff, '#2c363c'],
])

// Match the panel's reading colors without recoloring ANSI backgrounds.
const lightText = new Map<number, string>([
  [0xffffff, 'var(--text)'], [0xcdd6f4, 'var(--text)'], [0x9399b2, 'var(--subtle)'],
])

export const inputSurface = 'light-dark(#e8e5e4, #30343c)'

// Codex reuses these two fills for the composer, history and permission
// dialogs. Match the background itself even on partial or off-cursor rows.
export function isInputBackground(rgb?: number) {
  return rgb === 0x41454c || rgb === 0x4a4d54
}

function reflectLightness(rgb: number) {
  const r = rgb >> 16, g = (rgb >> 8) & 255, b = rgb & 255
  // Reverse HSL lightness while preserving the hue of custom truecolor output.
  const delta = 255 - Math.max(r, g, b) - Math.min(r, g, b)
  return 'rgb(' + (r + delta) + ' ' + (g + delta) + ' ' + (b + delta) + ')'
}

export function terminalColor(rgb: number, role: 'foreground' | 'background' = 'foreground') {
  if (role === 'background' && isInputBackground(rgb)) return inputSurface
  const dark = '#' + rgb.toString(16).padStart(6, '0')
  const text = role === 'foreground' ? lightText.get(rgb) : undefined
  return 'light-dark(' + (text ?? lightPalette.get(rgb) ?? reflectLightness(rgb)) + ', ' + dark + ')'
}
