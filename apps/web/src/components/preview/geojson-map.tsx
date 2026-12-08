'use client'

import { useRef, useEffect } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'

/** Default center: Japan */
const DEFAULT_CENTER: L.LatLngExpression = [36.0, 138.0]
const DEFAULT_ZOOM = 5
/**
 * A point as a filled dot with a darker rim of its own colour: it stands out
 * from the tiles' lines where Leaflet's default — a thin ring — does not, and
 * dense points still read as the colour rather than a white blot of rims
 */
const POINT_STYLE: L.CircleMarkerOptions = {
  radius: 6,
  color: '#1e3a8a',
  weight: 1,
  fillColor: '#2563eb',
  fillOpacity: 0.85,
}
/** The closest a fit to the shapes zooms in */
const FIT_MAX_ZOOM = 16

function escapeHtml(str: string): string {
  return str.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c
  )
}

function displayValue(v: unknown): string {
  return typeof v === 'object' ? JSON.stringify(v) : String(v)
}

function onEachFeature(feature: GeoJSON.Feature, layer: L.Layer) {
  const hasValue = (v: unknown) => v != null && v !== ''
  if (!Object.values(feature.properties ?? {}).some(hasValue)) return

  // Built when opened: a table's map holds a popup for every row
  layer.bindPopup(
    () =>
      `<table style="font-size:12px">${Object.entries(feature.properties ?? {})
        .filter(([, v]) => hasValue(v))
        .map(
          ([k, v]) =>
            `<tr><td style="padding:2px 8px 2px 0;font-weight:600">${escapeHtml(String(k))}</td><td style="padding:2px 0">${escapeHtml(displayValue(v))}</td></tr>`
        )
        .join('')}</table>`,
    { maxWidth: 400 }
  )
}

interface GeoJsonMapProps {
  data: GeoJSON.GeoJsonObject
  /** In pixels: the preview's map, or a cell's small one (ADR-066 §決定 7) */
  height?: number
  /** The choice of base map, which a small map has no room for */
  baseMapChoice?: boolean
}

export default function GeoJsonMap({ data, height = 500, baseMapChoice = true }: GeoJsonMapProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<L.Map | null>(null)

  useEffect(() => {
    if (!containerRef.current) return

    // Clean up previous map instance (data changed)
    if (mapRef.current) {
      mapRef.current.remove()
      mapRef.current = null
    }

    // One canvas, and a point as a circle drawn on it rather than a marker: a
    // marker is two images in the page, and 20,000 points took 68 s to show
    // against 2 s drawn (measured, as was 280 s against 3 s for 80,000)
    const map = L.map(containerRef.current, { preferCanvas: true })
    mapRef.current = map

    // Tile layers
    const osm = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution:
        '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    })
    const gsi = L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png', {
      attribution:
        '&copy; <a href="https://maps.gsi.go.jp/development/ichiran.html">国土地理院</a>',
    })

    osm.addTo(map)
    if (baseMapChoice) {
      L.control
        .layers({ OpenStreetMap: osm, 国土地理院: gsi }, undefined, { position: 'topright' })
        .addTo(map)
    }

    // GeoJSON layer
    const geoJsonLayer = L.geoJSON(data, {
      onEachFeature,
      pointToLayer: (_f, latlng) => L.circleMarker(latlng, POINT_STYLE),
    }).addTo(map)

    // Fit bounds or fall back to default center. A lone point has bounds of no
    // size, which would zoom in as far as the tiles go: a few streets around it
    // say where it is
    const bounds = geoJsonLayer.getBounds()
    const fit = () =>
      bounds.isValid()
        ? map.fitBounds(bounds, { maxZoom: FIT_MAX_ZOOM })
        : map.setView(DEFAULT_CENTER, DEFAULT_ZOOM)
    fit()

    // Leaflet measures its box once: a map made in a hidden tab has none, and
    // is fitted again when the tab first shows it
    const box = containerRef.current
    let fitted = box.clientWidth > 0
    const resized = new ResizeObserver(() => {
      if (box.clientWidth === 0) return
      map.invalidateSize()
      if (!fitted) fit()
      fitted = true
    })
    resized.observe(box)

    return () => {
      resized.disconnect()
      map.remove()
      mapRef.current = null
    }
  }, [data, baseMapChoice])

  return (
    <div
      ref={containerRef}
      className="relative z-0 overflow-hidden rounded-lg border"
      style={{ height }}
    />
  )
}
