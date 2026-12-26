/**
 * Which of a file's embedded metadata an editor should look at before
 * publishing it (ADR-081 decision 5). Decided when shown and never stored, so
 * a rule can change without reading the files again.
 */

import { fileMetadataSource, type FileMetadataField } from './file-metadata'

/** In the order they are shown. */
export const FILE_METADATA_CONCERNS = [
  'location',
  'author',
  'lastModifiedBy',
  'owner',
  'manager',
  'person',
  'company',
  'serialNumber',
  'title',
  'comment',
  'custom',
] as const

export type FileMetadataConcernKind = (typeof FILE_METADATA_CONCERNS)[number]

export interface FileMetadataConcern {
  kind: FileMetadataConcernKind
  /** What the file says, each once. */
  values: string[]
}

/** A resource whose file an editor should look at. */
export interface FileMetadataCheck {
  resourceId: string
  /** `partial` where some of it could not be read, `unread` where no run has read it yet. */
  status: 'read' | 'partial' | 'failed' | 'unread'
  /** What it holds, where it was read. */
  kinds: FileMetadataConcernKind[]
}

const NAMES: Partial<Record<FileMetadataConcernKind, ReadonlySet<string>>> = {
  location: new Set([
    ...['GPSPosition', 'GPSCoordinates', 'GPSLatitude', 'GPSLongitude', 'LocationInformation'],
    // Not a country alone, which music carries as where it was sold
    ...['Location', 'Sub-location', 'City', 'State', 'Province-State'],
    ...['LocationName', 'LocationBody', 'LocationNote', 'ContentLocationName'],
    // Of what a photo is of, apart from where it was taken
    ...['RecordingLocation', 'SigningLocation', 'GPSDestLatitude', 'GPSDestLongitude'],
  ]),
  author: new Set([
    ...['Author', 'XPAuthor', 'Creator', 'Initial-creator', 'Artist', 'AlbumArtist', 'By-line'],
    ...['Photographer', 'Composer', 'Performer', 'CreatorWorkEmail', 'CreatorWorkTelephone'],
    ...['CreatorAddress', 'CreatorCity', 'CreatorPostalCode', 'Contact', 'Email', 'Phone'],
    ...['SignerContactInfo', 'Writer-Editor', 'Artists', 'OriginalArtist', 'Performers'],
    ...['SongWriter', 'Director', 'DirectorOfPhotography', 'Cinematographer', 'Engineer'],
    ...['SoundEngineer', 'Technician'],
  ]),
  lastModifiedBy: new Set(['LastModifiedBy', 'LastSavedBy']),
  owner: new Set([
    'OwnerName',
    'CameraOwnerName',
    'Owner',
    'PurchaseOwner',
    'FileOwner',
    'UserName',
  ]),
  manager: new Set(['Manager']),
  person: new Set(['PersonInImage', 'PersonInImageName', 'RegionName', 'RegionPersonDisplayName']),
  company: new Set(['Company', 'Organization']),
}

/** Of audio and video, whose containers each name it their own way. */
const MEDIA_COMMENTS = new Set(['Comment', 'Comments', 'UserComment', 'DMComment', 'Description'])

/** Said twice over, as each half of a position that is there whole. */
const POSITION_HALVES = new Set(['GPSLatitude', 'GPSLongitude'])
const WHOLE_POSITIONS = new Set(['GPSPosition', 'GPSCoordinates'])

/** What Office, SharePoint and LibreOffice write as custom properties, in lower case. */
const SOFTWARE_PROPERTIES = new Set([
  ...['contenttypeid', 'xd_signature', '_markasfinal', 'markasfinal', 'tag_markasfinal'],
  ...['ooxmlcorepropertycontentstatus', 'presentationformat', 'order'],
])

/** The names in `docProps/app.xml` and `core.xml`, which are read into one group with custom ones. */
const STANDARD_PROPERTIES = new Set([
  ...['application', 'appversion', 'category', 'characters', 'characterswithspaces'],
  // Dates of the document's own, in this group from an ExifTool before 13
  ...['createdate', 'modifydate', 'createdtype', 'modifiedtype'],
  ...['contentstatus', 'contenttype', 'digsig', 'docsecurity', 'headingpairs', 'hiddenslides'],
  ...['hyperlinkbase', 'hyperlinkschanged', 'keywords', 'language', 'lastprinted', 'lines'],
  ...['linksuptodate', 'mmclips', 'notes', 'pages', 'paragraphs', 'revisionnumber', 'scalecrop'],
  ...['shareddoc', 'slides', 'template', 'titlesofparts', 'totaledittime', 'version', 'words'],
])

function isCustomProperty(group: string, name: string, value: FileMetadataField['value']): boolean {
  if (group !== 'XML' && group !== 'UserDefined' && name !== 'User-defined') return false
  const key = name.toLowerCase()
  if (SOFTWARE_PROPERTIES.has(key)) return false
  if (!STANDARD_PROPERTIES.has(key)) return true
  // A group of custom ones alone, where LibreOffice also puts counts and flags
  return group === 'UserDefined' && !/^([\d.]+|true|false)$/i.test(String(value))
}

/** Written by the software and naming nobody: PowerPoint files from LibreOffice, bodies without a serial number. */
const EMPTY_SAYINGS: Partial<Record<FileMetadataConcernKind, RegExp>> = {
  lastModifiedBy: /^Current User$/,
  serialNumber: /^0+$/,
  // What iTunes keeps of the sound in its comments
  comment: /^(\(iTun\w+\)|(\s*[0-9A-F]{8}){3,}$)/,
}

function kindOf(format: string | null, field: FileMetadataField): FileMetadataConcernKind | null {
  // `ObjectPool/_1/SummaryInformation` is that of a document inside the document
  const group = field.group.slice(field.group.lastIndexOf('/') + 1)
  // Audio tags may end in the language of their value: `Comment-jpn`, `Title-ja-JP`
  const name = field.name.replace(/-[a-z]{2,3}(-[A-Z]{2})?$/, '')
  // The software a PDF was made with
  if (group === 'PDF' && name === 'Creator') return null

  for (const kind of FILE_METADATA_CONCERNS) if (NAMES[kind]?.has(name)) return kind
  if (/^Location(Created|Shown)(City|Sublocation|LocationName|ProvinceState|GPSL)/.test(name)) {
    return 'location'
  }
  if (/SerialNumber$/.test(name)) return 'serialNumber'
  switch (fileMetadataSource(format)) {
    case 'pdf':
      return name === 'Title' ? 'title' : null
    case 'media':
      return MEDIA_COMMENTS.has(name) ? 'comment' : null
    case 'office':
      return isCustomProperty(group, name, field.value) ? 'custom' : null
    default:
      return null
  }
}

/** What to check of the fields read from a file of `format`, the kinds in order. */
export function fileMetadataConcerns(
  format: string | null,
  fields: readonly FileMetadataField[]
): FileMetadataConcern[] {
  const whole = fields.some((f) => WHOLE_POSITIONS.has(f.name))
  const found = new Map<FileMetadataConcernKind, Set<string>>()
  for (const field of fields) {
    if (whole && POSITION_HALVES.has(field.name)) continue
    const kind = kindOf(format, field)
    if (!kind) continue
    for (const raw of [field.value].flat()) {
      const value = raw.trim()
      if (!value || EMPTY_SAYINGS[kind]?.test(value)) continue
      const said = kind === 'custom' ? `${field.name}: ${value}` : value
      found.set(kind, (found.get(kind) ?? new Set()).add(said))
    }
  }
  return FILE_METADATA_CONCERNS.flatMap((kind) => {
    const values = found.get(kind)
    return values ? [{ kind, values: [...values] }] : []
  })
}
