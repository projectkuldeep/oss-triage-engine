import { NextRequest, NextResponse } from 'next/server';
import { ApiError, getRepoDataset } from '@/lib/ingest.ts';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export async function GET(req: NextRequest) {
  const raw = (req.nextUrl.searchParams.get('repo') ?? '').trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
  if (!REPO_RE.test(raw)) {
    return NextResponse.json({ error: 'Expected repo in the form owner/name.' }, { status: 400 });
  }
  const userToken = req.headers.get('x-github-token')?.trim() || null;
  const serverToken = process.env.GITHUB_TOKEN?.trim() || null;
  const token = userToken ?? serverToken;
  const source = userToken ? 'user' : serverToken ? 'server' : 'none';
  const force = req.nextUrl.searchParams.get('refresh') === '1';

  try {
    const data = await getRepoDataset(raw, token, source, force);
    return NextResponse.json(data, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    if (e instanceof ApiError) {
      return NextResponse.json({ error: e.message, kind: e.kind, resetAt: e.resetAt }, { status: e.status });
    }
    return NextResponse.json({ error: `Unexpected error: ${(e as Error).message}` }, { status: 500 });
  }
}
