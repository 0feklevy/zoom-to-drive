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

async function listAccountUsers() {
  if (process.env.ZOOM_API_BASE) {
    return [{
      id: 'me',
      email: 'mock@example.com',
      status: 'active',
    }];
  }

  const usersById = new Map();

  for (const status of ['active', 'inactive']) {
    let pageToken = '';

    do {
      const qs = new URLSearchParams({
        page_size: '300',
        status,
      });

      if (pageToken) {
        qs.set('next_page_token', pageToken);
      }

      const res = await zoomFetch(`/users?${qs}`);
      const json = await res.json();

      for (const user of json.users || []) {
        if (user.id) {
          usersById.set(user.id, user);
        }
      }

      pageToken = json.next_page_token || '';
    } while (pageToken);
  }

  const users = [...usersById.values()];

  console.log(
    `Zoom users discovered: ${users.length} account user(s).`,
  );

  for (const user of users) {
    console.log(
      `  · ${user.email || user.id} (${user.status || 'unknown'})`,
    );
  }

  return users;
}

export async function listRecordings(days) {
  const MS_DAY = 86_400_000;
  const now = new Date();

  const requestedStart = new Date(
    now.getTime() - days * MS_DAY,
  );

  const globalStart = new Date(Date.UTC(
    requestedStart.getUTCFullYear(),
    requestedStart.getUTCMonth(),
    requestedStart.getUTCDate(),
  ));

  const today = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  ));

  const day = (d) => d.toISOString().slice(0, 10);

  const users = await listAccountUsers();

  console.log(
    process.env.ZOOM_API_BASE
      ? 'Zoom recording source: mocked user endpoint'
      : 'Zoom recording source: ALL ACCOUNT USERS',
  );

  const meetingsByUuid = new Map();

  let totalWindows = 0;
  let totalPages = 0;
  let rawResults = 0;

  for (const user of users) {
    const userId = user.id;
    if (!userId) continue;

    let earliest = globalStart;

    if (user.created_at) {
      const created = new Date(user.created_at);

      if (!Number.isNaN(created.getTime())) {
        const createdDay = new Date(Date.UTC(
          created.getUTCFullYear(),
          created.getUTCMonth(),
          created.getUTCDate(),
        ));

        if (createdDay > earliest) {
          earliest = createdDay;
        }
      }
    }

    let windowEnd = new Date(today);

    console.log(
      `Scanning Zoom recordings for ${user.email || userId} ` +
      `from ${day(earliest)} to ${day(windowEnd)}`
    );

    while (windowEnd >= earliest) {
      const windowStart = new Date(
        Math.max(
          earliest.getTime(),
          windowEnd.getTime() - (29 * MS_DAY),
        ),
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

        if (pageToken) {
          qs.set('next_page_token', pageToken);
        }

        const path =
          `/users/${encodeURIComponent(userId)}/recordings?${qs}`;

        const res = await zoomFetch(path);
        const json = await res.json();

        pages += 1;
        totalPages += 1;

        for (const meeting of json.meetings || []) {
          rawResults += 1;
          windowResults += 1;

          const key =
            meeting.uuid ||
            `${meeting.id || 'unknown'}:` +
            `${meeting.start_time || 'unknown'}:` +
            `${meeting.host_id || userId}`;

          meetingsByUuid.set(key, meeting);
        }

        pageToken = json.next_page_token || '';
      } while (pageToken);

      totalWindows += 1;

      if (windowResults > 0) {
        console.log(
          `  Zoom ${from} → ${to}: ` +
          `${windowResults} recording(s), ${pages} page(s)`
        );
      }

      windowEnd = new Date(
        windowStart.getTime() - MS_DAY,
      );
    }
  }

  const meetings = [...meetingsByUuid.values()].sort((a, b) => {
    const ta = Date.parse(a.start_time || '') || 0;
    const tb = Date.parse(b.start_time || '') || 0;
    return ta - tb;
  });

  console.log(
    `Zoom enumeration complete: ` +
    `${users.length} user(s), ` +
    `${totalWindows} window(s), ` +
    `${totalPages} page(s), ` +
    `${rawResults} raw result(s), ` +
    `${meetings.length} unique recording(s).`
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
