/**
 * Reconciles what Zoom holds against what Drive holds, and says plainly which
 * recordings are not safely backed up.
 *
 * This exists because "the run said success" is not the same as "every lecture
 * is in Drive". It walks the archive from the Drive side rather than trusting
 * the appProperties index the sync relies on, so it can catch the case where a
 * folder exists but the sync can no longer recognise it.
 */
import '../src/public-logs.js';
import { config, assertConfig } from '../src/config.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { listRecordings, downloadRecordingFile } from '../src/zoom.js';
import {
  driveToken,
  ensureRootFolder,
  listChildren,
  getStorageQuota,
  findTrashedLectureFolders,
} from '../src/drive.js';
import { assignNames } from '../src/naming.js';

const gb = (n) => (Number(n) / 1024 ** 3).toFixed(2);
const mb = (n) => (Number(n) / 1024 ** 2).toFixed(1);

function localDate(iso) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: config.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(iso));
}

async function main() {
  assertConfig();
  await driveToken();

  const quota = await getStorageQuota();
  console.log(`Drive account : ${quota.email}`);
  console.log(
    quota.unlimited
      ? 'Drive storage : unlimited'
      : `Drive storage : ${gb(quota.usage)} / ${gb(quota.limit)} GB (${gb(quota.free)} GB free)`,
  );

  const root = config.google.rootFolderId
    ? { id: config.google.rootFolderId, name: '(configured)' }
    : await ensureRootFolder(config.google.rootFolderName);
  console.log(`Drive root    : ${root.name} — https://drive.google.com/drive/folders/${root.id}`);

  // Walk root → year → dated folder, from the tree rather than the search
  // index, so a folder whose appProperties went missing still shows up here.
  const years = (await listChildren(root.id)).filter((f) => /^\d{4}$/.test(f.name));
  const folders = [];
  for (const year of years.sort((a, b) => a.name.localeCompare(b.name))) {
    for (const dated of await listChildren(year.id)) {
      folders.push({ year: year.name, ...dated, files: await listChildren(dated.id) });
    }
  }

  console.log(`\nDrive archive : ${years.length} year folder(s), ${folders.length} lecture folder(s)`);
  for (const y of years) {
    const n = folders.filter((f) => f.year === y.name).length;
    console.log(`  ${y.name}: ${n} lecture(s)`);
  }

  let checked = 0, legacy = 0, errors = 0;
  for (const folder of folders) {
    const names = new Set();
    if (!folder.files.length || !folder.name.includes(folder.year)) {
      console.log('Check folder:', folder.name, folder.files.length);
      errors++;
    }
    for (const f of folder.files) {
      const { srcSize, srcMd5 } = f.appProperties || {};
      if (names.has(f.name) || !Number(f.size) || (srcSize && Number(srcSize) !== Number(f.size)) ||
          (srcMd5 && srcMd5 !== f.md5Checksum)) {
        console.log('Check file:', folder.name, f.name);
        errors++;
      } else if (srcMd5) checked++;
      else legacy++;
      names.add(f.name);
    }
  }
  console.log('Archive checksums matched:', checked, 'without baseline:', legacy, 'issues:', errors);
  const byUuid = new Map();
  const noUuid = [];
  const notDone = [];
  for (const f of folders) {
    const uuid = f.appProperties?.zoomUuid;
    if (f.appProperties?.revisionOf) continue;
    if (byUuid.has(uuid)) errors++;
    if (!uuid) noUuid.push(f);
    else byUuid.set(uuid, f);
    if (uuid && f.appProperties?.status !== 'done' && f.appProperties?.status !== 'reaped') {
      notDone.push(f);
    }
  }

  const trashed = await findTrashedLectureFolders();
  const trashedByUuid = new Map(trashed.map((f) => [f.appProperties.zoomUuid, f]));
  if (trashed.length) {
    console.log(`\n🗑  ${trashed.length} lecture folder(s) sitting in the Drive trash`);
  }

  const meetings = await listRecordings(config.lookbackDays);
  console.log(`\nZoom cloud    : ${meetings.length} recording(s)\n`);
  console.log('─'.repeat(60));

  const missing = [];
  const incomplete = [];

  for (const m of meetings) {
    const original = byUuid.get(m.uuid);
    const revisionId = original?.appProperties?.revisionId;
    const folder = revisionId ? folders.find(f => f.id === revisionId &&
      f.appProperties?.revisionOf === original.id && f.year === original.year) : original;
    const expected = assignNames(m);

    if (!folder) {
      missing.push({ meeting: m, expected });
      continue;
    }
    const present = new Map(folder.files.map((f) => [f.name, f]));
    const gaps = expected.filter((e) => {
      const got = present.get(e.name);
      return !got || Number(got.size) !== Number(e.file.file_size);
    });
    if (!expected.length || expected.length !== m.recording_files.length) {
      console.log('Zoom files not ready:', folder.name);
      errors++;
    }
    for (const e of expected) {
      if (gaps.includes(e)) continue;
      const path = join(tmpdir(), randomUUID());
      try {
        const { bytes, md5 } = await downloadRecordingFile(e.file, path);
        if (bytes !== Number(e.file.file_size) || md5 !== present.get(e.name).md5Checksum) {
          gaps.push(e);
        } else console.log('Zoom and Drive MD5 match:', folder.name, e.name);
      } finally {
        await rm(path, { force: true });
      }
    }
    if (gaps.length) incomplete.push({ meeting: m, folder, gaps });
  }

  // ---- the answer ---------------------------------------------------------

  if (!errors && !missing.length && !incomplete.length) {
    console.log(`✅ All ${meetings.length} Zoom recordings are fully backed up in Drive.`);
  }

  if (missing.length) {
    console.log(`\n❌ ${missing.length} recording(s) NOT recognised as backed up:\n`);
    for (const { meeting, expected } of missing) {
      const total = expected.reduce((s, e) => s + Number(e.file.file_size), 0);
      console.log(`  ${localDate(meeting.start_time)} — ${meeting.topic}`);
      console.log(`    uuid ${meeting.uuid}`);
      console.log(`    ${expected.length} file(s), ${mb(total)} MB`);

      const inTrash = trashedByUuid.get(meeting.uuid);
      if (inTrash) {
        console.log(
          `    🗑 CAUSE: its Drive folder "${inTrash.name}" is in the trash` +
            `${inTrash.explicitlyTrashed ? ' (deleted by hand)' : ''}. ` +
            'Restore it, or let the next run re-transfer from Zoom.',
        );
      }
      // A folder of the right name existing here means the sync lost its
      // appProperties, not that the files were never uploaded.
      const sameName = folders.filter((f) => f.name.startsWith(localDate(meeting.start_time).split('-').reverse().map(Number).join('.')));
      if (sameName.length) {
        console.log(`    ⚠ a folder for that date already exists: ${sameName.map((f) => `${f.name} [${f.files.length} files, status=${f.appProperties?.status ?? 'NONE'}, uuid=${f.appProperties?.zoomUuid ? 'set' : 'MISSING'}]`).join(', ')}`);
      }
    }
  }

  if (incomplete.length) {
    console.log(`\n⚠️  ${incomplete.length} folder(s) missing files:\n`);
    for (const { meeting, folder, gaps } of incomplete) {
      console.log(`  ${folder.name} — ${meeting.topic}`);
      for (const g of gaps) console.log(`    missing or mismatched: ${g.name} (${mb(g.file.file_size)} MB)`);
    }
  }

  if (noUuid.length) {
    console.log(`\n⚠️  ${noUuid.length} Drive folder(s) with no zoomUuid — the sync cannot match these:\n`);
    for (const f of noUuid) {
      console.log(`  ${f.year}/${f.name} — ${f.files.length} file(s), appProperties: ${JSON.stringify(f.appProperties ?? {})}`);
    }
  }

  if (notDone.length) {
    console.log(`\n⚠️  ${notDone.length} folder(s) stuck mid-transfer:\n`);
    for (const f of notDone) {
      console.log(`  ${f.year}/${f.name} — status=${f.appProperties?.status}`);
    }
  }

  // ---- quarantine ledger --------------------------------------------------
  const now = Date.now();
  const held = folders
    .filter((f) => f.appProperties?.status === 'done')
    .map((f) => {
      const v = f.appProperties.verifiedAt;
      const days = v ? (now - Date.parse(v)) / 86_400_000 : null;
      return { name: f.name, days, eligible: days !== null && days >= config.quarantineDays };
    });
  const noClock = held.filter((h) => h.days === null).length;
  const eligible = held.filter((h) => h.eligible).length;

  console.log(`\n${'─'.repeat(60)}`);
  console.log(`Quarantine    : ${config.quarantineDays}-day hold, deletion ${config.deleteFromZoom ? 'ENABLED' : 'disabled'}`);
  console.log(`  ${held.length} backed up | ${eligible} past the hold | ${noClock} with no clock yet`);
  console.log(`  reaped already: ${folders.filter((f) => f.appProperties?.status === 'reaped').length}`);

  if (missing.length || incomplete.length || noUuid.length || errors || notDone.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
