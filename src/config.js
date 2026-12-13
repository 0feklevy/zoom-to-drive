const missing = [];

function req(key) {
  const value = process.env[key];
  if (!value) {
    missing.push(key);
    return '';
  }
  return value.trim();
}

function opt(key, fallback = '') {
  return (process.env[key] || fallback).trim();
}

function int(key, fallback) {
  const raw = process.env[key];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function bool(key, fallback) {
  const raw = (process.env[key] || '').trim().toLowerCase();
  if (!raw) return fallback;
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export const config = {
  zoom: {
    accountId: req('ZOOM_ACCOUNT_ID'),
    clientId: req('ZOOM_CLIENT_ID'),
    clientSecret: req('ZOOM_CLIENT_SECRET'),
  },
  google: {
    clientId: req('GOOGLE_CLIENT_ID'),
    clientSecret: req('GOOGLE_CLIENT_SECRET'),
    refreshToken: req('GOOGLE_REFRESH_TOKEN'),
    // Optional. Leave unset and the app creates and reuses its own root
    // folder — the only arrangement the drive.file scope reliably allows.
    rootFolderId: opt('DRIVE_ROOT_FOLDER_ID'),
    rootFolderName: opt('DRIVE_ROOT_FOLDER_NAME', 'Zoom recordings'),
  },
  // Every configured channel receives every message. None is required, but a
  // run with none configured cannot tell you anything, which the health check
  // reports as a problem in its own right.
  email: {
    host: opt('SMTP_HOST', 'smtp.gmail.com'),
    port: int('SMTP_PORT', 465),
    user: opt('SMTP_USER'),
    pass: opt('SMTP_PASS'),
    from: opt('SMTP_FROM'),
    to: opt('EMAIL_TO'),
  },
  telegram: {
    botToken: opt('TELEGRAM_BOT_TOKEN'),
    chatId: opt('TELEGRAM_CHAT_ID'),
  },
  whatsapp: {
    pingwaKey: opt('PINGWA_API_KEY'),
    phone: opt('CALLMEBOT_PHONE'),
    apiKey: opt('CALLMEBOT_APIKEY'),
  },

  // How far back to look for recordings. Zoom caps this endpoint at one month.
  lookbackDays: int('LOOKBACK_DAYS', 14),

  // Folder dates are computed in this zone, not UTC — an evening lecture in
  // Israel is the previous day in UTC and would land in the wrong folder.
  timezone: opt('TIMEZONE', 'Asia/Jerusalem'),

  // Nothing is deleted from Zoom until this many days have passed since the
  // backup was verified. The clock starts when a folder is first marked done.
  quarantineDays: int('QUARANTINE_DAYS', 14),

  // At deletion time, re-download every file from Zoom and compare its MD5
  // against the copy sitting in Drive. Costs bandwidth; it is the only check
  // that proves the two are still byte-identical rather than merely plausible.
  deepVerify: bool('DEEP_VERIFY', true),

  // Deleting the whole backlog in one job would blow the runner's time limit
  // when deep verify is on. Spread it over consecutive hourly runs instead.
  maxDeletesPerRun: int('MAX_DELETES_PER_RUN', 10),

  // Off by default. Turn it on only after a successful test run.
  // Deletion sends the recording to Zoom's trash (recoverable for 30 days),
  // never a permanent delete.
  deleteFromZoom: bool('DELETE_FROM_ZOOM', false),

  // "Anyone on the internet with the link can view", set on each dated folder
  // so the WhatsApp link is forwardable. Note this also means the link is
  // readable by anyone it reaches, CallMeBot's relay included.
  shareFolder: bool('SHARE_FOLDER', true),

  // Skip recordings shorter than this (0 = keep everything).
  minDurationMinutes: int('MIN_DURATION_MINUTES', 0),

  dryRun: bool('DRY_RUN', false),
};

export function assertConfig() {
  if (missing.length) {
    throw new Error(
      `Missing environment variables: ${missing.join(', ')}\n` +
        'On GitHub Actions these come from repository secrets; locally from a .env file.',
    );
  }
}
