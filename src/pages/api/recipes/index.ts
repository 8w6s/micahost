import type { APIRoute } from 'astro';
import { apiError } from '../../../lib/api-error';
import { BASE_EGGS } from '../../../../server/egg-recipe';
import {
  importRecipe,
  listGallery,
  listGalleryTags,
  listMyRecipes,
  listRecipeProducts,
  publishRecipe,
} from '../../../../server/egg-recipes';
import { requireIdempotencyKey } from '../../../../server/idempotency';
import { recipeErrorResponse, recipeRateLimited, serializeRecipeView } from './_shared';

export const prerender = false;

/** Thư viện công khai (không cần đăng nhập) + công thức của tôi nếu đã đăng nhập. */
export const GET: APIRoute = async ({ locals, url }) => {
  const account = locals.account;
  const mine = url.searchParams.get('mine') === '1';
  if (mine && !account) return apiError('unauthorized', 401, {}, 'unauthorized');
  return Response.json({
    recipes: (mine
      ? listMyRecipes(account!.id)
      : listGallery({
          q: url.searchParams.get('q') ?? '',
          tag: url.searchParams.get('tag') ?? '',
          baseEggId: url.searchParams.get('base') ?? '',
          sort: url.searchParams.get('sort') === 'newest' ? 'newest' : 'popular',
        })).map(serializeRecipeView),
    tags: listGalleryTags(),
    base_eggs: BASE_EGGS,
    products: listRecipeProducts(),
  }, { headers: { 'Cache-Control': 'no-store' } });
};

/** Đăng công thức mới, hoặc nhập từ mã chia sẻ / JSON (body.import). */
export const POST: APIRoute = async ({ locals, request }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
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
  try {
    if (body.import && typeof body.import === 'object') {
      if (recipeRateLimited(account.id, 'import')) {
        return apiError('recipe import rate limited', 429);
      }
      const imp = body.import as Record<string, unknown>;
      const view = importRecipe({
        accountId: account.id,
        shareCode: typeof imp.share_code === 'string' ? imp.share_code : undefined,
        json: typeof imp.json === 'string' ? imp.json : undefined,
        idempotencyKey: requireIdempotencyKey(body, request),
      });
      return Response.json({ id: view.recipe.id, recipe: serializeRecipeView(view) }, { status: 201 });
    }
    if (recipeRateLimited(account.id, 'publish')) {
      return apiError('publish rate limited', 429);
    }
    const view = publishRecipe({
      ownerAccountId: account.id,
      payload: body.payload ?? body,
      visibility: body.visibility === 'private' ? 'private' : 'public',
      idempotencyKey: requireIdempotencyKey(body, request),
    });
    return Response.json({ id: view.recipe.id, recipe: serializeRecipeView(view) }, { status: 201 });
  } catch (error) {
    return recipeErrorResponse(error);
  }
};
