// Data-type identity colors, intentionally raw palette values rather than
// theme tokens: they distinguish formats and don't follow brand overrides.
const FORMAT_COLORS: Record<string, string> = {
  // Tabular data — green
  csv: 'bg-green-600 text-white',
  tsv: 'bg-green-600 text-white',

  // Structured data
  json: 'bg-violet-600 text-white',
  geojson: 'bg-indigo-600 text-white',
  xml: 'bg-teal-600 text-white',
  rdf: 'bg-cyan-700 text-white',

  // Plain text — slate
  txt: 'bg-slate-500 text-white',

  // Markdown — the deep blue GitHub colours the language, apart from Word's
  md: 'bg-blue-900 text-white',

  // Web markup — orange
  html: 'bg-orange-500 text-white',
  htm: 'bg-orange-500 text-white',

  // Excel / Spreadsheet — emerald
  xlsx: 'bg-emerald-700 text-white',
  xls: 'bg-emerald-700 text-white',
  ods: 'bg-emerald-700 text-white',

  // Word / Document — blue
  doc: 'bg-blue-600 text-white',
  docx: 'bg-blue-600 text-white',
  odt: 'bg-blue-600 text-white',
  rtf: 'bg-blue-600 text-white',

  // PowerPoint / Presentation — rose
  ppt: 'bg-rose-600 text-white',
  pptx: 'bg-rose-600 text-white',
  odp: 'bg-rose-600 text-white',

  // PDF — red
  pdf: 'bg-red-600 text-white',

  // Ichitaro — a deep red, apart from PDF's
  jtd: 'bg-red-900 text-white',
  jtt: 'bg-red-900 text-white',
  jtdc: 'bg-red-900 text-white',
  jttc: 'bg-red-900 text-white',

  // Images — fuchsia
  png: 'bg-fuchsia-600 text-white',
  jpeg: 'bg-fuchsia-600 text-white',
  jpg: 'bg-fuchsia-600 text-white',
  gif: 'bg-fuchsia-600 text-white',
  webp: 'bg-fuchsia-600 text-white',
  svg: 'bg-fuchsia-600 text-white',
  bmp: 'bg-fuchsia-600 text-white',
  tif: 'bg-fuchsia-600 text-white',
  tiff: 'bg-fuchsia-600 text-white',

  // Audio — amber, a hue no other family takes; -700 keeps white text readable
  mp3: 'bg-amber-700 text-white',
  m4a: 'bg-amber-700 text-white',
  aac: 'bg-amber-700 text-white',
  wav: 'bg-amber-700 text-white',
  flac: 'bg-amber-700 text-white',
  ogg: 'bg-amber-700 text-white',
  oga: 'bg-amber-700 text-white',
  opus: 'bg-amber-700 text-white',

  // Video — pink, beside the images' fuchsia
  mp4: 'bg-pink-700 text-white',
  m4v: 'bg-pink-700 text-white',
  mov: 'bg-pink-700 text-white',
  webm: 'bg-pink-700 text-white',

  // Archive — gray
  zip: 'bg-gray-600 text-white',
}

export function getFormatColorClass(format: string | null | undefined): string {
  if (!format) return 'bg-gray-500 text-white'
  return FORMAT_COLORS[format.toLowerCase()] ?? 'bg-gray-500 text-white'
}
