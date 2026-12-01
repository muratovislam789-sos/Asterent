import { Request, Response, Router } from 'express'
import express from 'express'
import { authenticate, optionalAuthenticate, requireRole, AuthRequest } from '../middleware/auth'
import { calendarService, validateUuid } from '../services/calendarService'
import { sendSuccess } from '../utils/response'

const router = Router({ mergeParams: true })
type AsyncRoute = (req: Request, res: Response) => Promise<void>

const handle = (action: AsyncRoute) => (req: Request, res: Response, next: (error?: unknown) => void) => {
  action(req, res).catch(next)
}

const currentUserId = (req: Request) => (req as AuthRequest).userId!

router.get('/', optionalAuthenticate, handle(async (req, res) => {
  const calendar = await calendarService.getCalendar(
    req.params.id,
    req.query.from,
    req.query.to,
    (req as AuthRequest).userId,
    (req as AuthRequest).userRole
  )
  sendSuccess(res, calendar)
}))

router.post('/holds', authenticate, requireRole('tenant'), handle(async (req, res) => {
  const hold = await calendarService.createHold(req.params.id, currentUserId(req), req.body?.startDate, req.body?.endDate)
  sendSuccess(res, hold, 201)
}))

router.post('/holds/:holdId/confirm', authenticate, requireRole('tenant'), handle(async (req, res) => {
  const booking = await calendarService.confirmHold(req.params.id, req.params.holdId, currentUserId(req))
  sendSuccess(res, booking, 201, 'Даты забронированы')
}))

router.post('/blocks', authenticate, requireRole('landlord'), handle(async (req, res) => {
  const block = await calendarService.createOwnerBlock(req.params.id, currentUserId(req), req.body?.startDate, req.body?.endDate)
  sendSuccess(res, block, 201)
}))

router.delete('/blocks/:entryId', authenticate, requireRole('landlord'), handle(async (req, res) => {
  const result = await calendarService.deleteOwnerBlock(req.params.id, req.params.entryId, currentUserId(req))
  sendSuccess(res, result)
}))

router.post(
  '/import',
  authenticate,
  requireRole('landlord'),
  // Accept raw .ics text as well as JSON { ics: "..." }.
  express.text({ type: ['text/calendar', 'text/plain'], limit: '1mb' }),
  handle(async (req, res) => {
    const result = await calendarService.importICalendar(req.params.id, currentUserId(req), req.body)
    sendSuccess(res, result, 201, 'Календарь импортирован')
  })
)

router.get('/export.ics', handle(async (req, res) => {
  validateUuid(req.params.id, 'ID объявления')
  const ics = await calendarService.exportICalendar(req.params.id)
  res.status(200)
    .set('Content-Type', 'text/calendar; charset=utf-8')
    .set('Content-Disposition', `attachment; filename="listing-${req.params.id}-calendar.ics"`)
    .send(ics)
}))

export default router
