# MH Cinema Telegram Bot

Cloudflare Worker webhook for @MHCinemaHubBot.

## Included in this MVP
- /start, /help, /latest, /categories and /search
- Movie catalogue stored in Cloudflare KV
- Admin-only /add command
- Movie details with trailer and authorized viewing links
- Telegram webhook secret validation

This is a discovery catalogue. It does not copy, store, or forward movie files from Telegram channels. Add only material and viewing links you have permission to distribute.

## 1. Create a Cloudflare KV namespace
In Cloudflare Dashboard, open Workers & Pages, then KV, then Create namespace. Name it MH_CINEMA_MOVIES. Copy its namespace ID into wrangler.toml, replacing REPLACE_WITH_YOUR_KV_NAMESPACE_ID.

## 2. Configure Worker secrets
From this folder, run:

~~~bash
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put ADMIN_IDS
~~~

BOT_TOKEN is the token from BotFather. WEBHOOK_SECRET is a long random string. ADMIN_IDS is your comma-separated numeric Telegram user ID list. Never commit these values to GitHub.

## 3. Deploy
~~~bash
npx wrangler deploy
~~~

Copy the deployed Worker URL, for example https://mh-cinema-bot.YOUR-SUBDOMAIN.workers.dev.

## 4. Set the Telegram webhook
Open this URL after replacing the placeholders. Do not share it because it contains your bot token.

~~~text
https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=<WORKER_URL>&secret_token=<WEBHOOK_SECRET>
~~~

Telegram should return ok=true.

## 5. Add a catalogue entry
As an administrator, send the bot:

~~~text
/add Title | Genre | Description | Trailer URL | Authorized viewing URL
~~~

Use - for an optional link. Links must be HTTPS. Do not add links to content you do not have permission to distribute.

## 6. Set bot commands in BotFather
Use /setcommands, select @MHCinemaHubBot, and paste:

~~~text
start - Open MH Cinema
help - Show help
latest - Latest catalogue additions
categories - Browse movie genres
search - Search the movie catalogue
~~~

## Notes
This is a first catalogue MVP, not a full streaming platform. The current list reads up to 100 entries; pagination and richer admin tools can be added next.