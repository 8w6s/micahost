import type { APIRoute } from 'astro';
import { gameCatalog } from '../../server/games-catalog';
import { isVpsEnabled } from '../lib/features';
import { publicOrigin, sitemapPaths, sitemapXml } from '../lib/seo';

export const prerender = false;

export const GET: APIRoute = (context) => new Response(
  sitemapXml(
    publicOrigin(process.env, context.url.origin),
    sitemapPaths({ gameSlugs: gameCatalog().map((game) => game.slug), vpsEnabled: isVpsEnabled() }),
  ),
  { headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } },
);
