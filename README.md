# Rental Audit

Responsive React PWA for customer, rental-audit, dashboard, backup/restore, and PDF bill workflows.

## Setup

1. Install dependencies: `npm install`
2. Copy `.env.example` to `.env.local`
3. Create a Google OAuth 2.0 Web application client.
4. Add every deployed PWA origin to Google authorized JavaScript origins.
5. Set `VITE_GOOGLE_CLIENT_ID` and comma-separated `VITE_ADMIN_EMAILS` (for example `admin@example.com,second-admin@example.com`).
6. Run `npm run dev`, or `npm run build && npm run preview` for production preview.

Google sign-in allowlisting is enforced in the PWA UI. For strong server-side authorization, add a backend/identity provider before production use.

For local trial runs, development mode also shows **Continue as Demo Admin** on the sign-in screen. This control is not included in production builds.

## Data and sync

Google Drive backup is available from **Backup & Settings**. Connect Google Drive and grant the app-data scope; the app stores one hidden `rental-audit-data.json` file in the signed-in account's app-data area and uploads changes automatically.

Browser local storage remains an offline/cache copy. Manual timestamped JSON backup/restore is also available.

Google Cloud setup for Drive:
1. Enable Google Drive API.
2. Configure OAuth consent for the app.
3. Add `https://www.googleapis.com/auth/drive.appdata` and authorize test users while the app is in Testing.
4. Add `http://localhost:5173` as an authorized JavaScript origin for local development.
5. Add the HTTPS production origin when a domain is available.
