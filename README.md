# Rentwise

Claude drafts the agreement and reminder wording. This app hosts the tenant pay page, tracks payments, and sends scheduled reminders. No AI SDKs or keys inside.

## Run locally
    npm install && npm start      # http://localhost:3000

## Deploy (Render / Railway / Fly)
- Build: `npm install`   Start: `npm start`   Node 20+
- Env vars: `BASE_URL` (your public https URL, required), `DB_PATH` (path on a persistent disk, e.g. /data/rentwise.db),
  optional `SMTP_URL` (e.g. smtps://user:pass@smtp.host:465) and `MAIL_FROM` for real email. Without SMTP, reminders are logged to the dashboard outbox.

## Connect to Claude
1. Open your site, enter a name, click Create my account.
2. Copy the connector link shown on the dashboard (`https://YOUR-URL/mcp/<key>`).
3. Claude -> Settings -> Connectors -> Add custom connector -> paste it.
4. Ask: "Add Priya as a tenant in Flat 4B, rent 18000, due on the 5th, starting 2026-12-01. My UPI is ravi@upi. Write a friendly agreement draft and three reminder messages."

## MCP tools
create_tenancy, update_tenancy, list_dues, mark_paid
