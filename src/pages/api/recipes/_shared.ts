import { RateLimiter } from '../../../../server/rate-limit';
import type { RecipeView } from '../../../../server/egg-recipes';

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
  const [limit, windowMs] = limits[action] ?? limits.action;
  return !limiter.allow(`egg-recipe:${action}:${accountId}`, limit, windowMs);
}

const ERROR_MESSAGES: Record<string, [number, string]> = {
  'recipe not found': [404, 'Không tìm thấy công thức.'],
  'recipe version not found': [404, 'Không tìm thấy phiên bản công thức này.'],
  'owner only': [403, 'Chỉ chủ công thức mới làm được việc này.'],
  'recipe hidden': [403, 'Công thức đang bị ẩn chờ kiểm duyệt, chưa dùng được.'],
  'too many recipes': [429, 'Bạn đã có quá nhiều công thức. Xoá bớt hoặc sửa bản cũ thay vì tạo mới.'],
  'publish rate limited': [429, 'Đăng công thức quá nhanh, chờ một lúc rồi thử lại.'],
  'already reported': [409, 'Bạn đã báo cáo công thức này rồi.'],
  'cannot report own recipe': [400, 'Không báo cáo công thức của chính mình được — hãy tự ẩn nó.'],
  'invalid changelog': [400, 'Ghi chú phiên bản không hợp lệ.'],
  'invalid reason': [400, 'Lý do báo cáo không hợp lệ.'],
  'product unavailable': [400, 'Gói game này chưa mở bán.'],
  'insufficient balance': [402, 'Số dư ví không đủ cho tháng đầu. Nạp thêm vào ví rồi thử lại.'],
  'monthly quota full': [409, 'Quota gói tháng đang đầy. Hãy vào danh sách chờ hoặc chơi theo buổi/pay-by-play.'],
  'idempotency conflict': [409, 'Yêu cầu trùng mã nhưng khác nội dung. Tải lại trang rồi thử lại.'],
  'idempotency in progress': [409, 'Yêu cầu trước đang được xử lý, chờ một chút rồi tải lại trang.'],
  'invalid idempotency key': [400, 'Dữ liệu không hợp lệ, tải lại trang rồi thử lại.'],
};

export function recipeErrorResponse(error: unknown): Response {
  const message = error instanceof Error ? error.message : '';
  const mapped = ERROR_MESSAGES[message];
  if (mapped) return Response.json(
    { error: mapped[1], ...(message === 'idempotency in progress' ? { code: message } : {}) },
    { status: mapped[0] },
  );
  if (message.startsWith('invalid recipe:') || message.startsWith('invalid share code:')) {
    return Response.json(
      { error: `Công thức không hợp lệ (${message.replace(/^invalid (recipe|share code): /, '')}). Kiểm tra lại egg gốc, nguồn plugin/mod và mã sha256.` },
      { status: 400 },
    );
  }
  console.error('egg-recipe api error', error);
  return Response.json({ error: 'Có lỗi xảy ra, thử lại sau.' }, { status: 500 });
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
