import { open } from 'node:fs/promises';
import { config } from './config.js';

// Overridable so the test harness can point them at a local mock server.
const GAPI = process.env.GOOGLE_API_BASE || 'https://www.googleapis.com';
const OAUTH = process.env.GOOGLE_OAUTH_BASE || 'https://oauth2.googleapis.com';

const FILES = `${GAPI}/drive/v3/files`;
const UPLOAD = `${GAPI}/upload/drive/v3/files`;
const FOLDER_MIME = 'application/vnd.google-apps.folder';

// Google requires resumable chunks to be a multiple of 256 KiB.
const CHUNK_SIZE = 32 * 1024 * 1024;

let tokenCache = { value: null, expiresAt: 0 };

export async function driveToken() {
  if (tokenCache.value && Date.now() < tokenCache.expiresAt - 60_000) {
    return tokenCache.value;
  }
  const res = await fetch(`${OAUTH}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      refresh_token: config.google.refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) {
    throw new Error(
      `Google token refresh failed (${res.status}): ${await res.text()}\n` +
        'If this says invalid_grant, the refresh token was revoked — run `npm run auth` again.',
    );
  }
  const json = await res.json();
  tokenCache = {
    value: json.access_token,
    expiresAt: Date.now() + json.expires_in * 1000,
  };
  return tokenCache.value;
}

async function driveFetch(url, init = {}) {
  const token = await driveToken();
  const res = await fetch(url, {
    ...init,
    headers: {
      ...init.headers,
      Authorization: `Bearer ${token}`,
    },
  });
  if (!res.ok) {
    throw new Error(`Drive ${init.method || 'GET'} failed (${res.status}): ${await res.text()}`);
  }
  return res;
}

const escapeQuery = (value) => String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

/**
 * The Drive folder itself is the state store: each lecture folder carries the
 * Zoom meeting UUID in appProperties, so a re-run recognises what it already
 * moved without any external database.
 */
export async function findFolderByZoomUuid(uuid) {
  const q =
    `mimeType='${FOLDER_MIME}' and trashed=false and ` +
    `appProperties has { key='zoomUuid' and value='${escapeQuery(uuid)}' }`;
  const qs = new URLSearchParams({
    q,
    fields: 'files(id,name,appProperties,webViewLink)',
    pageSize: '10',
  });
  const res = await driveFetch(`${FILES}?${qs}`);
  const json = await res.json();
  return json.files?.[0] || null;
}

export async function createFolder(name, parentId, appProperties = {}) {
  const res = await driveFetch(`${FILES}?fields=id,name,webViewLink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      mimeType: FOLDER_MIME,
      ...(parentId ? { parents: [parentId] } : {}),
      appProperties,
    }),
  });
  return res.json();
}

/**
 * The drive.file scope grants access only to files this app created, so a
 * folder you made by hand in Drive is invisible to it and naming one as the
 * parent fails. The app therefore creates and owns its own root folder. You
 * can rename it or drag it anywhere in Drive afterwards — the ID is what the
 * app tracks, not the location.
 */
export async function ensureRootFolder(name) {
  const q =
    `mimeType='${FOLDER_MIME}' and trashed=false and ` +
    "appProperties has { key='zoomToDriveRoot' and value='1' }";
  const qs = new URLSearchParams({ q, fields: 'files(id,name)', pageSize: '5' });
  const res = await driveFetch(`${FILES}?${qs}`);
  const found = (await res.json()).files?.[0];
  if (found) return found;

  return createFolder(name, null, { zoomToDriveRoot: '1' });
}

/** One folder per calendar year under the root, created the first time that year appears. */
export async function ensureYearFolder(rootId, year) {
  const q =
    `mimeType='${FOLDER_MIME}' and trashed=false and ` +
    `'${escapeQuery(rootId)}' in parents and ` +
    `appProperties has { key='zoomToDriveYear' and value='${escapeQuery(year)}' }`;
  const qs = new URLSearchParams({ q, fields: 'files(id,name)', pageSize: '5' });
  const res = await driveFetch(`${FILES}?${qs}`);
  const found = (await res.json()).files?.[0];
  if (found) return found;

  return createFolder(year, rootId, { zoomToDriveYear: year });
}

/** Every lecture folder in a given lifecycle state: 'uploading', 'done', 'reaped'. */
export async function findFoldersByStatus(status) {
  const q =
    `mimeType='${FOLDER_MIME}' and trashed=false and ` +
    `appProperties has { key='status' and value='${escapeQuery(status)}' }`;
  const out = [];
  let pageToken = '';
  do {
    const qs = new URLSearchParams({
      q,
      fields: 'nextPageToken, files(id,name,appProperties,parents,trashed)',
      pageSize: '200',
    });
    if (pageToken) qs.set('pageToken', pageToken);
    const res = await driveFetch(`${FILES}?${qs}`);
    const json = await res.json();
    out.push(...(json.files || []));
    pageToken = json.nextPageToken || '';
  } while (pageToken);
  return out;
}

/**
 * Lecture folders sitting in the Drive trash. A trashed backup is invisible to
 * every other query here, so from the sync's point of view the lecture simply
 * stopped being backed up — worth naming explicitly rather than reporting as
 * a mystery.
 */
export async function findTrashedLectureFolders() {
  const q = `mimeType='${FOLDER_MIME}' and trashed=true`;
  const qs = new URLSearchParams({
    q,
    fields: 'files(id,name,appProperties,explicitlyTrashed)',
    pageSize: '200',
  });
  const res = await driveFetch(`${FILES}?${qs}`);
  const json = await res.json();
  return (json.files || []).filter((f) => f.appProperties?.zoomUuid);
}

export async function findFolderByName(parentId, name) {
  const q =
    `mimeType='${FOLDER_MIME}' and trashed=false and ` +
    `'${escapeQuery(parentId)}' in parents and name='${escapeQuery(name)}'`;
  const qs = new URLSearchParams({ q, fields: 'files(id,name)', pageSize: '5' });
  const res = await driveFetch(`${FILES}?${qs}`);
  return (await res.json()).files?.[0] || null;
}

export async function updateAppProperties(fileId, appProperties) {
  await driveFetch(`${FILES}/${fileId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appProperties }),
  });
}

export async function listChildren(folderId) {
  const qs = new URLSearchParams({
    q: `'${escapeQuery(folderId)}' in parents and trashed=false`,
    fields: 'nextPageToken,files(id,name,size,md5Checksum,appProperties)',
    pageSize: '200',
  });
  const files = [];
  for (;;) {
    const res = await driveFetch(`${FILES}?${qs}`);
    const json = await res.json();
    files.push(...(json.files || []));
    if (!json.nextPageToken) return files;
    qs.set('pageToken', json.nextPageToken);
  }
}

export async function getFile(fileId, fields = 'id,name,size,md5Checksum,webViewLink') {
  const res = await driveFetch(`${FILES}/${fileId}?fields=${encodeURIComponent(fields)}`);
  return res.json();
}

/** Drive storage headroom. A full Drive fails every upload from then on. */
export async function getStorageQuota() {
  const res = await driveFetch(`${GAPI}/drive/v3/about?fields=storageQuota,user(emailAddress)`);
  const json = await res.json();
  const q = json.storageQuota || {};
  const limit = Number(q.limit || 0);
  const usage = Number(q.usage || 0);
  return {
    email: json.user?.emailAddress || '',
    limit,
    usage,
    free: limit ? limit - usage : Infinity,
    percentUsed: limit ? (usage / limit) * 100 : 0,
    unlimited: !limit,
  };
}

export async function deleteFile(fileId) {
  await driveFetch(`${FILES}/${fileId}`, { method: 'DELETE' });
}

export async function shareAnyoneReader(fileId) {
  await driveFetch(`${FILES}/${fileId}/permissions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'reader', type: 'anyone' }),
  });
}

/**
 * Resumable upload in fixed chunks. Uploading a gigabyte in one request means
 * a single network blip loses the whole transfer; chunks let a failure retry
 * from where Google says it actually stopped.
 */
export async function uploadFile({ localPath, name, parentId, mimeType, size, appProperties }) {
  if (size === 0) throw new Error(`Refusing to upload a zero-byte file: ${name}`);

  const token = await driveToken();
  const init = await fetch(`${UPLOAD}?uploadType=resumable&fields=id,name,size,md5Checksum`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType,
      'X-Upload-Content-Length': String(size),
    },
    body: JSON.stringify({ name, parents: [parentId], ...(appProperties ? { appProperties } : {}) }),
  });
  if (!init.ok) {
    throw new Error(`Upload session failed (${init.status}): ${await init.text()}`);
  }
  const sessionUri = init.headers.get('location');
  if (!sessionUri) throw new Error('Drive did not return an upload session URI');

  const handle = await open(localPath, 'r');
  try {
    let offset = 0;
    let attempts = 0;

    while (offset < size) {
      const length = Math.min(CHUNK_SIZE, size - offset);
      const buffer = Buffer.allocUnsafe(length);
      await handle.read(buffer, 0, length, offset);

      let res;
      try {
        res = await fetch(sessionUri, {
          method: 'PUT',
          headers: {
            'Content-Length': String(length),
            'Content-Range': `bytes ${offset}-${offset + length - 1}/${size}`,
          },
          body: buffer,
        });
      } catch (err) {
        if (++attempts > 4) throw err;
        await new Promise((r) => setTimeout(r, 2000 * attempts));
        offset = await queryUploadOffset(sessionUri, size, offset);
        continue;
      }

      if (res.status === 308) {
        // Google acknowledges partial receipt via the Range header.
        const range = res.headers.get('range');
        offset = range ? Number(range.split('-').pop()) + 1 : offset + length;
        attempts = 0;
        continue;
      }
      if (res.ok) return res.json();

      if (res.status >= 500 && ++attempts <= 4) {
        await new Promise((r) => setTimeout(r, 2000 * attempts));
        offset = await queryUploadOffset(sessionUri, size, offset);
        continue;
      }
      throw new Error(`Chunk upload failed (${res.status}): ${await res.text()}`);
    }
  } finally {
    await handle.close();
  }

  throw new Error(`Upload of ${name} ended without a completion response`);
}

/** Asks Google how many bytes of the session it actually holds. */
async function queryUploadOffset(sessionUri, size, fallback) {
  try {
    const res = await fetch(sessionUri, {
      method: 'PUT',
      headers: { 'Content-Length': '0', 'Content-Range': `bytes */${size}` },
    });
    if (res.status === 308) {
      const range = res.headers.get('range');
      return range ? Number(range.split('-').pop()) + 1 : 0;
    }
  } catch {
    // fall through to the caller's last known offset
  }
  return fallback;
}
