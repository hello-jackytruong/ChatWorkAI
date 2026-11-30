# Đóng góp cho ZaloCRM

Cảm ơn bạn đã quan tâm đóng góp! Tài liệu này mô tả quy trình và các điều kiện pháp lý.

Mã nguồn công khai: <https://github.com/locphamnguyen/ZaloCRM>

## Giấy phép đóng góp

ZaloCRM phát hành theo [giấy phép MIT](LICENSE). Khi gửi đóng góp, bạn đồng ý phát hành đóng góp đó theo giấy phép MIT.

### DCO (Developer Certificate of Origin)

Mỗi commit phải có dòng **`Signed-off-by`** chứng nhận bạn có quyền đóng góp (xem [DCO](DCO)):

```bash
git commit -s -m "feat: mô tả thay đổi"
# → tự thêm: Signed-off-by: Tên Bạn <email@example.com>
```
Cấu hình `git config user.name` / `user.email` đúng trước khi commit.

## Quy trình

1. **Fork** `locphamnguyen/ZaloCRM` → tạo branch từ nhánh chính: `git checkout -b feat/ten-tinh-nang`.
2. Code + **chạy kiểm tra trước khi gửi**:
   ```bash
   (cd backend && npx tsc --noEmit)      # backend typecheck
   (cd frontend && npx vue-tsc -b)       # frontend typecheck
   (cd frontend && npm run build)        # build thật (bắt lỗi SFC/CSS)
   ```
3. Commit theo **Conventional Commits** + `-s` (DCO):
   `feat:`, `fix:`, `refactor:`, `docs:`, `chore:`, `test:` …
4. Mở **Pull Request** về `locphamnguyen/ZaloCRM`, mô tả rõ thay đổi + cách kiểm thử.

## Quy ước code

- TypeScript strict; backend NodeNext (import `.js` extension). Vue 3 `<script setup>`.
- **KHÔNG commit secrets** — `.env` đã được `.gitignore`. Dùng `.env.example` làm mẫu.
- Viết code theo phong cách sẵn có của file xung quanh (naming, comment, idiom).

## Báo lỗi / đề xuất

Mở **Issue** trên `locphamnguyen/ZaloCRM` với: mô tả, bước tái hiện, log/ảnh, môi trường (OS, Docker, version).
Lỗi bảo mật nên được báo riêng qua email của đơn vị bảo trì. Địa chỉ mẫu là `contact@example.com`.
