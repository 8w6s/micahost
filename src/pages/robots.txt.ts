import type { APIRoute } from 'astro';
import { publicOrigin, robotsTxt } from '../lib/seo';

export const prerender = false;

export const GET: APIRoute = (context) => new Response(
  robotsTxt(publicOrigin(process.env, context.url.origin)),
  { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } },
);
