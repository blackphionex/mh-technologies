# MH Cinema

Cloudflare Worker powering the @MHCinemaHubBot Telegram bot and the private MH Cinema Admin Studio.

## What it includes

- Telegram discovery bot: /start, /help, /latest, /categories and /search
- Private admin website served at the Worker root URL
- Shared movie catalogue stored in Cloudflare KV
- Admin dashboard: add, edit, search and delete movie entries
- Movie metadata: title, genre, year, language, director, cast and description
- HTTPS poster, trailer and authorized viewing links
- Telegram bot displays poster images when a poster URL is provided
- Signed, HttpOnly, Secure, SameSite=Strict admin session cookie
- Telegram webhook secret validation

This is a movie discovery catalogue. It does not copy, store or forward movie files. Only add posters, trailers and viewing links that you own or have permission to share.

## Cloudflare resources

Worker name: `mh-cinema-bot`

KV binding: `MOVIES`

The existing KV namespace ID is already configured in `wrangler.toml`. Do not replace it.

## Required Worker secrets

Already configured:
- `BOT_TOKEN`
- `WEBHOOK_SECRET`
- `ADMIN_IDS`

Add these two secrets once to enable the admin website login:

```bash
npx wrangler secret put ADMIN_PASSWORD
```

Enter a strong, unique password when prompted. Do not put it in GitHub or share it in chat.

Then create a separate signing secret:

```bash
openssl rand -hex 32
npx wrangler secret put ADMIN_SESSION_SECRET
```

Paste the generated random value into the Wrangler prompt. Do not share it or commit it.

## Deploy

From this directory:

```bash
npx wrangler deploy
```

The public bot and private admin dashboard use the same Worker URL:

- Admin website: `https://mh-cinema-bot.<your-subdomain>.workers.dev/`
- Telegram bot: [@MHCinemaHubBot](https://t.me/MHCinemaHubBot)

The admin website is protected by the `ADMIN_PASSWORD` secret. The dashboard session expires after eight hours. Sign out when finished, especially on a shared computer.

## Manage movies

Open the admin website and sign in. Add a movie using the form. Title, genre and description are required. Other metadata and HTTPS links are optional.

When you publish, edit or delete a movie, the shared KV catalogue changes immediately. The Telegram bot reads from that same catalogue, so no second upload is needed.

You can also continue using the Telegram admin command:

```text
/add Title | Genre | Description | Trailer URL | Authorized viewing URL
```

Use `-` for an optional link. The Telegram command is retained for backwards compatibility; the website supports the richer movie fields and posters.

## Telegram webhook

The webhook is already configured for the deployed Worker root URL. If it ever needs to be set again, use the secure Python prompt workflow rather than putting the bot token in a browser URL or shell command.

## Notes

- The admin dashboard currently lists up to 1,000 catalogue entries.
- Posters are referenced by HTTPS URL; image files are not uploaded to KV.
- Use only authorized viewing links. This project is a catalogue/discovery tool, not a movie-file hosting service.
