# Forecast

Rain Edition budget app. The site signs in with Supabase. The budget is encrypted in the browser, and Supabase stores only that ciphertext.

## Before anyone can sign in

1. In the Supabase SQL editor, run [`supabase/vault.sql`](supabase/vault.sql).
2. In Supabase → Project Settings → API, copy two public values into [`forecast.config.js`](forecast.config.js):
   - `url` — Project URL
   - `anonKey` — anon public key
3. Redeploy. Leave both values empty and the site shows a setup screen instead of a login form.

Do not put the `service_role` key in `forecast.config.js`, and do not commit a vault passphrase or budget data.

Email sign-in has to be enabled on the Supabase project. For a private family site, turn off Confirm email if a new account should reach the vault screen without an email link. After everyone who needs an account has signed up, turn off new sign-ups in the Authentication settings.

The vault passphrase is separate from the login password. Supabase never receives the passphrase or the readable budget. Each account can read and write only its own row. Adding, editing, or deleting a transaction, or changing a budget setting, encrypts the vault on the device and writes that ciphertext in the background. Switching views, months, or charts does not. Each write checks `version`, so an older device does not overwrite a newer vault.
