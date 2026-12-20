import { NextRequest, NextResponse } from 'next/server';
import { isSlackWebhook, validateWebhookUrl } from '@/lib/dispatch.ts';

export const dynamic = 'force-dynamic';

// Server-side relay so the browser is not blocked by CORS (Slack webhooks do not allow it)
// and so every outbound call goes through one audited, validated path.
export async function POST(req: NextRequest) {
  let body: { url?: string; payload?: { text?: string; [k: string]: unknown } };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid JSON body.' }, { status: 400 });
  }
  if (!body.url || !body.payload || typeof body.payload.text !== 'string' || !body.payload.text.trim()) {
    return NextResponse.json({ ok: false, error: 'Both a webhook URL and a non-empty message are required.' }, { status: 400 });
  }
  if (JSON.stringify(body.payload).length > 100_000) {
    return NextResponse.json({ ok: false, error: 'Payload too large.' }, { status: 413 });
  }

  let url: URL;
  try {
    url = await validateWebhookUrl(body.url);
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 400 });
  }

  // Slack incoming webhooks accept { text }; other targets get the full structured payload.
  const outbound = isSlackWebhook(url) ? { text: body.payload.text } : body.payload;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'oss-triage-engine' },
      body: JSON.stringify(outbound),
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    const text = (await res.text()).slice(0, 500);
    return NextResponse.json({ ok: res.ok, status: res.status, response: text, target: url.host, format: isSlackWebhook(url) ? 'slack' : 'json' });
  } catch (e) {
    return NextResponse.json({ ok: false, status: 0, error: `Delivery failed: ${(e as Error).message}`, target: url.host }, { status: 502 });
  }
}
