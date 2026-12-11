// Sends a PNG (the payment QR) over the WhatsApp Cloud API: upload the media, then message it.
// Uses Node 18+ built-ins (fetch, FormData, Blob), so no extra dependency.
//
// ENV NAMES BELOW ARE GUESSES. Rename them to whatever services/whatsapp.service.ts already uses
// for the access token and phone number id (or paste that file and I will reuse its sender).

const GRAPH = 'https://graph.facebook.com/v21.0';

export async function sendWhatsAppImage(to: string, png: Buffer, caption: string): Promise<void> {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneId) throw new Error('Missing WHATSAPP_ACCESS_TOKEN or WHATSAPP_PHONE_NUMBER_ID');

  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', 'image/png');
  form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'kasapp-pay.png');

  const upload = await fetch(`${GRAPH}/${phoneId}/media`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form
  });
  if (!upload.ok) throw new Error(`Media upload failed: ${upload.status} ${await upload.text()}`);
  const { id } = (await upload.json()) as { id: string };

  const send = await fetch(`${GRAPH}/${phoneId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: to.replace('+', ''),
      type: 'image',
      image: { id, caption: caption.slice(0, 1024) }
    })
  });
  if (!send.ok) throw new Error(`Image send failed: ${send.status} ${await send.text()}`);
}
