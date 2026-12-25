import type { APIRoute } from 'astro';
import { forkRecipe, reportRecipe, useRecipe } from '../../../../../server/egg-recipes';
import { requireIdempotencyKey } from '../../../../../server/idempotency';
import { recipeErrorResponse, recipeRateLimited, serializeRecipeView } from '../_shared';

export const prerender = false;

const ACTIONS = new Set(['fork', 'report', 'use']);

/** fork = remix giữ ghi nguồn; report = báo cáo kiểm duyệt; use = dựng server từ công thức. */
export const POST: APIRoute = async ({ locals, params, request }) => {
  const account = locals.account;
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const recipeId = String(params.id ?? '');
  const action = String(params.action ?? '');
  if (!ACTIONS.has(action)) return Response.json({ error: 'not_found' }, { status: 404 });
  if (recipeRateLimited(account.id, action)) {
    return Response.json({ error: 'Thao tác quá nhanh, chờ một lúc rồi thử lại.' }, { status: 429 });
  }
  let body: Record<string, unknown> = {};
  try {
    const text = await request.text();
    if (text) body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return Response.json({ error: 'Dữ liệu không hợp lệ.' }, { status: 400 });
  }
  const version = Number.isSafeInteger(body.version) && Number(body.version) >= 1
    ? Number(body.version) : undefined;
  try {
    switch (action) {
      case 'fork': {
        const view = forkRecipe({ recipeId, accountId: account.id, version, idempotencyKey: requireIdempotencyKey(body, request) });
        return Response.json({ id: view.recipe.id, recipe: serializeRecipeView(view) }, { status: 201 });
      }
      case 'report': {
        const result = reportRecipe({
          recipeId,
          reporterAccountId: account.id,
          reason: typeof body.reason === 'string' ? body.reason : '',
        });
        return Response.json({ reported: true, hidden: result.hidden });
      }
      case 'use': {
        const result = await useRecipe({
          recipeId,
          accountId: account.id,
          productId: String(body.product_id ?? ''),
          version,
          location: typeof body.location === 'string' ? body.location : '',
          idempotencyKey: requireIdempotencyKey(body, request),
        });
        return Response.json({
          install_id: result.installId,
          order_id: result.orderId,
          service_id: result.serviceId,
          version: result.version,
          amount: result.amount,
          service_status: result.serviceStatus,
        }, { status: 201 });
      }
      default:
        return Response.json({ error: 'not_found' }, { status: 404 });
    }
  } catch (error) {
    return recipeErrorResponse(error);
  }
};
