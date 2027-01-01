const crypto = require('crypto');

/**
 * Modular Discord webhook notifier for Infinx Anime.
 *
 * Strict privacy separation:
 *  - Public channels (`releases`, `parties`, `chat`) fall back ONLY to `DISCORD_WEBHOOK_PUBLIC`.
 *  - Private channels (`transcode`, `alerts`, `audit`) fall back ONLY to `DISCORD_WEBHOOK_ADMIN`.
 *  - If neither env var is set for a channel, notifications for it are silently skipped.
 */

const CHANNEL_CONFIG = {
  releases: { env: 'DISCORD_WEBHOOK_RELEASES', fallback: 'DISCORD_WEBHOOK_PUBLIC', tier: 'public' },
  parties: { env: 'DISCORD_WEBHOOK_PARTIES', fallback: 'DISCORD_WEBHOOK_PUBLIC', tier: 'public' },
  chat: { env: 'DISCORD_WEBHOOK_CHAT', fallback: 'DISCORD_WEBHOOK_PUBLIC', tier: 'public' },
  transcode: { env: 'DISCORD_WEBHOOK_TRANSCODE', fallback: 'DISCORD_WEBHOOK_ADMIN', tier: 'private' },
  alerts: { env: 'DISCORD_WEBHOOK_ALERTS', fallback: 'DISCORD_WEBHOOK_ADMIN', tier: 'private' },
  audit: { env: 'DISCORD_WEBHOOK_AUDIT', fallback: 'DISCORD_WEBHOOK_ADMIN', tier: 'private' },
  activity: { env: 'DISCORD_WEBHOOK_ACTIVITY', fallback: 'DISCORD_WEBHOOK_ADMIN', tier: 'private' },
};

const COLORS = {
  CYAN: 0x00e5ff,
  PINK: 0xff0055,
  GREEN: 0x22c55e,
  AMBER: 0xf59e0b,
  RED: 0xef4444,
  PURPLE: 0xa855f7,
  SLATE: 0x64748b,
};

const MAX_QUEUE_SIZE = 50;
const MAX_RETRIES = 3;
const MAX_TRACKED_MESSAGES = 500;
const MAX_THROTTLE_KEYS = 2000;
const MAX_ATTACHMENT_BYTES = 1024 * 1024; // 1 MiB safe cap (well below Discord's 10 MiB limit)

const queues = new Map();          // webhookBaseUrl -> { items: [], running: false }
const trackedMessages = new Map(); // logicalKey -> messageId
const throttleMap = new Map();     // key -> lastTimestampMs
const activitySessions = new Map();// sessionKey -> last known visitor state
const chatBatchBuffer = [];        // buffered public chat messages
let chatBatchTimer = null;

function isValidWebhookUrl(raw) {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const isDiscordHost =
      host === 'discord.com' ||
      host === 'discordapp.com' ||
      host.endsWith('.discord.com') ||
      host.endsWith('.discordapp.com');
    return parsed.protocol === 'https:' && isDiscordHost && /\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+/.test(parsed.pathname);
  } catch (_) {
    return false;
  }
}

function normalizeWebhookBase(urlStr) {
  const parsed = new URL(urlStr.trim());
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/+$/, '');
}

function resolveWebhookUrl(channel) {
  const cfg = CHANNEL_CONFIG[channel];
  if (!cfg) return null;
  const specific = process.env[cfg.env];
  if (isValidWebhookUrl(specific)) return normalizeWebhookBase(specific);
  const tierFallback = process.env[cfg.fallback];
  if (isValidWebhookUrl(tierFallback)) return normalizeWebhookBase(tierFallback);
  return null;
}

function getChannelStatus() {
  const status = {};
  for (const [channel, cfg] of Object.entries(CHANNEL_CONFIG)) {
    const specificSet = isValidWebhookUrl(process.env[cfg.env]);
    const fallbackSet = isValidWebhookUrl(process.env[cfg.fallback]);
    status[channel] = {
      tier: cfg.tier,
      envVar: cfg.env,
      fallbackEnvVar: cfg.fallback,
      enabled: specificSet || fallbackSet,
      source: specificSet ? cfg.env : (fallbackSet ? cfg.fallback : null),
    };
  }
  return status;
}

function getSiteUrl() {
  const raw = (process.env.SITE_URL || process.env.PUBLIC_SITE_URL || '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    return raw.replace(/\/+$/, '');
  } catch (_) {
    return null;
  }
}

function toAbsoluteHttpUrl(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (['http:', 'https:'].includes(parsed.protocol)) return parsed.toString();
    } catch (_) {
      return null;
    }
    return null;
  }
  const siteUrl = getSiteUrl();
  if (!siteUrl) return null;
  try {
    return new URL(trimmed.startsWith('/') ? trimmed : `/${trimmed}`, `${siteUrl}/`).toString();
  } catch (_) {
    return null;
  }
}

function buildSiteLink(relPath) {
  const siteUrl = getSiteUrl();
  if (!siteUrl) return null;
  return `${siteUrl}${relPath.startsWith('/') ? relPath : `/${relPath}`}`;
}

function truncate(str, max) {
  const text = String(str ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 3))}...`;
}

function maskEmail(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) return 'hidden';
  const [local, domain] = email.split('@');
  const safeLocal = local.length <= 2 ? `${local[0] || '*'}*` : `${local.slice(0, 2)}***`;
  return `${safeLocal}@${domain}`;
}

function summarizeSecret(val) {
  if (!val || typeof val !== 'string') return 'empty';
  const hash = crypto.createHash('sha256').update(val).digest('hex').slice(0, 8);
  return `len=${val.length}, sha256:${hash}`;
}

function getAdminPingConfig() {
  const raw = (process.env.DISCORD_ADMIN_PING_ID || '').trim();
  if (!/^\d{15,22}$/.test(raw)) return null;
  const isRole = String(process.env.DISCORD_ADMIN_PING_IS_ROLE || '').toLowerCase() === 'true';
  return {
    content: isRole ? `<@&${raw}>` : `<@${raw}>`,
    allowedMentions: isRole ? { parse: [], roles: [raw] } : { parse: [], users: [raw] },
  };
}

function pruneMap(map, maxSize) {
  if (map.size <= maxSize) return;
  const excess = map.size - maxSize;
  let removed = 0;
  for (const key of map.keys()) {
    map.delete(key);
    removed += 1;
    if (removed >= excess) break;
  }
}

function shouldThrottle(key, cooldownMs) {
  if (!cooldownMs || cooldownMs <= 0) return false;
  const now = Date.now();
  const last = throttleMap.get(key) || 0;
  if (now - last < cooldownMs) return true;
  throttleMap.set(key, now);
  pruneMap(throttleMap, MAX_THROTTLE_KEYS);
  return false;
}

function sanitizeEmbed(embed) {
  if (!embed || typeof embed !== 'object') return null;
  const out = {};
  if (embed.title) out.title = truncate(embed.title, 256);
  if (embed.description) out.description = truncate(embed.description, 4096);
  if (typeof embed.color === 'number') out.color = embed.color;
  const url = toAbsoluteHttpUrl(embed.url);
  if (url) out.url = url;
  if (embed.timestamp) out.timestamp = embed.timestamp;
  if (embed.author && embed.author.name) {
    out.author = { name: truncate(embed.author.name, 256) };
    const icon = toAbsoluteHttpUrl(embed.author.icon_url);
    if (icon) out.author.icon_url = icon;
    const authorUrl = toAbsoluteHttpUrl(embed.author.url);
    if (authorUrl) out.author.url = authorUrl;
  }
  if (embed.footer && embed.footer.text) {
    out.footer = { text: truncate(embed.footer.text, 2048) };
    const icon = toAbsoluteHttpUrl(embed.footer.icon_url);
    if (icon) out.footer.icon_url = icon;
  }
  if (embed.thumbnail && embed.thumbnail.url) {
    const thumb = toAbsoluteHttpUrl(embed.thumbnail.url);
    if (thumb) out.thumbnail = { url: thumb };
  }
  if (embed.image && embed.image.url) {
    const img = toAbsoluteHttpUrl(embed.image.url);
    if (img) out.image = { url: img };
  }
  if (Array.isArray(embed.fields) && embed.fields.length > 0) {
    out.fields = embed.fields
      .filter(f => f && f.name && f.value !== undefined && f.value !== null && String(f.value).trim() !== '')
      .slice(0, 25)
      .map(f => ({
        name: truncate(f.name, 256),
        value: truncate(f.value, 1024),
        inline: Boolean(f.inline),
      }));
  }

  // Enforce Discord's 6,000-character combined embed budget
  const budgetUsed =
    (out.title?.length || 0) +
    (out.description?.length || 0) +
    (out.footer?.text?.length || 0) +
    (out.author?.name?.length || 0) +
    (out.fields || []).reduce((sum, f) => sum + f.name.length + f.value.length, 0);

  if (budgetUsed > 5800 && out.description) {
    const overflow = budgetUsed - 5800;
    out.description = truncate(out.description, Math.max(100, out.description.length - overflow));
  }
  return out;
}

function buildLinkRow(buttons = []) {
  const valid = buttons
    .map(b => {
      const url = toAbsoluteHttpUrl(b && b.url);
      if (!url || !b.label) return null;
      return {
        type: 2, // Button
        style: 5, // Link button
        label: truncate(b.label, 80),
        url,
      };
    })
    .filter(Boolean)
    .slice(0, 5);
  if (valid.length === 0) return null;
  return [{ type: 1, components: valid }];
}

function sanitizePayload(rawPayload) {
  const payload = {};
  if (rawPayload.username) payload.username = truncate(rawPayload.username, 80);
  const avatar = toAbsoluteHttpUrl(rawPayload.avatar_url);
  if (avatar) payload.avatar_url = avatar;
  if (rawPayload.content) payload.content = truncate(rawPayload.content, 2000);
  payload.allowed_mentions = rawPayload.allowed_mentions || { parse: [] };
  if (typeof rawPayload.flags === 'number') payload.flags = rawPayload.flags;
  if (Array.isArray(rawPayload.embeds)) {
    const cleaned = rawPayload.embeds.map(sanitizeEmbed).filter(Boolean).slice(0, 10);
    if (cleaned.length > 0) payload.embeds = cleaned;
  }
  if (Array.isArray(rawPayload.components) && rawPayload.components.length > 0) {
    payload.components = rawPayload.components;
  }
  if (rawPayload.poll) {
    payload.poll = rawPayload.poll;
  }
  if (rawPayload.thread_name) {
    payload.thread_name = truncate(rawPayload.thread_name, 100);
  }
  return payload;
}

async function performDiscordRequest(url, method, payload, attachment = null, attempt = 0) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    let body;
    const headers = {};
    if (attachment && attachment.content) {
      const form = new FormData();
      form.append('payload_json', JSON.stringify(payload));
      const buf = Buffer.isBuffer(attachment.content)
        ? attachment.content
        : Buffer.from(String(attachment.content), 'utf8');
      const capped = buf.length > MAX_ATTACHMENT_BYTES ? buf.subarray(buf.length - MAX_ATTACHMENT_BYTES) : buf;
      form.append(
        'files[0]',
        new Blob([capped], { type: attachment.mimeType || 'text/plain' }),
        attachment.filename || 'log.txt'
      );
      body = form;
    } else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(payload);
    }

    const res = await fetch(url, { method, headers, body, signal: controller.signal });

    if (res.status === 429 && attempt < MAX_RETRIES) {
      let waitMs = 2000;
      try {
        const data = await res.json();
        if (data && typeof data.retry_after === 'number') {
          waitMs = Math.min(30000, Math.ceil(data.retry_after * 1000) + 150);
        }
      } catch (_) {
        const headerWait = parseFloat(res.headers.get('retry-after'));
        if (!Number.isNaN(headerWait)) waitMs = Math.min(30000, Math.ceil(headerWait * 1000) + 150);
      }
      await new Promise(r => setTimeout(r, waitMs));
      return performDiscordRequest(url, method, payload, attachment, attempt + 1);
    }

    const remaining = res.headers.get('x-ratelimit-remaining');
    const resetAfter = parseFloat(res.headers.get('x-ratelimit-reset-after'));
    let parsedJson = null;
    if (res.status === 200 || res.status === 201) {
      try { parsedJson = await res.json(); } catch (_) { }
    } else if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { ok: false, status: res.status, error: errText.slice(0, 300), remaining, resetAfter };
    }

    return { ok: true, status: res.status, data: parsedJson, remaining, resetAfter };
  } catch (err) {
    if (attempt < MAX_RETRIES && err.name !== 'AbortError') {
      await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
      return performDiscordRequest(url, method, payload, attachment, attempt + 1);
    }
    return { ok: false, status: 0, error: err.message };
  } finally {
    clearTimeout(timeout);
  }
}

function enqueue(baseUrl, taskFn, droppable = false) {
  let state = queues.get(baseUrl);
  if (!state) {
    state = { items: [], running: false };
    queues.set(baseUrl, state);
  }
  if (state.items.length >= MAX_QUEUE_SIZE) {
    const dropIdx = state.items.findIndex(item => item.droppable);
    if (dropIdx >= 0) {
      state.items.splice(dropIdx, 1);
    } else if (droppable) {
      return Promise.resolve({ ok: false, dropped: true });
    } else {
      state.items.shift();
    }
  }
  return new Promise((resolve) => {
    state.items.push({ taskFn, droppable, resolve });
    drainQueue(baseUrl);
  });
}

async function drainQueue(baseUrl) {
  const state = queues.get(baseUrl);
  if (!state || state.running) return;
  state.running = true;

  try {
    while (state.items.length > 0) {
      const job = state.items.shift();
      let result = { ok: false };
      try {
        result = await job.taskFn();
      } catch (err) {
        result = { ok: false, error: err.message };
      }
      if (job.resolve) job.resolve(result);

      if (result && result.remaining === '0' && !Number.isNaN(result.resetAfter) && result.resetAfter > 0) {
        const delayMs = Math.min(15000, Math.ceil(result.resetAfter * 1000) + 100);
        await new Promise(r => setTimeout(r, delayMs));
      } else {
        await new Promise(r => setTimeout(r, 250));
      }
    }
  } finally {
    state.running = false;
  }
}

function sendToChannel(channel, rawPayload, options = {}) {
  const baseUrl = resolveWebhookUrl(channel);
  if (!baseUrl) return Promise.resolve({ ok: false, skipped: true });

  const payload = sanitizePayload(rawPayload);
  if (!payload.content && !payload.embeds && !payload.poll && !options.attachment) {
    return Promise.resolve({ ok: false, skipped: true });
  }

  const hasComponents = Boolean(payload.components && payload.components.length > 0);
  const queryParams = new URLSearchParams();
  if (options.wait || options.trackKey) queryParams.set('wait', 'true');
  if (hasComponents) queryParams.set('with_components', 'true');
  const qs = queryParams.toString();
  const postUrl = qs ? `${baseUrl}?${qs}` : baseUrl;

  return enqueue(baseUrl, async () => {
    // Edit-in-place if tracking key already has a Discord message ID
    if (options.trackKey && trackedMessages.has(options.trackKey)) {
      const existingId = trackedMessages.get(options.trackKey);
      const patchUrl = hasComponents
        ? `${baseUrl}/messages/${existingId}?with_components=true`
        : `${baseUrl}/messages/${existingId}`;
      const patchRes = await performDiscordRequest(patchUrl, 'PATCH', payload, options.attachment || null);
      if (patchRes.ok) {
        if (options.forgetAfter) trackedMessages.delete(options.trackKey);
        return patchRes;
      }
      if (patchRes.status === 404) {
        trackedMessages.delete(options.trackKey);
      } else {
        return patchRes;
      }
    }

    const res = await performDiscordRequest(postUrl, 'POST', payload, options.attachment || null);
    if (res.ok && options.trackKey && res.data && res.data.id) {
      if (options.forgetAfter) {
        trackedMessages.delete(options.trackKey);
      } else {
        trackedMessages.set(options.trackKey, res.data.id);
        pruneMap(trackedMessages, MAX_TRACKED_MESSAGES);
      }
    } else if (!res.ok && !res.skipped) {
      console.warn(`[DiscordNotifier:${channel}] Delivery failed (status ${res.status}): ${res.error || 'unknown error'}`);
    }
    return res;
  }, Boolean(options.droppable));
}

function forgetTrackedMessage(trackKey) {
  trackedMessages.delete(trackKey);
}

// =========================================================================
// PUBLIC COMMUNITY NOTIFICATIONS (releases / parties / chat)
// =========================================================================

function notifyNewShow(show) {
  if (!show || !resolveWebhookUrl('releases')) return;
  const categories = Array.isArray(show.categories)
    ? show.categories.map(c => c.category?.name || c.name).filter(Boolean).join(', ')
    : '';
  const watchLink = buildSiteLink(`/view.html?id=${show.id}`);
  const components = buildLinkRow(watchLink ? [{ label: 'View Show', url: watchLink }] : []);
  const embed = {
    title: `New ${show.type === 'movie' ? 'Movie' : 'Series'} Added: ${show.title}`,
    description: show.description ? truncate(show.description, 320) : undefined,
    color: COLORS.CYAN,
    thumbnail: show.poster ? { url: show.poster } : undefined,
    image: show.banner ? { url: show.banner } : undefined,
    fields: [
      { name: 'Year', value: String(show.year || 'N/A'), inline: true },
      { name: 'Quality', value: String(show.badge || 'HD'), inline: true },
      { name: 'Audio', value: show.dubsub ? 'Sub + Dub' : 'Sub', inline: true },
      { name: 'Runtime', value: String(show.runtime || 'N/A'), inline: true },
      ...(categories ? [{ name: 'Genres', value: categories, inline: true }] : []),
    ],
    footer: { text: 'Infinx Anime • New Release' },
    timestamp: new Date().toISOString(),
  };
  sendToChannel('releases', { username: 'Infinx Releases', embeds: [embed], components }).catch(() => { });
}

function notifyEpisodeReleased(episode, show = null) {
  if (!episode || !resolveWebhookUrl('releases')) return;
  const epId = episode.id;
  if (shouldThrottle(`release_ep:${epId}`, 60000)) return;

  const showObj = show || episode.show || {};
  const showTitle = showObj.title || `Show #${episode.showId}`;
  const epNum = episode.episodeNumber || '?';
  const watchLink = buildSiteLink(`/watch?id=${episode.showId}&ep=${epNum}`);
  const components = buildLinkRow(watchLink ? [{ label: 'Watch Now', url: watchLink }] : []);
  const storageLabel = (episode.s3Url || (episode.videoUrl && episode.videoUrl.includes('amazonaws.com')))
    ? 'AWS S3'
    : 'Infinx Local';

  const embed = {
    title: `${showTitle} — Episode ${epNum} Is Live`,
    description: episode.title || undefined,
    color: COLORS.GREEN,
    thumbnail: showObj.poster ? { url: showObj.poster } : undefined,
    image: showObj.banner ? { url: showObj.banner } : undefined,
    fields: [
      { name: 'Quality', value: String(showObj.badge || 'HD'), inline: true },
      { name: 'Audio', value: showObj.dubsub ? 'Sub + Dub' : 'Sub', inline: true },
      { name: 'Server', value: storageLabel, inline: true },
      ...(episode.duration ? [{ name: 'Duration', value: String(episode.duration), inline: true }] : []),
    ],
    footer: { text: `Infinx Anime • Episode #${epId}` },
    timestamp: new Date().toISOString(),
  };
  sendToChannel('releases', { username: 'Infinx Releases', embeds: [embed], components }).catch(() => { });
}

function notifySpotlightBanner(banner) {
  if (!banner || !resolveWebhookUrl('releases')) return;
  const link = banner.type === 'anime' && banner.anilistId
    ? buildSiteLink(`/anime.html?id=${banner.anilistId}`)
    : (banner.showId ? buildSiteLink(`/view.html?id=${banner.showId}`) : buildSiteLink('/'));
  const components = buildLinkRow(link ? [{ label: 'Explore Spotlight', url: link }] : []);

  const embed = {
    title: `Now Spotlighted: ${banner.title}`,
    description: banner.description ? truncate(banner.description, 320) : undefined,
    color: COLORS.PINK,
    image: banner.banner ? { url: banner.banner } : undefined,
    thumbnail: banner.poster ? { url: banner.poster } : undefined,
    fields: [
      { name: 'Year', value: String(banner.year || 'N/A'), inline: true },
      { name: 'Rating', value: String(banner.rating || 'N/A'), inline: true },
      { name: 'Badge', value: String(banner.badge || 'SPOTLIGHT'), inline: true },
    ],
    footer: { text: 'Infinx Anime • Homepage Slide #1' },
    timestamp: new Date().toISOString(),
  };
  sendToChannel('releases', { username: 'Infinx Spotlight', embeds: [embed], components }).catch(() => { });
}

function notifyApkRelease({ version, notes, downloadUrl } = {}) {
  if (!resolveWebhookUrl('releases')) return;
  const apkUrl = toAbsoluteHttpUrl(downloadUrl) || buildSiteLink('/download.html');
  const components = buildLinkRow(apkUrl ? [{ label: 'Download APK', url: apkUrl }] : []);
  const embed = {
    title: `Infinx Android App${version ? ` v${version}` : ''} Available`,
    description: notes ? truncate(notes, 1000) : 'A new build of the Infinx Anime Android app is ready to download.',
    color: COLORS.CYAN,
    footer: { text: 'Infinx Anime • Mobile Release' },
    timestamp: new Date().toISOString(),
  };
  return sendToChannel('releases', { username: 'Infinx Releases', embeds: [embed], components });
}

function notifyWatchPartyState(room, eventType = 'update') {
  if (!room || !room.roomId || !resolveWebhookUrl('parties')) return;
  const trackKey = `party:${room.roomId}`;
  const closed = eventType === 'closed';
  if (!closed && eventType === 'update' && shouldThrottle(`party_edit:${room.roomId}`, 3000)) return;

  const isOpen = !closed;
  const showRef = room.showId || '';
  const epNum = room.ep || 1;
  const joinUrl = showRef
    ? buildSiteLink(`/watch?id=${encodeURIComponent(showRef)}&ep=${epNum}&party=${encodeURIComponent(room.roomId)}`)
    : null;
  const components = isOpen && joinUrl ? buildLinkRow([{ label: 'Join Watch Party', url: joinUrl }]) : [];

  const embed = {
    title: isOpen ? `Watch Party Live — Room ${room.roomId}` : `Watch Party Closed — Room ${room.roomId}`,
    color: isOpen ? COLORS.PURPLE : COLORS.SLATE,
    fields: [
      { name: 'Host', value: String(room.hostUser || 'Unknown'), inline: true },
      { name: 'Show / Ep', value: showRef ? `${showRef} • Ep ${epNum}` : `Ep ${epNum}`, inline: true },
      { name: 'Viewers', value: String(isOpen ? (room.members ? room.members.size : 0) : 0), inline: true },
      { name: 'Controls', value: room.controlMode === 'host_only' ? 'Host Only' : 'Open', inline: true },
    ],
    footer: { text: isOpen ? 'Infinx Watch Party • Live' : 'Infinx Watch Party • Ended' },
    timestamp: new Date().toISOString(),
  };

  sendToChannel(
    'parties',
    { username: 'Infinx Watch Party', embeds: [embed], components },
    { trackKey, forgetAfter: closed, droppable: !closed && eventType !== 'opened' }
  ).catch(() => { });
}

function notifyRankUp(user, newLevel, newRank, prevRank) {
  if (!user || user.isPrivate || !resolveWebhookUrl('parties')) return;
  const displayName = user.username || (user.email ? user.email.split('@')[0] : `User #${user.id}`);
  const promoted = prevRank && prevRank !== newRank;
  const embed = {
    title: promoted ? `${displayName} promoted to ${newRank}!` : `${displayName} reached Level ${newLevel}!`,
    description: promoted
      ? `Rank upgraded from **${prevRank}** to **${newRank}** at Level **${newLevel}**.`
      : `Current Rank: **${newRank}**`,
    color: promoted ? COLORS.AMBER : COLORS.CYAN,
    thumbnail: user.avatarUrl ? { url: user.avatarUrl } : undefined,
    footer: { text: 'Infinx Anime • Otaku Progression' },
    timestamp: new Date().toISOString(),
  };
  sendToChannel('parties', { username: 'Infinx Ranks', embeds: [embed] }, { droppable: true }).catch(() => { });
}

function notifyAnimeCompleted(user, animeEntry) {
  if (!user || user.isPrivate || !animeEntry || !resolveWebhookUrl('parties')) return;
  const displayName = user.username || (user.email ? user.email.split('@')[0] : `User #${user.id}`);
  const embed = {
    title: `${displayName} finished ${animeEntry.title}`,
    color: COLORS.GREEN,
    thumbnail: animeEntry.poster ? { url: animeEntry.poster } : undefined,
    fields: [
      ...(animeEntry.episodesCount ? [{ name: 'Episodes', value: String(animeEntry.episodesCount), inline: true }] : []),
      ...(animeEntry.genres ? [{ name: 'Genres', value: String(animeEntry.genres), inline: true }] : []),
    ],
    footer: { text: 'Infinx Anime • Completion Log' },
    timestamp: new Date().toISOString(),
  };
  sendToChannel('parties', { username: 'Infinx Community', embeds: [embed] }, { droppable: true }).catch(() => { });
}

function queuePublicChatMessage(message) {
  if (!message || !resolveWebhookUrl('chat')) return;
  const parts = [];
  const badge = message.role && message.role !== 'MEMBER' ? ` [${message.role}]` : '';
  const body = message.text || (message.sticker ? '[sticker]' : (message.gif ? '[gif]' : ''));
  if (!body) return;
  parts.push(`**${truncate(message.user || 'OtakuFan', 30)}${badge}:** ${truncate(body, 300)}`);
  chatBatchBuffer.push(parts[0]);
  if (chatBatchBuffer.length > 20) chatBatchBuffer.shift();

  if (chatBatchBuffer.length >= 5) {
    flushPublicChatBatch();
  } else if (!chatBatchTimer) {
    chatBatchTimer = setTimeout(flushPublicChatBatch, 2500);
    if (typeof chatBatchTimer.unref === 'function') chatBatchTimer.unref();
  }
}

function flushPublicChatBatch() {
  if (chatBatchTimer) {
    clearTimeout(chatBatchTimer);
    chatBatchTimer = null;
  }
  if (chatBatchBuffer.length === 0) return;
  const lines = chatBatchBuffer.splice(0, 10);
  if (chatBatchBuffer.length > 0) {
    chatBatchTimer = setTimeout(flushPublicChatBatch, 2500);
    if (typeof chatBatchTimer.unref === 'function') chatBatchTimer.unref();
  }
  sendToChannel(
    'chat',
    {
      username: 'Infinx Live Chat',
      content: lines.join('\n'),
      allowed_mentions: { parse: [] },
    },
    { droppable: true }
  ).catch(() => { });
}

function notifyPoll(poll, isInitial = false) {
  if (!poll || !resolveWebhookUrl('chat')) return;
  if (!isInitial && shouldThrottle(`poll_update:${poll.id}`, 15000)) return;

  if (isInitial && Array.isArray(poll.options) && poll.options.length >= 2) {
    sendToChannel('chat', {
      username: 'Infinx Polls',
      poll: {
        question: { text: truncate(poll.question, 300) },
        answers: poll.options.slice(0, 10).map(opt => ({
          poll_media: { text: truncate(opt.text, 55) },
        })),
        duration: 24,
        allow_multiselect: false,
      },
    }).catch(() => { });
    return;
  }

  const lines = (poll.options || []).map(o => `• **${o.text}** — ${o.votes} votes`);
  const embed = {
    title: poll.question,
    description: lines.join('\n'),
    color: COLORS.CYAN,
    footer: { text: `Total votes: ${poll.totalVotes || 0}` },
    timestamp: new Date().toISOString(),
  };
  sendToChannel(
    'chat',
    { username: 'Infinx Polls', embeds: [embed] },
    { trackKey: `poll:${poll.id}`, droppable: true }
  ).catch(() => { });
}

// =========================================================================
// PRIVATE ADMIN / OPS NOTIFICATIONS (transcode / alerts / audit)
// =========================================================================

function formatStage(label, stage) {
  if (!stage) return `${label}: pending`;
  const pct = typeof stage.percent === 'number' ? `${stage.percent.toFixed(stage.percent % 1 === 0 ? 0 : 1)}%` : '0%';
  const spd = stage.speed ? ` (${stage.speed})` : '';
  return `${label}: **${stage.status || 'PENDING'}** — ${pct}${spd}`;
}

function notifyTranscodeUpdate({
  episodeId,
  showId,
  showTitle,
  episodeNumber,
  status,
  storageType,
  videoUrl,
  stageDetails,
  error,
  note,
  source = 'queue',
}) {
  if (!episodeId || !resolveWebhookUrl('transcode')) return;

  const isTerminal = ['COMPLETED', 'FAILED', 'CANCELLED'].includes(status);
  if (isTerminal) {
    // Prevent duplicate terminal alerts when both converter webhook and child exit fire
    if (shouldThrottle(`tc_term:${episodeId}:${status}`, 60000)) return;
  } else if (status === 'PROCESSING' && stageDetails) {
    if (shouldThrottle(`tc_prog:${episodeId}`, 6000)) return;
  }

  let parsedStage = null;
  if (stageDetails) {
    try {
      parsedStage = typeof stageDetails === 'string' ? JSON.parse(stageDetails) : stageDetails;
    } catch (_) { }
  }

  const colorMap = {
    PENDING: COLORS.SLATE,
    PROCESSING: COLORS.CYAN,
    PAUSED: COLORS.AMBER,
    COMPLETED: COLORS.GREEN,
    FAILED: COLORS.RED,
    CANCELLED: COLORS.SLATE,
  };

  const lines = [];
  if (parsedStage) {
    lines.push(formatStage('Upload Server', parsedStage.uploadServer));
    lines.push(formatStage('Transcoding', parsedStage.transcoding));
    lines.push(formatStage('Upload Storage', parsedStage.uploadS3));
  }
  if (note) lines.push(`Note: ${note}`);
  if (videoUrl && status === 'COMPLETED') lines.push(`Playback: \`${truncate(videoUrl, 180)}\``);

  const titlePrefix = showTitle ? `${showTitle} — ` : (showId ? `Show #${showId} — ` : '');
  const epLabel = episodeNumber ? `Ep ${episodeNumber} (#${episodeId})` : `Episode #${episodeId}`;
  const embed = {
    title: `[${status}] ${titlePrefix}${epLabel}`,
    description: lines.join('\n') || undefined,
    color: colorMap[status] || COLORS.SLATE,
    fields: [
      { name: 'Storage', value: String(storageType || parsedStage?.storageType || 'local'), inline: true },
      { name: 'Source', value: source, inline: true },
    ],
    footer: { text: 'Infinx Transcode Pipeline' },
    timestamp: new Date().toISOString(),
  };

  const payload = { username: 'Infinx Transcoder', embeds: [embed] };
  const options = { trackKey: `transcode:${episodeId}`, forgetAfter: isTerminal, droppable: !isTerminal && status === 'PROCESSING' };

  if (status === 'FAILED' && error) {
    const ping = getAdminPingConfig();
    if (ping) {
      payload.content = `${ping.content} Transcode failed for ${epLabel}`;
      payload.allowed_mentions = ping.allowedMentions;
    }
    options.attachment = {
      filename: `transcode-ep-${episodeId}-error.txt`,
      mimeType: 'text/plain',
      content: String(error),
    };
  }

  sendToChannel('transcode', payload, options).catch(() => { });
}

function notifyAlert(title, description, { level = 'error', dedupeKey = null, cooldownMs = 60000, fields = [], attachment = null, pingAdmin = false } = {}) {
  if (!resolveWebhookUrl('alerts')) return;
  if (dedupeKey && shouldThrottle(`alert:${dedupeKey}`, cooldownMs)) return;

  const colorMap = {
    info: COLORS.CYAN,
    warn: COLORS.AMBER,
    error: COLORS.RED,
  };
  const embed = {
    title,
    description: description ? truncate(description, 3500) : undefined,
    color: colorMap[level] || COLORS.RED,
    fields,
    footer: { text: `Infinx System Alert • ${level.toUpperCase()}` },
    timestamp: new Date().toISOString(),
  };

  const payload = { username: 'Infinx Alerts', embeds: [embed] };
  if (pingAdmin && level === 'error') {
    const ping = getAdminPingConfig();
    if (ping) {
      payload.content = ping.content;
      payload.allowed_mentions = ping.allowedMentions;
    }
  }
  sendToChannel('alerts', payload, { attachment }).catch(() => { });
}

function notifyAudit(action, description, { color = COLORS.SLATE, fields = [] } = {}) {
  if (!resolveWebhookUrl('audit')) return;
  const embed = {
    title: action,
    description: description ? truncate(description, 2000) : undefined,
    color,
    fields,
    footer: { text: 'Infinx Admin Audit Log' },
    timestamp: new Date().toISOString(),
  };
  sendToChannel('audit', { username: 'Infinx Audit', embeds: [embed] }).catch(() => { });
}

function parseUserAgent(ua) {
  if (!ua || typeof ua !== 'string') return 'Unknown device';
  const low = ua.toLowerCase();
  if (/bot|crawl|spider|slurp|headless|lighthouse|uptime/i.test(low)) return 'Bot / Crawler';

  let browser = 'Browser';
  if (low.includes('edg/')) browser = 'Edge';
  else if (low.includes('opr/') || low.includes('opera')) browser = 'Opera';
  else if (low.includes('firefox/')) browser = 'Firefox';
  else if (low.includes('chrome/') || low.includes('crios/')) browser = 'Chrome';
  else if (low.includes('safari/')) browser = 'Safari';
  else if (low.includes('okhttp') || low.includes('expo') || low.includes('infinx')) browser = 'Android App';

  let os = '';
  if (low.includes('android')) os = 'Android';
  else if (low.includes('iphone') || low.includes('ipad')) os = 'iOS';
  else if (low.includes('windows')) os = 'Windows';
  else if (low.includes('mac os x') || low.includes('macintosh')) os = 'macOS';
  else if (low.includes('linux')) os = 'Linux';

  return os ? `${browser} • ${os}` : browser;
}

function extractReferrerHost(rawRef) {
  if (!rawRef || typeof rawRef !== 'string') return 'direct';
  try {
    const parsed = new URL(rawRef);
    return parsed.hostname || 'direct';
  } catch (_) {
    return 'direct';
  }
}

function formatDuration(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = n => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function notifySiteActivity({
  type = 'visit',
  sessionKey,
  user = null,
  page = null,
  searchQuery = null,
  referrer = null,
  userAgent = null,
  showTitle = null,
  episodeNumber = null,
  episodeTitle = null,
  episodeId = null,
  progress = null,
  duration = null,
  mediaType = null,
} = {}) {
  if (!resolveWebhookUrl('activity')) return;

  const isGuest = !user || !user.id;
  if (isGuest && String(process.env.DISCORD_ACTIVITY_LOG_GUESTS || 'true').toLowerCase() === 'false') {
    return;
  }

  const device = userAgent ? parseUserAgent(userAgent) : null;
  if (device === 'Bot / Crawler' && String(process.env.DISCORD_ACTIVITY_LOG_BOTS || 'false').toLowerCase() !== 'true') {
    return;
  }

  const resolvedKey = sessionKey
    ? String(sessionKey).slice(0, 80)
    : (user && user.id ? `user:${user.id}` : 'guest:anon');

  const prev = activitySessions.get(resolvedKey) || {};
  const isLeave = type === 'leave';
  const isProgressUpdate = type === 'heartbeat' || (type === 'watching' && prev.watchingKey === `${showTitle || ''}:${episodeNumber || ''}:${episodeId || ''}`);

  if (!isLeave && isProgressUpdate && shouldThrottle(`act_prog:${resolvedKey}`, 15000)) return;
  if (!isLeave && type === 'watching') {
    throttleMap.set(`act_prog:${resolvedKey}`, Date.now());
    pruneMap(throttleMap, MAX_THROTTLE_KEYS);
  }
  if (!isLeave && type === 'visit' && shouldThrottle(`act_visit:${resolvedKey}:${page || ''}`, 4000)) return;

  const displayName = user && user.id
    ? `${user.username || `User #${user.id}`}${user.vipRank ? ` (${user.vipRank}${user.level ? ` • Lv ${user.level}` : ''})` : ''}`
    : `Guest ${resolvedKey.replace(/^guest:/, '').slice(0, 6) || 'Visitor'}`;

  const watchingNow = showTitle || episodeId
    ? {
        showTitle: showTitle || `Episode #${episodeId}`,
        episodeNumber,
        episodeTitle,
        episodeId,
        progress,
        duration,
        mediaType,
      }
    : (type === 'visit' && page && !page.includes('/watch') ? null : prev.watching || null);

  const nextState = {
    displayName,
    isGuest,
    device: device || prev.device || 'Unknown device',
    referrer: referrer ? extractReferrerHost(referrer) : (prev.referrer || 'direct'),
    page: page ? truncate(page, 180) : (prev.page || '/'),
    searchQuery: searchQuery ? truncate(searchQuery, 120) : (type === 'search' ? '' : null),
    watching: watchingNow,
    watchingKey: watchingNow ? `${watchingNow.showTitle || ''}:${watchingNow.episodeNumber || ''}:${watchingNow.episodeId || ''}` : '',
    lastType: type,
    updatedAt: new Date().toISOString(),
  };

  if (isLeave) {
    activitySessions.delete(resolvedKey);
  } else {
    activitySessions.set(resolvedKey, nextState);
    pruneMap(activitySessions, MAX_TRACKED_MESSAGES);
  }

  let statusLabel = 'Browsing';
  let color = COLORS.GREEN;
  if (isLeave) {
    statusLabel = 'Left Site';
    color = COLORS.SLATE;
  } else if (type === 'login') {
    statusLabel = 'Signed In';
    color = COLORS.CYAN;
  } else if (type === 'search') {
    statusLabel = 'Searching';
    color = COLORS.PURPLE;
  } else if (type === 'watching' || (type === 'heartbeat' && nextState.watching)) {
    statusLabel = 'Watching';
    color = COLORS.CYAN;
  }

  const fields = [
    { name: 'Status', value: statusLabel, inline: true },
    { name: 'Device', value: nextState.device, inline: true },
    { name: 'Referrer', value: nextState.referrer, inline: true },
    { name: 'Page', value: `\`${nextState.page}\``, inline: false },
  ];

  if (nextState.searchQuery) {
    fields.push({ name: 'Searched', value: `\`${nextState.searchQuery}\``, inline: true });
  }

  if (nextState.watching) {
    const w = nextState.watching;
    const epPart = w.episodeNumber ? ` — Ep ${w.episodeNumber}` : '';
    let watchText = `**${truncate(w.showTitle, 100)}${epPart}**`;
    if (w.episodeTitle) watchText += `\n${truncate(w.episodeTitle, 100)}`;
    if (w.duration && Number(w.duration) > 0) {
      const pct = Math.min(100, Math.round(((Number(w.progress) || 0) / Number(w.duration)) * 100));
      watchText += `\nProgress: **${pct}%** (${formatDuration(w.progress)} / ${formatDuration(w.duration)})`;
    }
    if (w.mediaType) watchText += ` • ${w.mediaType}`;
    fields.push({ name: isLeave ? 'Last Watching' : 'Now Watching', value: watchText, inline: false });
  }

  const embed = {
    title: `${isLeave ? 'Offline' : 'Live'}: ${truncate(displayName, 120)}`,
    color,
    fields,
    footer: { text: `Infinx Live Activity • ${isGuest ? 'Guest' : 'Member'}` },
    timestamp: nextState.updatedAt,
  };

  sendToChannel(
    'activity',
    { username: 'Infinx Activity', embeds: [embed] },
    { trackKey: `activity:${resolvedKey}`, forgetAfter: isLeave, droppable: !isLeave && type === 'heartbeat' }
  ).catch(() => { });
}

async function sendChannelTestMessages() {
  const status = getChannelStatus();
  const results = {};
  for (const [channel, info] of Object.entries(status)) {
    if (!info.enabled) {
      results[channel] = { sent: false, reason: `Not configured (set ${info.envVar} or ${info.fallbackEnvVar})` };
      continue;
    }
    const res = await sendToChannel(
      channel,
      {
        username: 'Infinx Diagnostics',
        embeds: [
          {
            title: `Test Alert — #${channel}`,
            description: `Discord webhook integration is active for **${channel}** (${info.tier} tier via \`${info.source}\`).`,
            color: info.tier === 'private' ? COLORS.AMBER : COLORS.GREEN,
            timestamp: new Date().toISOString(),
          },
        ],
      },
      { wait: true }
    );
    results[channel] = { sent: Boolean(res.ok), status: res.status, source: info.source, error: res.ok ? undefined : res.error };
  }
  return results;
}

module.exports = {
  COLORS,
  getChannelStatus,
  maskEmail,
  summarizeSecret,
  forgetTrackedMessage,
  sendChannelTestMessages,
  // Public
  notifyNewShow,
  notifyEpisodeReleased,
  notifySpotlightBanner,
  notifyApkRelease,
  notifyWatchPartyState,
  notifyRankUp,
  notifyAnimeCompleted,
  queuePublicChatMessage,
  notifyPoll,
  // Private
  notifyTranscodeUpdate,
  notifyAlert,
  notifyAudit,
  notifySiteActivity,
};
