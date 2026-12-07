// Check Splitter receipt reader — a tiny Cloudflare Worker that holds the Anthropic API key
// so people using the app don't need their own. It only does one thing: read receipt photos.
//
// Secrets (set with `npx wrangler secret put NAME`, never in this file):
//   ANTHROPIC_API_KEY — the key Claude is billed to
//   PASSCODE          — what people type into the app to use it
import Anthropic from '@anthropic-ai/sdk';

const MAX_IMAGES = 5;
const MAX_IMAGE_BASE64 = 6_000_000; // ~4.5 MB per photo; the app sends ~300 KB JPEGs

const RECEIPT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items', 'check_discounts', 'tax', 'fees', 'gratuity', 'total'],
  properties: {
    items: { type: 'array', items: {
      type: 'object', additionalProperties: false,
      required: ['name', 'quantity', 'price', 'category'],
      properties: {
        name: { type: 'string' },
        quantity: { type: 'integer' },
        price: { type: 'number' },
        category: { type: 'string', enum: ['food', 'alcohol', 'other'] },
      } } },
    check_discounts: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['name', 'amount'],
      properties: { name: { type: 'string' }, amount: { type: 'number' } } } },
    tax: { type: 'number' },
    fees: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['name', 'amount'],
      properties: { name: { type: 'string' }, amount: { type: 'number' } } } },
    gratuity: { type: 'number' },
    total: { type: 'number' },
  },
};

const RECEIPT_PROMPT = [
  'Read this restaurant receipt. Several photos may be parts or copies of the same check;',
  'if there are different versions of the check, use the final one that was paid.',
  '',
  'items: every ordered line item, in order, starting with the very first one right under the header',
  '(it is easy to skip). Item lines usually start with a quantity. name = the item name cleaned up into normal readable words',
  '(fix misread characters, keep the menu\'s own names, e.g. "Hello Satan", "Persephone Negroni").',
  'quantity = the count printed on the line (1 if none). price = the line\'s total dollars for that quantity,',
  'after any comp or discount that applies to that specific item (leave out an item that was fully comped).',
  'category = "alcohol" for any alcoholic drink, including cocktails with made-up names, wine, beer and spirits;',
  '"food" for food and non-alcoholic drinks; "other" for anything else that is not a fee.',
  'check_discounts: discounts on the whole check rather than one item, as positive amounts.',
  'tax: the sales tax dollars printed (0 if none).',
  'fees: service charges and surcharges that are NOT a tip and NOT tax (e.g. "Employee Health 3%"), in dollars.',
  'gratuity: any tip, gratuity or large-party service charge already added to the bill, in dollars (0 if none).',
  'total: the final total printed. Use 0 for anything not printed. Never list subtotal or total lines as items.',
].join('\n');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

function reply(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS },
  });
}

// Compare without leaking how many leading characters matched.
function sameText(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

// Pull the JSON answer out of Claude's reply, or say why there isn't one.
function readAnswer(response) {
  if (response.stop_reason === 'refusal') return { error: 'declined', status: 422 };
  if (response.stop_reason === 'max_tokens') return { error: 'too_long', status: 422 };
  const textBlock = response.content.find(b => b.type === 'text');
  if (!textBlock) return { error: 'no_answer', status: 502 };
  try { return JSON.parse(textBlock.text); } catch { return { error: 'no_answer', status: 502 }; }
}

// How far the read lines are from the printed total (same math the app uses). null = no total printed.
export function receiptGap(r) {
  if (!r || !(r.total > 0)) return null;
  const sum = (list, key) => (list || []).reduce((t, x) => t + (Number(x[key]) || 0), 0);
  const lines = sum(r.items, 'price') - sum(r.check_discounts, 'amount') + (r.tax || 0) + sum(r.fees, 'amount') + (r.gratuity || 0);
  return Math.round((lines - r.total) * 100) / 100;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(request.url);
    if (request.method !== 'POST' || url.pathname !== '/read') return reply(404, { error: 'not_found' });

    if (!env.ANTHROPIC_API_KEY || !env.PASSCODE) return reply(500, { error: 'not_set_up' });

    let body;
    try { body = await request.json(); } catch { return reply(400, { error: 'bad_request' }); }

    if (typeof body.passcode !== 'string' || !sameText(body.passcode.trim(), env.PASSCODE)) {
      return reply(401, { error: 'wrong_passcode' });
    }

    const images = Array.isArray(body.images) ? body.images : [];
    if (!images.length || images.length > MAX_IMAGES ||
        images.some(d => typeof d !== 'string' || !d.length || d.length > MAX_IMAGE_BASE64)) {
      return reply(400, { error: 'bad_images' });
    }

    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
    try {
      // Opus 5.5: about 4 cents per receipt photo. If Claude declines, the API retries on another model.
      const messages = [{
        role: 'user',
        content: [
          ...images.map(data => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } })),
          { type: 'text', text: RECEIPT_PROMPT },
        ],
      }];
      const ask = () => client.beta.messages.create({
        model: 'claude-opus-5-5',
        max_tokens: 16000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'medium', format: { type: 'json_schema', schema: RECEIPT_SCHEMA } },
        messages,
      });

      let response = await ask();
      let receipt = readAnswer(response);
      if (receipt.error) return reply(receipt.status, { error: receipt.error });

      // Double-check: if the lines don't add up to the printed total, something was skipped or
      // misread. Send Claude back once with exactly how far off it is (costs one more read).
      const gap = receiptGap(receipt);
      if (gap !== null && Math.abs(gap) >= 0.05) {
        messages.push({ role: 'assistant', content: response.content });
        messages.push({ role: 'user', content: [{ type: 'text', text:
          'Your lines add up to $' + (receipt.total + gap).toFixed(2) + ' but the printed total is $' +
          receipt.total.toFixed(2) + ' (' + (gap < 0 ? 'short' : 'over') + ' by $' + Math.abs(gap).toFixed(2) + '). ' +
          'Look at the receipt again line by line from the very top, including the first item right under the ' +
          'header, and fix any missed, doubled or misread line. Return the full corrected answer.' }] });
        response = await ask();
        const second = readAnswer(response);
        if (!second.error) receipt = second;
      }
      return reply(200, { receipt });
    } catch (err) {
      if (err instanceof Anthropic.RateLimitError) return reply(429, { error: 'busy' });
      if (err instanceof Anthropic.AuthenticationError) return reply(500, { error: 'server_key_invalid' });
      if (err instanceof Anthropic.BadRequestError) {
        console.error('Anthropic 400:', err.message);
        return reply(502, { error: 'claude_rejected', detail: String(err.message).slice(0, 300) });
      }
      if (err instanceof Anthropic.APIError) {
        console.error('Anthropic error:', err.status, err.message);
        return reply(err.status === 529 ? 429 : 502, { error: 'claude_error' });
      }
      console.error('Worker error:', err);
      return reply(500, { error: 'server_error' });
    }
  },
};
