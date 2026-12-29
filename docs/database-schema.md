# Database schema (`schema.sql`)

`schema.sql` ở gốc repo là toàn bộ DDL SQLite của micahost (bảng, index,
`PRAGMA user_version`), triển khai được ngay trên database trống:

```bash
sqlite3 micahost.sqlite < schema.sql
```

Không bắt buộc phải chạy trước: app tự tạo/migrate schema khi boot
(`database()` + các `ensure*Schema` của từng module), và mọi migration đều
idempotent nên áp `schema.sql` trước rồi boot vẫn an toàn. File này hữu ích
khi cần dựng DB thủ công, review schema, hoặc cấp quyền/đối chiếu với bên
ngoài mà không cần chạy app.

## Sinh lại và giữ đồng bộ

```bash
bun run db:schema
```

Lệnh này boot một database tạm trống, gọi `ensureAllSchema()`
(`server/schema.ts` — điểm đăng ký duy nhất cho mọi bảng lazy của các
module tính năng), rồi dump `sqlite_master` ra `schema.sql`. Không sửa tay
`schema.sql`.

Sau khi thêm bảng/index mới:

1. Đăng ký `ensure*Schema` của module vào `ensureAllSchema()` nếu là bảng lazy mới.
2. Chạy `bun run db:schema`.
3. Commit cả `schema.sql` lẫn code.

`server/schema-sql.test.ts` chặn drift: test so `schema.sql` với schema
sống của app và áp file lên database trống rồi đối chiếu toàn bộ
bảng/index, `user_version`, `integrity_check` và `foreign_key_check`.
