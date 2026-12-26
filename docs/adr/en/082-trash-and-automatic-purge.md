> **Note**: This is a machine-translated version of the original Japanese ADR for reference purposes. The authoritative version is [`jp/082-trash-and-automatic-purge.md`](../jp/082-trash-and-automatic-purge.md).

# ADR-082: A Trash, and Purging What Has Been in It Too Long

## Status

**Accepted** — 2026-12-26. Decisions 1–7 are all implemented.

## Context

What became of a deleted thing differed between datasets and resources.

- A deleted dataset goes to the trash (`state = 'deleted'`), where an organization admin can restore or
  purge it. There was no deadline: with no admin acting, it stayed for good, files included
- A resource was only marked `deleted`, with no way to bring it back or to erase it. It left the screens
  while its file, earlier versions and layer 2 stayed until the dataset was purged. Someone who had
  published a file with personal data by mistake would take it to be gone

An editor could delete a dataset but not undo their own mistake. With a deadline, it could also be gone
before an admin noticed.

## Decision

1. Deleting a resource puts it in a trash too, content kept. The trash is per dataset, on its edit page
2. The same roles for both: an organization editor or above deletes and restores, an admin or above purges.
   An editor can already create and publish datasets, so restoring adds next to nothing to what they can do.
   A resource in a draft can be purged by whoever may work on the draft, its creator included: they can
   erase the draft itself without going through the trash (ADR-039)
3. Purging a resource marks it `purging` and queues the job in one transaction; the `purge-resource` job
   erases its files, versions, derivatives, layer 2 and search documents, and its row last (as in ADR-028)
4. A restored resource goes to the end of the list, which may have been rearranged since. It loses its
   section only where the name would head two runs (ADR-050). It is rebuilt from the stored file, not by
   fetching its URL again — nor is one that holds no file: a revert or a version purge may have emptied
   it, and fetching would publish what was withdrawn
5. Datasets and resources are purged automatically 30 days after they went to the trash. The environment
   variable `TRASH_RETENTION_DAYS` changes the number, and `0` turns it off (for organizations with
   retention rules)
6. The days are counted from `deleted_at`, the time it went to the trash. `updated` will not do: writes
   other than the delete move it. `state` still says whether it is in the trash. A row without `deleted_at`
   (deleted before this version) is given the time the worker first finds it, and has 30 days from there.
   A dataset is marked `purging` first and its row deleted last, as a draft's purge does, so that the next
   pass can finish one that failed partway. It is no draft, so its creator does not see it meanwhile, and
   only the worker goes on with it
7. Organizations and categories are not purged automatically. There are few, and once their datasets are
   gone they take no space

### Alternatives not taken

- **Erase a resource as it is deleted**: one editor's click would be past undoing, which also does not fit
  with purging a dataset being an admin's
- **Leave deleting resources to admins**: editors could not do the everyday tidying and replacing
- **Let the admin screen change the days**: whoever administers a site may not be who runs its servers and
  storage. An administrator turning the purge off could fill the storage without the operator knowing, so
  the operator sets the days
- **Count what is already in the trash from the day it was deleted**: old things would go all at once right
  after the upgrade, with no time to pick what to keep

## Consequences

- Resources deleted earlier, which no screen showed, appear in the trash on their dataset's edit page
- With nobody acting, what is in the trash is gone for good when its time comes. A site that wants to keep
  it sets `TRASH_RETENTION_DAYS` before upgrading
- Going from `0` to a number of days purges, on the next pass, what is already past them: the time is
  recorded under `0` too
- Deleting, restoring and purging a resource, and purging a dataset, are in the audit log, without the
  name, which could repeat what was meant to be erased. An automatic purge has no user
