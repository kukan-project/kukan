/**
 * A dataset as a Data Package v2 descriptor, the `datapackage.json` of its ZIP
 * (ADR-080). Only facts the catalog holds. What the standard has no property for
 * goes under `kukan:`, as its custom properties are named.
 *
 * @see https://datapackage.org/standard/data-package/
 */
import { datasetPath, findLicense, organizationPath } from '@kukan/shared'
import type { PackageService } from '../package-service'
import type { TableDescriptor } from './table-schema'

type PackageDetail = Awaited<ReturnType<PackageService['getDetailByNameOrId']>>

/** The columns a descriptor reads off a resource. */
export interface DescribedResource {
  id: string
  name: string | null
  description: string | null
  format: string | null
  mimetype: string | null
  hash: string | null
  section: string | null
  extras: Record<string, unknown> | null
}

/** A resource and where it is: a path in the ZIP, or the URL of one kept elsewhere. */
export interface PackagedResource {
  resource: DescribedResource
  path: string
  /** Set for a file in the ZIP; a URL's content is not this catalog's to measure. */
  bytes?: number
  /** How the file reads as a table, where the catalog has read it as one. */
  table?: TableDescriptor | null
}

/** Undefined, which JSON leaves out, for a value that says nothing. */
function present<T>(value: T | null | undefined): T | undefined {
  if (value === null || value === undefined || value === '') return undefined
  if (typeof value === 'object' && Object.keys(value).length === 0) return undefined
  return value
}

function contributors(pkg: PackageDetail) {
  return [
    { title: pkg.author, email: pkg.authorEmail, roles: ['creator'] },
    { title: pkg.maintainer, email: pkg.maintainerEmail, roles: ['contact'] },
  ].flatMap(({ title, email, roles }) =>
    title || email ? [{ title: present(title), email: present(email), roles }] : []
  )
}

export function dataPackage(
  pkg: PackageDetail,
  resources: readonly PackagedResource[],
  { origin, now }: { origin: string; now: Date }
): Record<string, unknown> {
  const license = pkg.licenseId ? findLicense(pkg.licenseId) : undefined
  return {
    $schema: 'https://datapackage.org/profiles/2.0/datapackage.json',
    name: pkg.name,
    id: pkg.id,
    title: present(pkg.title),
    description: present(pkg.notes),
    homepage: origin + datasetPath(pkg.name),
    version: present(pkg.version),
    // When this file was written: the ZIP is a copy of the dataset as of then
    created: now.toISOString(),
    keywords: present(pkg.tags.map((t) => t.name)),
    licenses: pkg.licenseId
      ? [{ name: license?.id ?? pkg.licenseId, title: license?.title, path: license?.url }]
      : undefined,
    contributors: present(contributors(pkg)),
    // CKAN's `url` is where the dataset came from
    sources: pkg.url ? [{ title: pkg.url, path: pkg.url }] : undefined,
    'kukan:organization': pkg.organization
      ? {
          name: pkg.organization.name,
          title: present(pkg.organization.title),
          path: origin + organizationPath(pkg.organization.name),
        }
      : undefined,
    'kukan:groups': present(pkg.groups.map((g) => ({ name: g.name, title: present(g.title) }))),
    'kukan:created': pkg.created,
    'kukan:updated': pkg.updated,
    'kukan:extras': present(pkg.extras),
    resources: resources.map(({ resource: r, path, bytes, table }) => ({
      // The standard's `name` is an identifier, unique in the package; the name people read is `title`
      name: r.id,
      title: present(r.name),
      description: present(r.description),
      path,
      format: present(r.format?.toLowerCase()),
      ...(bytes !== undefined && {
        mediatype: present(r.mimetype),
        bytes,
        hash: present(r.hash),
      }),
      ...table,
      'kukan:section': present(r.section),
      'kukan:extras': present(r.extras),
    })),
  }
}
