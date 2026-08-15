/**
 * One-time helper: turns your Google OAuth client into a long-lived refresh
 * token that GitHub Actions can use. Run it once on your own machine.
 *
 *   npm run auth
 *
 * It asks for the client ID and secret, opens a consent screen in your browser,
 * catches the redirect on localhost, and prints the refresh token to paste into
 * GitHub secrets.
 */
import { createServer } from 'node:http';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { spawn } from 'node:child_process';

const PORT = 53682;
const REDIRECT_URI = `http://localhost:${PORT}/callback`;

// drive.file only grants access to files this app itself creates. It is a
// non-sensitive scope, which is what lets you publish the OAuth app without
// Google verification — and that in turn is what stops the refresh token from
// expiring every 7 days the way test-mode tokens do.
const SCOPE = 'https://www.googleapis.com/auth/drive.file';

function openBrowser(url) {
  const cmd =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  spawn(cmd, [url], { stdio: 'ignore', detached: true, shell: process.platform === 'win32' }).unref();
}

async function waitForCode() {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url, `http://localhost:${PORT}`);
      if (url.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      const code = url.searchParams.get('code');
      const error = url.searchParams.get('error');

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        `<html dir="rtl"><body style="font-family:system-ui;padding:3rem;text-align:center">
           <h2>${code ? 'מחובר בהצלחה ✓' : 'ההרשאה נכשלה'}</h2>
           <p>${code ? 'אפשר לסגור את החלון ולחזור לטרמינל.' : error || ''}</p>
         </body></html>`,
      );
      server.close();
      code ? resolve(code) : reject(new Error(error || 'No authorization code returned'));
    });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        reject(new Error(`Port ${PORT} is busy. Close whatever is using it and rerun.`));
      } else {
        reject(err);
      }
    });

    server.listen(PORT);
    setTimeout(() => {
      server.close();
      reject(new Error('Timed out after 5 minutes waiting for the browser redirect.'));
    }, 300_000).unref();
  });
}

async function main() {
  const rl = createInterface({ input: stdin, output: stdout });

  const clientId = (process.env.GOOGLE_CLIENT_ID || (await rl.question('Google Client ID: '))).trim();
  const clientSecret = (
    process.env.GOOGLE_CLIENT_SECRET || (await rl.question('Google Client Secret: '))
  ).trim();
  rl.close();

  if (!clientId || !clientSecret) throw new Error('Both the client ID and secret are required.');

  const authUrl =
    'https://accounts.google.com/o/oauth2/v2/auth?' +
    new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      scope: SCOPE,
      access_type: 'offline',
      prompt: 'consent', // forces a refresh token even on repeat authorisations
    });

  console.log('\nOpening your browser. If it does not open, visit:\n');
  console.log(authUrl + '\n');
  openBrowser(authUrl);

  const code = await waitForCode();

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: REDIRECT_URI,
      grant_type: 'authorization_code',
    }),
  });

  const json = await res.json();
  if (!res.ok || !json.refresh_token) {
    throw new Error(`Token exchange failed: ${JSON.stringify(json, null, 2)}`);
  }

  console.log('\n' + '─'.repeat(60));
  console.log('GOOGLE_REFRESH_TOKEN');
  console.log(json.refresh_token);
  console.log('─'.repeat(60));
  console.log('\nAdd that as a GitHub repository secret. Do not commit it.\n');
}

main().catch((err) => {
  console.error('\n' + err.message);
  process.exit(1);
});
