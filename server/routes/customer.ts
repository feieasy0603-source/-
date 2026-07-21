import { Router as createRouter } from 'express'
import type { Pool } from 'mysql2/promise'
import { ApiError } from '../errors.js'
import { loadPlatformState } from '../platform-data.js'

export function customerRoutes(db: Pool | null) {
  const router = createRouter()
  const requireDb = () => { if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用'); return db }
  router.get('/orders', async (request, response, next) => { try { const state = await loadPlatformState(requireDb()); response.json(state.orders.filter(order => !request.query.customerId || order.customerId === request.query.customerId)) } catch (error) { next(error) } })
  router.post('/orders/:id/payment-proof', async (request, response, next) => { try { const database = requireDb(); const proof = String(request.body?.proof ?? '').trim(); if (!proof) throw new ApiError(400, 'INVALID_INPUT', '请填写付款信息'); const [result] = await database.query('UPDATE orders SET status = ?, payment_proof = ? WHERE public_id = ? AND status = ?', ['review', proof, request.params.id, 'pending']); if (!('affectedRows' in result) || result.affectedRows === 0) throw new ApiError(409, 'ORDER_NOT_PAYABLE', '订单不是待付款状态'); await database.query('INSERT INTO activities (type, title, detail) VALUES (?, ?, ?)', ['payment', '付款凭证已提交', proof]); response.json(await loadPlatformState(database)) } catch (error) { next(error) } })
  router.get('/subscriptions', async (request, response, next) => { try { const state = await loadPlatformState(requireDb()); response.json(state.subscriptions.filter(item => !request.query.customerId || item.customerId === request.query.customerId)) } catch (error) { next(error) } })
  router.patch('/subscriptions/:id/renewal', async (_request, response, next) => { try { const database = requireDb(); await database.query('UPDATE subscriptions SET auto_renew = NOT auto_renew WHERE public_id = ?', [_request.params.id]); response.json(await loadPlatformState(database)) } catch (error) { next(error) } })
  return router
}
