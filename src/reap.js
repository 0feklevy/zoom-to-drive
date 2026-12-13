/**
 * Deletion is deliberately decoupled from the backup.
 *
 * A lecture is backed up and verified on the day it happens, but it is not
 * removed from Zoom until it has sat verified in Drive for a full quarantine
 * period — long enough that a bad transfer, an accidental Drive deletion, or a
 * mistake in this very code has time to surface while the original still
 * exists. When the clock finally runs out, the copy is re-checked from scratch
 * before anything is touched.
 */
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { downloadRecordingFile, trashRecording } from './zoom.js';
import { findFoldersByStatus, listChildren, updateAppProperties, getFile } from './drive.js';

const TEMP_DIR = process.env.RUNNER_TEMP || tmpdir();
const DAY_MS = 86_400_000;

const bytesToMb = (n) => (Number(n) / 1024 / 1024).toFixed(1);

function daysSince(iso) {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  return (Date.now() - then) / DAY_MS;
}

/**
 * Runs before anything is deleted. Every check must pass; the first failure
 * aborts the deletion for that lecture and leaves the Zoom copy alone.
 * Returns { ok, checks: [{name, ok, detail}] } so the log shows the reasoning.
 */
async function verifyBackup(meeting, folder, zoomFiles) {
  const checks = [];
  const record = (name, ok, detail = '') => {
    checks.push({ name, ok, detail });
    return ok;
  };

  // 1. The Drive folder is still real and still inside the archive.
  let live;
  try {
    live = await getFile(folder.id, 'id,name,trashed,parents');
  } catch (err) {
    record('folder exists in Drive', false, err.message);
    return { ok: false, checks };
  }
  if (!record('folder exists in Drive', !live.trashed, live.trashed ? 'folder is in Drive trash' : '')) {
    return { ok: false, checks };
  }
  record('folder still has a parent', Boolean(live.parents?.length));

  // 2. Zoom still lists files for this meeting; nothing to compare otherwise.
  if (!record('Zoom still lists the recording', zoomFiles.length > 0)) {
    return { ok: false, checks };
  }

  const revisionId = folder.appProperties?.revisionId;
  if (revisionId) {
    const revision = await getFile(revisionId, 'id,trashed,parents,appProperties');
    if (!record('revision present in archive', !revision.trashed &&
        revision.parents?.some(id => live.parents?.includes(id)) &&
        revision.appProperties?.revisionOf === folder.id)) return { ok: false, checks };
  }
  const children = await listChildren(revisionId || folder.id);
  const byName = new Map(children.map((f) => [f.name, f]));

  // 3. Count. Drive may legitimately hold more (older transfers), never fewer.
  record(
    `file count (${children.length} in Drive vs ${zoomFiles.length} in Zoom)`,
    children.length >= zoomFiles.length,
  );

  let allPresent = true;
  let allSized = true;
  let allHashed = true;

  for (const { name, file } of zoomFiles) {
    const stored = byName.get(name);

    // 4. Every file Zoom holds is present in Drive under the expected name.
    if (!stored) {
      allPresent = false;
      checks.push({ name: `present: ${name}`, ok: false, detail: 'missing from Drive' });
      continue;
    }

    // 5. Byte count matches what Zoom reports right now.
    const sizeOk = Number(stored.size) === Number(file.file_size);
    if (!sizeOk) {
      allSized = false;
      checks.push({
        name: `size: ${name}`,
        ok: false,
        detail: `Drive ${stored.size} vs Zoom ${file.file_size}`,
      });
    }

    // 6. Drive's checksum still matches the one recorded at upload time, so
    //    the file has not been replaced or corrupted while it sat there.
    const recorded = stored.appProperties?.srcMd5;
    if (recorded) {
      const intact = stored.md5Checksum === recorded;
      if (!intact) {
        allHashed = false;
        checks.push({ name: `unchanged since upload: ${name}`, ok: false, detail: 'checksum drifted' });
      }
    } else if (!stored.md5Checksum) {
      allHashed = false;
      checks.push({ name: `checksum available: ${name}`, ok: false, detail: 'Drive reports none' });
    }
  }

  record('every Zoom file present in Drive', allPresent);
  record('every size matches Zoom', allSized);
  record('every checksum intact', allHashed);

  if (!allPresent || !allSized || !allHashed) {
    const changed = allPresent && !allSized && allHashed &&
      Boolean(live.parents?.length) && byName.size === children.length &&
      zoomFiles.length === meeting.recording_files.length;
    return { ok: false, checks, changed };
  }

  // 7. The strong one: pull each file from Zoom again and confirm the bytes
  //    still hash to what Drive holds. Nothing else proves the two copies are
  //    identical today rather than merely identical when first uploaded.
  if (config.deepVerify) {
    for (const { name, file } of zoomFiles) {
      const stored = byName.get(name);
      const ext = name.split('.').pop();
      const tempPath = join(TEMP_DIR, `verify-${randomUUID()}.${ext}`);
      try {
        const { md5, bytes } = await downloadRecordingFile(file, tempPath);
        const same = md5 === stored.md5Checksum && bytes === Number(stored.size);
        record(
          `deep verify: ${name} (${bytesToMb(bytes)} MB)`,
          same,
          same ? '' : `Zoom ${md5}/${bytes} vs Drive ${stored.md5Checksum}/${stored.size}`,
        );
        if (!same) return { ok: false, checks };
      } catch (err) {
        record(`deep verify: ${name}`, false, err.message);
        return { ok: false, checks };
      } finally {
        await rm(tempPath, { force: true });
      }
    }
  }

  return { ok: checks.every((c) => c.ok), checks };
}

/**
 * @param meetingsByUuid  Zoom meetings from this run, keyed by uuid
 * @param assignNames     (recordingFiles) => [{name, file}], the same naming
 *                        the transfer pass used, collision suffixes included
 */
export async function reap(meetingsByUuid, assignNames, saveRevision) {
  const folders = await findFoldersByStatus('done');
  if (!folders.length) return { started: 0, waiting: 0, deleted: 0, blocked: 0 };

  const nowIso = new Date().toISOString();
  let started = 0;
  let waiting = 0;
  let deleted = 0;
  let blocked = 0;

  console.log(`\nQuarantine pass — ${folders.length} backed-up lecture(s), ${config.quarantineDays}-day hold`);

  for (const folder of folders) {
    const verifiedAt = folder.appProperties?.verifiedAt;

    // Folders backed up before quarantine existed have no clock. Start it now
    // rather than treating them as instantly expired.
    if (!verifiedAt) {
      if (!config.dryRun) {
        await updateAppProperties(folder.id, { verifiedAt: nowIso });
      }
      console.log(`  ⏳ ${folder.name} — hold started, eligible in ${config.quarantineDays} days`);
      started++;
      continue;
    }

    const age = daysSince(verifiedAt);
    if (age === null) {
      console.log(`  ⚠  ${folder.name} — unreadable verifiedAt, resetting the clock`);
      if (!config.dryRun) await updateAppProperties(folder.id, { verifiedAt: nowIso });
      started++;
      continue;
    }

    if (age < config.quarantineDays) {
      const left = Math.ceil(config.quarantineDays - age);
      console.log(`  ⏳ ${folder.name} — ${left} day(s) left`);
      waiting++;
      continue;
    }

    if (!config.deleteFromZoom) {
      console.log(`  ⏸  ${folder.name} — hold expired, but DELETE_FROM_ZOOM is off`);
      waiting++;
      continue;
    }

    if (deleted >= config.maxDeletesPerRun) {
      console.log(`  ⏭  ${folder.name} — eligible, deferred to the next run`);
      waiting++;
      continue;
    }

    const uuid = folder.appProperties?.zoomUuid;
    const meeting = uuid ? meetingsByUuid.get(uuid) : null;

    // Already gone from Zoom — nothing to delete, just close the record.
    if (!meeting) {
      console.log(`  ✓ ${folder.name} — no longer in Zoom, marking done`);
      if (!config.dryRun) {
        await updateAppProperties(folder.id, { status: 'reaped', reapedAt: nowIso });
      }
      continue;
    }

    const zoomFiles = assignNames(meeting);
    if (zoomFiles.length !== meeting.recording_files?.length) {
      console.log('Incomplete Zoom file list, deferring deletion');
      waiting++;
      continue;
    }

    console.log(`\n  ▸ ${folder.name} — hold expired after ${Math.floor(age)} days, verifying before deletion`);
    const { ok, checks, changed } = await verifyBackup(meeting, folder, zoomFiles);
    for (const c of checks) {
      console.log(`      ${c.ok ? '✓' : '✗'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`);
    }

    if (changed && !config.dryRun) {
      await saveRevision(meeting, folder);
      started++;
      continue;
    }

    if (!ok) {
      console.log(`    ✗ NOT deleting from Zoom — verification failed`);
      blocked++;
      continue;
    }

    if (config.dryRun) {
      console.log(`    · dry run — would delete from Zoom now`);
      continue;
    }

    await trashRecording(meeting.uuid);
    await updateAppProperties(folder.id, { status: 'reaped', reapedAt: nowIso });
    console.log(`    🗑  deleted from Zoom (recoverable in Zoom trash for 30 days)`);
    deleted++;
  }

  return { started, waiting, deleted, blocked };
}
