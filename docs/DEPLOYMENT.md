# YRC SYS 2.0 — Production Deployment, Database & Backup Guide
**Institution:** Kristu Jayanti University (KJU), Bengaluru

---

## 1. Environment Variables

Configure all secrets in Netlify Site Settings (Environment Variables) or your Node host `.env` file. **Never commit `.env` or real secrets to Git.**

| Variable | Required | Description |
|---|---|---|
| `NODE_ENV` | Yes | `production` |
| `DATABASE_URL` | Yes | Neon PostgreSQL pooled connection string (`?sslmode=require`) |
| `DATABASE_SSL` | Yes | `true` for Neon / managed TLS PostgreSQL |
| `CLIENT_ORIGIN` | Yes | Exact production frontend origin(s), comma-separated, with no paths (e.g. `https://yrc.kristujayanti.edu.in,https://yrc-sys.netlify.app`) |
| `JWT_ACCESS_SECRET` | Yes | Random 64+ hex char secret (`node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`) |
| `JWT_REFRESH_SECRET` | Yes | Distinct random 64+ hex char secret |
| `JWT_ACCESS_EXPIRES_IN` | Optional | Defaults to `15m` |
| `JWT_REFRESH_EXPIRES_IN` | Optional | Defaults to `7d` |
| `COOKIE_SECURE` | Yes | `true` in HTTPS production |
| `MAX_UPLOAD_MB` | Optional | Defaults to `5` |
| `VITE_API_BASE_URL` | Yes | `/api/v1` for this repo's Netlify function proxy, or a reachable API base ending in `/api/v1`. Never set a production build to `localhost`. |
| `SEED_SUPER_ADMIN_EMAIL` | Initial Setup | Initial Super Admin login email for `npm run db:seed` |
| `SEED_SUPER_ADMIN_PASSWORD` | Initial Setup | Initial Super Admin password (rotate after first login) |
| `SEED_SUPER_ADMIN_RESET_PASSWORD` | Recovery only | Set to `true` for one intentional `db:seed` run to reset the existing Super Admin password and activate that account; then unset it. Normal seed runs preserve existing passwords. |

---

## 2. Database Setup (Neon PostgreSQL)

1. Create a Neon project (Region: `ap-southeast-1` Singapore or nearest to Bengaluru).
2. Copy the connection string into `DATABASE_URL` and set `DATABASE_SSL=true`. Set both JWT secrets and the production frontend origin before starting the API.
3. Run versioned SQL migrations:
   ```bash
   npm run db:migrate
   ```
   Netlify functions do not run migrations automatically. Apply all migrations to the production database before deploying the frontend/API; the health check returns `503` until migration `018_link_contacts_to_coordinator_accounts.sql` is present. Account deletion uses the coordinator contact link introduced by migration 018.
4. Set `SEED_SUPER_ADMIN_EMAIL` and `SEED_SUPER_ADMIN_PASSWORD` in the shell that runs seeding. Production requires both and a password of at least 12 characters. Seed institutional roles, permissions, semesters, event categories, KJU departments, and the initial Super Admin:
   ```bash
   npm run db:seed
   ```
   On a new database, this creates an active Super Admin with the configured email/password. On later runs, it preserves that account's password. To recover access, set `SEED_SUPER_ADMIN_RESET_PASSWORD=true` for one seed run, then unset it. Sign in with the exact configured Super Admin email and the password used when the account was created or intentionally reset.

---

## 3. Deploying to Netlify

1. Connect the repository to Netlify.
2. Netlify reads `netlify.toml` automatically:
   - **Build command:** `npm run build`
   - **Publish directory:** `apps/web/dist`
   - **Functions directory:** `netlify/functions`
3. Add all environment variables listed above in Netlify Dashboard → Site Configuration → Environment Variables.
4. Deploy and verify `GET https://<your-domain>/api/v1/health` returns `200 OK` with `"institution": "Kristu Jayanti University (KJU), Bengaluru"`.

---

## 3.1. Login Deployment Gate

For Netlify, `VITE_API_BASE_URL` should be `/api/v1` (or unset) to use the same-origin function redirect. Set `CLIENT_ORIGIN` to the exact deployed frontend origin; comma-separate production aliases and do not include paths.

Netlify functions do not run database migrations automatically. Run `npm run db:migrate` and `npm run db:seed` against the production database before releasing the frontend. Verify `/api/v1/health` returns `200` with `databaseSchema: "018_link_contacts_to_coordinator_accounts.sql"`; a `503` means the database migrations are incomplete. Migration 015 adds `users.mobile_number`, which the authentication profile query requires; migration 018 adds the coordinator contact account link used by contact management and account deletion.

Set `SEED_SUPER_ADMIN_EMAIL` and `SEED_SUPER_ADMIN_PASSWORD` when seeding a new production database. Use that exact email and password on the login page. Later seed runs preserve an existing Super Admin password. For intentional password recovery, set `SEED_SUPER_ADMIN_RESET_PASSWORD=true` for one seed run, then unset it. Confirm sign-in reaches the dashboard before announcing the deployment.

## 4. Database Backup & Recovery Procedures

### Automated Point-in-Time Recovery (Neon)
- Enable Neon Point-in-Time Restore (PITR) / Branching for 7–30 day instant recovery windows.

### Logical SQL Backup (`pg_dump`)
Schedule a daily encrypted `pg_dump` job (GitHub Actions / cron):
```bash
pg_dump "$DATABASE_URL" --format=custom --no-owner --no-acl -f "kju_yrc_$(date +%Y%m%d).dump"
```
To restore into a target database:
```bash
pg_restore --dbname="$TARGET_DATABASE_URL" --clean --if-exists --no-owner kju_yrc_YYYYMMDD.dump
```

### In-App Super Admin JSON Export
- Super Admins can export an immediate institutional snapshot (`departments`, `batches`, `batch_semesters`, `events`, `volunteers`, `attendance`, `eligibility`) from **System Settings → Export JSON Backup**.
