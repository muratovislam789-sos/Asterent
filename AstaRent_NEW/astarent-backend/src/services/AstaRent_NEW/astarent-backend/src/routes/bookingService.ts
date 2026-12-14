import { PoolClient } from 'pg'
import pool from '../config/database'

export type BookingStatus = 'pending' | 'held' | 'active' | 'checked_out' | 'completed' | 'cancelled' | 'disputed'
export type ActType = 'checkin' | 'checkout'

export class BookingError extends Error {
  constructor(message: string, public statusCode = 400) {
    super(message)
    this.name = 'BookingError'
  }
}

export const BOOKING_TRANSITIONS: Record<BookingStatus, BookingStatus[]> = {
  pending: ['held', 'cancelled', 'disputed'],
  held: ['active', 'cancelled', 'disputed'],
  active: ['checked_out', 'disputed'],
  checked_out: ['completed', 'disputed'],
  completed: [],
  cancelled: [],
  disputed: ['held', 'active', 'checked_out', 'completed', 'cancelled'],
}

export const canTransitionBooking = (from: string, to: string) =>
  Boolean(BOOKING_TRANSITIONS[from as BookingStatus]?.includes(to as BookingStatus))

export const bookingDateRangesOverlap = (aStart: string, aEnd: string, bStart: string, bEnd: string) =>
  aStart < bEnd && aEnd > bStart

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

const validateUuid = (value: string, label: string) => {
  if (!UUID_PATTERN.test(value)) throw new BookingError(`${label} имеет неверный формат`, 400)
}

const validateRange = (startValue: unknown, endValue: unknown) => {
  const parse = (value: unknown, label: string) => {
    if (typeof value !== 'string' || !DATE_PATTERN.test(value)) throw new BookingError(`${label}: используйте формат ГГГГ-ММ-ДД`, 400)
    const date = new Date(`${value}T00:00:00.000Z`)
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new BookingError(`${label}: неверная дата`, 400)
    return value
  }
  const startDate = parse(startValue, 'Дата заезда')
  const endDate = parse(endValue, 'Дата выезда')
  if (endDate <= startDate) throw new BookingError('Дата выезда должна быть позже даты заезда', 400)
  if (startDate < new Date().toISOString().slice(0, 10)) throw new BookingError('Нельзя бронировать прошедшие даты', 400)
  return { startDate, endDate }
}

const withListingLock = async <T>(listingId: string, work: (client: PoolClient) => Promise<T>): Promise<T> => {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [listingId])
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

const appendEvent = async (
  client: PoolClient,
  bookingId: string,
  actorId: string | null,
  eventType: string,
  fromStatus: string | null,
  toStatus: string | null,
  details: Record<string, unknown> = {}
) => client.query(
  `INSERT INTO booking_events (booking_id, actor_id, event_type, from_status, to_status, details)
   VALUES ($1, $2, $3, $4, $5, $6)`,
  [bookingId, actorId, eventType, fromStatus, toStatus, JSON.stringify(details)]
)

const setStatus = async (
  client: PoolClient,
  booking: any,
  actorId: string | null,
  toStatus: BookingStatus,
  eventType: string,
  details: Record<string, unknown> = {}
) => {
  if (!canTransitionBooking(booking.status, toStatus)) {
    throw new BookingError(`Нельзя изменить статус «${booking.status}» на «${toStatus}»`, 409)
  }
  await client.query(
    'UPDATE bookings SET status = $2, updated_at = NOW() WHERE id = $1',
    [booking.id, toStatus]
  )
  await appendEvent(client, booking.id, actorId, eventType, booking.status, toStatus, details)
  booking.status = toStatus
}

const getBookingForUpdate = async (client: PoolClient, bookingId: string) => {
  const { rows } = await client.query(
    'SELECT * FROM bookings WHERE id = $1 FOR UPDATE',
    [bookingId]
  )
  if (!rows[0]) throw new BookingError('Бронь не найдена', 404)
  return rows[0]
}

const lockForBooking = async (bookingId: string) => {
  validateUuid(bookingId, 'ID брони')
  const { rows } = await pool.query('SELECT listing_id FROM bookings WHERE id = $1', [bookingId])
  if (!rows[0]) throw new BookingError('Бронь не найдена', 404)
  return String(rows[0].listing_id)
}

const expirePendingForListing = async (client: PoolClient, listingId: string) => {
  const { rows } = await client.query(
    `SELECT id FROM bookings
     WHERE listing_id = $1 AND status = 'pending' AND hold_expires_at <= NOW()
     FOR UPDATE`,
    [listingId]
  )
  for (const row of rows) {
    const booking = { id: row.id, status: 'pending' }
    await setStatus(client, booking, null, 'cancelled', 'hold_expired')
    await client.query('UPDATE bookings SET hold_expires_at = NULL WHERE id = $1', [row.id])
    await client.query(
      `UPDATE listing_calendar_entries SET status = 'expired', updated_at = NOW()
       WHERE listing_id = $1 AND external_uid = $2 AND kind = 'hold' AND status = 'active'`,
      [listingId, `booking:${row.id}`]
    )
  }
}

const participantRole = (booking: any, userId: string) => {
  if (booking.tenant_id === userId) return 'tenant'
  if (booking.landlord_id === userId) return 'landlord'
  return null
}

const requireParticipant = (booking: any, userId: string) => {
  const role = participantRole(booking, userId)
  if (!role) throw new BookingError('У вас нет доступа к этой брони', 403)
  return role
}

const loadBookingDetails = async (bookingId: string, viewerId: string, viewerRole?: string) => {
  const { rows } = await pool.query(
    `SELECT b.*, l.title AS listing_title, l.address AS listing_address, l.photos AS listing_photos,
            tenant.name AS tenant_name, landlord.name AS landlord_name
     FROM bookings b
     JOIN listings l ON l.id = b.listing_id
     JOIN users tenant ON tenant.id = b.tenant_id
     JOIN users landlord ON landlord.id = b.landlord_id
     WHERE b.id = $1`,
    [bookingId]
  )
  if (!rows[0]) throw new BookingError('Бронь не найдена', 404)
  const booking = rows[0]
  if (booking.tenant_id !== viewerId && booking.landlord_id !== viewerId && viewerRole !== 'moderator') {
    throw new BookingError('У вас нет доступа к этой брони', 403)
  }

  const [events, acts, reviews] = await Promise.all([
    pool.query(
      `SELECT e.*, u.name AS actor_name FROM booking_events e
       LEFT JOIN users u ON u.id = e.actor_id WHERE e.booking_id = $1 ORDER BY e.created_at ASC`,
      [bookingId]
    ),
    pool.query(
      `SELECT a.id, a.act_type, a.submitted_by, u.name AS submitted_by_name, a.created_at,
              COALESCE(json_agg(json_build_object(
                'roomName', r.room_name, 'condition', r.condition, 'notes', r.notes, 'photos', r.photos
              ) ORDER BY r.room_name) FILTER (WHERE r.id IS NOT NULL), '[]') AS rooms
       FROM booking_acts a JOIN users u ON u.id = a.submitted_by
       LEFT JOIN booking_act_rooms r ON r.act_id = a.id
       WHERE a.booking_id = $1 GROUP BY a.id, u.name ORDER BY a.created_at ASC`,
      [bookingId]
    ),
    pool.query(
      `SELECT id, author_id, target_id, rating, comment, is_published, created_at
       FROM booking_reviews WHERE booking_id = $1 AND (is_published = TRUE OR author_id = $2)
       ORDER BY created_at ASC`,
      [bookingId, viewerId]
    ),
  ])

  return {
    ...booking,
    listing: { id: booking.listing_id, title: booking.listing_title, address: booking.listing_address, photos: booking.listing_photos },
    tenant: { id: booking.tenant_id, name: booking.tenant_name },
    landlord: { id: booking.landlord_id, name: booking.landlord_name },
    events: events.rows,
    acts: acts.rows,
    reviews: reviews.rows,
  }
}

export const bookingService = {
  async create(userId: string, listingId: string, startValue: unknown, endValue: unknown) {
    validateUuid(listingId, 'ID объявления')
    const { startDate, endDate } = validateRange(startValue, endValue)
    return withListingLock(listingId, async client => {
      const { rows: listings } = await client.query(
        'SELECT id, landlord_id, deposit_amount, price FROM listings WHERE id = $1 FOR UPDATE',
        [listingId]
      )
      if (!listings[0]) throw new BookingError('Объявление не найдено', 404)
      const listing = listings[0]
      if (listing.landlord_id === userId) throw new BookingError('Нельзя бронировать собственное объявление', 403)
      await expirePendingForListing(client, listingId)

      const { rows: conflicts } = await client.query(
        `SELECT id, start_date, end_date, kind FROM listing_calendar_entries
         WHERE listing_id = $1 AND status IN ('active', 'confirmed')
           AND start_date < $3::date AND end_date > $2::date
           AND (kind <> 'hold' OR hold_expires_at > NOW()) LIMIT 1`,
        [listingId, startDate, endDate]
      )
      if (conflicts[0]) throw new BookingError('На выбранные даты уже есть бронь или блокировка', 409)

      const { rows } = await client.query(
        `INSERT INTO bookings
          (listing_id, tenant_id, landlord_id, start_date, end_date, total_price, status, deposit_amount,
           deposit_status, hold_expires_at)
         VALUES ($1, $2, $3, $4, $5, ($5::date - $4::date) * $6, 'pending', $7, $8, NOW() + INTERVAL '15 minutes')
         RETURNING id, listing_id, tenant_id, landlord_id, start_date::text, end_date::text,
                   total_price, status, deposit_amount, deposit_status, hold_expires_at`,
        [listingId, userId, listing.landlord_id, startDate, endDate, Number(listing.price) || 0, Number(listing.deposit_amount) || 0,
          Number(listing.deposit_amount) > 0 ? 'held' : 'not_required']
      )
      const booking = rows[0]
      await client.query(
        `INSERT INTO listing_calendar_entries
          (listing_id, created_by, guest_id, start_date, end_date, kind, status, hold_expires_at, external_uid, summary)
         VALUES ($1, $2, $2, $3, $4, 'hold', 'active', $5, $6, 'Ожидает подтверждения хозяина')`,
        [listingId, userId, startDate, endDate, booking.hold_expires_at, `booking:${booking.id}`]
      )
      await appendEvent(client, booking.id, userId, 'booking_requested', null, 'pending', { holdMinutes: 15 })
      return booking
    })
  },

  async listForUser(userId: string, userRole: string) {
    const { rows } = userRole === 'moderator'
      ? await pool.query('SELECT id FROM bookings ORDER BY created_at DESC LIMIT 100')
      : await pool.query(
        'SELECT id FROM bookings WHERE tenant_id = $1 OR landlord_id = $1 ORDER BY created_at DESC LIMIT 100',
        [userId]
      )
    return Promise.all(rows.map(row => loadBookingDetails(row.id, userId, userRole)))
  },

  async getById(bookingId: string, viewerId: string, viewerRole?: string) {
    validateUuid(bookingId, 'ID брони')
    return loadBookingDetails(bookingId, viewerId, viewerRole)
  },

  async accept(bookingId: string, actorId: string) {
    const listingId = await lockForBooking(bookingId)
    return withListingLock(listingId, async client => {
      await expirePendingForListing(client, listingId)
      const booking = await getBookingForUpdate(client, bookingId)
      if (booking.landlord_id !== actorId) throw new BookingError('Подтвердить бронь может только хозяин квартиры', 403)
      if (booking.hold_expires_at && new Date(booking.hold_expires_at).getTime() <= Date.now()) {
        throw new BookingError('Время удержания закончилось, даты освобождены', 410)
      }
      await setStatus(client, booking, actorId, 'held', 'booking_accepted')
      await client.query(
        `UPDATE listing_calendar_entries SET kind = 'booking', status = 'confirmed', hold_expires_at = NULL,
           summary = 'Подтверждённая бронь', updated_at = NOW()
         WHERE listing_id = $1 AND external_uid = $2`,
        [listingId, `booking:${bookingId}`]
      )
      await client.query('UPDATE bookings SET hold_expires_at = NULL WHERE id = $1', [bookingId])
      return { id: bookingId, status: booking.status }
    })
  },

  async cancel(bookingId: string, actorId: string, actorRole: string, reason?: string) {
    const listingId = await lockForBooking(bookingId)
    return withListingLock(listingId, async client => {
      const booking = await getBookingForUpdate(client, bookingId)
      const participant = participantRole(booking, actorId)
      if (!participant && actorRole !== 'moderator') throw new BookingError('У вас нет доступа к этой брони', 403)
      if (!['pending', 'held', 'disputed'].includes(booking.status)) {
        throw new BookingError('Эту бронь уже нельзя отменить', 409)
      }
      await setStatus(client, booking, actorId, 'cancelled', 'booking_cancelled', { reason: String(reason || '').slice(0, 500) })
      await client.query(
        `UPDATE listing_calendar_entries SET status = 'cancelled', updated_at = NOW()
         WHERE listing_id = $1 AND external_uid = $2`,
        [listingId, `booking:${bookingId}`]
      )
      return { id: bookingId, status: booking.status }
    })
  },

  async submitAct(bookingId: string, actorId: string, actType: ActType, roomsValue: unknown, photos: string[]) {
    validateUuid(bookingId, 'ID брони')
    if (!['checkin', 'checkout'].includes(actType)) throw new BookingError('Неизвестный тип фото-акта', 400)
    let rooms: any[]
    try {
      rooms = typeof roomsValue === 'string' ? JSON.parse(roomsValue) : roomsValue as any[]
    } catch {
      throw new BookingError('Список комнат заполнен неверно', 400)
    }
    if (!Array.isArray(rooms) || rooms.length < 1 || rooms.length > 20) throw new BookingError('Добавьте от 1 до 20 комнат в чек-лист', 400)
    if (!Array.isArray(photos) || photos.length < 1 || photos.length > 30) throw new BookingError('Загрузите от 1 до 30 фотографий', 400)
    const names = new Set<string>()
    const preparedRooms = rooms.map((room, index) => {
      const name = typeof room?.name === 'string' ? room.name.trim().slice(0, 100) : ''
      const condition = typeof room?.condition === 'string' ? room.condition.trim().slice(0, 500) : ''
      const notes = typeof room?.notes === 'string' ? room.notes.trim().slice(0, 2000) : ''
      const photoIndexes = Array.isArray(room?.photoIndexes) ? room.photoIndexes : []
      if (!name || !condition || !photoIndexes.length) throw new BookingError(`Укажите комнату, состояние и фото (пункт ${index + 1})`, 400)
      if (names.has(name.toLowerCase())) throw new BookingError(`Комната «${name}» указана дважды`, 400)
      names.add(name.toLowerCase())
      if (photoIndexes.some((photoIndex: unknown) => !Number.isInteger(photoIndex) || Number(photoIndex) < 0 || Number(photoIndex) >= photos.length)) {
        throw new BookingError(`Для комнаты «${name}» указаны неверные номера фотографий`, 400)
      }
      return { name, condition, notes, photoIndexes: photoIndexes as number[] }
    })

    const listingId = await lockForBooking(bookingId)
    return withListingLock(listingId, async client => {
      const booking = await getBookingForUpdate(client, bookingId)
      const role = requireParticipant(booking, actorId)
      if (booking.status === 'disputed') throw new BookingError('Сначала модератор должен решить спор', 409)
      if (actType === 'checkin' && booking.status !== 'held') throw new BookingError('Фото-акт заселения доступен после подтверждения хозяина', 409)
      if (actType === 'checkout' && booking.status !== 'active') throw new BookingError('Фото-акт выезда доступен после заселения', 409)
      const { rows: prior } = await client.query(
        'SELECT id FROM booking_acts WHERE booking_id = $1 AND act_type = $2 AND submitted_by = $3',
        [bookingId, actType, actorId]
      )
      if (prior[0]) throw new BookingError('Вы уже отправили этот фото-акт', 409)
      const { rows: actRows } = await client.query(
        `INSERT INTO booking_acts (booking_id, act_type, submitted_by) VALUES ($1, $2, $3) RETURNING id`,
        [bookingId, actType, actorId]
      )
      const actId = actRows[0].id
      for (const room of preparedRooms) {
        const roomPhotos = room.photoIndexes.map(index => photos[index])
        if (!roomPhotos.length) throw new BookingError(`Добавьте фотографию для комнаты «${room.name}»`, 400)
        await client.query(
          `INSERT INTO booking_act_rooms (act_id, room_name, condition, notes, photos)
           VALUES ($1, $2, $3, $4, $5)`,
          [actId, room.name, room.condition, room.notes, roomPhotos]
        )
      }
      await appendEvent(client, bookingId, actorId, `${actType}_act_submitted`, booking.status, booking.status, { role, roomCount: preparedRooms.length })
      const { rows: acts } = await client.query(
        `SELECT DISTINCT submitted_by FROM booking_acts WHERE booking_id = $1 AND act_type = $2`,
        [bookingId, actType]
      )
      const bothPartiesSubmitted = acts.some(row => row.submitted_by === booking.tenant_id)
        && acts.some(row => row.submitted_by === booking.landlord_id)
      if (!bothPartiesSubmitted) return { id: bookingId, status: booking.status, waitingForOtherParty: true }

      if (actType === 'checkin') {
        await setStatus(client, booking, actorId, 'active', 'checkin_completed')
        await client.query('UPDATE bookings SET deposit_status = CASE WHEN deposit_amount > 0 THEN \'held\' ELSE \'not_required\' END WHERE id = $1', [bookingId])
      } else {
        await setStatus(client, booking, actorId, 'checked_out', 'checkout_completed')
        const returnHours = Math.min(720, Math.max(1, Number(process.env.BOOKING_DEPOSIT_RETURN_HOURS) || 24))
        await client.query(
          `UPDATE bookings SET deposit_return_due_at = CASE WHEN deposit_amount > 0 THEN NOW() + make_interval(hours => $2) ELSE NOW() END,
             deposit_status = CASE WHEN deposit_amount > 0 THEN 'held' ELSE 'not_required' END,
             reviews_publish_at = NOW() + INTERVAL '7 days'
           WHERE id = $1`,
          [bookingId, returnHours]
        )
        if (Number(booking.deposit_amount) <= 0) {
          await setStatus(client, booking, actorId, 'completed', 'booking_completed', { deposit: 'not_required' })
        }
      }
      return { id: bookingId, status: booking.status, waitingForOtherParty: false }
    })
  },

  async raiseDispute(bookingId: string, actorId: string, reasonValue: unknown) {
    const reason = typeof reasonValue === 'string' ? reasonValue.trim().slice(0, 2000) : ''
    if (reason.length < 5) throw new BookingError('Опишите спор минимум пятью символами', 400)
    const listingId = await lockForBooking(bookingId)
    return withListingLock(listingId, async client => {
      const booking = await getBookingForUpdate(client, bookingId)
      requireParticipant(booking, actorId)
      if (!['pending', 'held', 'active', 'checked_out'].includes(booking.status)) throw new BookingError('Для этой брони нельзя открыть спор', 409)
      const previous = booking.status as BookingStatus
      await setStatus(client, booking, actorId, 'disputed', 'dispute_opened', { reason })
      await client.query('UPDATE bookings SET dispute_reason = $2, dispute_previous_status = $3, deposit_return_due_at = NULL WHERE id = $1', [bookingId, reason, previous])
      return { id: bookingId, status: booking.status }
    })
  },

  async resolveDispute(bookingId: string, moderatorId: string, resolutionValue: unknown, noteValue: unknown) {
    const resolution = resolutionValue === 'return_deposit' || resolutionValue === 'retain_deposit' ? resolutionValue : null
    if (!resolution) throw new BookingError('Выберите return_deposit или retain_deposit', 400)
    const listingId = await lockForBooking(bookingId)
    return withListingLock(listingId, async client => {
      const booking = await getBookingForUpdate(client, bookingId)
      if (booking.status !== 'disputed') throw new BookingError('Эта бронь не находится в статусе спора', 409)
      const previous = booking.dispute_previous_status as BookingStatus | null
      const finalStatus: BookingStatus = previous === 'checked_out'
        ? 'completed'
        : previous === 'pending' || !previous
          ? 'cancelled'
          : previous
      await setStatus(client, booking, moderatorId, finalStatus, 'dispute_resolved', {
        resolution,
        note: typeof noteValue === 'string' ? noteValue.trim().slice(0, 1000) : '',
      })
      await client.query(
        `UPDATE bookings SET deposit_status = CASE
          WHEN deposit_amount = 0 THEN 'not_required'
          WHEN $2 = 'return_deposit' THEN 'returned' ELSE 'retained' END,
          deposit_return_due_at = NULL, reviews_publish_at = COALESCE(reviews_publish_at, NOW() + INTERVAL '7 days')
         WHERE id = $1`,
        [bookingId, resolution]
      )
      if (finalStatus === 'cancelled') {
        await client.query(
          `UPDATE listing_calendar_entries SET status = 'cancelled', updated_at = NOW()
           WHERE listing_id = $1 AND external_uid = $2`,
          [listingId, `booking:${bookingId}`]
        )
      }
      return { id: bookingId, status: booking.status, depositStatus: resolution === 'return_deposit' ? 'returned' : 'retained' }
    })
  },

  async addReview(bookingId: string, authorId: string, ratingValue: unknown, commentValue: unknown) {
    const rating = Number(ratingValue)
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new BookingError('Оценка должна быть от 1 до 5', 400)
    const comment = typeof commentValue === 'string' ? commentValue.trim().slice(0, 2000) : ''
    const listingId = await lockForBooking(bookingId)
    return withListingLock(listingId, async client => {
      const booking = await getBookingForUpdate(client, bookingId)
      if (booking.status !== 'completed') throw new BookingError('Оставить отзыв можно после завершения брони', 409)
      const role = requireParticipant(booking, authorId)
      const targetId = role === 'tenant' ? booking.landlord_id : booking.tenant_id
      const { rows: prior } = await client.query(
        'SELECT id FROM booking_reviews WHERE booking_id = $1 AND author_id = $2 AND target_id = $3',
        [bookingId, authorId, targetId]
      )
      if (prior[0]) throw new BookingError('Вы уже оставили отзыв этому участнику', 409)
      const { rows } = await client.query(
        `INSERT INTO booking_reviews (booking_id, author_id, target_id, rating, comment)
         VALUES ($1, $2, $3, $4, $5) RETURNING id, booking_id, author_id, target_id, rating, comment, is_published, created_at`,
        [bookingId, authorId, targetId, rating, comment]
      )
      const { rows: reviews } = await client.query('SELECT id FROM booking_reviews WHERE booking_id = $1', [bookingId])
      if (reviews.length >= 2) {
        await client.query('UPDATE booking_reviews SET is_published = TRUE WHERE booking_id = $1', [bookingId])
        await appendEvent(client, bookingId, authorId, 'blind_reviews_published', booking.status, booking.status)
        rows[0].is_published = true
      } else {
        await appendEvent(client, bookingId, authorId, 'review_submitted_blind', booking.status, booking.status)
      }
      return rows[0]
    })
  },

  async processTimers() {
    const { rows: expired } = await pool.query(
      `SELECT DISTINCT listing_id FROM bookings WHERE status = 'pending' AND hold_expires_at <= NOW()`
    )
    for (const item of expired) {
      await withListingLock(item.listing_id, async client => {
        await expirePendingForListing(client, item.listing_id)
        return null
      })
    }

    const { rows: dueDeposits } = await pool.query(
      `SELECT id FROM bookings WHERE status = 'checked_out' AND deposit_amount > 0
       AND deposit_status = 'held' AND deposit_return_due_at <= NOW() ORDER BY deposit_return_due_at LIMIT 100`
    )
    for (const item of dueDeposits) {
      const listingId = await lockForBooking(item.id)
      await withListingLock(listingId, async client => {
        const booking = await getBookingForUpdate(client, item.id)
        if (booking.status !== 'checked_out' || booking.deposit_status !== 'held') return null
        await client.query("UPDATE bookings SET deposit_status = 'returned', deposit_return_due_at = NULL WHERE id = $1", [item.id])
        await setStatus(client, booking, null, 'completed', 'deposit_returned_automatically', { amount: booking.deposit_amount })
        await client.query('UPDATE booking_reviews SET is_published = TRUE WHERE booking_id = $1', [item.id])
        await appendEvent(client, item.id, null, 'review_deadline_scheduled', 'completed', 'completed', { days: 7 })
        return null
      })
    }

    await pool.query(
      `UPDATE booking_reviews r SET is_published = TRUE
       FROM bookings b WHERE r.booking_id = b.id AND r.is_published = FALSE
       AND b.reviews_publish_at IS NOT NULL AND b.reviews_publish_at <= NOW()`
    )
  },
}
