# AI Mall Standalone Backend

Slim Node.js + Express 5 + Mongoose backend built specifically for `AI_MAll_STANDALONE`.

## Setup

1. Copy `.env.example` to `.env` and fill in your values (`MONGODB_ATLAS_URI`, `JWT_SECRET`, `OPENAI_API_KEY`, etc.):
   ```bash
   cp .env.example .env
   ```
2. Install dependencies:
   ```bash
   npm install
   ```
3. Start the server:
   ```bash
   npm start
   # or for auto-reload:
   npm run dev
   ```
4. (Optional) If using a fresh MongoDB database instead of the existing one, seed marketplace agents:
   ```bash
   npm run seed:agents
   ```

Point `EXPO_PUBLIC_AIMALL_API` in `AI_MAll_STANDALONE/.env` to `http://<your-LAN-IP>:8080/api`.

## Implemented Endpoints (`/api`)

- **Health**: `GET /api/health`
- **Auth**: `POST /auth/signup`, `POST /auth/login`, `POST /auth/google`, `GET /auth/me`, `POST /auth/logout`, `GET /auth/sessions`, `DELETE /auth/sessions/:fingerprint`, `POST /auth/forgot-password`, `POST /auth/verify-otp`, `POST /auth/verify-reset-otp`, `POST /auth/reset-password/:token`, `POST /auth/change-password`
- **Email OTP**: `POST /email_varification`, `POST /email_varification/resend`
- **User**: `GET /user/profile`, `PUT /user/profile`, `POST /user/avatar`, `DELETE /user/me`, `PUT /user/personalizations`, `POST /user/personalizations/reset`, `DELETE /user/notifications`, `POST /user/push-token`, `DELETE /user/push-token`
- **Chat**: `POST /chat`, `GET /chat`, `GET /chat/:sessionId`, `POST /chat/:sessionId/message`, `DELETE /chat/:sessionId/message/:messageId`, `PATCH /chat/:sessionId/title`, `PATCH /chat/:sessionId/meta`, `DELETE /chat/:sessionId`, `POST /chat/:sessionId/share`, `GET /chat/shared/:shareId`, `POST /chat/shared/:shareId/continue`, `GET /chat/lock-pin/status`, `POST /chat/lock-pin/setup`, `POST /chat/lock-pin/verify`
- **Voice**: `POST /voice/transcribe` (STT via OpenAI); `POST /voice/synthesize` (returns `501` — TTS left disabled for now)
- **Agents**: `GET /agents`, `GET /agents/marketplace`, `GET /agents/me`, `POST /agents/get_my_agents`, `POST /agents/buy/:id`, `GET /agents/:id`, `GET /agents/:id/details`
- **Notifications**: `GET /notifications`, `PUT /notifications/:id/read`, `DELETE /notifications/:id`
- **Reminders**: `GET /reminders`, `GET /reminders/upcoming`, `POST /reminders`, `PUT /reminders/:id`, `PATCH /reminders/:id/complete`, `DELETE /reminders/:id`
- **Personal Tasks**: `GET /personal-assistant`, `POST /personal-assistant`, `PUT /personal-assistant/:id`, `DELETE /personal-assistant/:id`
- **Support & Feedback**: `POST /support`, `POST /feedback`

