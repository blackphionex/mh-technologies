const TELEGRAM_API = "https://api.telegram.org";
const SESSION_COOKIE = "mh_cinema_admin";
const SESSION_SECONDS = 8 * 60 * 60;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return new Response(ADMIN_HTML, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        },
      });
    }

    if (url.pathname.startsWith("/api/")) return handleAdminApi(request, env, url);

    // Telegram's webhook is configured at the Worker root.
    if (request.method !== "POST" || url.pathname !== "/") {
      return new Response("MH Cinema is running.", { status: 200 });
    }

    const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (!env.WEBHOOK_SECRET || secret !== env.WEBHOOK_SECRET) {
      return new Response("Unauthorized", { status: 401 });
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Bad request", { status: 400 });
    }

    console.log("Telegram update received", {
      updateId: update.update_id,
      types: Object.keys(update).filter((key) => key !== "update_id"),
      channelId: update.channel_post?.chat?.id || null,
      channelTitle: update.channel_post?.chat?.title || null,
      channelType: update.channel_post?.chat?.type || null,
    });
    try {
      if (update.message) await handleMessage(update.message, env);
      if (update.channel_post) await handleChannelPost(update.channel_post, env);
      if (update.callback_query) await handleCallback(update.callback_query, env);
    } catch (error) {
      console.error("Update processing failed:", error);
    }
    return new Response("OK");
  },
};

async function handleAdminApi(request, env, url) {
  const path = url.pathname;
  if (!["GET", "POST", "PUT", "DELETE"].includes(request.method)) {
    return json({ error: "Method not allowed" }, 405);
  }

  if (request.method !== "GET" && !sameOrigin(request, url)) {
    return json({ error: "Request origin rejected" }, 403);
  }

  if (path === "/api/login" && request.method === "POST") {
    if (!env.ADMIN_PASSWORD || !env.ADMIN_SESSION_SECRET) {
      return json({ error: "Admin login is not configured. Add ADMIN_PASSWORD and ADMIN_SESSION_SECRET Worker secrets." }, 503);
    }
    let body;
    try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    if (!constantTimeEqual(String(body.password || ""), env.ADMIN_PASSWORD)) {
      return json({ error: "Incorrect password" }, 401);
    }
    const cookie = await createSessionCookie(env.ADMIN_SESSION_SECRET);
    return json({ ok: true }, 200, {
      "Set-Cookie": cookie,
      "Cache-Control": "no-store",
    });
  }

  if (path === "/api/logout" && request.method === "POST") {
    return json({ ok: true }, 200, {
      "Set-Cookie": SESSION_COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0",
      "Cache-Control": "no-store",
    });
  }

  if (path === "/api/me" && request.method === "GET") {
    const valid = await hasAdminSession(request, env);
    return json({ authenticated: valid }, 200, { "Cache-Control": "no-store" });
  }

  if (!await hasAdminSession(request, env)) {
    return json({ error: "Please sign in again." }, 401, { "Cache-Control": "no-store" });
  }

  if (path === "/api/channel" && request.method === "GET") {
    const channel = await env.MOVIES.get("config:channel", "json");
    const publicChannel = await env.MOVIES.get("config:public_channel", "json");
    return json({ linked: !!channel, channel: channel || null, publicChannel: publicChannel || null }, 200, { "Cache-Control": "no-store" });
  }

  const publishMatch = path.match(/^\/api\/movies\/([a-f0-9-]{36})\/publish$/i);
  if (publishMatch && request.method === "POST") {
    const movie = await env.MOVIES.get("movie:" + publishMatch[1], "json");
    if (!movie) return json({ error: "Movie not found." }, 404);
    if (!movie.sourcePostId) return json({ error: "This movie has no source post in the private Telegram channel." }, 400);
    const publicChannel = await env.MOVIES.get("config:public_channel", "json");
    if (!publicChannel?.id) return json({ error: "Public channel is not configured. In Telegram, send /setpublicchannel @YourChannelUsername to the bot." }, 400);
    const sourceChannel = await env.MOVIES.get("config:channel", "json");
    if (!sourceChannel?.id) return json({ error: "Private source channel is not linked." }, 400);
    const caption = [
      "🎬 " + movie.title,
      movie.year ? "📅 " + movie.year : "",
      "🎭 " + movie.genre,
      movie.description || "",
      movie.language ? "🌐 Language: " + movie.language : "",
      "",
      "👇 Tap below to choose your movie quality and receive it from MH Cinema.",
    ].filter(Boolean).join("\n").slice(0, 1024);
    const replyMarkup = {
      inline_keyboard: [[{
        text: "🎬 Get This Movie",
        url: "https://t.me/MHCinemaHubBot?start=movie_" + movie.id,
      }]],
    };
    if (movie.publishedMessageId) {
      const updated = await telegram(env, "editMessageCaption", {
        chat_id: publicChannel.id,
        message_id: Number(movie.publishedMessageId),
        caption,
        parse_mode: "HTML",
        reply_markup: replyMarkup,
      });
      if (!updated.ok) return json({ error: updated.description || "Telegram could not update the published movie post." }, 502);
      return json({ ok: true, publishedMessageId: movie.publishedMessageId, updated: true, publicChannel: publicChannel.title || publicChannel.username || "Public channel" });
    }
    const copied = await telegram(env, "copyMessage", {
      chat_id: publicChannel.id,
      from_chat_id: movie.sourceChannelId || sourceChannel.id,
      message_id: Number(movie.sourcePostId),
      caption,
      reply_markup: replyMarkup,
    });
    if (!copied.ok || !copied.result?.message_id) return json({ error: copied.description || "Telegram could not publish this movie." }, 502);
    movie.publishedMessageId = copied.result.message_id;
    movie.publishedAt = new Date().toISOString();
    await env.MOVIES.put("movie:" + movie.id, JSON.stringify(movie));
    return json({ ok: true, publishedMessageId: movie.publishedMessageId, publicChannel: publicChannel.title || publicChannel.username || "Public channel" });
  }

  if (path === "/api/submissions" && request.method === "GET") {
    return json({ submissions: await getPendingSubmissions(env) }, 200, { "Cache-Control": "no-store" });
  }

  const previewMatch = path.match(/^\/api\/submissions\/(\d+)\/preview$/);
  if (previewMatch && request.method === "GET") {
    const post = await env.MOVIES.get("channelpost:" + previewMatch[1], "json");
    if (!post?.media?.fileId || !env.BOT_TOKEN) return new Response("Preview unavailable", { status: 404 });
    const fileInfoResponse = await fetch(TELEGRAM_API + "/bot" + env.BOT_TOKEN + "/getFile?file_id=" + encodeURIComponent(post.media.fileId));
    if (!fileInfoResponse.ok) return new Response("Preview unavailable", { status: 502 });
    const fileInfo = await fileInfoResponse.json();
    const filePath = fileInfo?.result?.file_path;
    if (!fileInfo.ok || !filePath || filePath.includes("..")) return new Response("Preview unavailable", { status: 502 });
    const mediaResponse = await fetch(TELEGRAM_API + "/file/bot" + env.BOT_TOKEN + "/" + filePath);
    if (!mediaResponse.ok || !mediaResponse.body) return new Response("Preview unavailable", { status: 502 });
    const type = String(post.media.type || "");
    const isInlinePreview = type === "photo" || type === "video";
    const contentType = isInlinePreview
      ? (type === "photo" ? "image/jpeg" : "video/mp4")
      : "application/octet-stream";
    return new Response(mediaResponse.body, { status: 200, headers: {
      "Content-Type": contentType,
      "Content-Disposition": (isInlinePreview ? "inline" : "attachment") + '; filename="mh-cinema-submission-' + previewMatch[1] + '"',
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    }});
  }

  const submissionAction = path.match(/^\/api\/submissions\/(\d+)\/(approve|reject)$/);
  if (submissionAction && request.method === "POST") {
    const [, postId, action] = submissionAction;
    const key = "channelpost:" + postId;
    const post = await env.MOVIES.get(key, "json");
    if (!post) return json({ error: "Submission not found." }, 404);
    if (post.status === "approved" || post.status === "rejected") return json({ error: "This submission has already been reviewed." }, 409);
    const now = new Date().toISOString();
    if (action === "approve") {
      const caption = String(post.caption || "").trim();
      const title = caption.split("\n").map(line => line.trim()).find(Boolean)?.slice(0,120) || ("Untitled submission #" + postId);
      const movieId = crypto.randomUUID();
      const movie = { id:movieId, title, genre:"Uncategorized",
        description:caption.slice(0,1500) || "Submitted through MH Movies. Complete this listing in Admin Studio.",
        year:"", language:"", director:"", cast:"", posterUrl:"", trailerUrl:"", viewingUrl:"",
        sourcePostId:String(postId), sourceChannelId:post.channelId, sourceMediaType:post.media?.type || "unknown", addedAt:now, updatedAt:now };
      await env.MOVIES.put("movie:"+movieId, JSON.stringify(movie));
      post.movieId = movieId;
    }
    post.status = action === "approve" ? "approved" : "rejected";
    post.reviewedAt = now;
    post.reviewedBy = "admin-studio";
    await env.MOVIES.put(key, JSON.stringify(post));
    return json({ ok:true, status:post.status, movieId:post.movieId || null });
  }

  if (path === "/api/movies" && request.method === "GET") {
    const movies = await getMovies(env);
    movies.sort((a, b) => (b.addedAt || "").localeCompare(a.addedAt || ""));
    return json({ movies }, 200, { "Cache-Control": "no-store" });
  }

  if (path === "/api/movies" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    const movie = validateMovie(body);
    if (movie.error) return json({ error: movie.error }, 400);
    movie.id = crypto.randomUUID();
    movie.addedAt = new Date().toISOString();
    movie.updatedAt = movie.addedAt;
    await env.MOVIES.put("movie:" + movie.id, JSON.stringify(movie));
    return json({ ok: true, movie }, 201);
  }

  const match = path.match(/^\/api\/movies\/([a-f0-9-]{36})$/i);
  if (match && request.method === "PUT") {
    let body;
    try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    const key = "movie:" + match[1];
    const existing = await env.MOVIES.get(key, "json");
    if (!existing) return json({ error: "Movie not found" }, 404);
    const movie = validateMovie(body);
    if (movie.error) return json({ error: movie.error }, 400);
    movie.id = existing.id;
    movie.addedAt = existing.addedAt || new Date().toISOString();
    movie.updatedAt = new Date().toISOString();
    await env.MOVIES.put(key, JSON.stringify(movie));
    return json({ ok: true, movie });
  }

  if (match && request.method === "DELETE") {
    const key = "movie:" + match[1];
    const existing = await env.MOVIES.get(key);
    if (!existing) return json({ error: "Movie not found" }, 404);
    await env.MOVIES.delete(key);
    return json({ ok: true });
  }

  return json({ error: "Not found" }, 404);
}

function validateMovie(body) {
  const movie = {
    title: String(body.title || "").trim(),
    genre: String(body.genre || "").trim(),
    description: String(body.description || "").trim(),
    year: String(body.year || "").trim(),
    language: String(body.language || "").trim(),
    director: String(body.director || "").trim(),
    cast: String(body.cast || "").trim(),
    posterUrl: String(body.posterUrl || "").trim(),
    trailerUrl: String(body.trailerUrl || "").trim(),
    viewingUrl: String(body.viewingUrl || "").trim(),
  };
  if (!movie.title || !movie.genre || !movie.description) {
    return { error: "Title, genre and description are required." };
  }
  if (movie.title.length > 120 || movie.genre.length > 60 || movie.description.length > 1500) {
    return { error: "Title, genre or description is too long." };
  }
  if (movie.year && !/^(18|19|20|21)\d{2}$/.test(movie.year)) {
    return { error: "Enter a valid four-digit release year." };
  }
  for (const field of ["posterUrl", "trailerUrl", "viewingUrl"]) {
    if (movie[field] && !/^https:\/\/\S+$/i.test(movie[field])) {
      return { error: "Poster, trailer and viewing links must use HTTPS." };
    }
  }
  return movie;
}

function sameOrigin(request, url) {
  const origin = request.headers.get("Origin");
  return !origin || origin === url.origin;
}

function constantTimeEqual(a, b) {
  const length = Math.max(a.length, b.length);
  let difference = a.length ^ b.length;
  for (let i = 0; i < length; i++) {
    difference |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return difference === 0;
}

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function hmac(value, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return base64Url(new Uint8Array(signature));
}

async function createSessionCookie(secret) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const signature = await hmac(String(issuedAt) + ":mh-cinema-admin", secret);
  const value = String(issuedAt) + "." + signature;
  return SESSION_COOKIE + "=" + value + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=" + SESSION_SECONDS;
}

async function hasAdminSession(request, env) {
  if (!env.ADMIN_SESSION_SECRET) return false;
  const cookieHeader = request.headers.get("Cookie") || "";
  const entry = cookieHeader.split(";").map((part) => part.trim()).find((part) => part.startsWith(SESSION_COOKIE + "="));
  if (!entry) return false;
  const value = entry.slice(SESSION_COOKIE.length + 1);
  const pieces = value.split(".");
  if (pieces.length !== 2 || !/^\d+$/.test(pieces[0])) return false;
  const issuedAt = Number(pieces[0]);
  const now = Math.floor(Date.now() / 1000);
  if (issuedAt > now + 60 || now - issuedAt > SESSION_SECONDS) return false;
  const expected = await hmac(pieces[0] + ":mh-cinema-admin", env.ADMIN_SESSION_SECRET);
  return constantTimeEqual(pieces[1], expected);
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extraHeaders },
  });
}

async function handleChannelPost(post, env) {
  console.log("Channel post handler invoked", {
    channelId: post.chat?.id || null,
    channelTitle: post.chat?.title || null,
    channelType: post.chat?.type || null,
    messageId: post.message_id || null,
    hasPhoto: Boolean(post.photo?.length),
    hasVideo: Boolean(post.video),
    hasDocument: Boolean(post.document),
    hasText: Boolean(post.text || post.caption),
  });
  if (!post.chat || post.chat.type !== "channel") return;

  const channelKey = "config:channel";
  let linked = await env.MOVIES.get(channelKey, "json");
  if (linked && String(linked.id) !== String(post.chat.id)) return;

  if (!linked) {
    linked = {
      id: post.chat.id,
      title: post.chat.title || "MH Movies",
      linkedAt: new Date().toISOString(),
    };
    await env.MOVIES.put(channelKey, JSON.stringify(linked));
  }

  const media = post.photo?.length
    ? { type: "photo", fileId: post.photo[post.photo.length - 1].file_id, fileUniqueId: post.photo[post.photo.length - 1].file_unique_id }
    : post.video
      ? { type: "video", fileId: post.video.file_id, fileUniqueId: post.video.file_unique_id }
      : post.document
        ? { type: "document", fileId: post.document.file_id, fileUniqueId: post.document.file_unique_id }
        : post.animation
          ? { type: "animation", fileId: post.animation.file_id, fileUniqueId: post.animation.file_unique_id }
          : post.audio
            ? { type: "audio", fileId: post.audio.file_id, fileUniqueId: post.audio.file_unique_id }
            : post.video_note
              ? { type: "video_note", fileId: post.video_note.file_id, fileUniqueId: post.video_note.file_unique_id }
              : null;

  if (!media) return;
  const record = {
    channelId: post.chat.id,
    messageId: post.message_id,
    caption: post.caption || post.text || "",    media,
    postedAt: post.date ? new Date(post.date * 1000).toISOString() : new Date().toISOString(),
  };
  await env.MOVIES.put("channelpost:" + post.message_id, JSON.stringify(record));
}

async function ensureChannelPostUpdates(env) {
  const key = "config:webhook_channel_posts";
  console.log("Channel-post webhook setup: starting", {
    hasBotToken: Boolean(env.BOT_TOKEN),
    hasWebhookSecret: Boolean(env.WEBHOOK_SECRET),
    hasMoviesBinding: Boolean(env.MOVIES),
  });
  const existing = await env.MOVIES.get(key);
  if (existing) {
    console.log("Channel-post webhook setup: marker already exists");
    return;
  }
  const response = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/setWebhook", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: "https://mh-cinema-bot.www-yabu154.workers.dev/",
      secret_token: env.WEBHOOK_SECRET,
      allowed_updates: ["message", "callback_query", "channel_post"],
    }),
  });
  const result = await response.json();
  console.log("Channel-post webhook setup: Telegram response", {
    httpStatus: response.status,
    ok: result.ok,
    description: result.description || null,
  });
  if (!response.ok || !result.ok) throw new Error("Telegram webhook configuration failed: " + (result.description || response.status));
  await env.MOVIES.put(key, new Date().toISOString());
  console.log("Channel-post webhook setup: marker saved");
}

async function handleMessage(message, env) {
  await ensureChannelPostUpdates(env);
  const chatId = message.chat.id;
  const text = (message.text || "").trim();
  if (!text) return;

  if (text === "/channelstatus") {
    if (!isAdmin(message.from?.id, env)) return sendMessage(env, chatId, "⛔ Admin only.");
    const [info, linked, posts] = await Promise.all([
      telegram(env, "getWebhookInfo", {}),
      env.MOVIES.get("config:channel", "json"),
      env.MOVIES.list({ prefix: "channelpost:", limit: 5 }),
    ]);
    const webhook = info.result || {};
    return sendMessage(env, chatId,
      "<b>MH Cinema channel diagnostics</b>\nWebhook: " + (webhook.url ? "configured" : "missing") +
      "\nAllowed updates: " + escapeHtml((webhook.allowed_updates || []).join(", ") || "not reported") +
      "\nPending updates: " + Number(webhook.pending_update_count || 0) +
      "\nChannel linked: " + (linked ? "YES — " + escapeHtml(linked.title || "MH Movies") : "NO") +
      "\nSaved channel posts: " + Number(posts.keys?.length || 0) +
      (webhook.last_error_message ? "\nLast Telegram delivery error: " + escapeHtml(webhook.last_error_message) : "\nLast Telegram delivery error: none reported"));
  }

  if (text === "/fixchannel") {
    if (!isAdmin(message.from?.id, env)) return sendMessage(env, chatId, "⛔ Admin only.");
    const configured = await telegram(env, "setWebhook", {
      url: "https://mh-cinema-bot.www-yabu154.workers.dev/",
      secret_token: env.WEBHOOK_SECRET,
      allowed_updates: ["message", "callback_query", "channel_post"],
    });
    if (!configured.ok) return sendMessage(env, chatId, "❌ Telegram rejected webhook setup: " + escapeHtml(configured.description || "Unknown error"));
    await env.MOVIES.put("config:webhook_channel_posts", new Date().toISOString());
    const info = await telegram(env, "getWebhookInfo", {});
    const allowed = (info.result?.allowed_updates || []).join(", ");
    return sendMessage(env, chatId,
      "✅ Webhook refreshed.\nAllowed updates: " + escapeHtml(allowed) +
      "\nPending updates: " + Number(info.result?.pending_update_count || 0) +
      (info.result?.last_error_message ? "\nLast Telegram error: " + escapeHtml(info.result.last_error_message) : ""));
  }

  if (text === "/pending") {
    if (!isAdmin(message.from?.id, env)) return sendMessage(env, chatId, "⛔ Admin only.");
    return showPendingSubmissions(env, chatId);
  }

  if (text.startsWith("/setpublicchannel ")) {
    if (!isAdmin(message.from?.id, env)) return sendMessage(env, chatId, "⛔ Admin only.");
    const target = text.slice(18).trim();
    if (!target || !/^(@[A-Za-z0-9_]{5,}|-?\d{5,})$/.test(target)) return sendMessage(env, chatId, "Usage: /setpublicchannel @YourPublicChannelUsername\nMake sure the bot is an administrator in that channel.");
    const channel = await telegram(env, "getChat", { chat_id: target });
    if (!channel.ok || channel.result?.type !== "channel") return sendMessage(env, chatId, "❌ I couldn't access that channel. Check its username and make sure this bot is an administrator.");
    const me = await telegram(env, "getMe", {});
    const membership = await telegram(env, "getChatMember", { chat_id: channel.result.id, user_id: me.result.id });
    if (!membership.ok || !["administrator", "creator"].includes(membership.result?.status)) return sendMessage(env, chatId, "❌ Please make this bot an administrator in the public channel, then run the command again.");
    const config = { id: channel.result.id, title: channel.result.title || "MH Movies Public", username: channel.result.username || "", linkedAt: new Date().toISOString() };
    await env.MOVIES.put("config:public_channel", JSON.stringify(config));
    return sendMessage(env, chatId, "✅ Public channel connected: <b>" + escapeHtml(config.title) + "</b>\nApproved movies can now be published from Admin Studio.");
  }

  if (text === "/publicchannelstatus") {
    if (!isAdmin(message.from?.id, env)) return sendMessage(env, chatId, "⛔ Admin only.");
    const channel = await env.MOVIES.get("config:public_channel", "json");
    return sendMessage(env, chatId, channel ? "📣 <b>Public channel connected</b>\n" + escapeHtml(channel.title) + (channel.username ? "\n@" + escapeHtml(channel.username) : "") : "No public channel connected yet. Use /setpublicchannel @YourPublicChannelUsername");
  }

  if (text.startsWith("/addquality ")) {
    if (!isAdmin(message.from?.id, env)) return sendMessage(env, chatId, "⛔ Admin only.");
    const parts = text.split(/\s+/);
    if (parts.length !== 4) return sendMessage(env, chatId, "Usage: /addquality MOVIE_ID QUALITY MESSAGE_ID\nExample: /addquality <movie-id> 720p 123");
    const [, movieId, qualityRaw, postId] = parts;
    const quality = qualityRaw.toLowerCase();
    if (!/^[a-f0-9-]{36}$/i.test(movieId) || !/^(360p|480p|720p|1080p|1440p|2160p)$/i.test(quality) || !/^\d+$/.test(postId)) {
      return sendMessage(env, chatId, "Invalid details. Quality must be 360p, 480p, 720p, 1080p, 1440p or 2160p.");
    }
    const movie = await env.MOVIES.get("movie:" + movieId, "json");
    if (!movie) return sendMessage(env, chatId, "Movie not found. Copy its ID from Admin Studio.");
    const post = await env.MOVIES.get("channelpost:" + postId, "json");
    const source = await env.MOVIES.get("config:channel", "json");
    if (!post || !post.media || !source || String(post.channelId) !== String(source.id)) return sendMessage(env, chatId, "That message is not a saved media post from the private MH Movies channel.");
    if (!["video", "document"].includes(post.media.type)) return sendMessage(env, chatId, "Please upload this quality as a video or document file.");
    movie.qualities = Array.isArray(movie.qualities) ? movie.qualities : [];
    if (movie.qualities.some(item => item.quality === quality)) return sendMessage(env, chatId, "That quality is already linked. Remove/replace it before adding another.");
    movie.qualities.push({ quality, messageId: String(postId), channelId: post.channelId, fileId: post.media.fileId, addedAt: new Date().toISOString() });
    movie.qualities.sort((a,b) => Number(a.quality.replace("p","")) - Number(b.quality.replace("p","")));
    movie.updatedAt = new Date().toISOString();
    await env.MOVIES.put("movie:" + movie.id, JSON.stringify(movie));
    return sendMessage(env, chatId, "✅ Linked " + escapeHtml(quality) + " to <b>" + escapeHtml(movie.title) + "</b>. Viewers can now choose it in the bot.");
  }

  if (text.startsWith("/approve ")) {
    if (!isAdmin(message.from?.id, env)) return sendMessage(env, chatId, "⛔ Admin only.");
    const postId = text.slice(9).trim();
    if (!/^\d+$/.test(postId)) return sendMessage(env, chatId, "Usage: /approve MESSAGE_ID");
    return approveSubmission(env, chatId, postId, message.from.id);
  }

  if (text.startsWith("/reject ")) {
    if (!isAdmin(message.from?.id, env)) return sendMessage(env, chatId, "⛔ Admin only.");
    const postId = text.slice(8).trim();
    if (!/^\d+$/.test(postId)) return sendMessage(env, chatId, "Usage: /reject MESSAGE_ID");
    return rejectSubmission(env, chatId, postId, message.from.id);
  }

  if (text === "/start" || text.startsWith("/start ")) {
    const startPayload = text.split(/\s+/, 2)[1] || "";
    if (startPayload.startsWith("movie_")) {
      const movieId = startPayload.slice(6);
      if (/^[a-f0-9-]{36}$/i.test(movieId)) {
        const movie = await env.MOVIES.get("movie:" + movieId, "json");
        if (!movie) return sendMessage(env, chatId, "Sorry, this movie is no longer available.");
        return sendMovieGate(env, chatId, movie);
      }
    }
    return sendMessage(env, chatId,
      "🎬 <b>Welcome to MH Cinema</b>\n\nDiscover films, browse genres and find trailers or authorized viewing options.\n\nUse the buttons below or send /help.",
      { inline_keyboard: [[{ text: "🔎 Search movies", callback_data: "search_help" }], [{ text: "🆕 Latest additions", callback_data: "latest" }], [{ text: "🎭 Categories", callback_data: "categories" }]] });
  }

  if (text === "/help") return sendMessage(env, chatId,
    "<b>MH Cinema commands</b>\n/start — open the main menu\n/latest — latest catalogue entries\n/categories — browse genres\n/search WORDS — search the catalogue\n\nAdmins: /add Title | Genre | Description | Trailer URL | Authorized viewing URL\n/setpublicchannel @username — connect public channel\n/publicchannelstatus — check public channel\\n/addquality MOVIE_ID QUALITY MESSAGE_ID — link a private-channel video quality");

  if (text === "/latest") return showLatest(env, chatId);
  if (text === "/categories") return showCategories(env, chatId);

  if (text.startsWith("/search")) {
    const query = text.slice(7).trim();
    if (!query) return sendMessage(env, chatId, "Send a search term, for example: /search comedy");
    return searchMovies(env, chatId, query);
  }

  if (text.startsWith("/add ")) {
    if (!isAdmin(message.from?.id, env)) return sendMessage(env, chatId, "⛔ This command is for MH Cinema administrators.");
    const parts = text.slice(5).split("|").map((part) => part.trim());
    if (parts.length !== 5 || !parts[0] || !parts[1] || !parts[2]) {
      return sendMessage(env, chatId, "Format:\n/add Title | Genre | Description | Trailer URL | Authorized viewing URL\n\nUse https:// links, or - if unavailable. Only add links you have permission to share.");
    }
    const [title, genre, description, trailerUrl, viewingUrl] = parts;
    if (!validOptionalUrl(trailerUrl) || !validOptionalUrl(viewingUrl)) {
      return sendMessage(env, chatId, "Links must be HTTPS URLs, or - if unavailable.");
    }
    const id = crypto.randomUUID();
    const movie = {
      id, title, genre, description,
      year: "", language: "", director: "", cast: "", posterUrl: "",
      trailerUrl: trailerUrl === "-" ? "" : trailerUrl,
      viewingUrl: viewingUrl === "-" ? "" : viewingUrl,
      addedAt: new Date().toISOString(),
    };
    await env.MOVIES.put("movie:" + id, JSON.stringify(movie));
    return sendMessage(env, chatId, "✅ Added <b>" + escapeHtml(title) + "</b> to the catalogue.");
  }

  return searchMovies(env, chatId, text);
}

async function handleCallback(query, env) {
  const chatId = query.message.chat.id;
  await telegram(env, "answerCallbackQuery", { callback_query_id: query.id });
  if (query.data.startsWith("approve_post:")) {
    if (!isAdmin(query.from?.id, env)) return sendMessage(env, chatId, "⛔ Admin only.");
    return approveSubmission(env, chatId, query.data.slice(13), query.from.id);
  }
  if (query.data.startsWith("reject_post:")) {
    if (!isAdmin(query.from?.id, env)) return sendMessage(env, chatId, "⛔ Admin only.");
    return rejectSubmission(env, chatId, query.data.slice(12), query.from.id);
  }
  if (query.data === "latest") return showLatest(env, chatId);
  if (query.data === "categories") return showCategories(env, chatId);
  if (query.data === "search_help") return sendMessage(env, chatId, "🔎 Send /search followed by a title or keyword. Example: /search adventure");
  if (query.data.startsWith("sponsor:")) {
    const movieId = query.data.slice(8);
    if (!/^[a-f0-9-]{36}$/i.test(movieId)) return;
    const movie = await env.MOVIES.get("movie:" + movieId, "json");
    if (!movie) return sendMessage(env, chatId, "Sorry, this movie is no longer available.");
    await sendMessage(env, chatId, "📢 <b>MH Cinema sponsor break</b>\n\nThanks for supporting MH Cinema. Please enjoy this short promotion while we prepare your download. Your quality choices will appear in 5 seconds.");
    await new Promise(resolve => setTimeout(resolve, 5000));
    return sendMovie(env, chatId, movie);
  }
  if (query.data.startsWith("quality:")) {
    const parts = query.data.split(":");
    const movieId = parts[1], quality = parts[2];
    if (!/^[a-f0-9-]{36}$/i.test(movieId) || !/^(360p|480p|720p|1080p|1440p|2160p)$/.test(quality)) return;
    const movie = await env.MOVIES.get("movie:" + movieId, "json");
    const version = movie?.qualities?.find(item => item.quality === quality);
    if (!version) return sendMessage(env, chatId, "That quality is not available anymore.");
    const copied = await telegram(env, "copyMessage", { chat_id: chatId, from_chat_id: version.channelId, message_id: Number(version.messageId), protect_content: true });
    if (!copied.ok) return sendMessage(env, chatId, "Sorry, Telegram could not deliver that file: " + escapeHtml(copied.description || "unknown error"));
    return;
  }
  if (query.data.startsWith("movie:")) {
    const movie = await env.MOVIES.get("movie:" + query.data.slice(6), "json");
    if (!movie) return sendMessage(env, chatId, "That catalogue entry is no longer available.");
    return sendMovie(env, chatId, movie);
  }
  if (query.data.startsWith("genre:")) return searchMovies(env, chatId, query.data.slice(6));
}

async function getPendingSubmissions(env) {
  const listed = await env.MOVIES.list({ prefix: "channelpost:", limit: 1000 });
  const records = await Promise.all(listed.keys.map((key) => env.MOVIES.get(key.name, "json")));
  return records.filter((record) => record && (!record.status || record.status === "pending"))
    .sort((a, b) => (b.postedAt || "").localeCompare(a.postedAt || ""));
}

async function showPendingSubmissions(env, chatId) {
  const pending = await getPendingSubmissions(env);
  if (!pending.length) return sendMessage(env, chatId, "✅ No pending channel submissions. New posts from MH Movies will appear here.");
  await sendMessage(env, chatId, "🎞️ <b>Pending submissions: " + pending.length + "</b>\nReview each post below. Approval adds its details to the public catalogue; you can edit the entry in Admin Studio.");
  for (const post of pending.slice(0, 10)) {
    const caption = (post.caption || "").trim();
    const title = caption.split("\n")[0].slice(0, 120) || "Untitled submission #" + post.messageId;
    const details = "📥 <b>" + escapeHtml(title) + "</b>\nMedia: " + escapeHtml(post.media?.type || "unknown") +
      "\nChannel message: " + Number(post.messageId) +
      (caption ? "\n\n" + escapeHtml(caption.slice(0, 700)) : "\n\n<i>No caption was provided.</i>");
    await sendMessage(env, chatId, details, { inline_keyboard: [[
      { text: "✅ Approve", callback_data: "approve_post:" + post.messageId },
      { text: "❌ Reject", callback_data: "reject_post:" + post.messageId },
    ]] });
    await sendSubmissionPreview(env, chatId, post);
  }
  if (pending.length > 10) await sendMessage(env, chatId, "Showing the 10 newest submissions. Run /pending again after reviewing these.");
}

async function sendSubmissionPreview(env, chatId, post) {
  const media = post.media || {};
  if (!media.fileId) return;
  const methods = {
    photo: "sendPhoto",
    video: "sendVideo",
    document: "sendDocument",
    animation: "sendAnimation",
    audio: "sendAudio",
    video_note: "sendVideoNote",
  };
  const method = methods[media.type];
  if (!method) return;
  const payload = { chat_id: chatId };
  payload[media.type === "video_note" ? "video_note" : media.type] = media.fileId;
  if (media.type !== "video_note") {
    payload.caption = "Captured from MH Movies · Message #" + Number(post.messageId);
  }
  await telegram(env, method, payload);
}

async function approveSubmission(env, chatId, postId, adminId) {
  if (!/^\d+$/.test(String(postId))) return sendMessage(env, chatId, "Invalid channel message ID.");
  const key = "channelpost:" + postId;
  const post = await env.MOVIES.get(key, "json");
  if (!post) return sendMessage(env, chatId, "Submission not found.");
  if (post.status === "rejected") return sendMessage(env, chatId, "This submission was already rejected.");
  if (post.status === "approved" && post.movieId) return sendMessage(env, chatId, "This submission is already approved.");
  const caption = String(post.caption || "").trim();
  const firstLine = caption.split("\n").map((line) => line.trim()).find(Boolean) || "";
  const title = firstLine.slice(0, 120) || ("Untitled submission #" + postId);
  const description = caption.slice(0, 1500) || "Submitted through the MH Movies channel. Add a description in Admin Studio before promoting this listing.";
  const movieId = crypto.randomUUID();
  const now = new Date().toISOString();
  const movie = {
    id: movieId, title, genre: "Uncategorized", description,
    year: "", language: "", director: "", cast: "", posterUrl: "",
    trailerUrl: "", viewingUrl: "",
    sourcePostId: String(postId), sourceChannelId: post.channelId, sourceMediaType: post.media?.type || "unknown",
    addedAt: now, updatedAt: now,
  };
  await env.MOVIES.put("movie:" + movieId, JSON.stringify(movie));
  post.status = "approved";
  post.movieId = movieId;
  post.reviewedAt = now;
  post.reviewedBy = String(adminId);
  await env.MOVIES.put(key, JSON.stringify(post));
  return sendMessage(env, chatId, "✅ Approved <b>" + escapeHtml(title) + "</b> and added it to the catalogue.\nOpen Admin Studio to complete its genre, description, poster and authorized links.");
}

async function rejectSubmission(env, chatId, postId, adminId) {
  if (!/^\d+$/.test(String(postId))) return sendMessage(env, chatId, "Invalid channel message ID.");
  const key = "channelpost:" + postId;
  const post = await env.MOVIES.get(key, "json");
  if (!post) return sendMessage(env, chatId, "Submission not found.");
  if (post.status === "approved") return sendMessage(env, chatId, "This submission is already approved and cannot be rejected from the queue.");
  if (post.status === "rejected") return sendMessage(env, chatId, "This submission is already rejected.");
  post.status = "rejected";
  post.reviewedAt = new Date().toISOString();
  post.reviewedBy = String(adminId);
  await env.MOVIES.put(key, JSON.stringify(post));
  return sendMessage(env, chatId, "❌ Submission #" + Number(postId) + " rejected. It will not be added to the catalogue.");
}

async function getMovies(env) {
  const listed = await env.MOVIES.list({ prefix: "movie:", limit: 1000 });
  const records = await Promise.all(listed.keys.map((key) => env.MOVIES.get(key.name, "json")));
  return records.filter(Boolean);
}

async function showLatest(env, chatId) {
  const movies = (await getMovies(env)).sort((a, b) => (b.addedAt || "").localeCompare(a.addedAt || "")).slice(0, 10);
  if (!movies.length) return sendMessage(env, chatId, "The catalogue is being prepared. Check back soon.");
  return sendMovieList(env, chatId, "🆕 <b>Latest additions</b>", movies);
}

async function showCategories(env, chatId) {
  const genres = [...new Set((await getMovies(env)).map((movie) => movie.genre).filter(Boolean))].sort();
  if (!genres.length) return sendMessage(env, chatId, "Categories will appear as the catalogue is populated.");
  return sendMessage(env, chatId, "🎭 <b>Browse categories</b>", {
    inline_keyboard: genres.slice(0, 40).map((genre) => [{ text: genre, callback_data: "genre:" + genre }]),
  });
}

async function searchMovies(env, chatId, query) {
  const q = query.toLowerCase();
  const matches = (await getMovies(env)).filter((movie) =>
    [movie.title, movie.genre, movie.description, movie.cast, movie.director, movie.language]
      .some((value) => (value || "").toLowerCase().includes(q))
  ).slice(0, 10);
  if (!matches.length) return sendMessage(env, chatId, "No matching titles found. Try another search.");
  return sendMovieList(env, chatId, "🔎 <b>Search results</b>", matches);
}

async function sendMovieList(env, chatId, heading, movies) {
  return sendMessage(env, chatId, heading + "\nChoose a title:", {
    inline_keyboard: movies.map((movie) => [{ text: "🎬 " + movie.title.slice(0, 55), callback_data: "movie:" + movie.id }]),
  });}

async function sendMovieGate(env, chatId, movie) {
  return sendMessage(env, chatId,
    "🎬 <b>" + escapeHtml(movie.title) + "</b>\\n\\n📢 Before choosing your download quality, please view this short MH Cinema sponsor message. Your download options will unlock after the 5-second promotion.",
    { inline_keyboard: [[{ text: "▶️ View promotion (5 sec)", callback_data: "sponsor:" + movie.id }]] });
}

async function sendMovie(env, chatId, movie) {
  let body = "🎬 <b>" + escapeHtml(movie.title) + "</b>";
  if (movie.year) body += "\n📅 " + escapeHtml(movie.year);
  body += "\n🎭 Genre: " + escapeHtml(movie.genre);
  if (movie.language) body += "\n🌐 Language: " + escapeHtml(movie.language);
  if (movie.director) body += "\n🎬 Director: " + escapeHtml(movie.director);
  if (movie.cast) body += "\n⭐ Cast: " + escapeHtml(movie.cast);
  body += "\n\n" + escapeHtml(movie.description);
  const rows = [];
  if (Array.isArray(movie.qualities) && movie.qualities.length) rows.push(...movie.qualities.map(item => [{ text: "⬇️ Download " + item.quality, callback_data: "quality:" + movie.id + ":" + item.quality }]));
  if (movie.trailerUrl) rows.push([{ text: "▶️ Watch trailer", url: movie.trailerUrl }]);
  if (movie.viewingUrl) rows.push([{ text: "🔗 Authorized viewing", url: movie.viewingUrl }]);
  const markup = rows.length ? { inline_keyboard: rows } : undefined;
  if (movie.posterUrl) {
    return telegram(env, "sendPhoto", {
      chat_id: chatId,
      photo: movie.posterUrl,
      caption: body.slice(0, 1024),
      parse_mode: "HTML",
      reply_markup: markup,
    });
  }
  return sendMessage(env, chatId, body, markup);
}

function isAdmin(userId, env) {
  return (env.ADMIN_IDS || "").split(",").map((id) => id.trim()).includes(String(userId));
}

function validOptionalUrl(value) {
  return value === "-" || /^https:\/\/\S+$/i.test(value);
}

function escapeHtml(value) {
  return String(value || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

async function sendMessage(env, chatId, text, replyMarkup) {
  const payload = { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return telegram(env, "sendMessage", payload);
}

async function telegram(env, method, payload) {
  const response = await fetch(TELEGRAM_API + "/bot" + env.BOT_TOKEN + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error("Telegram API error: " + response.status);
  return response.json();
}

const ADMIN_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#101827">
<title>MH Cinema | Admin Studio</title>
<style>
:root{color-scheme:dark;--bg:#0b1220;--panel:#121d30;--panel2:#18263d;--line:#293951;--text:#f3f6fb;--muted:#9aabc2;--gold:#e9b85b;--blue:#67a6ff;--red:#ff7777;--green:#73d6a0}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at top,#172943 0,#0b1220 48%);color:var(--text);font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;min-height:100vh}
button,input,textarea,select{font:inherit}button{cursor:pointer;border:0;border-radius:10px;padding:11px 16px;background:var(--gold);color:#18202b;font-weight:750}button.secondary{background:var(--panel2);border:1px solid var(--line);color:var(--text)}button.danger{background:#4a202b;color:#ffd9dc;border:1px solid #7c3542}button:disabled{opacity:.55;cursor:wait}
.wrap{max-width:1180px;margin:auto;padding:28px 20px 60px}.top{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:28px}.brand{display:flex;gap:13px;align-items:center}.mark{width:48px;height:48px;border-radius:15px;display:grid;place-items:center;background:linear-gradient(135deg,#f1c46b,#a96c28);color:#18202b;font-size:24px;font-weight:900}.brand h1{font-size:21px;margin:0}.brand p{margin:2px 0 0;color:var(--muted);font-size:13px}.pill{border:1px solid var(--line);color:var(--muted);padding:6px 10px;border-radius:99px;font-size:12px}
.panel{background:rgba(18,29,48,.94);border:1px solid var(--line);border-radius:18px;padding:22px;box-shadow:0 18px 50px #0003}.login{max-width:430px;margin:10vh auto}.login h2,.section-title{margin:0 0 6px}.muted{color:var(--muted)}.field{display:flex;flex-direction:column;gap:6px;margin:12px 0}.field label{font-size:13px;color:#c2cee0}.field input,.field textarea,.field select,.search{width:100%;background:#0c1626;border:1px solid var(--line);border-radius:10px;padding:11px 12px;color:var(--text);outline:none}.field input:focus,.field textarea:focus,.search:focus{border-color:var(--blue)}.field textarea{min-height:90px;resize:vertical}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 14px}.wide{grid-column:1/-1}.actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:16px}.hidden{display:none!important}.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:18px}.stat{background:var(--panel2);border:1px solid var(--line);padding:15px;border-radius:14px}.stat b{display:block;font-size:24px}.stat span{font-size:12px;color:var(--muted)}.layout{display:grid;grid-template-columns:minmax(320px,.9fr) minmax(0,1.3fr);gap:18px;align-items:start}.movie-list{display:grid;gap:10px;margin-top:14px}.submission{display:flex;justify-content:space-between;gap:14px;align-items:center;padding:14px;background:#0e192a;border:1px solid var(--line);border-radius:13px}.submission-content{display:flex;gap:14px;align-items:center;min-width:0}.submission-preview{width:112px;max-height:150px;object-fit:cover;border-radius:9px;background:#050a12;flex-shrink:0}.submission h3{font-size:14px;margin:0 0 4px}.submission p{font-size:12px;color:var(--muted);margin:3px 0;white-space:pre-wrap;overflow-wrap:anywhere}.submission-actions{display:flex;gap:7px;flex-shrink:0}.submission-actions button{padding:8px 10px;font-size:12px}.movie{display:grid;grid-template-columns:66px 1fr auto;gap:12px;align-items:center;padding:10px;background:#0e192a;border:1px solid var(--line);border-radius:13px}.poster{width:66px;height:88px;border-radius:8px;background:#24334a;object-fit:cover}.movie h3{font-size:14px;margin:0 0 3px}.movie p{font-size:12px;color:var(--muted);margin:0}.movie-actions{display:flex;gap:6px}.movie-actions button{padding:7px 9px;font-size:12px}.notice{padding:10px 12px;border-radius:10px;margin:12px 0;background:#18304a;color:#cfe5ff}.notice.error{background:#45232b;color:#ffd5d8}.notice.success{background:#17382e;color:#c9ffe3}.empty{padding:25px;text-align:center;border:1px dashed var(--line);border-radius:12px;color:var(--muted)}.preview{width:84px;height:112px;object-fit:cover;border-radius:9px;background:#24334a;display:none;margin-top:6px}
@media(max-width:850px){.layout{grid-template-columns:1fr}.top{align-items:flex-start}.stats{grid-template-columns:repeat(3,1fr)}}@media(max-width:520px){.wrap{padding:18px 12px}.panel{padding:16px}.grid{grid-template-columns:1fr}.wide{grid-column:auto}.stats{gap:7px}.stat{padding:10px}.stat b{font-size:20px}.movie{grid-template-columns:54px 1fr}.poster{width:54px;height:74px}.movie-actions{grid-column:2}.submission{align-items:flex-start;flex-direction:column}.submission-content{align-items:flex-start;flex-direction:column;width:100%}.submission-actions{width:100%}.submission-actions button{flex:1}.top{flex-wrap:wrap}}
</style>
</head>
<body>
<div class="wrap">
<header class="top"><div class="brand"><div class="mark">MH</div><div><h1>MH Cinema</h1><p>Admin Studio · Manage your shared movie catalogue</p></div></div><span class="pill">PRIVATE ADMIN AREA</span></header>
<section id="login" class="panel login">
<h2>Welcome back</h2><p class="muted">Sign in to manage the MH Cinema catalogue.</p>
<form id="loginForm"><div class="field"><label for="password">Admin password</label><input id="password" type="password" autocomplete="current-password" required></div><button id="loginButton" type="submit">Sign in</button></form><div id="loginNotice" aria-live="polite"></div>
</section>
<section id="app" class="hidden">
<div class="stats"><div class="stat"><b id="totalCount">0</b><span>Catalogue titles</span></div><div class="stat"><b id="genreCount">0</b><span>Genres</span></div><div class="stat"><b id="posterCount">0</b><span>With posters</span></div><div class="stat"><b id="pendingCount">0</b><span>Pending submissions</span></div></div>
<section class="panel" style="margin-bottom:18px">
<div style="display:flex;justify-content:space-between;gap:12px;align-items:center;flex-wrap:wrap"><div><h2 class="section-title">Channel submissions</h2><p class="muted">Review posts from your linked MH Movies channel before adding them to the catalogue.</p></div><button id="refreshSubmissions" class="secondary" type="button">Refresh queue</button></div>
<div id="submissionList" class="movie-list"><div class="empty">Loading submissions…</div></div><div id="submissionNotice" aria-live="polite"></div>
</section>
<div class="layout">
<section class="panel">
<h2 class="section-title" id="formTitle">Add a movie</h2><p class="muted">One entry appears in both this dashboard and Telegram.</p>
<form id="movieForm">
<div class="grid">
<div class="field"><label for="title">Movie title *</label><input id="title" maxlength="120" required></div>
<div class="field"><label for="genre">Genre *</label><input id="genre" maxlength="60" placeholder="Drama, Comedy, Action..." required></div>
<div class="field"><label for="year">Release year</label><input id="year" inputmode="numeric" maxlength="4" placeholder="2026"></div>
<div class="field"><label for="language">Language</label><input id="language" placeholder="English, Amharic..."></div>
<div class="field"><label for="director">Director</label><input id="director"></div>
<div class="field"><label for="cast">Cast / actors</label><input id="cast" placeholder="Actor names, separated by commas"></div>
<div class="field wide"><label for="description">Description *</label><textarea id="description" maxlength="1500" required></textarea></div>
<div class="field wide"><label for="posterUrl">Poster image URL (HTTPS)</label><input id="posterUrl" type="url" placeholder="https://..."><img id="posterPreview" class="preview" alt="Poster preview"></div>
<div class="field wide"><label for="trailerUrl">Trailer URL (HTTPS)</label><input id="trailerUrl" type="url" placeholder="https://..."></div>
<div class="field wide"><label for="viewingUrl">Authorized viewing URL (HTTPS)</label><input id="viewingUrl" type="url" placeholder="Only a link you have permission to share"></div>
</div>
<div class="actions"><button id="saveButton" type="submit">Publish movie</button><button id="cancelEdit" class="secondary hidden" type="button">Cancel edit</button></div>
<div id="formNotice" aria-live="polite"></div>
</form>
</section>
<section class="panel">
<div style="display:flex;justify-content:space-between;gap:12px;align-items:center;flex-wrap:wrap"><div><h2 class="section-title">Movie catalogue</h2><p class="muted">Changes appear in Telegram automatically.</p></div><button id="logout" class="secondary" type="button">Sign out</button></div>
<div style="display:flex;gap:10px;flex-wrap:wrap;margin:14px 0">
<input id="filter" class="search" style="flex:1;min-width:220px;margin:0" type="search" placeholder="Search title, genre, actor, director, year, description..." aria-label="Search all movie details">
<select id="sortMovies" aria-label="Sort catalogue" style="min-width:170px"><option value="newest">Newest added</option><option value="title">Title A–Z</option><option value="year">Release year</option></select>
</div>
<p id="catalogueResults" class="muted" aria-live="polite"></p>
<div id="movieList" class="movie-list"><div class="empty">Loading catalogue…</div></div><div id="movieNotice" aria-live="polite"></div>
</section>
</div>
</section>
</div>
<script>
const $ = (id) => document.getElementById(id);
let movies = [];
let submissions = [];
let editingId = null;
const fields = ["title","genre","year","language","director","cast","description","posterUrl","trailerUrl","viewingUrl"];
function notice(target,message,type=""){ $(target).innerHTML = message ? '<div class="notice '+type+'">'+escapeHtml(message)+'</div>' : ""; }
function escapeHtml(value){return String(value||"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
async function api(path,options={}){
  const response=await fetch(path,{credentials:"same-origin",...options,headers:{"Content-Type":"application/json",...(options.headers||{})}});
  const data=await response.json().catch(()=>({error:"Unexpected server response"}));
  if(!response.ok) throw new Error(data.error||"Request failed");
  return data;
}
function showApp(visible){$("login").classList.toggle("hidden",visible);$("app").classList.toggle("hidden",!visible);}
async function checkSession(){
  try{const result=await api("/api/me");if(result.authenticated){showApp(true);await loadDashboard();}else showApp(false);}
  catch{showApp(false);}
}
$("loginForm").addEventListener("submit",async event=>{
  event.preventDefault();$("loginButton").disabled=true;notice("loginNotice","");
  try{await api("/api/login",{method:"POST",body:JSON.stringify({password:$("password").value})});$("password").value="";showApp(true);await loadDashboard();}
  catch(error){notice("loginNotice",error.message,"error");}
  finally{$("loginButton").disabled=false;}
});
$("logout").addEventListener("click",async()=>{try{await api("/api/logout",{method:"POST"});}finally{showApp(false);}});
function formData(){return Object.fromEntries(fields.map(field=>[field,$(field).value.trim()]));}
function resetForm(){editingId=null;$("movieForm").reset();$("formTitle").textContent="Add a movie";$("saveButton").textContent="Publish movie";$("cancelEdit").classList.add("hidden");$("posterPreview").style.display="none";notice("formNotice","");}
$("cancelEdit").addEventListener("click",resetForm);
$("posterUrl").addEventListener("input",()=>{const value=$("posterUrl").value.trim();const image=$("posterPreview");if(value.startsWith("https://")){image.src=value;image.style.display="block";}else image.style.display="none";});
$("movieForm").addEventListener("submit",async event=>{
  event.preventDefault();$("saveButton").disabled=true;
  try{
    const data=formData();
    await api(editingId?"/api/movies/"+editingId:"/api/movies",{method:editingId?"PUT":"POST",body:JSON.stringify(data)});
    notice("formNotice",editingId?"Movie updated.":"Movie published to Telegram and the catalogue.","success");
    resetForm();await loadMovies();
  }catch(error){notice("formNotice",error.message,"error");}
  finally{$("saveButton").disabled=false;}
});
function editMovie(id){
  const movie=movies.find(item=>item.id===id);if(!movie)return;
  editingId=id;fields.forEach(field=>$(field).value=movie[field]||"");
  $("formTitle").textContent="Edit movie";$("saveButton").textContent="Save changes";$("cancelEdit").classList.remove("hidden");
  const image=$("posterPreview");if(movie.posterUrl){image.src=movie.posterUrl;image.style.display="block";}else image.style.display="none";
  notice("formNotice","Editing "+movie.title);
  window.scrollTo({top:0,behavior:"smooth"});
}
async function deleteMovie(id){
  const movie=movies.find(item=>item.id===id);if(!movie||!confirm('Delete "'+movie.title+'"? This removes it from Telegram too.'))return;
  try{await api("/api/movies/"+id,{method:"DELETE"});if(editingId===id)resetForm();await loadMovies();}
  catch(error){alert(error.message);}
}
function render(){
  const query=$("filter").value.trim().toLowerCase();
  const searchable=movie=>[movie.title,movie.genre,movie.cast,movie.director,movie.language,movie.year,movie.description].some(value=>String(value||"").toLowerCase().includes(query));
  const filtered=movies.filter(searchable);
  const sort=$("sortMovies").value;
  filtered.sort((a,b)=>{
    if(sort==="title")return String(a.title||"").localeCompare(String(b.title||""),undefined,{sensitivity:"base"});
    if(sort==="year")return String(b.year||"").localeCompare(String(a.year||""))||String(a.title||"").localeCompare(String(b.title||""));
    return String(b.addedAt||"").localeCompare(String(a.addedAt||""));
  });
  $("totalCount").textContent=movies.length;
  $("genreCount").textContent=new Set(movies.map(movie=>movie.genre).filter(Boolean)).size;
  $("posterCount").textContent=movies.filter(movie=>movie.posterUrl).length;
  $("catalogueResults").textContent="Showing "+filtered.length+" of "+movies.length+" titles";
  if(!filtered.length){$("movieList").innerHTML='<div class="empty">'+(movies.length?"No matching movies. Try another title, actor, genre or keyword.":"Your catalogue is empty. Add your first movie using the form.")+'</div>';return;}
  $("movieList").innerHTML=filtered.map(movie=>'<article class="movie"><img class="poster" src="'+escapeHtml(movie.posterUrl||"")+'" alt=""><div><h3>'+escapeHtml(movie.title)+'</h3><p>'+escapeHtml(movie.year||"Year not set")+' · '+escapeHtml(movie.genre)+(movie.language?" · "+escapeHtml(movie.language):"")+'</p><p>'+escapeHtml(movie.cast||movie.description).slice(0,95)+'</p><p class="muted">ID: '+escapeHtml(movie.id)+' · Qualities: '+escapeHtml((movie.qualities||[]).map(item=>item.quality).join(", ")||"Not added") +'</p><p>'+(movie.publishedMessageId?'<span style="color:var(--green)">Published to public channel</span>':(movie.sourcePostId?'<span class="muted">Not yet published</span>':''))+'</p></div><div class="movie-actions"><button class="secondary" data-edit="'+escapeHtml(movie.id)+'" type="button">Edit</button>'+(movie.sourcePostId?'<button data-publish="'+escapeHtml(movie.id)+'" type="button">'+(movie.publishedMessageId?'Update post':'Publish')+'</button>':'')+'<button class="danger" data-delete="'+escapeHtml(movie.id)+'" type="button">Delete</button></div></article>').join("");
}
$("movieList").addEventListener("click",event=>{
  const edit=event.target.closest("[data-edit]");const del=event.target.closest("[data-delete]");const publish=event.target.closest("[data-publish]");
  if(edit)editMovie(edit.dataset.edit);if(del)deleteMovie(del.dataset.delete);if(publish)publishMovie(publish.dataset.publish);
});
$("filter").addEventListener("input",render);
$("sortMovies").addEventListener("change",render);
async function loadMovies(){try{const result=await api("/api/movies");movies=result.movies||[];render();}catch(error){$("movieList").innerHTML='<div class="notice error">'+escapeHtml(error.message)+'</div>';}}
async function publishMovie(id){
  const movie=movies.find(item=>item.id===id);
  if(!movie||!confirm((movie.publishedMessageId?'Update':'Publish')+' "'+movie.title+'" in the public Telegram channel?'))return;
  try{
    await api("/api/movies/"+encodeURIComponent(id)+"/publish",{method:"POST"});
    await loadMovies();
    notice("movieNotice",movie.publishedMessageId?"Public channel post updated.":"Published to the public Telegram channel.","success");
  }catch(error){notice("movieNotice",error.message,"error");}
}
async function loadSubmissions(){
  try{
    const result=await api("/api/submissions");submissions=result.submissions||[];$("pendingCount").textContent=submissions.length;
    if(!submissions.length){$("submissionList").innerHTML='<div class="empty">No pending submissions. New channel posts will appear here.</div>';return;}
    $("submissionList").innerHTML=submissions.map(post=>{
      const caption=escapeHtml((post.caption||"").slice(0,420));
      const title=escapeHtml((post.caption||"").split("\n").map(line=>line.trim()).find(Boolean)||("Untitled submission #"+post.messageId));
      const date=post.postedAt?new Date(post.postedAt).toLocaleString():"Date unavailable";
      const previewUrl="/api/submissions/"+encodeURIComponent(post.messageId)+"/preview";
      const mediaType=post.media?.type||"";
      const preview=mediaType==="photo" ? '<img class="submission-preview" src="'+previewUrl+'" alt="Submitted image" loading="lazy">' :
        mediaType==="video" ? '<video class="submission-preview" src="'+previewUrl+'" controls preload="metadata"></video>' :
        '<a class="muted" href="'+previewUrl+'">Download submitted '+escapeHtml(mediaType||"file")+'</a>';
      return '<article class="submission"><div class="submission-content">'+preview+'<div><h3>'+title+'</h3><p>'+escapeHtml(mediaType||"Unknown media")+' · Message #'+escapeHtml(post.messageId)+' · '+escapeHtml(date)+'</p><p>'+(caption||"No caption provided.")+'</p></div></div><div class="submission-actions"><button type="button" data-approve="'+escapeHtml(post.messageId)+'">Approve</button><button class="danger" type="button" data-reject="'+escapeHtml(post.messageId)+'">Reject</button></div></article>';
    }).join("");
  }catch(error){$("submissionList").innerHTML='<div class="notice error">'+escapeHtml(error.message)+'</div>';}
}
async function reviewSubmission(id,action){
  if(!confirm("Are you sure you want to "+(action==="approve"?"approve and add this post to the catalogue":"reject this post")+"?"))return;
  try{
    const result=await api("/api/submissions/"+encodeURIComponent(id)+"/"+action,{method:"POST"});
    await Promise.all([loadSubmissions(),loadMovies()]);
    if(action==="approve"&&result.movieId){
      editMovie(result.movieId);
      notice("submissionNotice","Approved. Complete the movie details in the form above, then save.","success");
      $("title").focus({preventScroll:true});
    }else{
      notice("submissionNotice","Submission rejected.","success");
    }
  }catch(error){notice("submissionNotice",error.message,"error");}
}
$("submissionList").addEventListener("click",event=>{
  const approve=event.target.closest("[data-approve]");const reject=event.target.closest("[data-reject]");
  if(approve)reviewSubmission(approve.dataset.approve,"approve");
  if(reject)reviewSubmission(reject.dataset.reject,"reject");
});
$("refreshSubmissions").addEventListener("click",loadSubmissions);
async function loadDashboard(){await Promise.all([loadMovies(),loadSubmissions()]);}
checkSession();
</script>
</body>
</html>`;