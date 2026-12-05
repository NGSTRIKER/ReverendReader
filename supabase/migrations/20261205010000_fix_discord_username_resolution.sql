-- ==============================================================================
-- Migration: 20261205010000_fix_discord_username_resolution.sql
-- Description: Resolve Discord username from full_name / name#0 / display_name
--              in addition to preferred_username / user_name / profiles.username.
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.extract_jwt_discord_usernames()
RETURNS TEXT[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT ARRAY_REMOVE(ARRAY[
    NULLIF(lower(trim(COALESCE(auth.jwt()->'user_metadata'->>'preferred_username', ''))), ''),
    NULLIF(lower(trim(COALESCE(auth.jwt()->'user_metadata'->>'user_name', ''))), ''),
    NULLIF(lower(trim(COALESCE(auth.jwt()->'user_metadata'->>'full_name', ''))), ''),
    NULLIF(lower(trim(regexp_replace(COALESCE(auth.jwt()->'user_metadata'->>'name', ''), '#0$', ''))), '')
  ], NULL);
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
    SELECT id INTO matched_uid
    FROM public.profiles
    WHERE lower(trim(COALESCE(display_name, ''))) = NEW.discord_username
       OR lower(trim(COALESCE(username, ''))) = NEW.discord_username
    LIMIT 1;
    IF matched_uid IS NOT NULL THEN
      NEW.user_id := matched_uid;
    END IF;
  END IF;

  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.link_staff_role_on_profile_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.staff_roles
  SET user_id = NEW.id,
      updated_at = NOW()
  WHERE user_id IS NULL
    AND (
      (NEW.display_name IS NOT NULL AND trim(NEW.display_name) <> '' AND lower(discord_username) = lower(trim(NEW.display_name)))
      OR (NEW.username IS NOT NULL AND trim(NEW.username) <> '' AND lower(discord_username) = lower(trim(NEW.username)))
    );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_link_staff_role_on_profile_insert ON public.profiles;
CREATE TRIGGER trg_link_staff_role_on_profile_insert
  AFTER INSERT OR UPDATE OF username, display_name ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.link_staff_role_on_profile_insert();

CREATE OR REPLACE FUNCTION public.current_editorial_role()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  uid UUID := auth.uid();
  jwt_names TEXT[];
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

  jwt_names := public.extract_jwt_discord_usernames();
  IF array_length(jwt_names, 1) IS NOT NULL THEN
    SELECT role INTO found_role
    FROM public.staff_roles
    WHERE discord_username = ANY(jwt_names)
    LIMIT 1;
    IF found_role IS NOT NULL THEN
      RETURN found_role;
    END IF;
  END IF;

  SELECT sr.role INTO found_role
  FROM public.profiles p
  JOIN public.staff_roles sr
    ON sr.discord_username IN (
      lower(trim(COALESCE(p.display_name, ''))),
      lower(trim(COALESCE(p.username, '')))
    )
  WHERE p.id = uid
  LIMIT 1;

  RETURN found_role;
END;
$$;

DROP POLICY IF EXISTS "Staff can view own role or admins view all" ON public.staff_roles;
CREATE POLICY "Staff can view own role or admins view all"
  ON public.staff_roles
  FOR SELECT
  TO authenticated
  USING (
    public.is_editorial_admin()
    OR user_id = auth.uid()
    OR discord_username = ANY(public.extract_jwt_discord_usernames())
  );

GRANT EXECUTE ON FUNCTION public.extract_jwt_discord_usernames() TO authenticated;
