-- ==============================================================================
-- Migration: 20261205040000_translation_backups_bucket.sql
-- Description: Private Supabase Storage bucket 'translation-backups' for
--              compressed translation archives (admin-only RLS).
-- ==============================================================================

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'translation-backups',
  'translation-backups',
  FALSE,
  52428800,
  ARRAY['application/gzip', 'application/x-gzip', 'application/json', 'text/plain', 'application/octet-stream']
)
ON CONFLICT (id) DO UPDATE SET
  public = FALSE,
  file_size_limit = 52428800,
  allowed_mime_types = ARRAY['application/gzip', 'application/x-gzip', 'application/json', 'text/plain', 'application/octet-stream'];

DROP POLICY IF EXISTS "Admins manage translation-backups" ON storage.objects;
CREATE POLICY "Admins manage translation-backups"
  ON storage.objects
  FOR ALL
  TO authenticated
  USING (bucket_id = 'translation-backups' AND public.is_editorial_admin())
  WITH CHECK (bucket_id = 'translation-backups' AND public.is_editorial_admin());
