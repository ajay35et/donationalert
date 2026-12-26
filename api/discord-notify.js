// api/discord-notify.js

const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;
const WEBSITE_URL = 'https://kzdonationalert.vercel.app';
const BUTTON_LABEL = '🎁 Support the Stream';
const THANK_YOU_MESSAGE =
  'Thank you so much for your support! 💜 It genuinely means a lot and helps keep the stream going.';
const EMBED_COLOR = 0xffb020;

function formatDateTime() {
  const now = new Date();
  const date = now.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
  const time = now.toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Kolkata',
  });
  return { date, time, iso: now.toISOString() };
}

function cleanMessage(raw) {
  if (!raw) return '';
  return raw.replace(/^\[[^\]]+\]\s*/, '').replace(/\|MEDIA:.+$/i, '').trim();
}

export async function notifyDiscord({ name, amount, currency = 'INR', message }) {
  if (!DISCORD_WEBHOOK_URL) {
    console.error('[discord-notify] DISCORD_WEBHOOK_URL not set');
    return;
  }

  const { date, time, iso } = formatDateTime();
  const symbol = currency === 'INR' ? '₹' : `${currency} `;
  const clean = cleanMessage(message);

  const fields = [
    { name: '👤 Name', value: name || 'Anonymous', inline: true },
    { name: '💰 Amount', value: `${symbol}${amount}`, inline: true },
    { name: '📅 Date', value: date, inline: true },
    { name: '⏰ Time', value: time, inline: true },
  ];

  if (clean) {
    fields.push({ name: '💬 Message', value: clean.slice(0, 500), inline: false });
  }

  // Sabse bottom mein clickable link
  fields.push({
    name: '\u200b',
    value: `**[${BUTTON_LABEL}](${WEBSITE_URL})**`,
    inline: false,
  });

  const payload = {
    embeds: [
      {
        title: '🎉 New Donation Received!',
        color: EMBED_COLOR,
        description: THANK_YOU_MESSAGE,
        fields,
        timestamp: iso,
      },
    ],
  };

  try {
    const res = await fetch(DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      console.error('[discord-notify] Discord rejected the message', res.status, await res.text());
    }
  } catch (err) {
    console.error('[discord-notify] failed to reach Discord', err);
  }
}
