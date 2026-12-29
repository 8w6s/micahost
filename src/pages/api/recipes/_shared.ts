import { RateLimiter } from '../../../../server/rate-limit';
import { RecipeArtifactError, type RecipeView } from '../../../../server/egg-recipes';
import { apiError, apiErrorBody, type ApiErrorCode } from '../../../lib/api-error';

const limiter = new RateLimiter();

/** Giới hạn theo tài khoản cho từng loại thao tác công thức. */
export function recipeRateLimited(accountId: number, action: string): boolean {
  const limits: Record<string, [number, number]> = {
    publish: [10, 60 * 60 * 1000],
    import: [20, 60 * 60 * 1000],
    fork: [20, 60 * 60 * 1000],
    report: [10, 60 * 60 * 1000],
    use: [10, 60 * 60 * 1000],
    action: [60, 60 * 60 * 1000],
  };
  const [limit, windowMs] = (Object.hasOwn(limits, action) ? limits[action] : undefined) ?? limits.action;
  return !limiter.allow(`egg-recipe:${action}:${accountId}`, limit, windowMs);
}

const ERROR_MESSAGES: Record<string, [number, ApiErrorCode]> = {
  'recipe not found': [404, 'recipe not found'],
  'recipe version not found': [404, 'recipe version not found'],
  'owner only': [403, 'owner only'],
  'recipe hidden': [403, 'recipe hidden'],
  'too many recipes': [429, 'too many recipes'],
  'publish rate limited': [429, 'publish rate limited'],
  'already reported': [409, 'already reported'],
  'recipe changed': [409, 'recipe changed'],
  'cannot report own recipe': [400, 'cannot report own recipe'],
  'invalid changelog': [400, 'invalid changelog'],
  'invalid reason': [400, 'invalid reason'],
  'product unavailable': [400, 'recipe product unavailable'],
  'insufficient balance': [402, 'recipe insufficient balance'],
  'monthly quota full': [409, 'monthly quota full'],
  'idempotency conflict': [409, 'idempotency conflict'],
  'idempotency in progress': [409, 'idempotency in progress'],
  'invalid idempotency key': [400, 'invalid idempotency key'],
  'invalid location': [400, 'invalid location'],
};

export function recipeErrorResponse(error: unknown): Response {
  const message = error instanceof Error ? error.message : '';
  const mapped = Object.hasOwn(ERROR_MESSAGES, message) ? ERROR_MESSAGES[message] : undefined;
  if (mapped) return apiError(mapped[1], mapped[0]);
  if (message.startsWith('location out of stock')) {
    return apiError('location out of stock', 409);
  }
  if (error instanceof RecipeArtifactError) {
    // L1 (bughunt6): pre-charge artifact failures (legacy Hangar external-only,
    // hash mismatch, non-Paper egg, source down, deadline) are a 422
    // with the VI detail preserved, not a generic 500. EN clients
    // render the localized text by code; nobody was charged.
    return Response.json(
      apiErrorBody('recipe artifact unavailable', {}, message),
      { status: 422 },
    );
  }
  if (message === 'invalid recipe: hangar source retired') {
    return apiError('recipe hangar retired', 400);
  }
  if (message.startsWith('invalid recipe:') || message.startsWith('invalid share code:')) {
    // Detail (egg/plugin/sha256 reason) stays in the VI message for
    // compatibility; EN clients render the generic localized text by code.
    const detail = message.replace(/^invalid (recipe|share code): /, '');
    return Response.json(
      apiErrorBody('invalid recipe', {}, `Công thức không hợp lệ (${detail}). Kiểm tra lại egg gốc, nguồn plugin/mod và mã sha256.`),
      { status: 400 },
    );
  }
  console.error('egg-recipe api error', error);
  return apiError('generic', 500);
}

export function serializeRecipeView(view: RecipeView) {
  const { recipe, payload } = view;
  return {
    id: recipe.id,
    name: recipe.name,
    description: recipe.description,
    base_egg_id: recipe.base_egg_id,
    tags: view.tags,
    visibility: recipe.visibility,
    version: view.version,
    current_version: recipe.current_version,
    author_name: recipe.author_name,
    install_count: recipe.install_count,
    report_count: recipe.report_count,
    forked_from_id: recipe.forked_from_id,
    is_owner: view.is_owner,
    share_code: view.share_code,
    content_hash: view.content_hash,
    payload,
    versions: view.versions,
    created_at: recipe.created_at,
    updated_at: recipe.updated_at,
  };
}
