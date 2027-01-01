import { resolve } from 'node:path'
import type { ForgeConfig } from '@electron-forge/shared-types'
import checksums from 'electron/checksums.json'
import { productName } from './package.json'

const config: ForgeConfig = {
  packagerConfig: {
    name: productName,
    executableName: productName,
    icon: resolve(__dirname, 'assets/icon-ingeori/munni'),
    appBundleId: 'app.munni.terminal',
    // Validate cached Electron archives with the installed release's checksums.
    download: { checksums },
    // Keep the CLI, PTY helpers and detached server on the filesystem.
    asar: false,
    prune: false,
    ignore: [
      /^\/(?!package\.json$|bin(?:\/|$)|dist(?:\/|$)|skills(?:\/|$)|node_modules(?:\/|$))/,
      /^\/dist\/(?!runtime(?:\/|$)|renderer(?:\/|$))/,
      /^\/node_modules\/(?!(?:node-pty|ws)(?:\/|$))/,
      /^\/node_modules\/node-pty\/(?!package\.json$|LICENSE$|(?:lib|build|prebuilds)(?:\/|$))/,
      new RegExp(`^/node_modules/node-pty/prebuilds/(?!${process.platform}-${process.arch}(?:/|$))`),
    ],
    // Local ad hoc signatures have no Team ID for hardened library validation.
    osxSign: {
      identity: '-',
      identityValidation: false,
      preAutoEntitlements: false,
      optionsForFile: () => ({ hardenedRuntime: false }),
    },
  },
  // npm installs the Node-API build for the host, including its spawn helper.
  rebuildConfig: { ignoreModules: ['node-pty'] },
}

export default config
