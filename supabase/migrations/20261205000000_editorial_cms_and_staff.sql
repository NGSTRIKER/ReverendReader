-- ==============================================================================
-- Migration: 20261205000000_editorial_cms_and_staff.sql
-- Description: Staff roles (Discord username), structured JSONB chapter
--              overrides + revision history, and 'chapter-art' storage bucket.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. STAFF ROLES TABLE
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.staff_roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  discord_username TEXT NOT NULL UNIQUE,
  user_id UUID UNIQUE REFERENCES auth.users(id) ON DELETE SET NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'moderator', 'translator', 'artist')),
  added_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  added_by_username TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_staff_roles_username ON public.staff_roles (discord_username);
CREATE INDEX IF NOT EXISTS idx_staff_roles_user_id ON public.staff_roles (user_id);

ALTER TABLE public.staff_roles ENABLE ROW LEVEL SECURITY;

-- Normalize discord_username to lowercase trimmed form on insert/update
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

  -- Link user_id automatically if profile already exists
  IF NEW.user_id IS NULL THEN
    SELECT id INTO matched_uid
    FROM public.profiles
    WHERE lower(username) = NEW.discord_username
    LIMIT 1;
    IF matched_uid IS NOT NULL THEN
      NEW.user_id := matched_uid;
    END IF;
  END IF;

  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_normalize_staff_role_row ON public.staff_roles;
CREATE TRIGGER trg_normalize_staff_role_row
  BEFORE INSERT OR UPDATE ON public.staff_roles
  FOR EACH ROW
  EXECUTE FUNCTION public.normalize_staff_role_row();

-- Auto-link staff_roles.user_id when a pre-authorized Discord user logs in for the first time
CREATE OR REPLACE FUNCTION public.link_staff_role_on_profile_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.username IS NOT NULL AND trim(NEW.username) <> '' THEN
    UPDATE public.staff_roles
    SET user_id = NEW.id,
        updated_at = NOW()
    WHERE lower(discord_username) = lower(trim(NEW.username))
      AND user_id IS NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_link_staff_role_on_profile_insert ON public.profiles;
CREATE TRIGGER trg_link_staff_role_on_profile_insert
  AFTER INSERT OR UPDATE OF username ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.link_staff_role_on_profile_insert();

-- Helper: resolve caller's effective editorial role (by user_id, profile username, or JWT preferred_username)
CREATE OR REPLACE FUNCTION public.current_editorial_role()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  uid UUID := auth.uid();
  jwt_username TEXT;
  profile_username TEXT;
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

  jwt_username := lower(trim(COALESCE(
    auth.jwt()->'user_metadata'->>'preferred_username',
    auth.jwt()->'user_metadata'->>'user_name',
    ''
  )));

  IF jwt_username <> '' THEN
    SELECT role INTO found_role
    FROM public.staff_roles
    WHERE discord_username = jwt_username
    LIMIT 1;
    IF found_role IS NOT NULL THEN
      RETURN found_role;
    END IF;
  END IF;

  SELECT lower(trim(username)) INTO profile_username
  FROM public.profiles
  WHERE id = uid
  LIMIT 1;

  IF profile_username IS NOT NULL AND profile_username <> '' THEN
    SELECT role INTO found_role
    FROM public.staff_roles
    WHERE discord_username = profile_username
    LIMIT 1;
  END IF;

  RETURN found_role;
END;
$$;

CREATE OR REPLACE FUNCTION public.is_editorial_staff(allowed_roles TEXT[] DEFAULT ARRAY['admin','moderator','translator','artist'])
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(public.current_editorial_role() = ANY(allowed_roles), FALSE);
$$;

CREATE OR REPLACE FUNCTION public.is_editorial_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(public.current_editorial_role() = 'admin', FALSE);
$$;

-- RLS policies for staff_roles
DROP POLICY IF EXISTS "Staff can view own role or admins view all" ON public.staff_roles;
CREATE POLICY "Staff can view own role or admins view all"
  ON public.staff_roles
  FOR SELECT
  TO authenticated
  USING (
    public.is_editorial_admin()
    OR user_id = auth.uid()
    OR discord_username = lower(trim(COALESCE(auth.jwt()->'user_metadata'->>'preferred_username', '')))
  );

DROP POLICY IF EXISTS "Admins can insert staff roles" ON public.staff_roles;
CREATE POLICY "Admins can insert staff roles"
  ON public.staff_roles
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_editorial_admin());

DROP POLICY IF EXISTS "Admins can update staff roles" ON public.staff_roles;
CREATE POLICY "Admins can update staff roles"
  ON public.staff_roles
  FOR UPDATE
  TO authenticated
  USING (public.is_editorial_admin())
  WITH CHECK (public.is_editorial_admin());

DROP POLICY IF EXISTS "Admins can delete staff roles" ON public.staff_roles;
CREATE POLICY "Admins can delete staff roles"
  ON public.staff_roles
  FOR DELETE
  TO authenticated
  USING (public.is_editorial_admin());


-- ------------------------------------------------------------------------------
-- 2. CHAPTER OVERRIDES & REVISION HISTORY (JSONB BLOCK ARRAYS)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.chapter_overrides (
  edition TEXT NOT NULL CHECK (edition IN ('en', 'zh', 'ar')),
  chapter_id INTEGER NOT NULL CHECK (chapter_id >= 1 AND chapter_id <= 5000),
  title TEXT NOT NULL,
  blocks JSONB NOT NULL CHECK (jsonb_typeof(blocks) = 'array'),
  version INTEGER NOT NULL DEFAULT 1,
  updated_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by_username TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (edition, chapter_id)
);

CREATE TABLE IF NOT EXISTS public.chapter_revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  edition TEXT NOT NULL CHECK (edition IN ('en', 'zh', 'ar')),
  chapter_id INTEGER NOT NULL CHECK (chapter_id >= 1 AND chapter_id <= 5000),
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  blocks JSONB NOT NULL CHECK (jsonb_typeof(blocks) = 'array'),
  editor_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  editor_username TEXT,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chapter_revisions_lookup
  ON public.chapter_revisions (edition, chapter_id, version DESC);

ALTER TABLE public.chapter_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chapter_revisions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Anyone can view chapter overrides" ON public.chapter_overrides;
CREATE POLICY "Anyone can view chapter overrides"
  ON public.chapter_overrides
  FOR SELECT
  TO anon, authenticated
  USING (TRUE);

DROP POLICY IF EXISTS "Editorial staff can insert overrides" ON public.chapter_overrides;
CREATE POLICY "Editorial staff can insert overrides"
  ON public.chapter_overrides
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_editorial_staff());

DROP POLICY IF EXISTS "Editorial staff can update overrides" ON public.chapter_overrides;
CREATE POLICY "Editorial staff can update overrides"
  ON public.chapter_overrides
  FOR UPDATE
  TO authenticated
  USING (public.is_editorial_staff())
  WITH CHECK (public.is_editorial_staff());

DROP POLICY IF EXISTS "Editorial staff can delete overrides" ON public.chapter_overrides;
CREATE POLICY "Editorial staff can delete overrides"
  ON public.chapter_overrides
  FOR DELETE
  TO authenticated
  USING (public.is_editorial_staff(ARRAY['admin','moderator']));

DROP POLICY IF EXISTS "Editorial staff can view revisions" ON public.chapter_revisions;
CREATE POLICY "Editorial staff can view revisions"
  ON public.chapter_revisions
  FOR SELECT
  TO authenticated
  USING (public.is_editorial_staff());

DROP POLICY IF EXISTS "Editorial staff can insert revisions" ON public.chapter_revisions;
CREATE POLICY "Editorial staff can insert revisions"
  ON public.chapter_revisions
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_editorial_staff());

-- Atomic CAS save RPC for chapters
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
    (SELECT username FROM public.profiles WHERE id = uid LIMIT 1),
    auth.jwt()->'user_metadata'->>'preferred_username',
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

REVOKE ALL ON FUNCTION public.save_chapter_override(TEXT, INTEGER, TEXT, JSONB, INTEGER, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_chapter_override(TEXT, INTEGER, TEXT, JSONB, INTEGER, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.current_editorial_role() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_editorial_staff(TEXT[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_editorial_admin() TO authenticated;


-- ------------------------------------------------------------------------------
-- 3. STORAGE BUCKET FOR CHAPTER ILLUSTRATIONS ('chapter-art')
-- ------------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'chapter-art',
  'chapter-art',
  TRUE,
  5242880,
  ARRAY['image/webp', 'image/png', 'image/jpeg', 'image/gif']
)
ON CONFLICT (id) DO UPDATE SET
  public = TRUE,
  file_size_limit = 5242880,
  allowed_mime_types = ARRAY['image/webp', 'image/png', 'image/jpeg', 'image/gif'];

DROP POLICY IF EXISTS "Public read chapter-art" ON storage.objects;
CREATE POLICY "Public read chapter-art"
  ON storage.objects
  FOR SELECT
  TO anon, authenticated
  USING (bucket_id = 'chapter-art');

DROP POLICY IF EXISTS "Editorial staff upload chapter-art" ON storage.objects;
CREATE POLICY "Editorial staff upload chapter-art"
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'chapter-art'
    AND public.is_editorial_staff(ARRAY['admin', 'moderator', 'artist'])
  );

DROP POLICY IF EXISTS "Editorial staff delete chapter-art" ON storage.objects;
CREATE POLICY "Editorial staff delete chapter-art"
  ON storage.objects
  FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'chapter-art'
    AND public.is_editorial_staff(ARRAY['admin', 'moderator', 'artist'])
  );
