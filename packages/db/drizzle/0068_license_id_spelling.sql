-- Known license IDs as the list spells them; marked for the search index, `updated` left as it was
UPDATE "package" AS p SET "license_id" = known.id, "doc_sync_due_at" = now()
FROM (VALUES
  ('notspecified'),
  ('PDL-1.0'),
  ('GJSTU-2.0'),
  ('PDDL-1.0'),
  ('ODbL-1.0'),
  ('ODC-BY-1.0'),
  ('CC0-1.0'),
  ('CC-BY-4.0'),
  ('CC-BY-SA-4.0'),
  ('GFDL-1.3-no-cover-texts-no-invariant-sections'),
  ('other-open'),
  ('other-pd'),
  ('other-at'),
  ('OGL-UK-2.0'),
  ('CC-BY-NC-4.0'),
  ('other-nc'),
  ('other-closed')
) AS known(id)
WHERE lower(p."license_id") = lower(known.id) AND p."license_id" <> known.id;
