import { ChangeEvent, FormEvent, useCallback, useEffect, useMemo, useState } from 'react'
import { CalendarDays, Check, ChevronLeft, ChevronRight, Download, Loader2, LockKeyhole, RefreshCw, Timer, Trash2, Upload } from 'lucide-react'
import { Link } from 'react-router-dom'
import { bookingsApi, calendarApi } from '@/api'
import { CalendarEntry } from '@/types'

type ListingCalendarProps = {
  listingId: string
  isOwner: boolean
  isAuthenticated: boolean
  userRole?: 'tenant' | 'landlord'
  onLogin: () => void
}

type SavedHold = { id: string; startDate: string; endDate: string; expiresAt: string }
type SavedFeed = { id: string; feed_url: string; last_synced_at?: string | null; last_error?: string | null }

const pad = (value: number) => String(value).padStart(2, '0')
const dateKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
const localDate = (value: string) => {
  const [year, month, day] = value.split('-').map(Number)
  return new Date(year, month - 1, day)
}
const moveDate = (date: Date, amount: number) => {
  const result = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  result.setDate(result.getDate() + amount)
  return result
}
const monthStart = (date: Date) => new Date(date.getFullYear(), date.getMonth(), 1)
const rangeHasConflict = (entries: CalendarEntry[], startDate: string, endDate: string) =>
  entries.some(entry => startDate < entry.endDate && endDate > entry.startDate)
const displayDate = (value: string) => localDate(value).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })
const holdKey = (listingId: string) => `astarent-calendar-hold:${listingId}`

export default function ListingCalendar({ listingId, isOwner, isAuthenticated, userRole, onLogin }: ListingCalendarProps) {
  const [month, setMonth] = useState(() => monthStart(new Date()))
  const [entries, setEntries] = useState<CalendarEntry[]>([])
  const [rangeStart, setRangeStart] = useState<string | null>(null)
  const [rangeEnd, setRangeEnd] = useState<string | null>(null)
  const [hold, setHold] = useState<SavedHold | null>(null)
  const [feeds, setFeeds] = useState<SavedFeed[]>([])
  const [feedUrl, setFeedUrl] = useState('')
  const [secondsLeft, setSecondsLeft] = useState(0)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  const from = dateKey(month)
  const to = dateKey(new Date(month.getFullYear(), month.getMonth() + 2, 1))

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const response = await calendarApi.get(listingId, from, to)
      setEntries(response.data.data || [])
      if (isOwner) {
        const feedResponse = await calendarApi.getFeeds(listingId)
        setFeeds(feedResponse.data.data || [])
      }
    } catch {
      setError('Не удалось загрузить календарь. Попробуйте обновить страницу.')
    } finally {
      setLoading(false)
    }
  }, [listingId, from, to, isOwner])

  useEffect(() => {
    setError('')
    void refresh()
  }, [refresh])

  useEffect(() => {
    const timer = window.setInterval(() => { void refresh() }, 60_000)
    return () => window.clearInterval(timer)
  }, [refresh])

  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(holdKey(listingId))
      if (!saved) { setHold(null); return }
      const parsed = JSON.parse(saved) as SavedHold
      if (new Date(parsed.expiresAt).getTime() > Date.now()) setHold(parsed)
      else sessionStorage.removeItem(holdKey(listingId))
    } catch {
      sessionStorage.removeItem(holdKey(listingId))
    }
  }, [listingId])

  useEffect(() => {
    if (!hold) return
    const update = () => {
      const remaining = Math.max(0, Math.ceil((new Date(hold.expiresAt).getTime() - Date.now()) / 1000))
      setSecondsLeft(remaining)
      if (remaining === 0) {
        setHold(null)
        sessionStorage.removeItem(holdKey(listingId))
        void refresh()
      }
    }
    update()
    const timer = window.setInterval(update, 1000)
    return () => window.clearInterval(timer)
  }, [hold, listingId, refresh])

  const firstWeekday = (month.getDay() + 6) % 7
  const totalCells = Math.ceil((firstWeekday + new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()) / 7) * 7
  const calendarDays = useMemo(() => Array.from({ length: totalCells }, (_, index) => moveDate(month, index - firstWeekday)), [month, totalCells, firstWeekday])
  const ownerBlocks = entries.filter(entry => entry.kind === 'owner_block' && entry.status === 'active')

  const isBusy = (day: string) => entries.some(entry => day >= entry.startDate && day < entry.endDate)
  const isInSelection = (day: string) => Boolean(rangeStart && rangeEnd && day >= rangeStart && day < rangeEnd)

  const selectDay = (day: string) => {
    setError('')
    setMessage('')
    if (day < dateKey(new Date())) return
    if (!rangeStart || rangeEnd) {
      if (isBusy(day)) return
      setRangeStart(day)
      setRangeEnd(null)
      return
    }
    if (day <= rangeStart) {
      if (isBusy(day)) return
      setRangeStart(day)
      setRangeEnd(null)
      return
    }
    if (rangeHasConflict(entries, rangeStart, day)) {
      setError('В выбранном периоде есть занятые даты. Выберите другой выезд или период.')
      return
    }
    setRangeEnd(day)
  }

  const clearSelection = () => {
    setRangeStart(null)
    setRangeEnd(null)
  }

  const handleHold = async () => {
    if (!rangeStart || !rangeEnd) return
    if (!isAuthenticated) { onLogin(); return }
    if (userRole !== 'tenant') {
      setError('Бронировать даты может только арендатор.')
      return
    }
    setSaving(true)
    setError('')
    setMessage('')
    try {
      const response = await bookingsApi.create(listingId, rangeStart, rangeEnd)
      const raw = response.data.data
      const data: SavedHold = {
        id: raw.id,
        startDate: raw.start_date,
        endDate: raw.end_date,
        expiresAt: raw.hold_expires_at,
      }
      setHold(data)
      sessionStorage.setItem(holdKey(listingId), JSON.stringify(data))
      clearSelection()
      setMessage('Запрос отправлен хозяину. Даты удерживаются 15 минут, отслеживать бронь можно в разделе «Брони».')
      await refresh()
    } catch (requestError: any) {
      setError(requestError.response?.data?.error || 'Не удалось удержать эти даты.')
      await refresh()
    } finally {
      setSaving(false)
    }
  }

  const blockSelectedDates = async () => {
    if (!rangeStart || !rangeEnd) return
    setSaving(true)
    setError('')
    setMessage('')
    try {
      await calendarApi.block(listingId, rangeStart, rangeEnd)
      clearSelection()
      setMessage('Даты закрыты для бронирования.')
      await refresh()
    } catch (requestError: any) {
      setError(requestError.response?.data?.error || 'Не удалось закрыть эти даты.')
      await refresh()
    } finally {
      setSaving(false)
    }
  }

  const removeBlock = async (entryId: string) => {
    setSaving(true)
    setError('')
    try {
      await calendarApi.deleteBlock(listingId, entryId)
      setMessage('Блокировка снята.')
      await refresh()
    } catch (requestError: any) {
      setError(requestError.response?.data?.error || 'Не удалось снять блокировку.')
    } finally {
      setSaving(false)
    }
  }

  const importCalendar = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (!file.name.toLowerCase().endsWith('.ics')) {
      setError('Выберите файл календаря с расширением .ics.')
      return
    }
    setSaving(true)
    setError('')
    setMessage('')
    try {
      const result = await calendarApi.importIcs(listingId, await file.text())
      const counts = result.data.data
      setMessage(`Импорт завершён: добавлено ${counts.imported}, отменено ${counts.cancelled}.`)
      await refresh()
    } catch (requestError: any) {
      setError(requestError.response?.data?.error || 'Не удалось импортировать календарь.')
      await refresh()
    } finally {
      setSaving(false)
    }
  }

  const exportCalendar = async () => {
    setSaving(true)
    setError('')
    try {
      const response = await calendarApi.exportIcs(listingId)
      const url = URL.createObjectURL(response.data)
      const link = document.createElement('a')
      link.href = url
      link.download = `astarent-${listingId}-calendar.ics`
      link.click()
      URL.revokeObjectURL(url)
    } catch {
      setError('Не удалось скачать календарь.')
    } finally {
      setSaving(false)
    }
  }

  const addFeed = async (event: FormEvent) => {
    event.preventDefault()
    setSaving(true); setError(''); setMessage('')
    try {
      const response = await calendarApi.addFeed(listingId, feedUrl)
      const feed = response.data.data as SavedFeed
      setFeedUrl('')
      setMessage(feed.last_error ? `Ссылка сохранена, но первая синхронизация не прошла: ${feed.last_error}` : 'Ссылка сохранена, календарь синхронизирован.')
      await refresh()
    } catch (requestError: any) { setError(requestError.response?.data?.error || 'Не удалось сохранить ссылку.') }
    finally { setSaving(false) }
  }

  const syncFeed = async (feedId: string) => {
    setSaving(true); setError(''); setMessage('')
    try { await calendarApi.syncFeed(listingId, feedId); setMessage('Внешний календарь обновлён.'); await refresh() }
    catch (requestError: any) { setError(requestError.response?.data?.error || 'Синхронизация не удалась.'); await refresh() }
    finally { setSaving(false) }
  }

  const deleteFeed = async (feedId: string) => {
    setSaving(true); setError('')
    try { await calendarApi.deleteFeed(listingId, feedId); setMessage('Ссылка удалена, импортированные даты освобождены.'); await refresh() }
    catch (requestError: any) { setError(requestError.response?.data?.error || 'Не удалось удалить ссылку.') }
    finally { setSaving(false) }
  }

  return (
    <section className="card p-5 sm:p-6" aria-labelledby="listing-calendar-heading">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
        <div>
          <h2 id="listing-calendar-heading" className="flex items-center gap-2 text-lg font-bold text-gray-900">
            <CalendarDays className="w-5 h-5 text-primary-600" /> Календарь занятости
          </h2>
          <p className="text-sm text-text mt-1">Выберите даты заезда и выезда. Дата выезда не входит в бронь.</p>
        </div>
        {isOwner && (
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={exportCalendar} disabled={saving} className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm hover:bg-gray-50 disabled:opacity-50">
              <Download className="w-4 h-4" /> Экспорт .ics
            </button>
            <label className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm hover:bg-gray-50 ${saving ? 'pointer-events-none opacity-50' : ''}`}>
              <Upload className="w-4 h-4" /> Импорт .ics
              <input type="file" accept=".ics,text/calendar" onChange={importCalendar} className="sr-only" disabled={saving} />
            </label>
          </div>
        )}
      </div>

      {isOwner && <div className="mb-5 rounded-xl border border-border bg-gray-50 p-4">
        <h3 className="font-semibold text-gray-900">Автоматический импорт календаря</h3>
        <p className="mt-1 text-xs text-gray-600">Добавьте HTTPS-ссылку на внешний .ics. AstaRent синхронизирует её при добавлении и затем каждые 30 минут.</p>
        <form onSubmit={addFeed} className="mt-3 flex flex-col gap-2 sm:flex-row">
          <input type="url" value={feedUrl} onChange={event => setFeedUrl(event.target.value)} required placeholder="https://…/calendar.ics" className="input-default flex-1" />
          <button type="submit" disabled={saving} className="btn-primary">Добавить ссылку</button>
        </form>
        {feeds.length > 0 && <ul className="mt-3 space-y-2">{feeds.map(feed => <li key={feed.id} className="flex flex-col gap-2 rounded-lg bg-white p-3 text-xs sm:flex-row sm:items-center sm:justify-between">
          <span className="min-w-0 break-all">{feed.feed_url}<br /><span className={feed.last_error ? 'text-red-700' : 'text-gray-500'}>{feed.last_error || (feed.last_synced_at ? `Последняя синхронизация: ${new Date(feed.last_synced_at).toLocaleString('ru-RU')}` : 'Ожидает первой синхронизации')}</span></span>
          <span className="flex shrink-0 gap-2"><button type="button" onClick={() => syncFeed(feed.id)} disabled={saving} className="inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1"><RefreshCw className="h-3.5 w-3.5" />Обновить</button><button type="button" onClick={() => deleteFeed(feed.id)} disabled={saving} className="rounded-lg border border-red-200 px-2 py-1 text-red-700">Удалить</button></span>
        </li>)}</ul>}
      </div>}

      <div className="flex items-center justify-between border-y border-border py-3 mb-3">
        <button type="button" aria-label="Предыдущий месяц" onClick={() => { setMonth(value => new Date(value.getFullYear(), value.getMonth() - 1, 1)); clearSelection() }} className="rounded-lg p-2 hover:bg-gray-100">
          <ChevronLeft className="w-5 h-5" />
        </button>
        <h3 className="font-semibold capitalize text-gray-900">{month.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' })}</h3>
        <button type="button" aria-label="Следующий месяц" onClick={() => { setMonth(value => new Date(value.getFullYear(), value.getMonth() + 1, 1)); clearSelection() }} className="rounded-lg p-2 hover:bg-gray-100">
          <ChevronRight className="w-5 h-5" />
        </button>
      </div>

      <div className="grid grid-cols-7 gap-1 text-center text-xs text-text mb-1">
        {['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map(day => <div key={day} className="py-2 font-medium">{day}</div>)}
      </div>
      <div className="grid grid-cols-7 gap-1" aria-busy={loading}>
        {calendarDays.map((date, index) => {
          const day = dateKey(date)
          const inMonth = date.getMonth() === month.getMonth()
          const past = day < dateKey(new Date())
          const busy = isBusy(day)
          const selected = day === rangeStart || day === rangeEnd || isInSelection(day)
          const isCheckout = Boolean(rangeStart && !rangeEnd && day > rangeStart && !rangeHasConflict(entries, rangeStart, day))
          const unavailable = past || (busy && !isCheckout) || (!inMonth && day < from)
          return (
            <button
              key={`${day}-${index}`}
              type="button"
              disabled={unavailable || loading}
              onClick={() => selectDay(day)}
              aria-label={`${date.toLocaleDateString('ru-RU')}${busy ? ', занято' : ', свободно'}`}
              className={`relative aspect-square min-h-9 rounded-lg text-sm transition
                ${!inMonth ? 'text-gray-300' : 'text-gray-800'}
                ${busy ? 'bg-red-50 text-red-400 line-through' : 'hover:bg-primary-50'}
                ${selected ? '!bg-primary-600 !text-white !no-underline' : ''}
                ${unavailable ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}
                ${rangeStart === day || rangeEnd === day ? 'ring-2 ring-primary-600 ring-offset-1' : ''}`}
            >
              {date.getDate()}
            </button>
          )
        })}
      </div>

      <div className="flex flex-wrap gap-x-4 gap-y-2 text-xs text-text mt-4">
        <span className="inline-flex items-center gap-1.5"><i className="w-3 h-3 rounded bg-gray-100 border border-gray-200" /> Свободно</span>
        <span className="inline-flex items-center gap-1.5"><i className="w-3 h-3 rounded bg-red-100" /> Занято</span>
        <span className="inline-flex items-center gap-1.5"><i className="w-3 h-3 rounded bg-primary-600" /> Выбрано</span>
        {loading && <span className="inline-flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Обновляем</span>}
      </div>

      <div className="mt-4 rounded-xl bg-gray-50 p-3 text-sm">
        <p>{rangeStart ? `Заезд: ${displayDate(rangeStart)}` : 'Нажмите свободную дату заезда.'}</p>
        {rangeStart && <p className="mt-1">{rangeEnd ? `Выезд: ${displayDate(rangeEnd)}` : 'Теперь выберите дату выезда.'}</p>}
      </div>

      {hold && (
        <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4">
          <p className="flex items-center gap-2 font-medium text-amber-900"><Timer className="w-4 h-4" /> Даты удерживаются ещё {Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, '0')}</p>
          <p className="mt-1 text-sm text-amber-800">{displayDate(hold.startDate)} — {displayDate(hold.endDate)} (день выезда не включён)</p>
          <Link to="/bookings" className="btn-primary mt-3 inline-flex items-center gap-2">
            <Check className="w-4 h-4" /> Открыть мои брони
          </Link>
        </div>
      )}

      {rangeStart && rangeEnd && !hold && (
        <div className="mt-4 flex flex-wrap gap-2">
          {isOwner ? (
            <button type="button" onClick={blockSelectedDates} disabled={saving} className="btn-primary inline-flex items-center gap-2 disabled:opacity-50">
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <LockKeyhole className="w-4 h-4" />} Закрыть даты
            </button>
          ) : (
            <button type="button" onClick={handleHold} disabled={saving} className="btn-primary inline-flex items-center gap-2 disabled:opacity-50">
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <CalendarDays className="w-4 h-4" />} Удержать даты на 15 минут
            </button>
          )}
          <button type="button" onClick={clearSelection} disabled={saving} className="rounded-xl border border-border px-4 py-2 text-sm text-gray-700 hover:bg-gray-50">Сбросить</button>
        </div>
      )}

      {ownerBlocks.length > 0 && isOwner && (
        <div className="mt-5 border-t border-border pt-4">
          <h4 className="mb-2 text-sm font-semibold text-gray-900">Ваши ручные блокировки</h4>
          <ul className="space-y-2">
            {ownerBlocks.map(entry => (
              <li key={entry.id} className="flex items-center justify-between gap-3 rounded-lg bg-gray-50 px-3 py-2 text-sm">
                <span>{displayDate(entry.startDate)} — {displayDate(entry.endDate)}</span>
                <button type="button" onClick={() => removeBlock(entry.id)} disabled={saving} aria-label="Снять блокировку" className="rounded p-1.5 text-red-600 hover:bg-red-50 disabled:opacity-50">
                  <Trash2 className="w-4 h-4" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {message && <p role="status" className="mt-4 rounded-lg bg-green-50 px-3 py-2 text-sm text-green-800">{message}</p>}
      {error && <p role="alert" className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
    </section>
  )
}
