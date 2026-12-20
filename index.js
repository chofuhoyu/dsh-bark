/**
 * Bark notifications for DeepSeek Harness: push a notification to the user's iPhone
 * when the Harness requires a human decision or a turn ends.
 *
 * Host half only; the settings page lives in `client.js`.
 */

import { resolveConfig } from './host/config.js'
import { createRoutes } from './host/http.js'
import { RelayBridge } from './host/relay.js'
import { BarkRuntime } from './host/runtime.js'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'bark'

/**
 * Install the notification runtime and its settings routes.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {object} rawConfig - row configuration from the profile patch.
 */
export function apply(ctx, rawConfig = {}) {
  const { config, warnings } = resolveConfig(rawConfig)
  for (const warning of warnings) ctx.logger.warn(`bark: ${warning}`)

  const runtime = new BarkRuntime(ctx, config)
  const relay = new RelayBridge(ctx, runtime)
  runtime.setRelayBridge(relay)
  runtime.install()
  void relay.install().catch((error) => {
    ctx.logger.warn(`bark: relay initialization failed: ${error instanceof Error ? error.message : String(error)}`)
  })
  ctx.effect(() => () => {
    relay.dispose()
    runtime.dispose()
  }, 'bark: runtime')

  // The settings routes exist only where a browser carrier does; a headless
  // profile keeps the notification runtime without them.
  ctx.inject(['connection'], (scope) => {
    scope.effect(() => {
      const connection = scope.get('connection')
      if (connection === undefined) return
      const disposers = []
      for (const route of createRoutes(ctx, runtime, relay)) {
        try {
          disposers.push(connection.fetch.register(route))
        } catch (error) {
          ctx.logger.warn(`bark: could not register ${route.path}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return () => {
        for (const dispose of disposers) {
          Promise.resolve(dispose()).catch(() => {})
        }
      }
    }, 'bark: routes')
  })
}
