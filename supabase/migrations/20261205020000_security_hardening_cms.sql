-- ==============================================================================
-- Migration: 20261205020000_security_hardening_cms.sql
-- Description:
--   1. Resolve Discord identities strictly from immutable auth.identities
--      (provider = 'discord') instead of mutable user_metadata / profiles.
--   2. Add explicit least-privilege table GRANTs for staff_roles,
--      chapter_overrides, and chapter_revisions.
--   3. Scope storage.objects DELETE on chapter-art to owner or admin/moderator.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. IMMUTABLE DISCORD IDENTITY LOOKUP (PREVENTS METADATA/PROFILE SPOOFING)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.discord_usernames_for_user(p_uid UUID)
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
          (NULLIF(lower(trim(COALESCE(i.identity_data->>'full_name', ''))), '')),
          (NULLIF(lower(trim(regexp_replace(COALESCE(i.identity_data->>'name', ''), '#0$', ''))), ''))
      ) AS vals(val)
      WHERE i.user_id = p_uid
        AND i.provider = 'discord'
        AND val IS NOT NULL
    ),
    ARRAY[]::TEXT[]
  );
$$;

-- Remove old mutable profile/JWT-based linking trigger & policy before dropping helper
DROP POLICY IF EXISTS "Staff can view own role or admins view all" ON public.staff_roles;
DROP TRIGGER IF EXISTS trg_link_staff_role_on_profile_insert ON public.profiles;
DROP FUNCTION IF EXISTS public.link_staff_role_on_profile_insert();
DROP FUNCTION IF EXISTS public.extract_jwt_discord_usernames();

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
    NULLIF(lower(trim(COALESCE(NEW.identity_data->>'full_name', ''))), ''),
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

DROP TRIGGER IF EXISTS trg_link_staff_role_on_discord_identity ON auth.identities;
CREATE TRIGGER trg_link_staff_role_on_discord_identity
  AFTER INSERT OR UPDATE OF identity_data ON auth.identities
  FOR EACH ROW
  EXECUTE FUNCTION public.link_staff_role_on_discord_identity();

-- Update normalize_staff_role_row to match immutable auth.identities only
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
        lower(trim(COALESCE(i.identity_data->>'full_name', ''))),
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

-- Update current_editorial_role() to check user_id or immutable Discord identity ONLY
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

  discord_names := public.discord_usernames_for_user(uid);
  IF array_length(discord_names, 1) IS NOT NULL THEN
    SELECT role INTO found_role
    FROM public.staff_roles
    WHERE discord_username = ANY(discord_names)
    LIMIT 1;
  END IF;

  RETURN found_role;
END;
$$;

-- Update staff_roles SELECT policy to avoid JWT user_metadata
DROP POLICY IF EXISTS "Staff can view own role or admins view all" ON public.staff_roles;
CREATE POLICY "Staff can view own role or admins view all"
  ON public.staff_roles
  FOR SELECT
  TO authenticated
  USING (
    public.is_editorial_admin()
    OR user_id = auth.uid()
    OR discord_username = ANY(public.discord_usernames_for_user(auth.uid()))
  );

-- Update save_chapter_override actor_name lookup cleanly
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
BEGIN
  actor_role := public.current_editorial_role();
  IF uid IS NULL OR actor_role IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: editorial staff role required' USING ERRCODE = '42501';
  END IF;

  IF p_edition NOT IN ('en', 'zh', 'ar') THEN
    RAISE EXCEPTION 'Invalid edition' USING ERRCODE = '22023';
  END IF;

  IF p_blocks IS NULL OR jsonb_typeof(p_blocks) <> 'array' THEN
    RAISE EXCEPTION 'blocks must be a JSON array' USING ERRCODE = '22023';
  END IF;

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
    p_edition, p_chapter_id, p_title, p_blocks, next_version, uid, actor_name, NOW()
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
    p_edition, p_chapter_id, next_version, p_title, p_blocks, uid, actor_name, p_note
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'conflict', FALSE,
    'version', next_version,
    'updated_by', actor_name
  );
END;
$$;

REVOKE ALL ON FUNCTION public.discord_usernames_for_user(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.discord_usernames_for_user(UUID) TO authenticated;


-- ------------------------------------------------------------------------------
-- 2. EXPLICIT LEAST-PRIVILEGE TABLE GRANTS
-- ------------------------------------------------------------------------------
GRANT SELECT ON public.chapter_overrides TO anon, authenticated;
GRANT DELETE ON public.chapter_overrides TO authenticated;
GRANT SELECT ON public.chapter_revisions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.staff_roles TO authenticated;


-- ------------------------------------------------------------------------------
-- 3. STORAGE DELETE SCOPING FOR CHAPTER-ART
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Editorial staff delete chapter-art" ON storage.objects;
CREATE POLICY "Editorial staff delete chapter-art"
  ON storage.objects
  FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'chapter-art'
    AND (
      owner = auth.uid()
      OR public.is_editorial_staff(ARRAY['admin', 'moderator'])
    )
  );
