/**
 * Delivery is deliberately multi-channel and best-effort.
 *
 * The thing this automation must never do is fail quietly, so the notification
 * path itself must not be a single point of failure. Every configured channel
 * gets the message; one channel breaking does not suppress the others, and a
 * run is only reported as unnotified when every channel failed.
 */
import { config } from './config.js';
import { sendMail } from './smtp.js';

/**
 * A wa.me link opens WhatsApp with the text already composed, so a lecture
 * link arriving by email is still one tap away from being forwarded to
 * students. It needs no API, no third-party relay and cannot break.
 */
export function whatsappShareLink(text) {
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}

async function viaEmail(subject, body) {
  const { host, port, user, pass, from, to } = config.email;
  if (!host || !user || !to) return { channel: 'email', skipped: true };

  try {
    await sendMail({
      host,
      port,
      user,
      pass,
      from: from || user,
      to,
      subject,
      text: body,
    });
    console.log(`Email sent to ${to}`);
    return { channel: 'email', ok: true };
  } catch (err) {
    console.warn(`Email failed: ${err.message}`);
    return { channel: 'email', ok: false, error: err.message };
  }
}

async function viaTelegram(body) {
  const { botToken, chatId } = config.telegram;
  if (!botToken || !chatId) return { channel: 'telegram', skipped: true };

  const base = process.env.TELEGRAM_BASE || 'https://api.telegram.org';
  try {
    const res = await fetch(`${base}/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: body,
        disable_web_page_preview: true,
      }),
    });
    if (!res.ok) throw new Error(`${res.status}: ${(await res.text()).slice(0, 200)}`);
    console.log('Telegram message sent.');
    return { channel: 'telegram', ok: true };
  } catch (err) {
    console.warn(`Telegram failed: ${err.message}`);
    return { channel: 'telegram', ok: false, error: err.message };
  }
}

export async function sendRecordings(recordings, test = false) {
  const blocks = recordings.map(r => {
    const [, month, day] = r.date.split('-');
    return [
      test && '✅ בדיקת חיבור להקלטה קיימת',
      `🎥 לצפייה להרצאה האחרונה (${Number(day)}.${Number(month)}): ${r.mediaUrl || r.folderUrl}`,
      `📁 קישור לתיקייה עם כל ההקלטות שלנו: ${r.archiveUrl}`,
    ].filter(Boolean).join('\n');
  });
  if (!config.whatsapp.pingwaKey) return viaCallMeBot(blocks.join('\n\n'));

  const batches = [];
  for (const block of blocks) {
    const combined = [batches.at(-1), block].filter(Boolean).join('\n\n');
    if (!batches.length || combined.length > 1024) batches.push(block);
    else batches[batches.length - 1] = combined;
  }
  for (const text of batches) {
    try {
      const response = await fetch('https://pingwa.dev/v1/notify', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + config.whatsapp.pingwaKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) {
        console.error('::warning::Pingwa rejected notification, HTTP ' + response.status);
        return { channel: 'pingwa', ok: false };
      }
      console.log('Pingwa accepted WhatsApp notification.');
    } catch {
      console.error('::warning::Pingwa request failed');
      return { channel: 'pingwa', ok: false };
    }
  }
  return { channel: 'pingwa', ok: true };
}

async function viaCallMeBot(body) {
  const { phone, apiKey } = config.whatsapp;
  if (!phone || !apiKey) return { channel: 'whatsapp', skipped: true };

  const base = process.env.CALLMEBOT_BASE || 'https://api.callmebot.com';
  const qs = new URLSearchParams({ phone, text: body, apikey: apiKey });

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${base}/whatsapp.php?${qs}`, { signal: AbortSignal.timeout(15000), redirect: "error" });
      const reply = await res.text();
      // CallMeBot answers 200 with an HTML error page rather than a status code.
      if (res.ok && !/APIKey is invalid|error/i.test(reply)) {
        console.log('WhatsApp request accepted by CallMeBot.');
        return { channel: 'whatsapp', ok: true };
      }
      console.warn(`CallMeBot rejected the message (HTTP ${res.status})`);
      if (/APIKey is invalid/i.test(reply)) break; // retrying will not help
    } catch (err) {
      console.warn(`CallMeBot request failed: ${err.name}`);
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 4000 * attempt));
  }
  return { channel: 'whatsapp', ok: false };
}

/**
 * The zero-configuration fallback. GitHub Actions already hands the job a
 * token, and GitHub emails you when an issue appears in your own repository —
 * so this reaches you without a single secret being set.
 *
 * Alerts only. An issue per successful lecture would be noise, but an issue
 * per problem is a notification and a to-do at the same time.
 */
async function viaGitHubIssue(subject, body) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) return { channel: 'github', skipped: true };

  const base = process.env.GITHUB_API_URL || 'https://api.github.com';
  // Issues in a public repository are public: say only that something broke.
  // The details went to your private channels (WhatsApp / e-mail).
  if (process.env.PUBLIC_LOGS === 'true') {
    body = 'Something needs attention. Details were sent to your private notification channels (WhatsApp / e-mail); the run log below shows only redacted errors.';
  }
  const run = process.env.GITHUB_RUN_ID
    ? `\n\n[Run log](${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID})`
    : '';

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
  };

  try {
    // An hourly job hitting the same persistent problem would otherwise open
    // an issue every hour. One open issue per distinct problem is a to-do
    // list; twenty-four a day is noise you learn to ignore.
    const open = await fetch(
      `${base}/repos/${repo}/issues?state=open&labels=zoom-to-drive&per_page=100`,
      { headers },
    );
    if (open.ok) {
      const existing = (await open.json()).find((i) => i.title === subject);
      if (existing) {
        await fetch(`${base}/repos/${repo}/issues/${existing.number}/comments`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ body: `Still happening.\n\n${body}${run}` }),
        });
        console.log(`Commented on existing issue #${existing.number}.`);
        return { channel: 'github', ok: true };
      }
    }

    const res = await fetch(`${base}/repos/${repo}/issues`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: subject, body: `${body}${run}`, labels: ['zoom-to-drive'] }),
    });
    if (!res.ok) throw new Error(`${res.status}: ${(await res.text()).slice(0, 200)}`);
    console.log('Opened a GitHub issue for this alert.');
    return { channel: 'github', ok: true };
  } catch (err) {
    console.warn(`GitHub issue failed: ${err.message}`);
    return { channel: 'github', ok: false, error: err.message };
  }
}

/**
 * @param body      plain-text message
 * @param subject   used by email and the GitHub issue title
 * @param severity  'alert' also opens a GitHub issue, which emails you even
 *                  when no channel has been configured
 */
export async function notify(body, subject = 'Zoom to Drive', severity = 'info', recordings = []) {
  const channels = [viaEmail(subject, body), viaTelegram(body)];
  if (recordings.length) channels.push(sendRecordings(recordings));
  if (severity === 'alert') channels.push(viaGitHubIssue(subject, body));

  const results = await Promise.all(channels);

  const attempted = results.filter((r) => !r.skipped);
  const delivered = attempted.filter((r) => r.ok);

  if (!attempted.length) {
    console.log('No notification channel configured — nobody was told.');
    return { delivered: 0, attempted: 0 };
  }
  if (!delivered.length) {
    console.error(`Every notification channel failed: ${attempted.map((r) => r.channel).join(', ')}`);
  }
  return { delivered: delivered.length, attempted: attempted.length };
}

export function buildMessage(lectures) {
  if (lectures.length === 1) {
    const [l] = lectures;
    const text = `קישור להקלטה של היום:\n${l.folderUrl}`;
    return `${text}\n\nלשיתוף בוואטסאפ בלחיצה אחת:\n${whatsappShareLink(text)}`;
  }

  const lines = lectures.map((l) => `${l.folderName} — ${l.folderUrl}`);
  const text = ['קישורים להקלטות:', '', ...lines].join('\n');
  return `${text}\n\nלשיתוף בוואטסאפ בלחיצה אחת:\n${whatsappShareLink(text)}`;
}
