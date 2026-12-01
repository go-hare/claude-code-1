import { Hono } from 'hono'
import { validateApiKey } from '../../auth/api-key'
import { extractBearerToken, uuidAuth } from '../../auth/middleware'
import {
  listActiveEnvironmentsByUsername,
  listActiveEnvironmentsResponse,
} from '../../services/environment'

const app = new Hono()

/** GET /web/environments — List active environments scoped to owner/tenant (or all for API key) */
app.get('/environments', uuidAuth, async c => {
  const bearer = extractBearerToken(c)
  const hasApiKey = !!bearer && validateApiKey(bearer)
  const envs = hasApiKey
    ? listActiveEnvironmentsResponse()
    : listActiveEnvironmentsByUsername(c.get('uuid')!)
  return c.json(envs, 200)
})

export default app
