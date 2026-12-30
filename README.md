# Satti Kulambu WhatsApp Worker (Railway Service)

Lightweight QR-linked WhatsApp 1-to-1 AI reply worker powered by **Baileys** (`@whiskeysockets/baileys`) designed to run as a dedicated Railway service alongside the main Next.js Satti Kulambu website.

## Security Model
- Every API request between the Next.js app and this worker is authenticated with **HMAC-SHA256** (`x-worker-timestamp` + `x-worker-signature` over `${timestamp}.${rawBody}`) checked with `crypto.timingSafeEqual` and a **60-second anti-replay window**.
- Uses **Railway Private Networking** (`http://<service>.railway.internal:3001`) or HTTPS — never expose the shared secret to browser clients.
- Strict **reply-only** defaults: ignores group chats (`@g.us`) and status updates, never sends bulk broadcasts, and pauses AI automatically whenever you send a manual reply from your phone.

## Railway Deployment Checklist
1. Deploy this repository as a new service inside your existing Railway project (`numReplicas = 1`).
2. Attach a **Railway Volume** mounted at `/data/auth_session` so your WhatsApp QR login persists across restarts.
3. Set these Environment Variables on the worker service:
   - `AUTH_DIR=/data/auth_session`
   - `MAIN_APP_URL=http://<your-nextjs-service>.railway.internal:3000` (or `https://sattikulambu.com`)
   - `WORKER_SHARED_SECRET=<paste the secret generated in Satti Kulambu Admin Panel>`
   - `HUMAN_PAUSE_MINUTES=45`
4. Set matching variables on your **Next.js Railway service** (or configure via Admin → WhatsApp AI Bot):
   - `WHATSAPP_WORKER_URL=http://<this-worker-service>.railway.internal:3001`
   - `WHATSAPP_WORKER_SECRET=<same shared secret>`
5. Open **Admin → WhatsApp AI Bot** on your website, click **Generate QR**, and scan with WhatsApp → Linked Devices.
