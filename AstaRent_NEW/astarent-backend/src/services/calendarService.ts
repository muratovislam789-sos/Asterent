import { createHash } from 'crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { PoolClient } from 'pg'
import pool from '../config/database'

export type CalendarKind = 'hold' | 'booking' | 'owner_block' | 'ical'

export class CalendarError extends Error {
  constructor(message: string, public statusCode = 400) {
    super(message)
    this.name = 'CalendarError'
  }
}

type CalendarEntryRow = {
  id: string
  start_date: string
  end_date: string
  kind: CalendarKind
  status: string
  hold_expires_at: Date | null
  summary: string | null
  external_uid: string | null
}

type ICalEvent = {
  uid: string
  startDate: string
  endDate: string
  summary: string
  cancelled: boolean
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

export const validateUuid = (value: string, label = 'ID') => {
  if (!UUID_PATTERN.test(value)) throw new CalendarError(`${label} имеет неверный формат`, 400)
}

const validateDate = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) {
    throw new CalendarError(`Поле «${label}» должно быть датой в формате ГГГГ-ММ-ДД`, 400)
  }
  const date = new Date(`${value}T00:00:00.000Z`)
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new CalendarError(`Поле «${label}» содержит некорректную дату`, 400)
  }
  return value
}

const validateRange = (startValue: unknown, endValue: unknown) => {
  const startDate = validateDate(startValue, 'дата заезда')
  const endDate = validateDate(endValue, 'дата выезда')
  if (endDate <= startDate) throw new CalendarError('Дата выезда должна быть позже даты заезда', 400)
  return { startDate, endDate }
}

const isPublicIp = (address: string) => {
  if (isIP(address) === 4) {
    const octets = address.split('.').map(Number)
    const [a, b] = octets
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false
    if (a === 100 && b >= 64 && b <= 127) return false
    if (a === 169 && b === 254) return false
    if (a === 172 && b >= 16 && b <= 31) return false
    if (a === 192 && (b === 168 || b === 0)) return false
    if (a === 198 && (b === 18 || b === 19 || b === 51)) return false
    if (a === 203 && b === 0) return false
    return true
  }
  if (isIP(address) === 6) {
    const normalized = address.toLowerCase()
    return normalized !== '::' && normalized !== '::1'
      && !normalized.startsWith('fc') && !normalized.startsWith('fd')
      && !normalized.startsWith('fe8') && !normalized.startsWith('fe9')
      && !normalized.startsWith('fea') && !normalized.startsWith('feb')
      && !normalized.startsWith('ff') && !normalized.startsWith('::ffff:127.')
      && !normalized.startsWith('::ffff:10.') && !normalized.startsWith('::ffff:192.168.')
  }
  return false
}

const validateCalendarFeedUrl = async (value: unknown) => {
  if (typeof value !== 'string' || value.length > 2048) throw new CalendarError('Укажите ссылку на внешний календарь (до 2048 символов)', 400)
  let url: URL
  try { url = new URL(value.trim()) } catch { throw new CalendarError('Ссылка календаря заполнена неверно', 400) }
  const host = url.hostname.toLowerCase()
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')
    || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new CalendarError('Для синхронизации нужна публичная HTTPS-ссылка без логина и пароля', 400)
  }
  try {
    const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true })
    if (!addresses.length || addresses.some(item => !isPublicIp(item.address))) {
      throw new CalendarError('Ссылка должна вести на публичный сервер', 400)
    }
  } catch (error) {
    if (error instanceof CalendarError) throw error
    throw new CalendarError('Не удалось проверить адрес календаря', 400)
  }
  return url.toString()
}

const withListingLock = async <T>(listingId: string, task: (client: PoolClient) => Promise<T>): Promise<T> => {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // Serialize every write for the same listing. This also protects deployments
    // that do not have the optional PostgreSQL btree_gist extension installed.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [listingId])
    const result = await task(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

const getListingOwner = async (client: PoolClient, listingId: string): Promise<string> => {
  const { rows } = await client.query('SELECT landlord_id FROM listings WHERE id = $1', [listingId])
  if (!rows[0]) throw new CalendarError('Объявление не найдено', 404)
  return String(rows[0].landlord_id)
}

const requireListingOwner = async (client: PoolClient, listingId: string, userId: string) => {
  const ownerId = await getListingOwner(client, listingId)
  if (ownerId !== userId) throw new CalendarError('Управлять календарём может только владелец объявления', 403)
}

const expireOldHolds = async (client: PoolClient, listingId: string) => {
  await client.query(
    `UPDATE listing_calendar_entries
     SET status = 'expired', updated_at = NOW()
     WHERE listing_id = $1 AND kind = 'hold' AND status = 'active' AND hold_expires_at <= NOW()`,
    [listingId]
  )
}

const getConflicts = async (
  client: PoolClient,
  listingId: string,
  startDate: string,
  endDate: string,
  excludeId?: string
) => {
  const { rows } = await client.query(
    `SELECT id, start_date, end_date, kind
     FROM listing_calendar_entries
     WHERE listing_id = $1
       AND status IN ('active', 'confirmed')
       AND start_date < $3::date AND end_date > $2::date
       AND (kind <> 'hold' OR hold_expires_at > NOW())
       AND ($4::uuid IS NULL OR id <> $4::uuid)
     LIMIT 1`,
    [listingId, startDate, endDate, excludeId || null]
  )
  return rows[0] || null
}

const toPublicEntry = (row: CalendarEntryRow, ownerView: boolean) => ({
  id: row.id,
  startDate: row.start_date,
  endDate: row.end_date,
  busy: true,
  ...(ownerView ? {
    kind: row.kind,
    status: row.status,
    summary: row.summary,
    holdExpiresAt: row.hold_expires_at,
    externalUid: row.external_uid,
  } : {}),
})

export const calendarService = {
  async getCalendar(listingId: string, fromValue: unknown, toValue: unknown, userId?: string, userRole?: string) {
    validateUuid(listingId, 'ID объявления')
    const { startDate: from, endDate: to } = validateRange(fromValue, toValue)
    const client = await pool.connect()
    try {
      const ownerId = await getListingOwner(client, listingId)
      await expireOldHolds(client, listingId)
      const { rows } = await client.query<CalendarEntryRow>(
        `SELECT id, start_date::text, end_date::text, kind, status, hold_expires_at, summary, external_uid
         FROM listing_calendar_entries
         WHERE listing_id = $1
           AND status IN ('active', 'confirmed')
           AND start_date < $3::date AND end_date > $2::date
           AND (kind <> 'hold' OR hold_expires_at > NOW())
         ORDER BY start_date ASC`,
        [listingId, from, to]
      )
      const ownerView = Boolean(userId && userRole === 'landlord' && ownerId === userId)
      return rows.map(row => toPublicEntry(row, ownerView))
    } finally {
      client.release()
    }
  },

  async createHold(listingId: string, userId: string, startValue: unknown, endValue: unknown) {
    validateUuid(listingId, 'ID объявления')
    const { startDate, endDate } = validateRange(startValue, endValue)
    return withListingLock(listingId, async client => {
      const ownerId = await getListingOwner(client, listingId)
      if (ownerId === userId) throw new CalendarError('Нельзя удерживать даты в собственном объявлении', 403)
      await expireOldHolds(client, listingId)
      if (await getConflicts(client, listingId, startDate, endDate)) {
        throw new CalendarError('Эти даты уже заняты. Выберите другой период.', 409)
      }
      const { rows } = await client.query(
        `INSERT INTO listing_calendar_entries
          (listing_id, created_by, guest_id, start_date, end_date, kind, status, hold_expires_at, summary)
         VALUES ($1, $2, $2, $3, $4, 'hold', 'active', NOW() + INTERVAL '15 minutes', 'Временное удержание')
         RETURNING id, start_date::text, end_date::text, hold_expires_at`,
        [listingId, userId, startDate, endDate]
      )
      return {
        id: rows[0].id,
        startDate: rows[0].start_date,
        endDate: rows[0].end_date,
        expiresAt: rows[0].hold_expires_at,
      }
    })
  },

  async confirmHold(listingId: string, holdId: string, userId: string) {
    validateUuid(listingId, 'ID объявления')
    validateUuid(holdId, 'ID удержания')
    return withListingLock(listingId, async client => {
      await getListingOwner(client, listingId)
      await expireOldHolds(client, listingId)
      const { rows } = await client.query(
        `SELECT id, guest_id, status, hold_expires_at
         FROM listing_calendar_entries
         WHERE id = $1 AND listing_id = $2 AND kind = 'hold'
         FOR UPDATE`,
        [holdId, listingId]
      )
      const hold = rows[0]
      if (!hold || hold.guest_id !== userId) throw new CalendarError('Удержание не найдено', 404)
      if (hold.status !== 'active' || new Date(hold.hold_expires_at).getTime() <= Date.now()) {
        throw new CalendarError('Время удержания истекло. Выберите даты ещё раз.', 410)
      }
      const { rows: updated } = await client.query(
        `UPDATE listing_calendar_entries
         SET kind = 'booking', status = 'confirmed', hold_expires_at = NULL,
             summary = 'Забронировано', updated_at = NOW()
         WHERE id = $1
         RETURNING id, start_date::text, end_date::text, status`,
        [holdId]
      )
      return {
        id: updated[0].id,
        startDate: updated[0].start_date,
        endDate: updated[0].end_date,
        status: updated[0].status,
      }
    })
  },

  async createOwnerBlock(listingId: string, userId: string, startValue: unknown, endValue: unknown) {
    validateUuid(listingId, 'ID объявления')
    const { startDate, endDate } = validateRange(startValue, endValue)
    return withListingLock(listingId, async client => {
      await requireListingOwner(client, listingId, userId)
      await expireOldHolds(client, listingId)
      if (await getConflicts(client, listingId, startDate, endDate)) {
        throw new CalendarError('На эти даты уже есть бронь или удержание', 409)
      }
      const { rows } = await client.query(
        `INSERT INTO listing_calendar_entries
          (listing_id, created_by, start_date, end_date, kind, status, summary)
         VALUES ($1, $2, $3, $4, 'owner_block', 'active', 'Закрыто владельцем')
         RETURNING id, start_date::text, end_date::text, kind, status`,
        [listingId, userId, startDate, endDate]
      )
      return rows[0]
    })
  },

  async deleteOwnerBlock(listingId: string, entryId: string, userId: string) {
    validateUuid(listingId, 'ID объявления')
    validateUuid(entryId, 'ID блока')
    return withListingLock(listingId, async client => {
      await requireListingOwner(client, listingId, userId)
      const { rowCount } = await client.query(
        `UPDATE listing_calendar_entries
         SET status = 'cancelled', updated_at = NOW()
         WHERE id = $1 AND listing_id = $2 AND kind = 'owner_block' AND status = 'active'`,
        [entryId, listingId]
      )
      if (!rowCount) throw new CalendarError('Блокировка не найдена', 404)
      return { id: entryId, status: 'cancelled' }
    })
  },

  async importICalendar(listingId: string, userId: string, content: unknown, uidPrefix = '') {
    validateUuid(listingId, 'ID объявления')
    const ics = typeof content === 'string'
      ? content
      : content && typeof content === 'object' && typeof (content as any).ics === 'string'
        ? (content as any).ics
        : ''
    if (!ics.trim()) throw new CalendarError('Пришлите содержимое файла .ics', 400)
    if (Buffer.byteLength(ics, 'utf8') > 1024 * 1024) throw new CalendarError('Размер файла .ics не должен превышать 1 МБ', 413)
    const events = parseICalendar(ics, uidPrefix)
    return withListingLock(listingId, async client => {
      await requireListingOwner(client, listingId, userId)
      await expireOldHolds(client, listingId)
      let imported = 0
      let cancelled = 0
      for (const event of events) {
        const { rows: existingRows } = await client.query(
          `SELECT id FROM listing_calendar_entries
           WHERE listing_id = $1 AND external_uid = $2 FOR UPDATE`,
          [listingId, event.uid]
        )
        const existingId: string | undefined = existingRows[0]?.id
        if (event.cancelled) {
          if (existingId) {
            await client.query(
              `UPDATE listing_calendar_entries SET status = 'cancelled', updated_at = NOW() WHERE id = $1`,
              [existingId]
            )
          } else {
            await client.query(
              `INSERT INTO listing_calendar_entries
                (listing_id, created_by, start_date, end_date, kind, status, external_uid, summary)
               VALUES ($1, $2, $3, $4, 'ical', 'cancelled', $5, $6)`,
              [listingId, userId, event.startDate, event.endDate, event.uid, event.summary]
            )
          }
          cancelled++
          continue
        }
        if (await getConflicts(client, listingId, event.startDate, event.endDate, existingId)) {
          throw new CalendarError(`Событие «${event.summary}» пересекается с уже занятыми датами. Импорт отменён.`, 409)
        }
        if (existingId) {
          await client.query(
            `UPDATE listing_calendar_entries
             SET start_date = $2, end_date = $3, kind = 'ical', status = 'active',
                 summary = $4, updated_at = NOW()
             WHERE id = $1`,
            [existingId, event.startDate, event.endDate, event.summary]
          )
        } else {
          await client.query(
            `INSERT INTO listing_calendar_entries
              (listing_id, created_by, start_date, end_date, kind, status, external_uid, summary)
             VALUES ($1, $2, $3, $4, 'ical', 'active', $5, $6)`,
            [listingId, userId, event.startDate, event.endDate, event.uid, event.summary]
          )
        }
        imported++
      }
      return { imported, cancelled }
    })
  },

  async listICalendarFeeds(listingId: string, userId: string) {
    validateUuid(listingId, 'ID объявления')
    const { rows: listings } = await pool.query('SELECT landlord_id FROM listings WHERE id = $1', [listingId])
    if (!listings[0]) throw new CalendarError('Объявление не найдено', 404)
    if (listings[0].landlord_id !== userId) throw new CalendarError('Управлять синхронизацией может только владелец объявления', 403)
    const { rows } = await pool.query(
      `SELECT id, feed_url, enabled, last_synced_at, last_error, created_at
       FROM listing_calendar_feeds WHERE listing_id = $1 AND owner_id = $2 ORDER BY created_at DESC`,
      [listingId, userId]
    )
    return rows
  },

  async addICalendarFeed(listingId: string, userId: string, urlValue: unknown) {
    validateUuid(listingId, 'ID объявления')
    const feedUrl = await validateCalendarFeedUrl(urlValue)
    const { rows: listings } = await pool.query('SELECT landlord_id FROM listings WHERE id = $1', [listingId])
    if (!listings[0]) throw new CalendarError('Объявление не найдено', 404)
    if (listings[0].landlord_id !== userId) throw new CalendarError('Управлять синхронизацией может только владелец объявления', 403)
    const { rows } = await pool.query(
      `INSERT INTO listing_calendar_feeds (listing_id, owner_id, feed_url)
       VALUES ($1, $2, $3)
       ON CONFLICT (listing_id, feed_url) DO UPDATE SET enabled = TRUE, last_error = NULL, updated_at = NOW()
       RETURNING id, feed_url, enabled, last_synced_at, last_error, created_at`,
      [listingId, userId, feedUrl]
    )
    try { await this.syncICalendarFeed(rows[0].id) } catch (error) { console.error('iCal feed initial sync failed:', error) }
    const { rows: refreshed } = await pool.query(
      `SELECT id, feed_url, enabled, last_synced_at, last_error, created_at FROM listing_calendar_feeds WHERE id = $1`,
      [rows[0].id]
    )
    return refreshed[0]
  },

  async removeICalendarFeed(listingId: string, feedId: string, userId: string) {
    validateUuid(listingId, 'ID объявления')
    validateUuid(feedId, 'ID календаря')
    const { rows: listings } = await pool.query('SELECT landlord_id FROM listings WHERE id = $1', [listingId])
    if (!listings[0]) throw new CalendarError('Объявление не найдено', 404)
    if (listings[0].landlord_id !== userId) throw new CalendarError('Управлять синхронизацией может только владелец объявления', 403)
    const { rowCount } = await pool.query(
      'DELETE FROM listing_calendar_feeds WHERE id = $1 AND listing_id = $2 AND owner_id = $3',
      [feedId, listingId, userId]
    )
    if (!rowCount) throw new CalendarError('Внешний календарь не найден', 404)
    await pool.query(
      `UPDATE listing_calendar_entries SET status = 'cancelled', updated_at = NOW()
       WHERE listing_id = $1 AND external_uid LIKE $2 AND kind = 'ical'`,
      [listingId, `feed:${feedId}:%`]
    )
    return { id: feedId, deleted: true }
  },

  async syncICalendarFeed(feedId: string) {
    validateUuid(feedId, 'ID календаря')
    const { rows } = await pool.query(
      'SELECT id, listing_id, owner_id, feed_url FROM listing_calendar_feeds WHERE id = $1 AND enabled = TRUE',
      [feedId]
    )
    if (!rows[0]) throw new CalendarError('Внешний календарь не найден или отключён', 404)
    const feed = rows[0]
    try {
      const safeUrl = await validateCalendarFeedUrl(feed.feed_url)
      const response = await fetch(safeUrl, { redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { Accept: 'text/calendar,text/plain;q=0.9,*/*;q=0.1' } })
      if (!response.ok) throw new CalendarError(`Сайт календаря ответил с кодом ${response.status}`, 502)
      const content = await response.text()
      if (Buffer.byteLength(content, 'utf8') > 1024 * 1024) throw new CalendarError('Файл календаря больше 1 МБ', 413)
      const result = await this.importICalendar(feed.listing_id, feed.owner_id, content, `feed:${feed.id}:`)
      await pool.query('UPDATE listing_calendar_feeds SET last_synced_at = NOW(), last_error = NULL, updated_at = NOW() WHERE id = $1', [feedId])
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Ошибка синхронизации'
      await pool.query('UPDATE listing_calendar_feeds SET last_error = $2, updated_at = NOW() WHERE id = $1', [feedId, message.slice(0, 1000)])
      throw error
    }
  },

  async syncAllICalendarFeeds() {
    const { rows } = await pool.query('SELECT id FROM listing_calendar_feeds WHERE enabled = TRUE ORDER BY updated_at ASC LIMIT 200')
    for (const feed of rows) {
      try { await this.syncICalendarFeed(feed.id) }
      catch (error) { console.error(`iCal sync failed for feed ${feed.id}:`, error) }
    }
  },

  async exportICalendar(listingId: string) {
    validateUuid(listingId, 'ID объявления')
    const { rows: listingRows } = await pool.query('SELECT id FROM listings WHERE id = $1', [listingId])
    if (!listingRows[0]) throw new CalendarError('Объявление не найдено', 404)
    const { rows } = await pool.query<CalendarEntryRow>(
      `SELECT id, start_date::text, end_date::text, kind, status, hold_expires_at, summary, external_uid
       FROM listing_calendar_entries
       WHERE listing_id = $1 AND kind <> 'hold' AND status IN ('active', 'confirmed')
       ORDER BY start_date ASC`,
      [listingId]
    )
    const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//AstaRent//Availability Calendar//RU',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
    ]
    for (const row of rows) {
      const uid = (row.external_uid || `${row.id}@astarent`).replace(/[\r\n]/g, '')
      lines.push(
        'BEGIN:VEVENT',
        `UID:${escapeICalText(uid)}`,
        `DTSTAMP:${timestamp}`,
        `DTSTART;VALUE=DATE:${row.start_date.replace(/-/g, '')}`,
        `DTEND;VALUE=DATE:${row.end_date.replace(/-/g, '')}`,
        'SUMMARY:Занято',
        'END:VEVENT'
      )
    }
    lines.push('END:VCALENDAR')
    return foldICalLines(lines).join('\r\n') + '\r\n'
  },
}

const unescapeICalText = (value: string) => value
  .replace(/\\n/gi, '\n')
  .replace(/\\,/g, ',')
  .replace(/\\;/g, ';')
  .replace(/\\\\/g, '\\')

const escapeICalText = (value: string) => value
  .replace(/\\/g, '\\\\')
  .replace(/\r?\n/g, '\\n')
  .replace(/,/g, '\\,')
  .replace(/;/g, '\\;')

const foldICalLines = (lines: string[]) => lines.flatMap(line => {
  const chunks: string[] = []
  let chunk = ''
  let bytes = 0
  for (const character of line) {
    const size = Buffer.byteLength(character, 'utf8')
    if (bytes + size > 73 && chunk) {
      chunks.push(chunk)
      chunk = ' '
      bytes = 1
    }
    chunk += character
    bytes += size
  }
  chunks.push(chunk)
  return chunks
})

const parseICalendarDate = (value: string): { date: string; dateOnly: boolean } => {
  const raw = value.trim()
  const match = raw.match(/^(\d{4})-?(\d{2})-?(\d{2})/)
  if (!match) throw new CalendarError('В файле .ics найдена дата в неподдерживаемом формате', 400)
  const date = `${match[1]}-${match[2]}-${match[3]}`
  validateDate(date, 'дата из .ics')
  return { date, dateOnly: !raw.includes('T') }
}

const addOneDay = (dateValue: string) => {
  const date = new Date(`${dateValue}T00:00:00.000Z`)
  date.setUTCDate(date.getUTCDate() + 1)
  return date.toISOString().slice(0, 10)
}

const parseICalendar = (ics: string, uidPrefix = ''): ICalEvent[] => {
  const unfolded = ics.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)
  const eventLines: string[][] = []
  let current: string[] | null = null
  for (const line of unfolded) {
    if (line.trim().toUpperCase() === 'BEGIN:VEVENT') {
      if (current) throw new CalendarError('Файл .ics содержит вложенное VEVENT', 400)
      current = []
    } else if (line.trim().toUpperCase() === 'END:VEVENT') {
      if (!current) throw new CalendarError('Файл .ics содержит некорректный VEVENT', 400)
      eventLines.push(current)
      current = null
      if (eventLines.length > 500) throw new CalendarError('В одном файле можно импортировать не более 500 событий', 400)
    } else if (current) {
      current.push(line)
    }
  }
  if (current) throw new CalendarError('Файл .ics не завершает VEVENT', 400)
  if (!eventLines.length) throw new CalendarError('В файле .ics не найдено ни одного события', 400)

  return eventLines.map(lines => {
    const property = (name: string) => lines.find(line => line.toUpperCase().startsWith(`${name}:`) || line.toUpperCase().startsWith(`${name};`))
    const valueOf = (line: string) => line.slice(line.indexOf(':') + 1)
    const uidLine = property('UID')
    const startLine = property('DTSTART')
    const endLine = property('DTEND')
    if (!startLine || !endLine) throw new CalendarError('У каждого события .ics должны быть DTSTART и DTEND', 400)
    const start = parseICalendarDate(valueOf(startLine))
    const end = parseICalendarDate(valueOf(endLine))
    let endDate = end.date
    if (endDate === start.date && !(start.dateOnly && end.dateOnly)) endDate = addOneDay(endDate)
    if (endDate <= start.date) throw new CalendarError('В файле .ics есть событие с неверным диапазоном дат', 400)
    const summaryLine = property('SUMMARY')
    const statusLine = property('STATUS')
    const summary = (summaryLine ? unescapeICalText(valueOf(summaryLine)) : 'Занято').trim().slice(0, 500) || 'Занято'
    const rawUid = uidLine ? unescapeICalText(valueOf(uidLine)).trim() : ''
    const uid = `${uidPrefix}${rawUid || createHash('sha256').update(`${start.date}|${endDate}|${summary}`).digest('hex') + '@astarent-import'}`.slice(0, 255)
    if (/[\r\n]/.test(uid)) throw new CalendarError('В файле .ics найден некорректный UID', 400)
    return {
      uid,
      startDate: start.date,
      endDate,
      summary,
      cancelled: statusLine ? valueOf(statusLine).trim().toUpperCase() === 'CANCELLED' : false,
    }
  })
}
