import type { APIRoute } from 'astro';
import { isFullAdmin } from '../../../../../server/accounts';
import {
  exportRecipe,
  getRecipe,
  setRecipeVisibility,
  updateRecipe,
  type RecipeVisibility,
} from '../../../../../server/egg-recipes';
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
    if (!view) return Response.json({ error: 'Không tìm thấy công thức.' }, { status: 404 });
    return Response.json({ recipe: serializeRecipeView(view) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return recipeErrorResponse(error);
  }
};

/** Chủ sửa công thức (ra phiên bản mới) hoặc đổi hiển thị (ẩn/hiện). */
export const PATCH: APIRoute = async ({ locals, params, request }) => {
  const account = locals.account;
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  if (recipeRateLimited(account.id, 'action')) {
    return Response.json({ error: 'Thao tác quá nhanh, chờ một lúc rồi thử lại.' }, { status: 429 });
  }
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: 'Dữ liệu không hợp lệ.' }, { status: 400 });
  }
  const recipeId = String(params.id ?? '');
  try {
    if (body.payload) {
      const view = updateRecipe({
        recipeId,
        ownerAccountId: account.id,
        payload: body.payload,
        changelog: typeof body.changelog === 'string' ? body.changelog : '',
        visibility: body.visibility === 'private' ? 'private'
          : body.visibility === 'public' ? 'public' : undefined,
      });
      return Response.json({ recipe: serializeRecipeView(view) });
    }
    const visibility = body.visibility as RecipeVisibility;
    if (!['public', 'private', 'hidden'].includes(visibility)) {
      return Response.json({ error: 'Dữ liệu không hợp lệ.' }, { status: 400 });
    }
    const view = setRecipeVisibility({
      recipeId,
      actor: { id: account.id, role: account.role, isFullAdmin: isFullAdmin(account.id) },
      visibility,
    });
    return Response.json({ recipe: serializeRecipeView(view) });
  } catch (error) {
    return recipeErrorResponse(error);
  }
};
