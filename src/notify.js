import { config } from './config.js';

/**
 * CallMeBot relays a WhatsApp message to your own number. It is a free
 * third-party service, not an official WhatsApp API, and it rate-limits to
 * roughly one message a minute — so all new lectures go out in one message.
 */
export async function sendWhatsApp(text) {
  if (!config.whatsapp.phone || !config.whatsapp.apiKey) {
    console.log('WhatsApp not configured — skipping notification.');
    return false;
  }

  const qs = new URLSearchParams({
    phone: config.whatsapp.phone,
    text,
    apikey: config.whatsapp.apiKey,
  });

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const base = process.env.CALLMEBOT_BASE || 'https://api.callmebot.com';
      const res = await fetch(`${base}/whatsapp.php?${qs}`);
      const body = await res.text();
      if (res.ok) {
        console.log('WhatsApp message sent.');
        return true;
      }
      console.warn(`CallMeBot returned ${res.status}: ${body.slice(0, 200)}`);
    } catch (err) {
      console.warn(`CallMeBot request failed: ${err.message}`);
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 5000 * attempt));
  }

  console.error('Could not deliver the WhatsApp message after 3 attempts.');
  return false;
}

export function buildMessage(lectures) {
  if (lectures.length === 1) {
    const [l] = lectures;
    return `קישור להקלטה של היום:\n${l.folderUrl}`;
  }

  return [
    'קישורים להקלטות:',
    '',
    ...lectures.map((l) => `${l.folderName} — ${l.folderUrl}`),
  ].join('\n');
}
