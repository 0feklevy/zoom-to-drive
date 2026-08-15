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
  whatsapp: {
    phone: opt('CALLMEBOT_PHONE'),
    apiKey: opt('CALLMEBOT_APIKEY'),
  },

  // How far back to look for recordings. Zoom caps this endpoint at one month.
  lookbackDays: Math.min(int('LOOKBACK_DAYS', 14), 30),

  // Folder dates are computed in this zone, not UTC — an evening lecture in
  // Israel is the previous day in UTC and would land in the wrong folder.
  timezone: opt('TIMEZONE', 'Asia/Jerusalem'),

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
