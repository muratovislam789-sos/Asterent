import { Request, Response, Router } from 'express'
import { authenticate, AuthRequest, requireRole } from '../middleware/auth'
import { upload } from '../middleware/upload'
import { BookingError, bookingService } from '../services/bookingService'
import { sendSuccess } from '../utils/response'

const router = Router()
type AsyncRoute = (req: Request, res: Response) => Promise<void>
const handle = (action: AsyncRoute) => (req: Request, res: Response, next: (error?: unknown) => void) => {
  action(req, res).catch(next)
}
const userId = (req: Request) => (req as AuthRequest).userId!
const userRole = (req: Request) => (req as AuthRequest).userRole || ''

router.use(authenticate)

router.get('/', handle(async (req, res) => {
  sendSuccess(res, await bookingService.listForUser(userId(req), userRole(req)))
}))

router.post('/', requireRole('tenant'), handle(async (req, res) => {
  const booking = await bookingService.create(userId(req), req.body?.listingId, req.body?.startDate, req.body?.endDate)
  sendSuccess(res, booking, 201, 'Запрос отправлен. Даты удерживаются 15 минут.')
}))

router.get('/:id', handle(async (req, res) => {
  sendSuccess(res, await bookingService.getById(req.params.id, userId(req), userRole(req)))
}))

router.post('/:id/accept', requireRole('landlord'), handle(async (req, res) => {
  sendSuccess(res, await bookingService.accept(req.params.id, userId(req)), 200, 'Бронь подтверждена хозяином')
}))

router.post('/:id/cancel', handle(async (req, res) => {
  sendSuccess(res, await bookingService.cancel(req.params.id, userId(req), userRole(req), req.body?.reason))
}))

router.post('/:id/acts/:type', upload.array('photos', 30), handle(async (req, res) => {
  const files = (req.files || []) as Express.Multer.File[]
  const photoUrls = files.map(file => (file as any).path || (file as any).secure_url || file.filename).filter(Boolean)
  const result = await bookingService.submitAct(
    req.params.id,
    userId(req),
    req.params.type as 'checkin' | 'checkout',
    req.body?.rooms,
    photoUrls
  )
  sendSuccess(res, result, 201, result.waitingForOtherParty ? 'Фото-акт сохранён. Ожидается вторая сторона.' : 'Обе стороны подтвердили акт.')
}))

router.post('/:id/dispute', handle(async (req, res) => {
  sendSuccess(res, await bookingService.raiseDispute(req.params.id, userId(req), req.body?.reason), 201, 'Спор передан модератору')
}))

router.post('/:id/resolve', requireRole('moderator'), handle(async (req, res) => {
  sendSuccess(res, await bookingService.resolveDispute(req.params.id, userId(req), req.body?.resolution, req.body?.note))
}))

router.post('/:id/reviews', handle(async (req, res) => {
  sendSuccess(res, await bookingService.addReview(req.params.id, userId(req), req.body?.rating, req.body?.comment), 201)
}))

export default router
