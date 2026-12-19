/**
 * Host entry for dsh-multi-router.
 *
 * The plugin only uses public DeepSeek Harness extension points:
 *   - ctx.llm.registerAdapter() for the OpenAI-compatible provider route
 *   - agent/pre-step, agent/request, agent/request-error waterfalls
 *   - session/event for usage accounting
 *   - a prefix route on webServer for the desktop settings panel
 */
import { createRuntime } from './lib/runtime.js'

export const name = 'dsh-multi-router'
export const inject = ['llm']

export function apply(ctx, config = {}) {
  const pluginConfig = config && typeof config === 'object' && !Array.isArray(config) ? config : {}
  const runtime = createRuntime({ ctx, pluginConfig })
  runtime.install()
  return runtime
}
