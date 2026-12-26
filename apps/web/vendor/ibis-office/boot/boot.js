/* global window, location, addEventListener, WebAssembly, requestAnimationFrame, queueMicrotask, URL */
/**
 * Boots ibisOffice in a sandboxed iframe (ADR-065 decision 2). The frame's
 * origin is opaque — no cookies, no storage, no reach into the parent — and
 * this page's CSP lets it load nothing but itself and the app. The parent
 * posts the document's bytes and the app's WASM once; nothing else is fetched
 * here but the app's own files.
 */
import { capMemory } from './cap-memory.js'
import { stopsIbisOffice } from './stops-ibis-office.js'

// A ceiling on ibisOffice's memory, in 64 KiB pages: 1 GiB
const MEMORY_MAX_PAGES = 16384

// WebRTC is the one way out the CSP does not cover, so it goes before ibisOffice
// runs. ibisOffice is imported dynamically below: a static import would be
// evaluated before this.
for (const name of [
  'RTCPeerConnection',
  'webkitRTCPeerConnection',
  'RTCDataChannel',
  'RTCSessionDescription',
  'RTCIceCandidate',
  'RTCRtpSender',
  'RTCRtpReceiver',
  'RTCRtpTransceiver',
  'RTCDtlsTransport',
  'RTCIceTransport',
  'RTCSctpTransport',
  'RTCCertificate',
])
  delete globalThis[name]

const tell = (type) => window.parent.postMessage({ type }, '*')

// The hooks ibisOffice calls by name (one not defined throws into the WASM;
// scripts/unpack-ibis-office.mjs checks they are all here): each answers that
// there is nothing here — no download (the resource page has its own button),
// saving, printing, picking, host or fonts. The font setup would otherwise open:
// this opaque origin keeps nothing, so every frame would be a first start.
const none = () => Promise.reject(new Error('not here'))
globalThis.ibisOfficeEmbedAction = () => {}
globalThis.ibisOfficeSaveFile = () => {}
globalThis.ibisOfficeBlankTab = () => null
globalThis.ibisOfficeShowPdf = () => {}
globalThis.ibisOfficePickFile = () => Promise.resolve(null)
globalThis.ibisOfficePickFiles = () => Promise.resolve([])
globalThis.ibisOfficePickIcc = () => Promise.resolve(null)
globalThis.ibisOfficeIccLoad = () => Promise.resolve(null)
globalThis.ibisOfficeIccSave = () => {}
globalThis.ibisOfficeIccForget = () => {}
globalThis.ibisOfficeHostCall = () => Promise.resolve({ ok: false, reason: 'other' })
globalThis.ibisOfficeHostStream = (_method, _params, onEvent) => {
  queueMicrotask(() => onEvent({ type: 'error', code: 'unavailable', message: '' }))
  return () => {}
}
globalThis.ibisOfficeHostEvent = () => {}
globalThis.ibisOfficeFontFetchText = none
globalThis.ibisOfficeFontsInstalled = () => Promise.resolve([])
globalThis.ibisOfficeIdbKeys = () => Promise.resolve([])
globalThis.ibisOfficeFontsLoad = () => Promise.resolve([])
globalThis.ibisOfficeFontLoadOne = none
globalThis.ibisOfficeFontDownload = none
globalThis.ibisOfficeSubsetsInfo = () => ''
globalThis.ibisOfficeSubsetFetch = none
globalThis.ibisOfficeLocalFontsStart = () => {}
globalThis.ibisOfficeLocalFontFace = () => Promise.resolve(null)
// Verifiable credentials: no keys to hold, sign with or post from a read-only view
globalThis.ibisOfficePickVcKeyFile = () => Promise.resolve(null)
globalThis.ibisOfficeVcKeyInfo = () => Promise.resolve(null)
globalThis.ibisOfficeVcKeyCreate = none
globalThis.ibisOfficeVcKeyImport = none
globalThis.ibisOfficeVcKeyDelete = none
globalThis.ibisOfficeVcSign = none
globalThis.ibisOfficeVcDirectPost = none
// ibisOffice keeps its settings here, and says over the document that they were
// not saved when it cannot: this opaque origin's own throws. It remembers what it
// set itself, so nothing needs keeping
Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
})
// The document it was given could not be opened (an old format it does not read,
// or a damaged file): it says so once, and the window stays blank
globalThis.ibisOfficeOpenFailed = () => tell('error')
// The document's first view is drawn (a workbook's first sheet: the others are
// read after, in steps that leave the frame free). Progress and the end of the
// reading are not shown: the loading is gone by then
let rendered = false
let drawn = false
globalThis.ibisOfficeLoadNotice = (kind) => {
  if (kind !== 'rendered' || rendered) return
  rendered = true
  if (drawn) tell('ready')
}

let opened = false
addEventListener('message', async (e) => {
  // Only a message the parent posted, once: a script here could dispatch a
  // synthetic one with its source set to the parent
  if (window.parent === window || !e.isTrusted || e.source !== window.parent) return
  if (e.data?.type !== 'open' || opened) return
  opened = true
  try {
    const module = await WebAssembly.compile(
      capMemory(new Uint8Array(e.data.wasm), MEMORY_MAX_PAGES)
    )
    const {
      default: init,
      run,
      set_embed_options,
      set_font_prompt,
    } = await import('./pkg/ibis_office_app.js')
    await init({ module_or_path: module })
    // Read-only, no menu bar or toolbar, no close or download buttons
    set_embed_options(false, false, true, false, false)
    set_font_prompt(false)
    // Icons load from <base>/assets/icons/, which must be absolute
    run(
      new URL('.', location.href).href.replace(/\/$/, ''),
      e.data.name,
      new Uint8Array(e.data.bytes)
    )
    // Shortly after: ibisOffice opens its window and draws once this has returned.
    // 'ready' follows 'running', even for a document drawn before that
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        drawn = true
        tell('running')
        if (rendered) tell('ready')
      })
    )
  } catch {
    tell('error')
  }
})
// The parent shows its message even after 'ready'
const stopped = (err) => {
  if (stopsIbisOffice(err, drawn)) tell('error')
}
addEventListener('error', (e) => stopped(e.error))
addEventListener('unhandledrejection', (e) => stopped(e.reason))

tell('boot')
