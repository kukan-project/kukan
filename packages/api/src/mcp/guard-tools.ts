import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ValidationError, type Logger } from '@kukan/shared'
import { isKukanError } from '../middleware/error-handler'

/** Whether a tool's input holds U+0000, which PostgreSQL takes in no text. */
function holdsNul(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\0')
  return typeof value === 'object' && value !== null && Object.values(value).some(holdsNul)
}

/**
 * Wrap every tool `server` registers from here on, so that a failure answers
 * as the REST error handler would have it: a refusal in its own words, and
 * anything else logged and told as a fixed sentence. The SDK makes the message
 * of whatever a tool throws the tool's answer, and logs nothing.
 *
 * Input the tool's schema refuses never reaches the tool, and keeps the SDK's
 * account of what is wrong with it.
 */
export function guardTools(server: McpServer, logger: Logger): void {
  const register = server.registerTool.bind(server) as (
    name: string,
    config: object,
    tool: (...params: unknown[]) => unknown
  ) => unknown
  const guarded: typeof register = (name, config, tool) =>
    register(name, config, async (args, ...rest) => {
      try {
        if (holdsNul(args)) throw new ValidationError('The input must not contain NUL characters')
        return await tool(args, ...rest)
      } catch (err) {
        if (isKukanError(err)) throw err
        logger.error({ err, tool: name }, 'MCP tool failed')
        throw new Error('An unexpected error occurred', { cause: err })
      }
    })
  server.registerTool = guarded as typeof server.registerTool
}
