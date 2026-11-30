import { useEffect } from 'react'
import { Link } from 'react-router-dom'
import { CircleMarker, MapContainer, Popup, TileLayer, useMap, useMapEvents } from 'react-leaflet'
import 'leaflet/dist/leaflet.css'

export type MapListing = {
  id: string
  title: string
  address?: string
  price: number
  latitude?: number | null
  longitude?: number | null
}

type AstaMapProps = {
  listings?: MapListing[]
  point?: { latitude: number; longitude: number } | null
  onPick?: (latitude: number, longitude: number) => void
  selectedId?: string | null
  height?: string
}

const ASTANA_CENTER: [number, number] = [51.1282, 71.4304]

function ClickToPick({ onPick }: { onPick?: AstaMapProps['onPick'] }) {
  useMapEvents({
    click(event) {
      onPick?.(event.latlng.lat, event.latlng.lng)
    },
  })

  return null
}

function KeepMapCentered({ center }: { center: [number, number] }) {
  const map = useMap()

  useEffect(() => {
    map.setView(center, map.getZoom())
  }, [center[0], center[1], map])

  return null
}

export default function AstaMap({
  listings = [],
  point = null,
  onPick,
  selectedId,
  height = '520px',
}: AstaMapProps) {
  const locatedListings = listings.filter(
    listing => Number.isFinite(listing.latitude) && Number.isFinite(listing.longitude)
  )

  const selectedListing = locatedListings.find(listing => listing.id === selectedId)
  const firstLocated = locatedListings[0]

  const center: [number, number] = point
    ? [point.latitude, point.longitude]
    : selectedListing
      ? [selectedListing.latitude!, selectedListing.longitude!]
      : firstLocated
        ? [firstLocated.latitude!, firstLocated.longitude!]
        : ASTANA_CENTER

  return (
    <div className="overflow-hidden rounded-2xl border border-border" style={{ height, width: '100%' }}>
      <MapContainer center={center} zoom={point ? 15 : 12} scrollWheelZoom className="h-full w-full">
        <KeepMapCentered center={center} />
        <ClickToPick onPick={onPick} />

        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
          url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
        />

        {point && (
          <CircleMarker
            center={[point.latitude, point.longitude]}
            radius={10}
            pathOptions={{ color: '#1d4ed8', fillColor: '#3b82f6', fillOpacity: 0.9 }}
          >
            <Popup>Точка объявления</Popup>
          </CircleMarker>
        )}

        {locatedListings.map(listing => (
          <CircleMarker
            key={listing.id}
            center={[listing.latitude!, listing.longitude!]}
            radius={selectedId === listing.id ? 11 : 8}
            pathOptions={{
              color: '#ffffff',
              weight: 2,
              fillColor: selectedId === listing.id ? '#1d4ed8' : '#2563eb',
              fillOpacity: 0.95,
            }}
          >
            <Popup>
              <strong>{listing.title}</strong>
              <br />
              Адрес: {listing.address || 'не указан'}
              <br />
              {listing.price.toLocaleString('ru-RU')} ₸ в месяц
              <br />
              <Link to={`/listings/${listing.id}`}>Открыть объявление</Link>
            </Popup>
          </CircleMarker>
        ))}
      </MapContainer>
    </div>
  )
}
