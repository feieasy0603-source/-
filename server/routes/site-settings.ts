import { Router as createRouter } from 'express'
import type { Pool } from 'mysql2/promise'
import { defaultSiteSettings, loadSiteSettings } from '../site-settings.js'

export function publicSiteSettingsRoutes(db: Pool | null) {
  const router = createRouter()
  router.get('/', async (_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store')
    if (!db) return response.json(defaultSiteSettings)
    try { response.json(await loadSiteSettings(db)) } catch (error) { next(error) }
  })
  return router
}
