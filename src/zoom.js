import { createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from './config.js';

// Overridable so the test harness can point them at a local mock server.
const API = process.env.ZOOM_API_BASE || 'https://api.zoom.us/v2';
const OAUTH = process.env.ZOOM_OAUTH_BASE || 'https://zoom.us';

let tokenCache = { value: null, expiresAt: 0 };

/**
 * Server-to-Server OAuth: exchange the account credentials for a bearer token.
 * Tokens last an hour; we cache with a minute of headroom.
 */
export async function zoomToken() {
  if (tokenCache.value && Date.now() < tokenCache.expiresAt - 60_000) {
    return tokenCache.value;
  }
  const basic = Buffer.from(
    `${config.zoom.clientId}:${config.zoom.clientSecret}`,
  ).toString('base64');
  const url =
    `${OAUTH}/oauth/token?grant_type=account_credentials` +
    `&account_id=${encodeURIComponent(config.zoom.accountId)}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}` },
  });
  if (!res.ok) {
    throw new Error(`Zoom token request failed (${res.status}): ${await res.text()}`);
  }
  const json = await res.json();
  tokenCache = {
    value: json.access_token,
    expiresAt: Date.now() + json.expires_in * 1000,
  };
  return tokenCache.value;
}

async function zoomFetch(path, init = {}) {
  const token = await zoomToken();
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`Zoom ${init.method || 'GET'} ${path} failed (${res.status}): ${await res.text()}`);
  }
  return res;
}

/**
 * Meeting UUIDs are base64 and often contain "/" or start with one. Zoom
 * requires those to be double URL-encoded or the path is misrouted.
 */
export function encodeMeetingUuid(uuid) {
  const once = encodeURIComponent(uuid);
  return uuid.startsWith('/') || uuid.includes('//') ? encodeURIComponent(once) : once;
}

export async function listRecordings(days) {
  const MS_DAY = 86_400_000;
  const now = new Date();

  // Normalize both ends to UTC dates because Zoom's from/to parameters
  // are date-only values.
  const earliestRaw = new Date(now.getTime() - days * MS_DAY);
  const earliest = new Date(Date.UTC(
    earliestRaw.getUTCFullYear(),
    earliestRaw.getUTCMonth(),
    earliestRaw.getUTCDate(),
  ));

  let windowEnd = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  ));

  const day = (d) => d.toISOString().slice(0, 10);

  // Production: query the whole Zoom account, not only /users/me.
  //
  // The test harness uses a local ZOOM_API_BASE whose existing fixture
  // models /users/me/recordings, so keep that path only for mocked tests.
  const recordingsPath = process.env.ZOOM_API_BASE
    ? '/users/me/recordings'
    : `/accounts/${encodeURIComponent(config.zoom.accountId)}/recordings`;

  console.log(
    process.env.ZOOM_API_BASE
      ? 'Zoom recording source: mocked user endpoint'
      : 'Zoom recording source: ACCOUNT-WIDE',
  );

  // UUID uniquely identifies a particular meeting instance.
  // A Map also protects us against any overlap/duplicate returned by Zoom.
  const meetingsByUuid = new Map();

  let windows = 0;
  let rawResults = 0;

  // Never ask Zoom for the entire history in one giant request.
  // Walk backwards in 30-calendar-day windows.
  while (windowEnd.getTime() >= earliest.getTime()) {
    const proposedStart =
      windowEnd.getTime() - (29 * MS_DAY);

    const windowStart = new Date(
      Math.max(earliest.getTime(), proposedStart),
    );

    const from = day(windowStart);
    const to = day(windowEnd);

    let pageToken = '';
    let windowResults = 0;
    let pages = 0;

    do {
      const qs = new URLSearchParams({
        from,
        to,
        page_size: '300',
      });

      // Zoom requires all the other query parameters to remain unchanged
      // while following next_page_token.
      if (pageToken) {
        qs.set('next_page_token', pageToken);
      }

      const res = await zoomFetch(`${recordingsPath}?${qs}`);
      const json = await res.json();

      pages += 1;

      for (const meeting of json.meetings || []) {
        rawResults += 1;
        windowResults += 1;

        const key =
          meeting.uuid ||
          `${meeting.id || 'unknown'}:${meeting.start_time || 'unknown'}`;

        meetingsByUuid.set(key, meeting);
      }

      pageToken = json.next_page_token || '';
    } while (pageToken);

    windows += 1;

    console.log(
      `  Zoom ${from} → ${to}: ${windowResults} recording(s), ${pages} page(s)`,
    );

    // Previous window ends the day before this one started.
    windowEnd = new Date(windowStart.getTime() - MS_DAY);
  }

  const meetings = [...meetingsByUuid.values()].sort((a, b) => {
    const ta = Date.parse(a.start_time || '') || 0;
    const tb = Date.parse(b.start_time || '') || 0;
    return ta - tb;
  });

  console.log(
    `Zoom enumeration complete: ${windows} window(s), ` +
    `${rawResults} raw result(s), ${meetings.length} unique recording(s).`,
  );

  return meetings;
}

/**
 * Streams a recording file to disk while hashing it, so nothing large is ever
 * held in memory. Returns the MD5 and byte count actually received, which is
 * what later gets compared against Drive.
 */
export async function downloadRecordingFile(file, destPath) {
  const token = await zoomToken();
  const res = await fetch(file.download_url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'follow',
  });
  if (!res.ok) {
    throw new Error(`Download failed (${res.status}) for ${file.file_type}: ${await res.text()}`);
  }

  const hash = createHash('md5');
  let bytes = 0;
  const tap = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      bytes += chunk.length;
      cb(null, chunk);
    },
  });

  await pipeline(Readable.fromWeb(res.body), tap, createWriteStream(destPath));
  return { md5: hash.digest('hex'), bytes };
}

/** Moves a meeting's recordings to the Zoom trash (recoverable for 30 days). */
export async function trashRecording(meetingUuid) {
  await zoomFetch(`/meetings/${encodeMeetingUuid(meetingUuid)}/recordings?action=trash`, {
    method: 'DELETE',
  });
}
