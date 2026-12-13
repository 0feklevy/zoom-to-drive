/**
 * End-to-end test against local mocks of the Zoom and Google APIs.
 *
 *   node test/e2e.test.js
 *
 * Exercises the parts most likely to break silently: chunked resumable upload
 * (including a forced mid-transfer failure), MD5 verification, the refusal to
 * delete from Zoom when verification fails, and resume-after-partial-run.
 */
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// A 70 MB video forces three chunks through the 32 MB resumable path.
const VIDEO = randomBytes(70 * 1024 * 1024);
const AUDIO = randomBytes(3 * 1024 * 1024);
const TRANSCRIPT = Buffer.from('WEBVTT\n\n00:00.000 --> 00:05.000\nשלום לכולם\n', 'utf8');

const md5 = (buf) => createHash('md5').update(buf).digest('hex');

const BLOBS = {
  'rec-video': { body: VIDEO, type: 'MP4', ext: 'MP4', recording_type: 'shared_screen_with_speaker_view' },
  'rec-audio': { body: AUDIO, type: 'M4A', ext: 'M4A', recording_type: 'audio_only' },
  'rec-vtt': { body: TRANSCRIPT, type: 'TRANSCRIPT', ext: 'VTT', recording_type: 'audio_transcript' },
};

function makeState() {
  return {
    files: new Map(), // id -> {name, parents, appProperties, mimeType, bytes}
    uploads: new Map(), // sessionId -> {name, parents, size, chunks: []}
    permissions: [],
    trashedMeetings: [],
    nextId: 1,
    // Fail the first PUT of the video to prove the retry path recovers.
    injectUploadFailure: false,
    failuresInjected: 0,
    corruptUploads: false,
  };
}

function makeMeeting({ uuid, id, topic, start_time, only }) {
  const wanted = only || Object.keys(BLOBS);
  return {
    uuid,
    id,
    topic,
    start_time,
    duration: 92,
    recording_files: wanted.map((key) => {
      const b = BLOBS[key];
      return {
        id: key,
        file_type: b.type,
        file_extension: b.ext,
        recording_type: b.recording_type,
        file_size: b.body.length,
        status: 'completed',
        download_url: `${process.env.MOCK_BASE}/download/${key}`,
      };
    }),
  };
}

// 18:30 UTC is 21:30 in Jerusalem — same day, so this files under 14.8.2026.
const DEFAULT_MEETING = () =>
  makeMeeting({
    uuid: '/abc123==//xyz', // the slash-heavy shape that needs double-encoding
    id: 987654321,
    topic: 'מבוא לפיזיקה — שיעור 4',
    start_time: '2026-08-14T18:30:00Z',
  });

// Built at request time, not setup time: download_url embeds MOCK_BASE, which
// is not known until the mock server has bound a port.
function meetingPayload(state) {
  if (!state.meetings) return { meetings: [DEFAULT_MEETING()] };
  return { meetings: typeof state.meetings === 'function' ? state.meetings() : state.meetings };
}

function startMock(state) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, process.env.MOCK_BASE);
    const p = url.pathname;
    const send = (code, obj, headers = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
      res.end(obj === undefined ? '' : JSON.stringify(obj));
    };

    // ---- Zoom ----
    if (p === '/zoom-oauth/oauth/token') {
      const auth = req.headers.authorization || '';
      assert.ok(auth.startsWith('Basic '), 'Zoom token call must use Basic auth');
      return send(200, { access_token: 'zoom-token', expires_in: 3600 });
    }
    if (p === '/zoom/users/me/recordings') {
      assert.equal(req.headers.authorization, 'Bearer zoom-token');
      return send(200, meetingPayload(state));
    }
    if (p.startsWith('/download/')) {
      assert.equal(req.headers.authorization, 'Bearer zoom-token');
      const blob = BLOBS[p.split('/').pop()];
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': blob.body.length });
      return res.end(blob.body);
    }
    if (p.startsWith('/zoom/meetings/') && p.endsWith('/recordings') && req.method === 'DELETE') {
      assert.equal(url.searchParams.get('action'), 'trash', 'must trash, never hard-delete');
      state.trashedMeetings.push(decodeURIComponent(p.split('/')[3]));
      return send(204);
    }

    if (p === '/drive/v3/about') {
      return send(200, {
        user: { emailAddress: 'awescience2025@example.com' },
        storageQuota: state.quota || { limit: String(15 * 1024 ** 3), usage: String(2 * 1024 ** 3) },
      });
    }

    // ---- Google OAuth ----
    if (p === '/google-oauth/token') {
      const body = await readBody(req);
      assert.match(body.toString(), /grant_type=refresh_token/);
      return send(200, { access_token: 'drive-token', expires_in: 3600 });
    }

    // ---- Drive: resumable upload ----
    if (p === '/upload/drive/v3/files' && req.method === 'POST') {
      assert.equal(req.headers.authorization, 'Bearer drive-token');
      assert.equal(url.searchParams.get('uploadType'), 'resumable');
      const meta = JSON.parse((await readBody(req)).toString());
      const sessionId = `s${state.nextId++}`;
      state.uploads.set(sessionId, {
        ...meta,
        size: Number(req.headers['x-upload-content-length']),
        received: Buffer.alloc(0),
      });
      return send(200, undefined, { Location: `${process.env.MOCK_BASE}/upload-session/${sessionId}` });
    }
    if (p.startsWith('/upload-session/') && req.method === 'PUT') {
      const session = state.uploads.get(p.split('/').pop());
      const range = req.headers['content-range'] || '';
      const body = await readBody(req);

      if (range.startsWith('bytes */')) {
        // status query
        return send(308, undefined, { Range: `bytes=0-${session.received.length - 1}` });
      }

      if (state.injectUploadFailure && state.failuresInjected === 0 && session.received.length > 0) {
        state.failuresInjected++;
        res.writeHead(503).end('injected failure');
        return;
      }

      const [start] = range.replace('bytes ', '').split('-').map(Number);
      assert.equal(start, session.received.length, `chunk arrived at ${start}, expected ${session.received.length}`);
      session.received = Buffer.concat([session.received, body]);

      if (session.received.length < session.size) {
        return send(308, undefined, { Range: `bytes=0-${session.received.length - 1}` });
      }

      const id = `f${state.nextId++}`;
      const stored = state.corruptUploads ? Buffer.concat([session.received, Buffer.from('x')]) : session.received;
      state.files.set(id, {
        id,
        name: session.name,
        parents: session.parents,
        appProperties: session.appProperties,
        bytes: stored,
      });
      return send(200, { id, name: session.name, size: String(stored.length), md5Checksum: md5(stored) });
    }

    // ---- Drive: metadata ----
    if (p === '/drive/v3/files' && req.method === 'POST') {
      const meta = JSON.parse((await readBody(req)).toString());
      const id = `f${state.nextId++}`;
      state.files.set(id, { id, ...meta, bytes: null });
      return send(200, { id, name: meta.name, webViewLink: `https://drive.google.com/drive/folders/${id}` });
    }
    if (p === '/drive/v3/files' && req.method === 'GET') {
      // Mirrors how the real Drive query language applies every clause. The
      // leading (?:^|\s) matters: without it, '…' in parents happily matches
      // the text between two unrelated quoted values.
      const q = url.searchParams.get('q') || '';
      const unescapeQ = (s) => s.replace(/\\'/g, "'").replace(/\\\\/g, '\\');
      let files = [...state.files.values()];

      const prop = q.match(/key='([^']*)' and value='((?:[^'\\]|\\.)*)'/);
      if (prop) {
        files = files.filter((f) => f.appProperties?.[unescapeQ(prop[1])] === unescapeQ(prop[2]));
      }

      const parent = q.match(/(?:^|\s)'((?:[^'\\]|\\.)*)'\s+in\s+parents/);
      if (parent) {
        files = files.filter((f) => (f.parents || []).includes(unescapeQ(parent[1])));
      }

      const byName = q.match(/(?:^|\s)name\s*=\s*'((?:[^'\\]|\\.)*)'/);
      if (byName) files = files.filter((f) => f.name === unescapeQ(byName[1]));

      const byMime = q.match(/mimeType\s*=\s*'([^']*)'/);
      if (byMime) files = files.filter((f) => f.mimeType === byMime[1]);
      return send(200, {
        files: files.map((f) => ({
          id: f.id,
          name: f.name,
          appProperties: f.appProperties,
          size: f.bytes ? String(f.bytes.length) : undefined,
          md5Checksum: f.bytes ? md5(f.bytes) : undefined,
        })),
      });
    }
    if (p.match(/^\/drive\/v3\/files\/[^/]+$/) && req.method === 'DELETE') {
      state.files.delete(p.split('/').pop());
      state.driveDeletes = (state.driveDeletes || 0) + 1;
      return send(204);
    }
    if (p.match(/^\/drive\/v3\/files\/[^/]+$/) && req.method === 'PATCH') {
      const f = state.files.get(p.split('/').pop());
      const body = JSON.parse((await readBody(req)).toString());
      // Drive merges appProperties on patch rather than replacing the map;
      // getting this wrong here would hide a real bug in the reaper.
      const { appProperties, ...rest } = body;
      Object.assign(f, rest);
      if (appProperties) f.appProperties = { ...f.appProperties, ...appProperties };
      return send(200, { id: f.id });
    }
    if (p.match(/^\/drive\/v3\/files\/[^/]+$/) && req.method === 'GET') {
      const f = state.files.get(p.split('/').pop());
      if (!f) return send(404, { error: 'not found' });
      return send(200, {
        id: f.id,
        name: f.name,
        trashed: Boolean(f.trashed),
        parents: f.parents,
        appProperties: f.appProperties,
        size: f.bytes ? String(f.bytes.length) : undefined,
        md5Checksum: f.bytes ? md5(f.bytes) : undefined,
      });
    }
    if (p.match(/^\/drive\/v3\/files\/[^/]+\/permissions$/) && req.method === 'POST') {
      state.permissions.push({ fileId: p.split('/')[4], ...JSON.parse((await readBody(req)).toString()) });
      return send(200, { id: 'perm1' });
    }

    // ---- CallMeBot ----
    if (p === '/whatsapp.php') {
      state.whatsapp = url.searchParams.get('text');
      res.writeHead(200).end('Message queued');
      return;
    }

    res.writeHead(500).end(`unhandled: ${req.method} ${p}`);
  });

  return new Promise((resolve) => server.listen(0, () => resolve(server)));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function runSync(base, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['src/sync.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        MOCK_BASE: base,
        ZOOM_API_BASE: `${base}/zoom`,
        ZOOM_OAUTH_BASE: `${base}/zoom-oauth`,
        GOOGLE_API_BASE: base,
        GOOGLE_OAUTH_BASE: `${base}/google-oauth`,
        CALLMEBOT_BASE: base,
        ZOOM_ACCOUNT_ID: 'acct',
        ZOOM_CLIENT_ID: 'cid',
        ZOOM_CLIENT_SECRET: 'csecret',
        GOOGLE_CLIENT_ID: 'gcid',
        GOOGLE_CLIENT_SECRET: 'gsecret',
        GOOGLE_REFRESH_TOKEN: 'grefresh',
        CALLMEBOT_PHONE: '+972500000000',
        CALLMEBOT_APIKEY: 'key',
        TIMEZONE: 'Asia/Jerusalem',
        ...extraEnv,
      },
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => {
      if (process.env.DEBUG) console.log(`\n--- sync exited ${code} ---\n${out}---\n`);
      resolve({ code, out });
    });
  });
}

// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ✗ ${name}\n      ${err.message.split('\n')[0]}`);
    failed++;
  }
}

const scenarios = [];

scenarios.push(async () => {
  console.log('\nHappy path — transfer, verify, notify, delete');
  const state = makeState();
  process.env.MOCK_BASE = 'http://placeholder';
  const server = await startMock(state);
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.MOCK_BASE = base;
  const { code, out } = await runSync(base, { DELETE_FROM_ZOOM: 'true', SHARE_FOLDER: 'true' });
  server.close();

  await test('exits 0', () => assert.equal(code, 0, out));
  await test('built Zoom recordings / 2026 / 14.8.2026', () => {
    const root = [...state.files.values()].find((f) => f.appProperties?.zoomToDriveRoot === '1');
    const yearF = [...state.files.values()].find((f) => f.appProperties?.zoomToDriveYear);
    const dayF = [...state.files.values()].find((f) => f.appProperties?.zoomUuid);

    assert.ok(root, 'no root folder');
    assert.equal(root.name, 'Zoom recordings');
    assert.equal(root.parents, undefined, 'root must land in My Drive, not under a parent');

    assert.ok(yearF, 'no year folder');
    assert.equal(yearF.name, '2026');
    assert.deepEqual(yearF.parents, [root.id]);

    assert.ok(dayF, 'no dated folder');
    assert.equal(dayF.name, '14.8.2026');
    assert.deepEqual(dayF.parents, [yearF.id]);
  });
  await test('uploaded video, audio and transcript with clean names', () => {
    const names = [...state.files.values()].filter((f) => f.bytes).map((f) => f.name).sort();
    assert.deepEqual(names, ['audio.m4a', 'transcript.vtt', 'video.mp4']);
  });
  await test('70 MB video arrived byte-for-byte across 3 chunks', () => {
    const v = [...state.files.values()].find((f) => f.name === 'video.mp4');
    assert.equal(v.bytes.length, VIDEO.length);
    assert.equal(md5(v.bytes), md5(VIDEO));
  });
  await test('marked the folder done', () => {
    const folder = [...state.files.values()].find((f) => f.appProperties?.zoomUuid);
    assert.equal(folder.appProperties.status, 'done');
    assert.equal(folder.appProperties.zoomUuid, '/abc123==//xyz');
  });
  await test('did NOT delete from Zoom — the hold has not expired', () => {
    assert.deepEqual(state.trashedMeetings, []);
  });
  await test('started the quarantine clock', () => {
    const dayF = [...state.files.values()].find((f) => f.appProperties?.zoomUuid);
    assert.ok(dayF.appProperties.verifiedAt, 'no verifiedAt recorded');
    assert.ok(Date.now() - Date.parse(dayF.appProperties.verifiedAt) < 60_000);
  });
  await test('recorded each file\'s source MD5 for later re-checking', () => {
    const vid = [...state.files.values()].find((f) => f.name === 'video.mp4');
    assert.equal(vid.appProperties.srcMd5, md5(VIDEO));
    assert.equal(vid.appProperties.srcSize, String(VIDEO.length));
  });
  await test('shared the dated folder, not the root or the year', () => {
    const dayF = [...state.files.values()].find((f) => f.appProperties?.zoomUuid);
    assert.equal(state.permissions.length, 1);
    assert.deepEqual(state.permissions[0], {
      fileId: dayF.id,
      role: 'reader',
      type: 'anyone',
    });
  });
  await test('message is the exact wording requested', () => {
    assert.ok(state.whatsapp?.startsWith('קישור להקלטה של היום:'), state.whatsapp);
    assert.match(state.whatsapp, /https:\/\/drive\.google\.com\/drive\/folders\/\S+/);
  });
  await test('carries a one-tap wa.me share link', () => {
    const m = state.whatsapp.match(/https:\/\/wa\.me\/\?text=(\S+)/);
    assert.ok(m, `no wa.me link in: ${state.whatsapp}`);
    // The pre-composed text must be the lecture link, not the whole email.
    const decoded = decodeURIComponent(m[1]);
    assert.ok(decoded.startsWith('קישור להקלטה של היום:'), decoded);
    assert.match(decoded, /drive\.google\.com\/drive\/folders\//);
    assert.ok(!decoded.includes('wa.me'), 'share link must not nest itself');
  });
});

scenarios.push(async () => {
  console.log('\nCorrupted upload — must NOT delete from Zoom');
  const state = makeState();
  state.corruptUploads = true;
  const server = await startMock(state);
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.MOCK_BASE = base;
  const { code, out } = await runSync(base, { DELETE_FROM_ZOOM: 'true' });
  server.close();

  await test('exits non-zero so the run is visibly failed', () => assert.equal(code, 1, out));
  await test('reports a checksum mismatch', () => assert.match(out, /Checksum mismatch|Size mismatch/));
  await test('left the recording in Zoom', () => assert.deepEqual(state.trashedMeetings, []));
  await test('alerted on WhatsApp instead of sending a success link', () => {
    assert.ok(state.whatsapp, 'no alert sent');
    assert.match(state.whatsapp, /העברות נכשלו/);
    assert.ok(!state.whatsapp.includes('קישור להקלטה של היום'), state.whatsapp);
  });
});

scenarios.push(async () => {
  console.log('\nMid-upload 503 — retries and recovers');
  const state = makeState();
  state.injectUploadFailure = true;
  const server = await startMock(state);
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.MOCK_BASE = base;
  const { code, out } = await runSync(base, { DELETE_FROM_ZOOM: 'true' });
  server.close();

  await test('recovered and exited 0', () => assert.equal(code, 0, out));
  await test('a failure really was injected', () => assert.equal(state.failuresInjected, 1));
  await test('video is still byte-perfect after the retry', () => {
    const v = [...state.files.values()].find((f) => f.name === 'video.mp4');
    assert.equal(md5(v.bytes), md5(VIDEO));
  });
});

scenarios.push(async () => {
  console.log('\nSecond run over the same recording — idempotent');
  const state = makeState();
  const server = await startMock(state);
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.MOCK_BASE = base;
  await runSync(base, { DELETE_FROM_ZOOM: 'false' });
  const filesAfterFirst = state.files.size;
  const { code, out } = await runSync(base, { DELETE_FROM_ZOOM: 'false' });
  server.close();

  await test('exits 0', () => assert.equal(code, 0, out));
  await test('says it already transferred', () => assert.match(out, /already transferred/));
  await test('created no duplicate files', () => assert.equal(state.files.size, filesAfterFirst));
});

scenarios.push(async () => {
  console.log('\nRetry after a corrupt run — replaces, never duplicates');
  const state = makeState();
  state.corruptUploads = true;
  const server = await startMock(state);
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.MOCK_BASE = base;

  const first = await runSync(base, { DELETE_FROM_ZOOM: 'true' });
  state.corruptUploads = false; // the transient problem clears
  const second = await runSync(base, { DELETE_FROM_ZOOM: 'true' });
  server.close();

  await test('first run failed', () => assert.equal(first.code, 1));
  await test('second run succeeded', () => assert.equal(second.code, 0, second.out));
  await test('replaced the bad copies rather than duplicating', () => {
    const names = [...state.files.values()].filter((f) => f.bytes).map((f) => f.name).sort();
    assert.deepEqual(names, ['audio.m4a', 'transcript.vtt', 'video.mp4']);
  });
  await test('every file is byte-perfect after recovery', () => {
    const v = [...state.files.values()].find((f) => f.name === 'video.mp4');
    assert.equal(md5(v.bytes), md5(VIDEO));
  });
  await test('deleted the stale copies', () => assert.ok(state.driveDeletes > 0));
  await test('never touched Zoom — the hold is still running', () =>
    assert.deepEqual(state.trashedMeetings, []));
});

scenarios.push(async () => {
  console.log('\nDefaults — shares the link, but never deletes without opting in');
  const state = makeState();
  const server = await startMock(state);
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.MOCK_BASE = base;
  const { code, out } = await runSync(base); // no DELETE_FROM_ZOOM, no SHARE_FOLDER
  server.close();

  await test('exits 0', () => assert.equal(code, 0, out));
  await test('kept the Zoom recording', () => assert.deepEqual(state.trashedMeetings, []));
  await test('shared by default, as requested', () => assert.equal(state.permissions.length, 1));
  await test('reports that deletion is disabled', () =>
    assert.match(out, /Retention: 14-day hold, deletion disabled/));
});

// Rewinds the quarantine clock on every backed-up folder, so the reaper
// behaves as if the hold had genuinely elapsed.
function ageFolders(state, days) {
  const when = new Date(Date.now() - days * 86_400_000).toISOString();
  let n = 0;
  for (const f of state.files.values()) {
    if (f.appProperties?.status === 'done') {
      f.appProperties.verifiedAt = when;
      n++;
    }
  }
  return n;
}

scenarios.push(async () => {
  console.log('\nQuarantine — held for 14 days, then verified and deleted');
  const state = makeState();
  const server = await startMock(state);
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.MOCK_BASE = base;

  const first = await runSync(base, { DELETE_FROM_ZOOM: 'true' });
  await test('backed up but did not delete on day 0', () => {
    assert.equal(first.code, 0, first.out);
    assert.deepEqual(state.trashedMeetings, []);
  });

  // Day 13 — one day short.
  ageFolders(state, 13);
  const day13 = await runSync(base, { DELETE_FROM_ZOOM: 'true' });
  await test('still holding at day 13', () => {
    assert.equal(day13.code, 0, day13.out);
    assert.deepEqual(state.trashedMeetings, []);
    assert.match(day13.out, /1 day\(s\) left/);
  });

  // Day 15 — past the hold.
  ageFolders(state, 15);
  const day15 = await runSync(base, { DELETE_FROM_ZOOM: 'true' });
  server.close();

  await test('deleted at day 15', () => {
    assert.equal(day15.code, 0, day15.out);
    assert.equal(state.trashedMeetings.length, 1);
    assert.equal(state.trashedMeetings[0], encodeURIComponent('/abc123==//xyz'));
  });
  await test('ran every verification check before deleting', () => {
    for (const expected of [
      /✓ folder exists in Drive/,
      /✓ Zoom still lists the recording/,
      /✓ file count/,
      /✓ every Zoom file present in Drive/,
      /✓ every size matches Zoom/,
      /✓ every checksum intact/,
      /✓ deep verify: video\.mp4/,
      /✓ deep verify: audio\.m4a/,
      /✓ deep verify: transcript\.vtt/,
    ]) {
      assert.match(day15.out, expected, `missing check: ${expected}`);
    }
  });
  await test('marked the folder reaped so it is not revisited', () => {
    const dayF = [...state.files.values()].find((f) => f.appProperties?.zoomUuid);
    assert.equal(dayF.appProperties.status, 'reaped');
    assert.ok(dayF.appProperties.reapedAt);
  });
});

scenarios.push(async () => {
  console.log('\nQuarantine expired but Drive copy damaged — refuses to delete');
  const state = makeState();
  const server = await startMock(state);
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.MOCK_BASE = base;

  await runSync(base, { DELETE_FROM_ZOOM: 'true' });
  ageFolders(state, 20);

  // Someone deletes the video out of Drive during the hold.
  const vid = [...state.files.values()].find((f) => f.name === 'video.mp4');
  state.files.delete(vid.id);

  const after = await runSync(base, { DELETE_FROM_ZOOM: 'true' });
  server.close();

  await test('exits non-zero so you hear about it', () => assert.equal(after.code, 1, after.out));
  await test('refused to delete from Zoom', () => assert.deepEqual(state.trashedMeetings, []));
  await test('named the missing file', () => assert.match(after.out, /missing from Drive/));
  await test('left the folder as done, not reaped', () => {
    const dayF = [...state.files.values()].find((f) => f.appProperties?.zoomUuid);
    assert.equal(dayF.appProperties.status, 'done');
  });
});

scenarios.push(async () => {
  console.log('\nDrive copy silently corrupted during the hold — deep verify catches it');
  const state = makeState();
  const server = await startMock(state);
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.MOCK_BASE = base;

  await runSync(base, { DELETE_FROM_ZOOM: 'true' });
  ageFolders(state, 20);

  // Bit rot: same length, one byte flipped, recorded srcMd5 unchanged.
  const aud = [...state.files.values()].find((f) => f.name === 'audio.m4a');
  aud.bytes = Buffer.from(aud.bytes);
  aud.bytes[0] ^= 0xff;

  const after = await runSync(base, { DELETE_FROM_ZOOM: 'true' });
  server.close();

  await test('exits non-zero', () => assert.equal(after.code, 1, after.out));
  await test('refused to delete from Zoom', () => assert.deepEqual(state.trashedMeetings, []));
  await test('reported the checksum drift', () => assert.match(after.out, /checksum drifted/));
});

scenarios.push(async () => {
  const state = makeState();
  const server = await startMock(state);
  const base = 'http://127.0.0.1:' + server.address().port;
  process.env.MOCK_BASE = base;
  const run = () => runSync(base, { DELETE_FROM_ZOOM: 'true' });
  try {
    await run();
    ageFolders(state, 20);
    BLOBS['rec-audio'].body = AUDIO.subarray(1);
    const result = await run();
    await test('changed Zoom file creates a separate verified version and resets hold', () => {
      assert.equal(result.code, 0, result.out);
      assert.deepEqual(state.trashedMeetings, []);
      const copies = [...state.files.values()].filter(f => f.name === 'audio.m4a');
      assert.deepEqual(copies.map(f => f.bytes.length), [AUDIO.length, AUDIO.length - 1]);
    });
    await run();
    assert.deepEqual(state.trashedMeetings, []);
    ageFolders(state, 15);
    const later = await run();
    await test('deep verification follows the new copy after hold', () => {
      assert.equal(later.code, 0, later.out);
      assert.equal(state.trashedMeetings.length, 1);
    });
  } finally {
    BLOBS['rec-audio'].body = AUDIO;
    server.close();
  }
});

scenarios.push(async () => {
  console.log('\nBacklog with no verifiedAt — clock starts, nothing deleted yet');
  const state = makeState();
  const server = await startMock(state);
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.MOCK_BASE = base;

  await runSync(base, { DELETE_FROM_ZOOM: 'true' });

  // Simulate folders written by the pre-quarantine version of the code.
  let stripped = 0;
  for (const f of state.files.values()) {
    if (f.appProperties?.status === 'done') {
      delete f.appProperties.verifiedAt;
      stripped++;
    }
  }

  const after = await runSync(base, { DELETE_FROM_ZOOM: 'true' });
  server.close();

  await test('found the legacy folder', () => assert.equal(stripped, 1));
  await test('started the hold instead of deleting immediately', () => {
    assert.equal(after.code, 0, after.out);
    assert.deepEqual(state.trashedMeetings, []);
    assert.match(after.out, /hold started, eligible in 14 days/);
  });
  await test('stamped verifiedAt so the clock is now running', () => {
    const dayF = [...state.files.values()].find((f) => f.appProperties?.zoomUuid);
    assert.ok(dayF.appProperties.verifiedAt);
  });
});

scenarios.push(async () => {
  console.log('\nHealth checks — surfaces what would otherwise fail silently');
  const state = makeState();
  state.quota = { limit: String(15 * 1024 ** 3), usage: String(14.7 * 1024 ** 3) };
  // Video and audio only — the shape you get when Zoom's audio transcript
  // setting was never switched on.
  state.meetings = () => [
    makeMeeting({
      uuid: 'no-vtt',
      id: 9,
      topic: 'הרצאה בלי תמלול',
      start_time: '2026-08-14T18:30:00Z',
      only: ['rec-audio'],
    }),
  ];
  const server = await startMock(state);
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.MOCK_BASE = base;
  const { out } = await runSync(base);
  server.close();

  await test('reports Drive headroom', () => assert.match(out, /Drive storage: 14\.\d+ \/ 15\.00 GB/));
  await test('warns when Drive is nearly full', () => assert.match(out, /דרייב|מקום בדרייב/));
  await test('notices there are no transcripts', () =>
    assert.match(out, /Transcripts: none|אין תמלולים/));
  await test('states the retention posture', () =>
    assert.match(out, /Retention: 14-day hold, deletion disabled, deep verify on/));
  await test('warning reached WhatsApp, not just the log', () => {
    assert.ok(state.whatsapp?.includes('דרייב'), state.whatsapp);
  });
});

scenarios.push(async () => {
  console.log('\nTwo lectures on one day — distinct folders, no clobbering');
  const state = makeState();
  state.meetings = () => [
    makeMeeting({ uuid: 'aaa', id: 1, topic: 'בוקר', start_time: '2026-05-03T06:00:00Z', only: ['rec-vtt'] }),
    makeMeeting({ uuid: 'bbb', id: 2, topic: 'ערב', start_time: '2026-05-03T15:45:00Z', only: ['rec-vtt'] }),
  ];
  const server = await startMock(state);
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.MOCK_BASE = base;
  const { code, out } = await runSync(base, { DELETE_FROM_ZOOM: 'true' });
  server.close();

  await test('exits 0', () => assert.equal(code, 0, out));
  await test('first keeps the plain date, second gets its time', () => {
    const names = [...state.files.values()]
      .filter((f) => f.appProperties?.zoomUuid)
      .map((f) => f.name)
      .sort();
    assert.deepEqual(names, ['3.5.2026', '3.5.2026 (18:45)']);
  });
  await test('both share one 2026 folder', () => {
    const years = [...state.files.values()].filter((f) => f.appProperties?.zoomToDriveYear);
    assert.equal(years.length, 1);
    assert.equal(years[0].name, '2026');
  });
  await test('both held in Zoom, neither deleted', () =>
    assert.deepEqual(state.trashedMeetings, []));
  await test('one WhatsApp message lists both', () => {
    assert.ok(state.whatsapp?.startsWith('קישורים להקלטות:'), state.whatsapp);
    assert.ok(state.whatsapp.includes('3.5.2026'), state.whatsapp);
  });
});

scenarios.push(async () => {
  console.log('\nYear boundary — local time decides the year, not UTC');
  const state = makeState();
  state.meetings = () => [
    // 22:30 UTC on 31 Dec is 00:30 on 1 Jan in Jerusalem. Must file under 2027.
    makeMeeting({ uuid: 'nye', id: 3, topic: 'סוף שנה', start_time: '2026-12-31T22:30:00Z', only: ['rec-vtt'] }),
  ];
  const server = await startMock(state);
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.MOCK_BASE = base;
  const { code, out } = await runSync(base);
  server.close();

  await test('exits 0', () => assert.equal(code, 0, out));
  await test('created a 2027 folder, not 2026', () => {
    const years = [...state.files.values()].filter((f) => f.appProperties?.zoomToDriveYear);
    assert.deepEqual(years.map((f) => f.name), ['2027']);
  });
  await test('dated folder is 1.1.2027', () => {
    const dayF = [...state.files.values()].find((f) => f.appProperties?.zoomUuid);
    assert.equal(dayF.name, '1.1.2027');
  });
});

console.log('zoom-to-drive end-to-end tests');
for (const scenario of scenarios) await scenario();

console.log('\n' + '─'.repeat(50));
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
