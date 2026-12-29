const REDUCTO_BASE = process.env.REDUCTO_API_URL || 'https://platform.reducto.ai';

function parseDataUrl(dataUrl) {
  const str = String(dataUrl || '');
  const m = str.match(/^data:([^;]+);base64,(.+)$/);
  if (!m) {
    throw Object.assign(new Error('Invalid image format. Expected base64 data URL.'), { status: 400 });
  }
  const mime = m[1];
  const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
  const buf = Buffer.from(m[2], 'base64');
  return { mime, ext, buf };
}

async function extractSamagriFromImage(imageData) {
  const apiKey = process.env.REDUCTO_API_KEY || '';
  if (!apiKey) {
    throw Object.assign(
      new Error('REDUCTO_API_KEY is not configured on the server.'),
      { status: 503 }
    );
  }

  const { mime, ext, buf } = parseDataUrl(imageData);
  const form = new FormData();
  form.append('file', new Blob([buf], { type: mime }), `samagri.${ext}`);

  const uploadRes = await fetch(`${REDUCTO_BASE}/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });
  const uploadJson = await uploadRes.json().catch(() => ({}));
  if (!uploadRes.ok || !uploadJson.file_id) {
    throw Object.assign(
      new Error(uploadJson.detail || uploadJson.error || 'Reducto file upload failed'),
      { status: 502 }
    );
  }

  const extractRes = await fetch(`${REDUCTO_BASE}/extract`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      input: uploadJson.file_id,
      instructions: {
        system_prompt:
          'Extract every Hindu Puja Samagri item from this image (handwritten or printed, in English or Telugu). Return English item name in "item", Telugu name in "te" (if only English is present, provide the Telugu equivalent or copy English), and quantity with unit in "qty" (default "1" if missing).',
        schema: {
          type: 'object',
          properties: {
            pooja_name: { type: 'string' },
            pooja_name_telugu: { type: 'string' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  item: { type: 'string' },
                  te: { type: 'string' },
                  qty: { type: 'string' },
                },
                required: ['item', 'qty'],
              },
            },
          },
          required: ['items'],
        },
      },
    }),
  });

  const extractJson = await extractRes.json().catch(() => ({}));
  if (!extractRes.ok) {
    throw Object.assign(
      new Error(extractJson.detail || extractJson.error || 'Reducto extraction failed'),
      { status: 502 }
    );
  }

  const payload = Array.isArray(extractJson.result)
    ? extractJson.result[0]
    : (extractJson.result && typeof extractJson.result === 'object' ? extractJson.result : extractJson);

  const rawItems = Array.isArray(payload?.items) ? payload.items : [];
  const items = rawItems
    .map((x) => ({
      item: String(x?.item || '').trim(),
      te: String(x?.te || x?.item || '').trim(),
      qty: String(x?.qty || '1').trim() || '1',
    }))
    .filter((x) => x.item.length > 0);

  return {
    poojaName: String(payload?.pooja_name || '').trim(),
    poojaNameTe: String(payload?.pooja_name_telugu || '').trim(),
    items,
  };
}

module.exports = { extractSamagriFromImage };
