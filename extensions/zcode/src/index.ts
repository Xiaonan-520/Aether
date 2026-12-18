/**
 * gateway-extension-zcode — entrypoint.
 *
 * Boots the ZCode provider, ties it to the Extension Protocol HTTP server,
 * wires a health probe, and starts listening. Runs as a standalone process or
 * container; it has no knowledge of any Gateway Core.
 */
import { loadConfig } from './util/config.js'
import { Logger } from './util/logger.js'
import { Store } from './storage/store.js'
import { ZCodeProvider } from './provider/zcode/index.js'
import { AutoClaimRuntime } from './provider/zcode/claim/runtime.js'
import { createExtensionServer } from './server/router.js'
import { ActiveRequestRegistry } from './server/registry.js'

export interface App {
  server: import('node:http').Server
  provider: ZCodeProvider
  store: Store
  registry: ActiveRequestRegistry
  close: () => Promise<void>
}

export async function startApp(
  config = loadConfig(),
  overrides: { fetcher?: typeof fetch; store?: Store } = {},
): Promise<App> {
  const logger = new Logger(config.logLevel)
  const store = overrides.store
    ?? new Store(config.dataDir, process.env.EXTENSION_ENCRYPTION_KEY)
  const registry = new ActiveRequestRegistry()
  const provider = new ZCodeProvider({
    config,
    store,
    logger,
    fetcher: overrides.fetcher,
  })

  // Trial/weekend plans only become usable once claimed, and the campaign is
  // first-come-first-served — so claiming runs on a timer per account.
  const autoClaim = new AutoClaimRuntime({
    config,
    store,
    logger,
    getCaptchaToken: () => provider.getClaimCaptchaToken(),
    ...(overrides.fetcher ? { fetcher: overrides.fetcher } : {}),
  })
  provider.setAutoClaim(autoClaim)

  const server = createExtensionServer({
    config,
    logger,
    provider,
    registry,
    health: () => ({ status: 'healthy' }),
  })

  await new Promise<void>((resolve) => {
    server.listen(config.port, config.host, resolve)
  })
  logger.info('extension.started', {
    id: 'zcode',
    version: '1.0.0',
    port: config.port,
    host: config.host,
    data_dir: config.dataDir,
    auto_claim: config.autoClaim,
  })
  autoClaim.startAll()

  let closing: Promise<void> | null = null
  /** One idempotent shutdown path shared by signals and explicit close(). */
  const shutdown = (): Promise<void> => {
    if (closing) return closing
    closing = (async () => {
      // Stop the claim timers FIRST: a tick firing after the database closed
      // would keep backing off against a dead handle.
      autoClaim.stopAll()
      registry.abortAll()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await provider.shutdownCaptcha()
      store.close()
    })()
    return closing
  }

  const handleSignal = (): void => {
    void shutdown().finally(() => process.exit(0))
    // Hard deadline in case an in-flight stream never settles.
    setTimeout(() => process.exit(0), 3000).unref()
  }
  process.once('SIGINT', handleSignal)
  process.once('SIGTERM', handleSignal)

  return {
    server: server,
    provider: provider,
    store: store,
    registry: registry,
    close: shutdown,
  }
}

function isEntryPoint(): boolean {
  const arg = process.argv[1]
  if (!arg) return false
  try {
    const resolved = new URL(arg, `file://${process.cwd()}/`).href
    const self = new URL(import.meta.url).href
    return self === resolved || self === `file://${arg}`
  } catch {
    return false
  }
}
if (isEntryPoint()) {
  startApp().catch((error) => {
    console.error('failed to start extension:', error)
    process.exit(1)
  })
}
