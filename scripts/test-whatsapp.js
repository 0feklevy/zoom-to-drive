// Manual delivery check. No uploads, sharing changes, or retention actions.
import '../src/public-logs.js';
import { config } from '../src/config.js';
import { findFoldersByStatus, listChildren, getFile } from '../src/drive.js';
import { sendRecordings } from '../src/notify.js';

if (!config.whatsapp.pingwaKey) throw new Error('Missing Pingwa credential');
const folders = await Promise.all(['done', 'reaped'].map(findFoldersByStatus));
const latest = folders.flat().filter(f => Date.parse(f.appProperties.verifiedAt))
  .sort((a,b) => Date.parse(b.appProperties.verifiedAt) - Date.parse(a.appProperties.verifiedAt))[0];
if (!latest) throw new Error('No verified folder');
const id = latest.appProperties.revisionId || latest.id;
const files = await listChildren(id);
const media = files.find(f => f.name.endsWith('.mp4')) || files.find(f => f.name.endsWith('.m4a'));
if (!media || !media.md5Checksum || media.md5Checksum !== media.appProperties?.srcMd5)
  throw new Error('No verified media');
const yearFolder = await getFile(latest.parents[0], 'parents');
const rootId = yearFolder.parents?.[0];
const date = latest.name.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
if (!rootId || !date) throw new Error('Missing archive or recording date');
const result = await sendRecordings([{
  date: `${date[3]}-${date[2]}-${date[1]}`,
  archiveUrl: 'https://drive.google.com/drive/folders/' + rootId,
  mediaUrl: 'https://drive.google.com/file/d/' + media.id + '/view',
  folderUrl: 'https://drive.google.com/drive/folders/' + id,
}], true);
if (!result.ok) process.exitCode = 1;
