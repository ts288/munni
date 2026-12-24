import { buildVersion } from '../runtime/socket'
import type { ConnectionState, ServerSettings } from '../shared/types'

// Build IDs are content hashes. A mismatch only means the bundled server differs.
export function serverSettings({ status, serverBuild, error }: ConnectionState): ServerSettings {
  if (status !== 'connected' || !serverBuild) {
    const label = status === 'connecting' ? 'Connecting…' : status === 'disconnected' ? 'Disconnected' : 'Connected'
    return { message: 'Terminal server · ' + label, detail: error ?? 'Bundled build ' + buildVersion }
  }
  if (serverBuild === buildVersion) {
    return { message: 'Terminal server · Up to date', detail: 'Running build ' + serverBuild }
  }
  return {
    message: 'Terminal server · Update pending',
    detail: [
      'Running build ' + serverBuild,
      'Bundled build ' + buildVersion,
      '',
      'You can keep working. Some features require the bundled server.',
      '',
      'Stopping the server ends all sessions. Finish your work and quit Munni first. Then run npm run server:stop in the Munni project and reopen the app.',
    ].join('\n'),
  }
}
