import React, { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { SlidersHorizontal, Search, X } from 'lucide-react'
import { useListingsStore } from '@/store/listingsStore'
import ListingCard from '@/components/listings/ListingCard'
import ListingFilters from '@/components/listings/ListingFilters'
import AstaMap from '@/components/AstaMap'

const SORT_OPTIONS = [
  { value: 'newest', label: 'Сначала новые' },
  { value: 'price_asc', label: 'Цена: по возрастанию' },
  { value: 'price_desc', label: 'Цена: по убыванию' },
  { value: 'rating', label: 'По рейтингу арендодателя' },
]

export default function ListingsPage() {
  const { listings, total, isLoading, filters, setFilters, fetchListings } = useListingsStore()
  const [searchParams] = useSearchParams()
  const [showFilters, setShowFilters] = useState(false)
  const [searchInput, setSearchInput] = useState('')
  const [view, setView] = useState<'list' | 'map'>('list')
  const [selectedListing, setSelectedListing] = useState<string | null>(null)

  useEffect(() => {
    const init: any = {}
    if (searchParams.get('search')) init.search = searchParams.get('search')
    if (searchParams.get('priceMin')) init.priceMin = Number(searchParams.get('priceMin'))
    if (searchParams.get('priceMax')) init.priceMax = Number(searchParams.get('priceMax'))
    if (searchParams.get('district')) init.district = searchParams.get('district')
    fetchListings({ ...filters, ...init })
    if (init.search) setSearchInput(init.search)
  }, [])

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault()
    setFilters({ search: searchInput || undefined })
  }

  return (
    <div className="max-w-7xl mx-auto px-4 py-6">
      {/* Top bar */}
      <div className="flex flex-col md:flex-row gap-3 mb-6">
        <form onSubmit={handleSearch} className="flex-1 flex items-center bg-white rounded-xl border border-border px-4 py-2.5 gap-2 shadow-sm">
          <Search className="w-4 h-4 text-gray-400 flex-shrink-0" />
          <input
            type="text"
            placeholder="Поиск по объявлениям..."
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            className="flex-1 text-sm outline-none text-gray-800 placeholder-gray-400"
          />
          {searchInput && (
            <button type="button" onClick={() => { setSearchInput(''); setFilters({ search: undefined }) }}>
              <X className="w-4 h-4 text-gray-400 hover:text-gray-600" />
            </button>
          )}
        </form>

        <select
          value={filters.sortBy || 'newest'}
          onChange={e => setFilters({ sortBy: e.target.value as any })}
          className="bg-white border border-border rounded-xl px-4 py-2.5 text-sm text-gray-700 outline-none cursor-pointer shadow-sm"
        >
          {SORT_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>

        <div className="flex rounded-xl border border-border bg-white p-1 shadow-sm">
          <button type="button" onClick={() => setView('list')} className={`rounded-lg px-3 py-2 text-sm ${view === 'list' ? 'bg-primary-600 text-white' : 'text-gray-600'}`}>
            Список
          </button>
          <button type="button" onClick={() => setView('map')} className={`rounded-lg px-3 py-2 text-sm ${view === 'map' ? 'bg-primary-600 text-white' : 'text-gray-600'}`}>
            Карта
          </button>
        </div>

        <button onClick={() => setShowFilters(!showFilters)} className="md:hidden flex items-center gap-2 bg-white border border-border rounded-xl px-4 py-2.5 text-sm font-medium shadow-sm">
          <SlidersHorizontal className="w-4 h-4" />
          Фильтры
        </button>
      </div>

      <div className="flex gap-6">
        {/* Desktop Filters */}
        <aside className="hidden md:block w-64 flex-shrink-0 sticky top-20 h-fit">
          <ListingFilters />
        </aside>

        {/* Listings grid */}
        <div className="flex-1">
          <p className="text-sm text-text mb-4">
            Найдено <span className="font-semibold text-gray-900">{total}</span> объявлений
          </p>

          {isLoading ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-5">
              {[...Array(9)].map((_, i) => (
                <div key={i} className="card h-72 animate-pulse">
                  <div className="h-48 bg-gray-200 rounded-t-2xl" />
                  <div className="p-4 space-y-2">
                    <div className="h-4 bg-gray-200 rounded w-3/4" />
                    <div className="h-3 bg-gray-200 rounded w-1/2" />
                  </div>
                </div>
              ))}
            </div>
          ) : view === 'map' ? (
            <div className="grid grid-cols-1 lg:grid-cols-[1.2fr_.8fr] gap-4">
              <div className="relative">
                <AstaMap listings={listings} selectedId={selectedListing} height="580px" />

                {listings.length > 0 && !listings.some(l => Number.isFinite(l.latitude) && Number.isFinite(l.longitude)) && (
                  <div className="absolute left-3 top-3 rounded-xl bg-white/95 p-3 text-sm text-gray-700 shadow">
                    У этих объявлений пока нет координат. Откройте редактирование и отметьте жильё на карте.
                  </div>
                )}

                {listings.length === 0 && (
                  <div className="absolute left-1/2 top-1/2 w-[min(90%,360px)] -translate-x-1/2 -translate-y-1/2 rounded-xl bg-white/95 p-5 text-center shadow">
                    <p className="font-semibold text-gray-800">Объявлений пока нет</p>
                    <p className="mt-1 text-sm text-gray-500">Сбросьте фильтры или добавьте первое объявление.</p>
                    <button
                      onClick={() => {
                        setSearchInput('')
                        setFilters({
                          search: undefined,
                          district: undefined,
                          priceMin: undefined,
                          priceMax: undefined,
                          rooms: undefined,
                        })
                      }}
                      className="mt-3 text-sm font-semibold text-primary-700"
                    >
                      Сбросить фильтры
                    </button>
                  </div>
                )}
              </div>

              <div className="space-y-3">
                {listings.slice(0, 8).map(listing => (
                  <button
                    key={listing.id}
                    type="button"
                    onClick={() => setSelectedListing(listing.id)}
                    className={`w-full rounded-xl border bg-white p-3 text-left shadow-sm ${
                      selectedListing === listing.id
                        ? 'border-primary-500 ring-2 ring-primary-100'
                        : 'border-border'
                    }`}
                  >
                    <p className="font-semibold text-gray-900">{listing.title}</p>
                    <p className="mt-1 text-sm text-text">{listing.district} район</p>
                    <p className="mt-1 text-sm text-gray-600">
                      Адрес: {listing.address || 'не указан'}
                    </p>
                    <p className="mt-1 font-bold text-primary-700">
                      {listing.price.toLocaleString('ru-RU')} ₸ / мес.
                    </p>
                  </button>
                ))}
              </div>
            </div>
          ) : listings.length === 0 ? (
            <div className="text-center py-20">
              <div className="text-5xl mb-4">🏠</div>
              <h3 className="text-lg font-semibold text-gray-700 mb-2">Объявления не найдены</h3>
              <p className="text-text text-sm mb-4">Измените параметры поиска или сбросьте фильтры.</p>
              <button
                onClick={() => {
                  setSearchInput('')
                  setFilters({
                    search: undefined,
                    district: undefined,
                    priceMin: undefined,
                    priceMax: undefined,
                    rooms: undefined,
                  })
                }}
                className="btn-primary"
              >
                Сбросить фильтры
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-5">
              {listings.map(l => <ListingCard key={l.id} listing={l} />)}
            </div>
          )}
        </div>
      </div>

      {/* Mobile Filters Drawer */}
      {showFilters && (
        <div className="fixed inset-0 z-50 md:hidden">
          <div className="absolute inset-0 bg-black/40" onClick={() => setShowFilters(false)} />
          <div className="absolute bottom-0 left-0 right-0 bg-white rounded-t-2xl p-4 max-h-[85vh] overflow-y-auto">
            <ListingFilters onClose={() => setShowFilters(false)} />
          </div>
        </div>
      )}
    </div>
  )
}
