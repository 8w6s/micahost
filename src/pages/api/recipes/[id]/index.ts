import type { APIRoute } from 'astro';
import { apiError } from '../../../../lib/api-error';
import { isFullAdmin } from '../../../../../server/accounts';
import {
  exportRecipe,
  getRecipe,
  setRecipeVisibility,
  updateRecipe,
  type RecipeVisibility,
} from '../../../../../server/egg-recipes';
import { requireIdempotencyKey } from '../../../../../server/idempotency';
import { recipeErrorResponse, recipeRateLimited, serializeRecipeView } from '../_shared';

export const prerender = false;

const viewerOf = (locals: App.Locals) =>
  locals.account ? { id: locals.account.id, role: locals.account.role, isFullAdmin: isFullAdmin(locals.account.id) } : null;

/** Chi tiết công thức (public xem tự do; ?version=N xem bản cũ; ?export=json tải file). */
export const GET: APIRoute = async ({ locals, params, url }) => {
  const recipeId = String(params.id ?? '');
  const versionParam = Number(url.searchParams.get('version'));
  const version = Number.isSafeInteger(versionParam) && versionParam >= 1 ? versionParam : undefined;
  try {
    if (url.searchParams.get('export') === 'json') {
      const exported = exportRecipe(recipeId, viewerOf(locals), version);
      return new Response(exported.json, {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="${exported.fileName}"`,
          'cache-control': 'no-store',
        },
      });
    }
    const view = getRecipe(recipeId, viewerOf(locals), version);
    if (!view) return apiError('recipe not found', 404);
    return Response.json({ recipe: serializeRecipeView(view) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return recipeErrorResponse(error);
  }
};

/** Chủ sửa công thức (ra phiên bản mới) hoặc đổi hiển thị (ẩn/hiện). */
export const PATCH: APIRoute = async ({ locals, params, request }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  if (recipeRateLimited(account.id, 'action')) {
    return apiError('rate limited', 429);
  }
  let body: Record<string, unknown>;
  try {
    const parsed = (await request.json()) as unknown;
    // Plain object only (sessions B6 parity): JSON null used to throw
    // on body.import and surface as a 500 instead of a 400.
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return apiError('invalid data', 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return apiError('invalid data', 400);
  }
  const recipeId = String(params.id ?? '');
  try {
    if (body.payload) {
      // Round7: edits carry the version the editor opened at plus an
      // idempotency key — a stale tab is refused, a retry replays.
      const expectedVersion = Number.isSafeInteger(body.expected_version)
        && Number(body.expected_version) >= 1 ? Number(body.expected_version) : undefined;
      if (expectedVersion === undefined) return apiError('recipe changed', 409);
      const view = updateRecipe({
        recipeId,
        ownerAccountId: account.id,
        payload: body.payload,
        changelog: typeof body.changelog === 'string' ? body.changelog : '',
        visibility: body.visibility === 'private' ? 'private'
          : body.visibility === 'public' ? 'public' : undefined,
        expectedVersion,
        idempotencyKey: requireIdempotencyKey(body, request),
      });
      return Response.json({ recipe: serializeRecipeView(view) });
    }
    const visibility = body.visibility as RecipeVisibility;
    if (!['public', 'private', 'hidden'].includes(visibility)) {
      return apiError('invalid data', 400);
    }
    const view = setRecipeVisibility({
      recipeId,
      actor: { id: account.id, role: account.role, isFullAdmin: isFullAdmin(account.id) },
      visibility,
      expectedVisibility: ['public', 'private', 'hidden'].includes(String(body.expected_visibility))
        ? body.expected_visibility as RecipeVisibility : undefined,
    });
    return Response.json({ recipe: serializeRecipeView(view) });
  } catch (error) {
    return recipeErrorResponse(error);
  }
};
