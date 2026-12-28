-- GeoLoop: keep one-time codes private
--
-- Run once in the Supabase SQL editor, AFTER deploying the backend version that
-- uses the service role for all data (older versions read these tables with the
-- public key, so signup and password reset would stop working).
--
-- The public (anon) key ships inside the app. If it can write otp_codes, anyone
-- can store a reset code they know and take over any account. Only the backend
-- needs these tables.

BEGIN;

REVOKE ALL ON public.otp_codes, public.signup_sessions FROM PUBLIC, anon, authenticated;
ALTER TABLE public.otp_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.signup_sessions ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.otp_codes, public.signup_sessions TO service_role;

COMMIT;
