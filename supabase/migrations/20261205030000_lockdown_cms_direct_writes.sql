-- ==============================================================================
-- Migration: 20261205030000_lockdown_cms_direct_writes.sql
-- Description:
--   1. Revoke default broad grants on CMS tables and grant least-privilege only.
--   2. Drop direct INSERT/UPDATE policies on chapter_overrides and
--      chapter_revisions so all writes must go through save_chapter_override RPC.
--   3. Add DB-level payload bounds & image URL validation inside
--      save_chapter_override.
--   4. Restrict chapter-art upload paths to expected edition/chapter format.
-- ==============================================================================

-- 1. Least-privilege table grants
REVOKE ALL ON TABLE public.chapter_overrides FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.chapter_revisions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.staff_roles FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE public.chapter_overrides TO anon, authenticated;
GRANT DELETE ON TABLE public.chapter_overrides TO authenticated;
GRANT SELECT ON TABLE public.chapter_revisions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.staff_roles TO authenticated;

-- 2. Remove direct write policies (writes must go through save_chapter_override RPC)
DROP POLICY IF EXISTS "Editorial staff can insert overrides" ON public.chapter_overrides;
DROP POLICY IF EXISTS "Editorial staff can update overrides" ON public.chapter_overrides;
DROP POLICY IF EXISTS "Editorial staff can insert revisions" ON public.chapter_revisions;

-- 3. Harden save_chapter_override with DB-level bounds & image URL checks
CREATE OR REPLACE FUNCTION public.save_chapter_override(
  p_edition TEXT,
  p_chapter_id INTEGER,
  p_title TEXT,
  p_blocks JSONB,
  p_expected_version INTEGER DEFAULT 0,
  p_note TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  uid UUID := auth.uid();
  actor_role TEXT;
  actor_name TEXT;
  existing_version INTEGER := 0;
  next_version INTEGER;
  blk JSONB;
  blk_type TEXT;
  blk_url TEXT;
BEGIN
  actor_role := public.current_editorial_role();
  IF uid IS NULL OR actor_role IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: editorial staff role required' USING ERRCODE = '42501';
  END IF;

  IF p_edition NOT IN ('en', 'zh', 'ar') THEN
    RAISE EXCEPTION 'Invalid edition' USING ERRCODE = '22023';
  END IF;

  IF p_title IS NULL OR length(trim(p_title)) < 1 OR length(trim(p_title)) > 260 THEN
    RAISE EXCEPTION 'Invalid chapter title length' USING ERRCODE = '22023';
  END IF;

  IF p_blocks IS NULL OR jsonb_typeof(p_blocks) <> 'array' THEN
    RAISE EXCEPTION 'blocks must be a JSON array' USING ERRCODE = '22023';
  END IF;

  IF jsonb_array_length(p_blocks) > 1200 OR octet_length(p_blocks::text) > 500000 THEN
    RAISE EXCEPTION 'Chapter blocks payload exceeds size limit' USING ERRCODE = '22023';
  END IF;

  FOR blk IN SELECT * FROM jsonb_array_elements(p_blocks) LOOP
    blk_type := blk->>'type';
    IF blk_type NOT IN ('paragraph', 'poem', 'quote', 'image') THEN
      RAISE EXCEPTION 'Invalid block type: %', COALESCE(blk_type, 'null') USING ERRCODE = '22023';
    END IF;
    IF blk_type = 'image' THEN
      blk_url := COALESCE(blk->>'url', '');
      IF blk_url !~ '^(/images/|https://[a-z0-9-]+\.supabase\.co/storage/v1/object/public/chapter-art/)' THEN
        RAISE EXCEPTION 'Untrusted image URL in chapter block' USING ERRCODE = '22023';
      END IF;
    END IF;
  END LOOP;

  SELECT COALESCE(
    (public.discord_usernames_for_user(uid))[1],
    (SELECT username FROM public.profiles WHERE id = uid LIMIT 1),
    'staff'
  ) INTO actor_name;

  SELECT version INTO existing_version
  FROM public.chapter_overrides
  WHERE edition = p_edition AND chapter_id = p_chapter_id
  FOR UPDATE;

  existing_version := COALESCE(existing_version, 0);

  IF existing_version <> COALESCE(p_expected_version, 0) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'conflict', TRUE,
      'current_version', existing_version
    );
  END IF;

  next_version := existing_version + 1;

  INSERT INTO public.chapter_overrides (
    edition, chapter_id, title, blocks, version, updated_by, updated_by_username, updated_at
  )
  VALUES (
    p_edition, p_chapter_id, trim(p_title), p_blocks, next_version, uid, actor_name, NOW()
  )
  ON CONFLICT (edition, chapter_id) DO UPDATE SET
    title = EXCLUDED.title,
    blocks = EXCLUDED.blocks,
    version = next_version,
    updated_by = uid,
    updated_by_username = actor_name,
    updated_at = NOW();

  INSERT INTO public.chapter_revisions (
    edition, chapter_id, version, title, blocks, editor_id, editor_username, note
  )
  VALUES (
    p_edition, p_chapter_id, next_version, trim(p_title), p_blocks, uid, actor_name, p_note
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'conflict', FALSE,
    'version', next_version,
    'updated_by', actor_name
  );
END;
$$;

-- 4. Restrict chapter-art upload object paths
DROP POLICY IF EXISTS "Editorial staff upload chapter-art" ON storage.objects;
CREATE POLICY "Editorial staff upload chapter-art"
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'chapter-art'
    AND name ~ '^(en|zh|ar)/[0-9]{1,4}/art_[a-zA-Z0-9_-]+\.(webp|png|jpe?g|gif)$'
    AND public.is_editorial_staff(ARRAY['admin', 'moderator', 'artist'])
  );
