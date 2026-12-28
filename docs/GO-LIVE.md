# Going live: account safety and capture fixes

How to put the `fix/account-safety` changes on the live app. It uses the tables you already have: no new tables, and no data is changed or deleted.

**Order matters: deploy first, then run the script.** The old backend reads the signup and reset code tables with the app's public key. If you run the script before deploying, signup and password reset stop working until you deploy.

## 1. Merge and deploy

1. Merge `fix/account-safety` into `main` of the repo Render deploys from.
2. In Render, wait until the new deploy shows as **Live**. If it didn't start by itself, use **Manual Deploy**.
3. Open `https://<your-backend>/health`. It should show `{"status":"ok"}`.

No new environment variables are needed. `SUPABASE_SERVICE_ROLE_KEY` must be the real service role key, because all data now goes through it.

## 2. Run this script once

Supabase → **SQL Editor** → **New query** → paste → **Run**.

It does the same as `sql/migration_capture_log_fk.sql` and `sql/migration_lock_otp_tables.sql` together, so you don't need to run those. It's safe to run again.

```sql
BEGIN;

-- Let fully captured territories be deleted, keeping their history
ALTER TABLE public.territory_ownership_log ALTER COLUMN territory_id DROP NOT NULL;

DO $$
DECLARE v_name TEXT;
BEGIN
  FOR v_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.contype = 'f'
      AND c.conrelid = 'public.territory_ownership_log'::regclass
      AND a.attname = 'territory_id'
  LOOP
    EXECUTE format('ALTER TABLE public.territory_ownership_log DROP CONSTRAINT %I', v_name);
  END LOOP;
END $$;

ALTER TABLE public.territory_ownership_log
  ADD CONSTRAINT territory_ownership_log_territory_id_fkey
  FOREIGN KEY (territory_id) REFERENCES public.territories (id) ON DELETE SET NULL;

-- Keep signup and password reset codes private to the backend
REVOKE ALL ON public.otp_codes, public.signup_sessions FROM PUBLIC, anon, authenticated;
ALTER TABLE public.otp_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.signup_sessions ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.otp_codes, public.signup_sessions TO service_role;

COMMIT;
```

If you get an error, nothing was changed.

## 3. Check the database

Run this in a new query. It only reads.

```sql
SELECT 'captures keep history' AS check,
       COALESCE(bool_and(confdeltype = 'n'), false) AS ok
FROM pg_constraint
WHERE conname = 'territory_ownership_log_territory_id_fkey'
UNION ALL
SELECT 'app key cannot use ' || t,
       NOT has_table_privilege('anon', 'public.' || t, 'SELECT, INSERT, UPDATE, DELETE')
   AND NOT has_table_privilege('authenticated', 'public.' || t, 'SELECT, INSERT, UPDATE, DELETE')
FROM unnest(ARRAY['otp_codes', 'signup_sessions']) AS t
UNION ALL
SELECT 'backend can use ' || t,
       has_table_privilege('service_role', 'public.' || t, 'SELECT')
   AND has_table_privilege('service_role', 'public.' || t, 'INSERT')
   AND has_table_privilege('service_role', 'public.' || t, 'UPDATE')
   AND has_table_privilege('service_role', 'public.' || t, 'DELETE')
FROM unnest(ARRAY['otp_codes', 'signup_sessions']) AS t;
```

You should get five rows, all with `ok` = `true`.

## 4. Check the app

Use a test account:

- Sign up with a new email and enter the code.
- Reset the password with **Forgot password**, then log in with the new one.
- Finish a short run and see that it's saved and scored.
- Open Friends and a room, and check that both load.

## If something goes wrong

| Problem | What to do |
|---|---|
| The script gives an error | Nothing was changed. Check that the table named in the error exists in the `public` schema. |
| Signup or password reset fails after the script | Check that Render is running the new version and that `SUPABASE_SERVICE_ROLE_KEY` is the service role key, not the anon key. |
| You have to go back to the old backend | Run the script below first, or signup and password reset won't work. It reopens the security hole, so run step 2 again after you redeploy the new version. |

```sql
ALTER TABLE public.otp_codes DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.signup_sessions DISABLE ROW LEVEL SECURITY;
GRANT ALL ON public.otp_codes, public.signup_sessions TO anon, authenticated;
```
