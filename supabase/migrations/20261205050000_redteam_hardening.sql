-- ==============================================================================
-- Migration: 20261205050000_redteam_hardening.sql
-- Description:
--   1. Eliminate IDOR on discord_usernames_for_user(UUID) -> zero-arg
--      current_user_discord_usernames() using auth.uid() + revoke from anon.
--   2. Require AND user_id IS NULL on username fallback in current_editorial_role()
--      and staff_roles SELECT policy; drop non-unique full_name matching.
--   3. Column-scope SELECT on chapter_overrides to hide updated_by UUID.
--   4. Gate chapter-art DELETE owner branch on active staff status.
--   5. Harden save_chapter_override() with advisory lock (CAS v1 race fix),
--      pinned Supabase host image URL check, p_note bound, and DB-level
--      artist/translator role enforcement.
--   6. Revoke client UPDATE on public.profiles (prevents username spoofing).
--   7. Add AFTER INSERT advisory-locked rate-limit triggers on comments and
--      comment_reports to close bulk INSERT bypasses.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1 & 2. IMMUTABLE ZERO-ARG DISCORD HANDLE HELPER + USER_ID IS NULL GUARD
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Staff can view own role or admins view all" ON public.staff_roles;

CREATE OR REPLACE FUNCTION public.current_user_discord_usernames()
RETURNS TEXT[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(
    ARRAY(
      SELECT DISTINCT val
      FROM auth.identities i
      CROSS JOIN LATERAL (
        VALUES
          (NULLIF(lower(trim(COALESCE(i.identity_data->>'preferred_username', ''))), '')),
          (NULLIF(lower(trim(COALESCE(i.identity_data->>'user_name', ''))), '')),
          (NULLIF(lower(trim(regexp_replace(COALESCE(i.identity_data->>'name', ''), '#0$', ''))), ''))
      ) AS vals(val)
      WHERE i.user_id = auth.uid()
        AND i.provider = 'discord'
        AND val IS NOT NULL
    ),
    ARRAY[]::TEXT[]
  );
$$;

CREATE OR REPLACE FUNCTION public.link_staff_role_on_discord_identity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  names TEXT[];
BEGIN
  IF NEW.provider <> 'discord' THEN
    RETURN NEW;
  END IF;

  names := ARRAY_REMOVE(ARRAY[
    NULLIF(lower(trim(COALESCE(NEW.identity_data->>'preferred_username', ''))), ''),
    NULLIF(lower(trim(COALESCE(NEW.identity_data->>'user_name', ''))), ''),
    NULLIF(lower(trim(regexp_replace(COALESCE(NEW.identity_data->>'name', ''), '#0$', ''))), '')
  ], NULL);

  IF array_length(names, 1) IS NOT NULL THEN
    UPDATE public.staff_roles
    SET user_id = NEW.user_id,
        updated_at = NOW()
    WHERE user_id IS NULL
      AND discord_username = ANY(names);
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.normalize_staff_role_row()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  matched_uid UUID;
BEGIN
  NEW.discord_username := lower(trim(regexp_replace(NEW.discord_username, '^@+', '')));
  IF NEW.discord_username = '' THEN
    RAISE EXCEPTION 'discord_username cannot be empty';
  END IF;

  IF NEW.user_id IS NULL THEN
    SELECT i.user_id INTO matched_uid
    FROM auth.identities i
    WHERE i.provider = 'discord'
      AND NEW.discord_username IN (
        lower(trim(COALESCE(i.identity_data->>'preferred_username', ''))),
        lower(trim(COALESCE(i.identity_data->>'user_name', ''))),
        lower(trim(regexp_replace(COALESCE(i.identity_data->>'name', ''), '#0$', '')))
      )
    LIMIT 1;
    IF matched_uid IS NOT NULL THEN
      NEW.user_id := matched_uid;
    END IF;
  END IF;

  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.current_editorial_role()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  uid UUID := auth.uid();
  discord_names TEXT[];
  found_role TEXT;
BEGIN
  IF uid IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT role INTO found_role
  FROM public.staff_roles
  WHERE user_id = uid
  LIMIT 1;

  IF found_role IS NOT NULL THEN
    RETURN found_role;
  END IF;

  -- Fallback only matches UNBOUND rows (user_id IS NULL) to prevent handle hijacking
  discord_names := public.current_user_discord_usernames();
  IF array_length(discord_names, 1) IS NOT NULL THEN
    SELECT role INTO found_role
    FROM public.staff_roles
    WHERE user_id IS NULL
      AND discord_username = ANY(discord_names)
    LIMIT 1;
  END IF;

  RETURN found_role;
END;
$$;

CREATE POLICY "Staff can view own role or admins view all"
  ON public.staff_roles
  FOR SELECT
  TO authenticated
  USING (
    public.is_editorial_admin()
    OR user_id = auth.uid()
    OR (user_id IS NULL AND discord_username = ANY(public.current_user_discord_usernames()))
  );

-- ------------------------------------------------------------------------------
-- 3. COLUMN-SCOPED CHAPTER_OVERRIDES SELECT (HIDE updated_by UUID)
-- ------------------------------------------------------------------------------
REVOKE SELECT ON TABLE public.chapter_overrides FROM anon, authenticated;
GRANT SELECT (edition, chapter_id, title, blocks, version, updated_by_username, updated_at)
  ON TABLE public.chapter_overrides TO anon, authenticated;

-- ------------------------------------------------------------------------------
-- 4. STORAGE DELETE POLICY: REQUIRE ACTIVE STAFF STATUS FOR OWNER BRANCH
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Editorial staff delete chapter-art" ON storage.objects;
CREATE POLICY "Editorial staff delete chapter-art"
  ON storage.objects
  FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'chapter-art'
    AND (
      (owner = auth.uid() AND public.is_editorial_staff(ARRAY['admin', 'moderator', 'artist']))
      OR public.is_editorial_staff(ARRAY['admin', 'moderator'])
    )
  );

-- ------------------------------------------------------------------------------
-- 5. HARDEN save_chapter_override() (CAS LOCK, PINNED HOST, ROLE CHECKS, p_note)
-- ------------------------------------------------------------------------------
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
  existing_row RECORD;
  existing_version INTEGER := 0;
  next_version INTEGER;
  blk JSONB;
  blk_type TEXT;
  blk_url TEXT;
  existing_non_images JSONB;
  incoming_non_images JSONB;
  existing_img_urls TEXT[];
BEGIN
  actor_role := public.current_editorial_role();
  IF uid IS NULL OR actor_role IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: editorial staff role required' USING ERRCODE = '42501';
  END IF;

  IF p_edition NOT IN ('en', 'zh', 'ar') THEN
    RAISE EXCEPTION 'Invalid edition' USING ERRCODE = '22023';
  END IF;

  IF p_title IS NULL OR pg_catalog.char_length(trim(p_title)) < 1 OR pg_catalog.char_length(trim(p_title)) > 260 THEN
    RAISE EXCEPTION 'Invalid chapter title length' USING ERRCODE = '22023';
  END IF;

  IF p_note IS NOT NULL AND pg_catalog.char_length(p_note) > 500 THEN
    RAISE EXCEPTION 'Edit note exceeds 500 characters' USING ERRCODE = '22023';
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
      IF blk_url LIKE '%..%'
         OR blk_url !~ '^(/images/[a-zA-Z0-9_./-]+\.(webp|png|jpe?g|gif)|https://pzzwxaczxvbnkrrzgyda\.supabase\.co/storage/v1/object/public/chapter-art/[a-zA-Z0-9_./-]+\.(webp|png|jpe?g|gif))$'
      THEN
        RAISE EXCEPTION 'Untrusted image URL in chapter block' USING ERRCODE = '22023';
      END IF;
    END IF;
  END LOOP;

  -- Transaction-scoped advisory lock prevents concurrent v0 -> v1 CAS races
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('chapter_override:' || p_edition || ':' || p_chapter_id::TEXT, 0)
  );

  SELECT title, blocks, version INTO existing_row
  FROM public.chapter_overrides
  WHERE edition = p_edition AND chapter_id = p_chapter_id
  FOR UPDATE;

  existing_version := COALESCE(existing_row.version, 0);

  IF existing_version <> COALESCE(p_expected_version, 0) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'conflict', TRUE,
      'current_version', existing_version
    );
  END IF;

  -- DB-level role boundary checks when updating an existing override
  IF existing_version > 0 AND actor_role = 'artist' THEN
    SELECT COALESCE(jsonb_agg(b - 'id'), '[]'::jsonb) INTO existing_non_images
    FROM jsonb_array_elements(existing_row.blocks) b
    WHERE b->>'type' <> 'image';

    SELECT COALESCE(jsonb_agg(b - 'id'), '[]'::jsonb) INTO incoming_non_images
    FROM jsonb_array_elements(p_blocks) b
    WHERE b->>'type' <> 'image';

    IF trim(p_title) <> trim(existing_row.title) OR existing_non_images <> incoming_non_images THEN
      RAISE EXCEPTION 'Artists can only modify illustration blocks' USING ERRCODE = '42501';
    END IF;
  ELSIF actor_role = 'translator' THEN
    SELECT COALESCE(ARRAY_AGG(b->>'url'), ARRAY[]::TEXT[]) INTO existing_img_urls
    FROM jsonb_array_elements(COALESCE(existing_row.blocks, '[]'::jsonb)) b
    WHERE b->>'type' = 'image';

    FOR blk IN SELECT * FROM jsonb_array_elements(p_blocks) LOOP
      IF blk->>'type' = 'image' AND NOT ((blk->>'url') = ANY(existing_img_urls)) THEN
        RAISE EXCEPTION 'Translators cannot add new illustration blocks' USING ERRCODE = '42501';
      END IF;
    END LOOP;
  END IF;

  SELECT COALESCE(
    (public.current_user_discord_usernames())[1],
    (SELECT username FROM public.profiles WHERE id = uid LIMIT 1),
    'staff'
  ) INTO actor_name;

  next_version := existing_version + 1;

  IF existing_version = 0 THEN
    INSERT INTO public.chapter_overrides (
      edition, chapter_id, title, blocks, version, updated_by, updated_by_username, updated_at
    )
    VALUES (
      p_edition, p_chapter_id, trim(p_title), p_blocks, next_version, uid, actor_name, NOW()
    );
  ELSE
    UPDATE public.chapter_overrides
    SET title = trim(p_title),
        blocks = p_blocks,
        version = next_version,
        updated_by = uid,
        updated_by_username = actor_name,
        updated_at = NOW()
    WHERE edition = p_edition AND chapter_id = p_chapter_id;
  END IF;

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

-- Drop old IDOR-vulnerable function & lock down EXECUTE privileges
DROP FUNCTION IF EXISTS public.discord_usernames_for_user(UUID);

REVOKE ALL ON FUNCTION public.current_user_discord_usernames() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.current_user_discord_usernames() TO authenticated;

REVOKE ALL ON FUNCTION public.current_editorial_role() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.current_editorial_role() TO authenticated;

REVOKE ALL ON FUNCTION public.is_editorial_staff(TEXT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_editorial_staff(TEXT[]) TO authenticated;

REVOKE ALL ON FUNCTION public.is_editorial_admin() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_editorial_admin() TO authenticated;

REVOKE ALL ON FUNCTION public.save_chapter_override(TEXT, INTEGER, TEXT, JSONB, INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_chapter_override(TEXT, INTEGER, TEXT, JSONB, INTEGER, TEXT) TO authenticated;

-- ------------------------------------------------------------------------------
-- 6. REVOKE DIRECT CLIENT UPDATE ON public.profiles
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
REVOKE UPDATE ON TABLE public.profiles FROM authenticated;

-- ------------------------------------------------------------------------------
-- 7. BULK-INSERT-SAFE RATE LIMITS ON comments & comment_reports
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reverend_reader_comments_after_insert_rate_limit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  recent_count INTEGER;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('reverend_reader_comment:' || NEW.user_id::TEXT, 0)
  );

  SELECT count(*) INTO recent_count
  FROM public.comments
  WHERE user_id = NEW.user_id
    AND created_at >= NOW() - INTERVAL '1 minute';

  IF recent_count > 5 THEN
    RAISE EXCEPTION 'Too many comments. Please wait a minute before posting again.' USING ERRCODE = 'P0001';
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_comments_after_insert_rate_limit ON public.comments;
CREATE TRIGGER trg_comments_after_insert_rate_limit
  AFTER INSERT ON public.comments
  FOR EACH ROW
  EXECUTE FUNCTION public.reverend_reader_comments_after_insert_rate_limit();

CREATE OR REPLACE FUNCTION public.reverend_reader_reports_after_insert_rate_limit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  recent_count INTEGER;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('reverend_reader_report:' || NEW.reporter_id::TEXT, 0)
  );

  SELECT count(*) INTO recent_count
  FROM public.comment_reports
  WHERE reporter_id = NEW.reporter_id
    AND created_at >= NOW() - INTERVAL '1 hour';

  IF recent_count > 15 THEN
    RAISE EXCEPTION 'Report rate limit exceeded. Please try again later.' USING ERRCODE = 'P0001';
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_reports_after_insert_rate_limit ON public.comment_reports;
CREATE TRIGGER trg_reports_after_insert_rate_limit
  AFTER INSERT ON public.comment_reports
  FOR EACH ROW
  EXECUTE FUNCTION public.reverend_reader_reports_after_insert_rate_limit();
