import { FormEvent, useCallback, useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, CalendarDays, Check, Clock3, Loader2, ShieldAlert, Star, Upload } from 'lucide-react'
import { bookingsApi } from '@/api'
import { useAuthStore } from '@/store/authStore'
import { Booking } from '@/types'

const STATUS_LABEL: Record<string, string> = {
  pending: 'Ожидает хозяина', held: 'Подтверждена', active: 'Гость заселён',
  checked_out: 'Выезд оформлен', completed: 'Завершена', cancelled: 'Отменена', disputed: 'Спор у модератора',
}
const DATE = (value: string) => new Date(`${String(value).slice(0, 10)}T00:00:00`).toLocaleDateString('ru-RU')

type RoomDraft = { name: string; condition: string; notes: string }

export default function BookingsPage() {
  const { id } = useParams()
  const { user } = useAuthStore()
  const [bookings, setBookings] = useState<Booking[]>([])
  const [booking, setBooking] = useState<Booking | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [actType, setActType] = useState<'checkin' | 'checkout' | null>(null)
  const [rooms, setRooms] = useState<RoomDraft[]>([
    { name: 'Кухня', condition: '', notes: '' },
    { name: 'Гостиная', condition: '', notes: '' },
    { name: 'Спальня', condition: '', notes: '' },
    { name: 'Санузел', condition: '', notes: '' },
  ])
  const [photos, setPhotos] = useState<File[]>([])
  const [disputeReason, setDisputeReason] = useState('')
  const [reviewRating, setReviewRating] = useState('5')
  const [reviewComment, setReviewComment] = useState('')
  const [resolution, setResolution] = useState<'return_deposit' | 'retain_deposit'>('return_deposit')
  const [resolutionNote, setResolutionNote] = useState('')

  const refresh = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const response = await bookingsApi.getAll()
      const list = (response.data.data || []) as Booking[]
      setBookings(list)
      if (id) {
        const selected = await bookingsApi.getById(id)
        setBooking(selected.data.data as Booking)
      } else setBooking(null)
    } catch (requestError: any) {
      setError(requestError.response?.data?.error || 'Не удалось загрузить брони.')
    } finally { setLoading(false) }
  }, [id])

  useEffect(() => { void refresh() }, [refresh])

  const run = async (action: () => Promise<unknown>, done: string) => {
    setSaving(true); setError(''); setMessage('')
    try { await action(); setMessage(done); await refresh() }
    catch (requestError: any) { setError(requestError.response?.data?.error || 'Не удалось выполнить действие.') }
    finally { setSaving(false) }
  }

  const submitAct = async (event: FormEvent) => {
    event.preventDefault()
    if (!booking || !actType) return
    if (!photos.length) { setError('Добавьте фотографии для фото-акта.'); return }
    if (rooms.some(room => !room.name.trim() || !room.condition.trim())) { setError('Заполните комнату и состояние для каждого пункта чек-листа.'); return }
    await run(() => bookingsApi.submitAct(booking.id, actType, rooms.map(room => ({
      ...room, photoIndexes: photos.map((_, index) => index),
    })), photos), 'Фото-акт сохранён. Статус обновится, когда вторая сторона тоже отправит акт.')
    setActType(null); setPhotos([])
  }

  if (loading) return <div className="mx-auto max-w-6xl px-4 py-12 text-center text-gray-500"><Loader2 className="mx-auto h-6 w-6 animate-spin" />Загружаем брони…</div>

  if (!id) return (
    <div className="mx-auto max-w-5xl px-4 py-8">
      <h1 className="mb-6 text-2xl font-bold text-gray-900">Мои брони</h1>
      {error && <p role="alert" className="mb-4 rounded-lg bg-red-50 p-3 text-red-700">{error}</p>}
      {bookings.length === 0 ? <div className="card p-8 text-center text-gray-600">Пока нет броней. Выберите жильё и отправьте запрос из календаря.</div> : (
        <div className="space-y-3">{bookings.map(item => (
          <Link key={item.id} to={`/bookings/${item.id}`} className="card flex flex-col gap-3 p-4 transition hover:border-primary-300 sm:flex-row sm:items-center sm:justify-between">
            <div><p className="font-semibold text-gray-900">{item.listing?.title || 'Объявление'} <span className="text-gray-500">· {STATUS_LABEL[item.status] || item.status}</span></p>
              <p className="mt-1 text-sm text-gray-600">{DATE(item.start_date)} — {DATE(item.end_date)} · {item.tenant_id === user?.id ? `Хозяин: ${item.landlord?.name}` : `Арендатор: ${item.tenant?.name}`}</p></div>
            <span className="font-bold text-primary-700">{Number(item.total_price).toLocaleString('ru-RU')} ₸</span>
          </Link>
        ))}</div>
      )}
    </div>
  )

  if (!booking) return <div className="mx-auto max-w-5xl px-4 py-8"><Link className="text-primary-700" to="/bookings">← К списку броней</Link><p className="mt-4">Бронь не найдена.</p></div>
  const isModerator = user?.role === 'moderator'
  const isTenant = booking.tenant_id === user?.id
  const isParty = isTenant || booking.landlord_id === user?.id
  const ownReview = booking.reviews?.some(review => review.author_id === user?.id)
  const checkinActs = booking.acts.filter(act => act.act_type === 'checkin')
  const checkoutActs = booking.acts.filter(act => act.act_type === 'checkout')
  const roomsForComparison = Array.from(new Set([...checkinActs, ...checkoutActs].flatMap(act => act.rooms.map(room => room.roomName))))

  const submitDispute = (event: FormEvent) => {
    event.preventDefault()
    void run(() => bookingsApi.dispute(booking.id, disputeReason), 'Спор отправлен модератору.')
    setDisputeReason('')
  }

  return (
    <div className="mx-auto max-w-6xl px-4 py-8">
      <Link to="/bookings" className="mb-5 inline-flex items-center gap-2 text-sm font-medium text-primary-700"><ArrowLeft className="h-4 w-4" />Все брони</Link>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div><h1 className="text-2xl font-bold text-gray-900">{booking.listing?.title || 'Бронь'}</h1>
          <p className="mt-1 text-gray-600">{booking.listing?.address} · {DATE(booking.start_date)} — {DATE(booking.end_date)}</p>
          <p className="mt-2 text-sm">{isTenant ? `Хозяин: ${booking.landlord.name}` : `Арендатор: ${booking.tenant.name}`}</p></div>
        <div className="rounded-xl bg-primary-50 px-4 py-3 text-right"><p className="font-semibold text-primary-900">{STATUS_LABEL[booking.status]}</p>
          <p className="mt-1 text-sm text-gray-700">{Number(booking.total_price).toLocaleString('ru-RU')} ₸ за проживание</p>
          <p className="text-xs text-gray-600">Залог: {Number(booking.deposit_amount).toLocaleString('ru-RU')} ₸ · {booking.deposit_status}</p></div>
      </div>

      {(error || message) && <p role={error ? 'alert' : 'status'} className={`mb-4 rounded-lg p-3 text-sm ${error ? 'bg-red-50 text-red-700' : 'bg-green-50 text-green-800'}`}>{error || message}</p>}

      {booking.status === 'pending' && user?.role === 'landlord' && booking.landlord_id === user.id && <button disabled={saving} onClick={() => void run(() => bookingsApi.accept(booking.id), 'Бронь подтверждена. Теперь обе стороны должны заполнить акт заселения.')} className="btn-primary mb-5 inline-flex items-center gap-2"><Check className="h-4 w-4" />Подтвердить запрос</button>}
      {isParty && ['pending', 'held', 'disputed'].includes(booking.status) && <button disabled={saving} onClick={() => void run(() => bookingsApi.cancel(booking.id, 'Отмена участником'), 'Бронь отменена, даты освобождены.')} className="mb-5 ml-2 rounded-xl border border-red-200 px-4 py-2 text-sm text-red-700">Отменить бронь</button>}

      {isParty && booking.status === 'held' && <button onClick={() => { setActType('checkin'); setError('') }} className="btn-primary mb-5 inline-flex items-center gap-2"><Upload className="h-4 w-4" />Заполнить акт заселения</button>}
      {isParty && booking.status === 'active' && <button onClick={() => { setActType('checkout'); setError('') }} className="btn-primary mb-5 inline-flex items-center gap-2"><Upload className="h-4 w-4" />Заполнить акт выезда</button>}

      {actType && <form onSubmit={submitAct} className="card mb-6 space-y-4 p-5">
        <div><h2 className="text-lg font-bold">Акт {actType === 'checkin' ? 'заселения' : 'выезда'}</h2><p className="text-sm text-gray-600">Заполните состояние каждой комнаты и добавьте фотографии. Статус поменяется после подтверждения обеих сторон.</p></div>
        {rooms.map((room, index) => <div key={index} className="grid gap-2 rounded-xl border border-border p-3 sm:grid-cols-3">
          <input aria-label="Комната" value={room.name} onChange={event => setRooms(current => current.map((item, i) => i === index ? { ...item, name: event.target.value } : item))} className="input-default" placeholder="Комната" />
          <input aria-label="Состояние" value={room.condition} onChange={event => setRooms(current => current.map((item, i) => i === index ? { ...item, condition: event.target.value } : item))} className="input-default" placeholder="Состояние комнаты" />
          <input aria-label="Комментарий" value={room.notes} onChange={event => setRooms(current => current.map((item, i) => i === index ? { ...item, notes: event.target.value } : item))} className="input-default" placeholder="Комментарий (необязательно)" />
        </div>)}
        <div className="flex flex-wrap items-center gap-3"><button type="button" onClick={() => setRooms(current => [...current, { name: '', condition: '', notes: '' }])} className="rounded-lg border border-border px-3 py-2 text-sm">+ Комната</button>
          <label className="cursor-pointer rounded-lg border border-border px-3 py-2 text-sm">Фотографии ({photos.length})<input type="file" accept="image/*" multiple onChange={event => setPhotos(Array.from(event.target.files || []).slice(0, 30))} className="sr-only" /></label>
          <button disabled={saving} type="submit" className="btn-primary">{saving ? 'Сохраняем…' : 'Отправить фото-акт'}</button>
          <button type="button" onClick={() => setActType(null)} className="rounded-lg border border-border px-3 py-2 text-sm">Закрыть</button>
        </div>
      </form>}

      {(isParty && ['pending', 'held', 'active', 'checked_out'].includes(booking.status)) && <form onSubmit={submitDispute} className="card mb-6 flex flex-col gap-3 p-5 sm:flex-row">
        <input value={disputeReason} onChange={event => setDisputeReason(event.target.value)} minLength={5} required className="input-default flex-1" placeholder="Причина спора (минимум 5 символов)" />
        <button disabled={saving} className="inline-flex items-center justify-center gap-2 rounded-xl border border-amber-300 px-4 py-2 text-amber-800"><ShieldAlert className="h-4 w-4" />Открыть спор</button>
      </form>}

      {isModerator && booking.status === 'disputed' && <form onSubmit={event => { event.preventDefault(); void run(() => bookingsApi.resolve(booking.id, resolution, resolutionNote), 'Решение по спору сохранено.') }} className="card mb-6 flex flex-col gap-3 p-5 sm:flex-row">
        <select value={resolution} onChange={event => setResolution(event.target.value as 'return_deposit' | 'retain_deposit')} className="input-default"><option value="return_deposit">Вернуть залог</option><option value="retain_deposit">Удержать залог</option></select>
        <input value={resolutionNote} onChange={event => setResolutionNote(event.target.value)} className="input-default flex-1" placeholder="Комментарий модератора" />
        <button disabled={saving} className="btn-primary">Применить решение</button>
      </form>}

      <div className="grid gap-6 lg:grid-cols-2">
        <section className="card p-5"><h2 className="mb-4 flex items-center gap-2 font-bold"><Clock3 className="h-5 w-5 text-primary-600" />История брони</h2>
          {booking.events.length === 0 ? <p className="text-sm text-gray-500">Событий пока нет.</p> : <ol className="space-y-3">{booking.events.map(event => <li key={event.id} className="border-l-2 border-primary-200 pl-3"><p className="font-medium text-gray-800">{event.event_type.replaceAll('_', ' ')}</p><p className="text-xs text-gray-500">{new Date(event.created_at).toLocaleString('ru-RU')} · {event.actor_name || 'система'}</p></li>)}</ol>}
        </section>
        <section className="card p-5"><h2 className="mb-4 flex items-center gap-2 font-bold"><CalendarDays className="h-5 w-5 text-primary-600" />Условия и залог</h2>
          <p className="text-sm text-gray-700">Стоимость: {Number(booking.total_price).toLocaleString('ru-RU')} ₸ ({Math.max(0, Math.round((new Date(`${booking.end_date}T00:00:00`).getTime() - new Date(`${booking.start_date}T00:00:00`).getTime()) / 86400000))} ночей)</p>
          <p className="mt-2 text-sm text-gray-700">Залог: {Number(booking.deposit_amount).toLocaleString('ru-RU')} ₸ — статус «{booking.deposit_status}»</p>
          {booking.dispute_reason && <p className="mt-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">Спор: {booking.dispute_reason}</p>}
          <p className="mt-3 text-xs text-gray-500">Статус залога фиксируется в приложении; денежный перевод или возврат через платёжную систему не подключён.</p>
        </section>
      </div>

      {roomsForComparison.length > 0 && <section className="card mt-6 p-5"><h2 className="mb-4 font-bold">Фото-сравнение: до и после, по комнатам</h2>
        <div className="space-y-4">{roomsForComparison.map(name => {
          const before = checkinActs.flatMap(act => act.rooms.filter(room => room.roomName === name))
          const after = checkoutActs.flatMap(act => act.rooms.filter(room => room.roomName === name))
          return <div key={name} className="rounded-xl border border-border p-3"><h3 className="mb-2 font-semibold">{name}</h3><div className="grid gap-3 md:grid-cols-2">
            {[{ title: 'Заселение', rooms: before }, { title: 'Выезд', rooms: after }].map(group => <div key={group.title}><p className="mb-2 text-xs font-medium text-gray-600">{group.title}</p><div className="flex flex-wrap gap-2">{group.rooms.flatMap(room => room.photos).map((src, i) => <img key={`${group.title}-${i}`} src={src} alt={`${name}: ${group.title}`} className="h-24 w-32 rounded-lg object-cover" />)}</div><p className="mt-1 text-xs text-gray-600">{group.rooms.map(room => room.condition).join('; ') || 'Акт ещё не отправлен'}</p></div>)}
          </div></div>
        })}</div>
      </section>}

      {booking.status === 'completed' && isParty && !ownReview && <form onSubmit={event => { event.preventDefault(); void run(() => bookingsApi.review(booking.id, Number(reviewRating), reviewComment), 'Отзыв сохранён. Он станет виден после отзыва второй стороны или через 7 дней.') }} className="card mt-6 space-y-3 p-5">
        <h2 className="font-bold">Оценить вторую сторону</h2><label className="flex items-center gap-2 text-sm"><Star className="h-4 w-4 text-amber-500" />Оценка<select value={reviewRating} onChange={event => setReviewRating(event.target.value)} className="input-default max-w-24">{[5,4,3,2,1].map(value => <option key={value}>{value}</option>)}</select></label>
        <textarea value={reviewComment} onChange={event => setReviewComment(event.target.value)} maxLength={2000} className="input-default" placeholder="Комментарий (необязательно)" />
        <button disabled={saving} className="btn-primary">Отправить отзыв</button><p className="text-xs text-gray-500">Отзывы скрыты от второй стороны, пока она не оставит свой отзыв; иначе они откроются автоматически через 7 дней.</p>
      </form>}
      {booking.reviews.length > 0 && <section className="card mt-6 p-5"><h2 className="mb-3 font-bold">Отзывы</h2>{booking.reviews.map(review => <p key={review.id} className="mb-2 text-sm">Оценка: {review.rating}/5 {review.comment && `· ${review.comment}`}</p>)}</section>}
    </div>
  )
}
