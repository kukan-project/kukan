/**
 * KUKAN Announcement Service
 * Business logic for announcement management
 */

import { eq, sql, getTableColumns, lte, isNotNull, and, desc } from 'drizzle-orm'
import type { Database } from '@kukan/db'
import { announcement } from '@kukan/db'
import { NotFoundError } from '@kukan/shared'
import { changedFields, writeAudit, type AuditActor } from './audit'
import type {
  PaginationParams,
  PaginatedResult,
  CreateAnnouncementInput,
  UpdateAnnouncementInput,
} from '@kukan/shared'

export class AnnouncementService {
  constructor(private db: Database) {}

  /**
   * List announcements with pagination.
   * @param params.publishedOnly - true: only published (published_at <= NOW()), false: all (dashboard use)
   */
  async list(params: PaginationParams & { publishedOnly?: boolean }) {
    const { offset = 0, limit = 20, publishedOnly = true } = params

    const where = publishedOnly
      ? and(isNotNull(announcement.publishedAt), lte(announcement.publishedAt, new Date()))
      : undefined

    const orderBy = publishedOnly ? desc(announcement.publishedAt) : desc(announcement.created)

    const rows = await this.db
      .select({
        ...getTableColumns(announcement),
        total: sql<number>`COUNT(*) OVER()::int`.as('total'),
      })
      .from(announcement)
      .where(where)
      .orderBy(orderBy, desc(announcement.id))
      .limit(limit)
      .offset(offset)

    const total = rows[0]?.total ?? 0
    const items = rows.map(({ total: _, ...rest }) => rest)

    return { items, total, offset, limit } as PaginatedResult<(typeof items)[0]>
  }

  async getById(id: string) {
    const [result] = await this.db
      .select()
      .from(announcement)
      .where(eq(announcement.id, id))
      .limit(1)

    if (!result) {
      throw new NotFoundError('Announcement', id)
    }

    return result
  }

  async create(input: CreateAnnouncementInput, actor: AuditActor) {
    return await this.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(announcement)
        .values({
          title: input.title,
          category: input.category,
          link: input.link || null,
          publishedAt: input.publishedAt ?? null,
        })
        .returning()

      await writeAudit(tx, actor, {
        entityType: 'announcement',
        entityId: created.id,
        action: 'create',
        changes: { publishedAt: created.publishedAt },
      })

      return created
    })
  }

  async update(id: string, input: UpdateAnnouncementInput, actor: AuditActor) {
    return await this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(announcement)
        .where(eq(announcement.id, id))
        .for('update')
      if (!existing) throw new NotFoundError('Announcement', id)

      const [updated] = await tx
        .update(announcement)
        .set({
          title: input.title,
          category: input.category,
          link: input.link || null,
          publishedAt: input.publishedAt ?? null,
          updated: new Date(),
        })
        .where(eq(announcement.id, existing.id))
        .returning()

      const fields = changedFields(existing, updated, ['title', 'category', 'link', 'publishedAt'])
      if (fields.length > 0) {
        await writeAudit(tx, actor, {
          entityType: 'announcement',
          entityId: id,
          action: 'update',
          changes: {
            fields,
            ...(fields.includes('publishedAt') && {
              previousPublishedAt: existing.publishedAt,
              publishedAt: updated.publishedAt,
            }),
          },
        })
      }

      return updated
    })
  }

  async delete(id: string, actor: AuditActor) {
    return await this.db.transaction(async (tx) => {
      const [deleted] = await tx.delete(announcement).where(eq(announcement.id, id)).returning()

      if (!deleted) {
        throw new NotFoundError('Announcement', id)
      }

      await writeAudit(tx, actor, {
        entityType: 'announcement',
        entityId: id,
        action: 'delete',
        changes: {},
      })

      return { success: true }
    })
  }
}
