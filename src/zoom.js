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
  const now = new Date();
  const from = new Date(now.getTime() - days * 86_400_000);
  const day = (d) => d.toISOString().slice(0, 10);

  const meetings = [];
  let pageToken = '';
  do {
    const qs = new URLSearchParams({
      from: day(from),
      to: day(now),
      page_size: '300',
    });
    if (pageToken) qs.set('next_page_token', pageToken);

    const res = await zoomFetch(`/users/me/recordings?${qs}`);
    const json = await res.json();
    meetings.push(...(json.meetings || []));
    pageToken = json.next_page_token || '';
  } while (pageToken);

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
