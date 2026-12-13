// Manual delivery check. No uploads, sharing changes, or retention actions.
import { config } from '../src/config.js';
import { findFoldersByStatus, listChildren } from '../src/drive.js';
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
const result = await sendRecordings([{
  date: latest.name,
  mediaUrl: 'https://drive.google.com/file/d/' + media.id + '/view',
  folderUrl: 'https://drive.google.com/drive/folders/' + id,
}], true);
if (!result.ok) process.exitCode = 1;
