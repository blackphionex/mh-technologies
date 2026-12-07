const TELEGRAM_API = "https://api.telegram.org";

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response("MH Cinema Bot is running.");
    const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (!env.WEBHOOK_SECRET || secret !== env.WEBHOOK_SECRET) return new Response("Unauthorized", { status: 401 });
    let update;
    try { update = await request.json(); } catch { return new Response("Bad request", { status: 400 }); }
    try {
      if (update.message) await handleMessage(update.message, env);
      if (update.callback_query) await handleCallback(update.callback_query, env);
    } catch (error) { console.error("Update processing failed:", error); }
    return new Response("OK");
  },
};

async function handleMessage(message, env) {
  const chatId = message.chat.id;
  const text = (message.text || "").trim();
  if (!text) return;
  if (text === "/start") return sendMessage(env, chatId,
    "🎬 <b>Welcome to MH Cinema</b>\n\nDiscover films, browse genres and find trailers or authorized viewing options.\n\nUse the buttons below or send /help.",
    { inline_keyboard: [[{ text: "🔎 Search movies", callback_data: "search_help" }], [{ text: "🆕 Latest additions", callback_data: "latest" }], [{ text: "🎭 Categories", callback_data: "categories" }]] });
  if (text === "/help") return sendMessage(env, chatId,
    "<b>MH Cinema commands</b>\n/start — open the main menu\n/latest — latest catalogue entries\n/categories — browse genres\n/search WORDS — search the catalogue\n\nAdmins: /add Title | Genre | Description | Trailer URL | Authorized viewing URL");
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
    if (!validOptionalUrl(trailerUrl) || !validOptionalUrl(viewingUrl)) return sendMessage(env, chatId, "Links must be HTTPS URLs, or - when unavailable.");
    const id = crypto.randomUUID();
    const movie = { id, title, genre, description, trailerUrl: trailerUrl === "-" ? "" : trailerUrl, viewingUrl: viewingUrl === "-" ? "" : viewingUrl, addedAt: new Date().toISOString() };
    await env.MOVIES.put("movie:" + id, JSON.stringify(movie));
    return sendMessage(env, chatId, "✅ Added <b>" + escapeHtml(title) + "</b> to the catalogue.");
  }
  return searchMovies(env, chatId, text);
}

async function handleCallback(query, env) {
  const chatId = query.message.chat.id;
  await telegram(env, "answerCallbackQuery", { callback_query_id: query.id });
  if (query.data === "latest") return showLatest(env, chatId);
  if (query.data === "categories") return showCategories(env, chatId);
  if (query.data === "search_help") return sendMessage(env, chatId, "🔎 Send /search followed by a title or keyword. Example: /search adventure");
  if (query.data.startsWith("movie:")) {
    const movie = await env.MOVIES.get(query.data.slice(6), "json");
    if (!movie) return sendMessage(env, chatId, "That catalogue entry is no longer available.");
    return sendMovie(env, chatId, movie);
  }
  if (query.data.startsWith("genre:")) return searchMovies(env, chatId, query.data.slice(6));
}

async function getMovies(env) {
  const listed = await env.MOVIES.list({ prefix: "movie:", limit: 100 });
  const records = await Promise.all(listed.keys.map((key) => env.MOVIES.get(key.name, "json")));
  return records.filter(Boolean);
}
async function showLatest(env, chatId) {
  const movies = (await getMovies(env)).sort((a, b) => b.addedAt.localeCompare(a.addedAt)).slice(0, 10);
  if (!movies.length) return sendMessage(env, chatId, "The catalogue is being prepared. Check back soon.");
  return sendMovieList(env, chatId, "🆕 <b>Latest additions</b>", movies);
}
async function showCategories(env, chatId) {
  const genres = [...new Set((await getMovies(env)).map((movie) => movie.genre).filter(Boolean))].sort();
  if (!genres.length) return sendMessage(env, chatId, "Categories will appear as the catalogue is populated.");
  return sendMessage(env, chatId, "🎭 <b>Browse categories</b>", { inline_keyboard: genres.slice(0, 40).map((genre) => [{ text: genre, callback_data: "genre:" + genre }]) });
}
async function searchMovies(env, chatId, query) {
  const q = query.toLowerCase();
  const matches = (await getMovies(env)).filter((movie) => [movie.title, movie.genre, movie.description].some((value) => (value || "").toLowerCase().includes(q))).slice(0, 10);
  if (!matches.length) return sendMessage(env, chatId, "No matching titles found. Try another search.");
  return sendMovieList(env, chatId, "🔎 <b>Search results</b>", matches);
}
async function sendMovieList(env, chatId, heading, movies) {
  return sendMessage(env, chatId, heading + "\nChoose a title:", { inline_keyboard: movies.map((movie) => [{ text: "🎬 " + movie.title.slice(0, 55), callback_data: "movie:" + movie.id }]) });
}
async function sendMovie(env, chatId, movie) {
  let body = "🎬 <b>" + escapeHtml(movie.title) + "</b>\n🎭 Genre: " + escapeHtml(movie.genre) + "\n\n" + escapeHtml(movie.description);
  const rows = [];
  if (movie.trailerUrl) rows.push([{ text: "▶️ Watch trailer", url: movie.trailerUrl }]);
  if (movie.viewingUrl) rows.push([{ text: "🔗 Authorized viewing", url: movie.viewingUrl }]);
  return sendMessage(env, chatId, body, rows.length ? { inline_keyboard: rows } : undefined);
}
function isAdmin(userId, env) { return (env.ADMIN_IDS || "").split(",").map((id) => id.trim()).includes(String(userId)); }
function validOptionalUrl(value) { return value === "-" || /^https:\/\//i.test(value); }
function escapeHtml(value) { return String(value || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]); }
async function sendMessage(env, chatId, text, replyMarkup) {
  const payload = { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return telegram(env, "sendMessage", payload);
}
async function telegram(env, method, payload) {
  const response = await fetch(TELEGRAM_API + "/bot" + env.BOT_TOKEN + "/" + method, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  if (!response.ok) throw new Error("Telegram API error: " + response.status);
  return response.json();
}