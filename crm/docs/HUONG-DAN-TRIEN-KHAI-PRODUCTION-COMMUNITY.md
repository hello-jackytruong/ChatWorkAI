# Hướng dẫn triển khai ZCRM lên Production (v3.4)

> Runbook **tự chứa** cho ZCRM (mã nguồn mở, **MIT**). Gồm 2 luồng: **cài mới từ đầu**
> và **nâng cấp** bản đang chạy lên v3.4. Mọi thao tác **idempotent + giữ dữ liệu**.
>
> Thay `sub.domain.com` và `file.domain.com` bằng tên miền triển khai của bạn. Xem thêm [tài liệu API tiếng Việt](zalocrm-api/api-documentation-vi.md).

## 🚀 Quick Start — 1 lệnh (tự động)

> **Mã nguồn (repo):** https://github.com/locphamnguyen/ZaloCRM

Cài mới **hoặc** nâng cấp chỉ với **1 lệnh duy nhất** — script tự **kiểm tra & cài Docker/Compose/git nếu thiếu**, tải/cập nhật mã nguồn, backup & migrate:

```bash
curl -fsSL https://raw.githubusercontent.com/locphamnguyen/ZaloCRM/main/scripts/install.sh | bash
```

> Lệnh trên tự: kiểm tra môi trường (Docker · Docker Compose v2 · git · openssl) và **cài phần thiếu** · **clone** mã nguồn (cài mới) hoặc **`git pull`** (cập nhật) vào `~/zcrm` · chạy deploy (tự phát hiện cài mới/nâng cấp, backup DB, migrate, health-check).
> Đổi thư mục cài: `ZCRM_DIR=/srv/zcrm curl -fsSL .../install.sh | bash`. Chỉ tải/cập nhật nguồn (không deploy): thêm `SKIP_DEPLOY=1`.

### 💻 Hệ điều hành hỗ trợ

| OS | Cách chạy |
|---|---|
| **Linux** (Ubuntu/Debian/CentOS/Fedora/Alpine/Arch) | Chạy **trực tiếp** — tự cài Docker qua `get.docker.com`. *(Môi trường khuyến nghị cho VPS/server.)*<br>`curl -fsSL https://raw.githubusercontent.com/locphamnguyen/ZaloCRM/main/scripts/install.sh \| bash` |
| **Windows** *(đơn giản — không cần WSL thủ công)* | Mở **PowerShell** chạy:<br>`irm https://raw.githubusercontent.com/locphamnguyen/ZaloCRM/main/scripts/install.ps1 \| iex`<br>Script tự cài **Docker Desktop + Git** (qua winget) → clone/pull → deploy. *(Docker Desktop tự dựng WSL2 backend ngầm.)* |
| **Windows** *(cách thủ công qua WSL2)* | Cài [Docker Desktop](https://www.docker.com/products/docker-desktop/) (bật **WSL2 backend**) → mở **Ubuntu (WSL2)** → chạy như Linux:<br>`curl -fsSL https://raw.githubusercontent.com/locphamnguyen/ZaloCRM/main/scripts/install.sh \| bash` |
| **macOS** | Cài **Docker Desktop** trước (`git`/`openssl` tự cài qua Homebrew nếu thiếu) → chạy:<br>`curl -fsSL https://raw.githubusercontent.com/locphamnguyen/ZaloCRM/main/scripts/install.sh \| bash` |

> Yêu cầu chung: **Docker + Docker Compose v2**. Trên Linux script tự cài; trên Windows/macOS cài **Docker Desktop** trước (PowerShell `install.ps1` tự cài Docker Desktop giúp bạn).

**Đã có sẵn mã nguồn?** Dùng thẳng script deploy:

```bash
git clone https://github.com/locphamnguyen/ZaloCRM.git zalocrm && cd zalocrm
./scripts/zalocrm-deploy.sh          # auto: cài mới nếu chưa có, nâng cấp nếu đã chạy
```

Script tự: sinh `.env` (secret ngẫu nhiên) khi cài mới · **backup DB** trước khi nâng cấp ·
`docker compose up -d --build` (GIỮ dữ liệu, KHÔNG `-v`) · `prisma migrate deploy` · cutover ·
kiểm tra HTTP 200. Cài mới xong → mở **http://localhost:3080** → trang `/setup` tạo tổ chức + chủ.

| Lệnh | Việc |
|---|---|
| `./scripts/zalocrm-deploy.sh` | Tự phát hiện cài mới / nâng cấp |
| `./scripts/zalocrm-deploy.sh install` | Ép **cài mới** |
| `./scripts/zalocrm-deploy.sh upgrade` | Ép **nâng cấp** (vd 3.3 → 3.4) |
| `./scripts/zalocrm-deploy.sh backup`  | Chỉ **backup database** |

> Sau khi script tạo `.env`, đặt `APP_URL` cho production. Nếu dùng R2, điền các biến lưu trữ trước khi chuyển driver. Muốn làm thủ công từng bước → xem §3 (cài mới) / §6 (nâng cấp) bên dưới.

## Triển khai tự động từ nhánh crm

Trong repo ChatWorkAI, nhánh `crm` chứa riêng ứng dụng ZaloCRM. Khi nhập mã, giữ cấu trúc sau và chỉ chuyển nội dung đã được Git theo dõi, chẳng hạn từ `git archive` của commit ZaloCRM đã review.

```text
.github/workflows/crm-production.yml
crm/
  backend/
  frontend/
  mcp/
  docker/
  scripts/
  ...
```

Giữ workflow ở gốc nhánh để GitHub Actions phát hiện. Giữ các file gốc của ứng dụng trong `crm/`, bao gồm `.dockerignore`, `.gitignore` và `.env.example`. Nhánh `dev` của ChatWorkAI tiếp tục dùng pipeline hiện tại.

### Cấu hình một lần

1. Trỏ DNS của hostname CRM tới máy chủ Ubuntu đang chạy ChatWorkAI. Để tự cấp HTTPS, cổng 80 phải phục vụ được HTTP-01 và cổng 443 phải tới Nginx. Nếu có bản ghi AAAA, máy chủ cũng phải nhận được lưu lượng IPv6.
2. Trong GitHub Environment `production`, cho phép deploy từ `crm` bên cạnh nhánh đang dùng. Workflow tái sử dụng `PROD_HOST`, `PROD_USER`, `PROD_SSH_KEY`, `PROD_SSH_KNOWN_HOSTS` và `PROD_PORT` nếu có. Tài khoản SSH cần dùng được Docker Compose, Python 3 và `flock`. Chế độ tự cấu hình Nginx yêu cầu quyền root hoặc `sudo -n` để quản lý virtual host, chạy Certbot và reload Nginx. Nếu muốn deploy không cần duyệt mỗi lần, thiết lập quy tắc Environment tương ứng.
3. Lưu toàn bộ dotenv production của **CRM** trong secret `CRM_PROD_ENV_FILE`. Tạo từ [mẫu chung](../.env.example) bằng [script sinh env](../scripts/generate-production-env.sh). Chỉ điền hostname thật và credential trong file riêng hoặc GitHub Secret.

| Biến trong secret CRM | Cách dùng |
|---|---|
| `APP_URL` | URL gốc HTTPS của CRM. Web và MCP dùng cùng hostname. |
| `JWT_SECRET`, `ENCRYPTION_KEY`, `DB_PASSWORD` | Dùng giá trị do script sinh. Giữ nguyên khoá mã hoá và thông tin DB qua các lần cập nhật. |
| `CRM_ACME_EMAIL` | Email đăng ký chứng chỉ Let's Encrypt khi tự quản lý Nginx. |
| `CRM_APP_PORT` | Mặc định `3188`. App chỉ bind `127.0.0.1`. Cổng `1999` và `3123` dành cho ChatWorkAI. |
| `CRM_MANAGE_NGINX` | Mặc định `true`. Đặt `false` nếu hostname đã có virtual host HTTPS chuyển tiếp tới cổng CRM. |
| `CRM_INITIAL_ORG`, `CRM_INITIAL_OWNER_NAME`, `CRM_INITIAL_OWNER_EMAIL`, `CRM_INITIAL_OWNER_PASSWORD` | Dùng để tạo owner khi DB còn trống và trước khi mở virtual host. Có thể bỏ các giá trị này khỏi secret sau khi deploy thành công. |
| `STORAGE_DRIVER`, `S3_*` | Với R2, đặt `STORAGE_DRIVER=r2` và dùng bucket/key riêng của CRM. |
| `MCP_OAUTH_*` | OAuth tự bật khi có khoá và client. Đặt `MCP_OAUTH_ENABLED=false` để tắt OAuth. [Thiết lập client OAuth](../mcp/README.md#https-và-oauth-nội-bộ) |
| `MCP_PAT_ENABLED` | Token MCP bật mặc định. Để tắt hoàn toàn HTTP MCP, đặt biến này và `MCP_OAUTH_ENABLED` thành `false`. [Thiết lập token MCP](../mcp/README.md#token-mcp-cho-codex-và-workflow) |
| `MCP_PAT_COMBINED_ENABLED` | Mặc định bật cấp nhanh PAT kết hợp Workspace và nick, mẫu quyền và luồng thay thế. Đặt `false` để tắt, hoặc tạm tắt trong lúc nâng cấp nhiều replica. |
| `MCP_PAT_INBOX_ENABLED` | Nhóm token MCP mở rộng cho Inbox, nhãn, báo cáo và sức khỏe nick bật mặc định. Đặt `false` để tắt riêng nhóm mở rộng. |
| `MCP_PAT_ASSISTANT_ENABLED` | Nhóm token cho Trợ lý, AI nội bộ, chatbot, tài liệu, lịch sử và replay bật mặc định. Đặt `false` để dừng các nhóm này. |
| `MCP_PAT_ORGANIZATION_ENABLED` | Nhóm token cho quản trị tổ chức, CRM, Inbox và kho phương tiện bật mặc định. Đặt `false` để dừng các nhóm này. |
| `MCP_PAT_ZALO_ENABLED` | Nhóm token cho nick, nhóm Zalo và Marketing bật mặc định. Đặt `false` để dừng các nhóm này. |
| `ZALO_LABEL_SYNC_ENABLED`, `ZALO_PRESENCE_SYNC_ENABLED`, `ZALO_FRIEND_SYNC_ENABLED` | Mặc định bật. Đặt từng biến thành `false` để tắt tác vụ đồng bộ nền tương ứng. |

### Kiểm tra pull request vào crm

Check **CRM PR checks** chạy bộ test logic backend, frontend và MCP cùng kiểm tra kiểu và ShellCheck. GitHub cho phép merge vào `crm` khi check đang chạy hoặc thất bại.

### Mỗi lần merge hoặc push vào crm

Workflow chạy song song hai job:

- `tests` chạy lại bộ kiểm tra logic như trên PR.
- `build_image` build production image. Nếu thư mục migration có thay đổi so với lần deploy thành công gần nhất, job dùng chính image đó để chạy `prisma migrate deploy` trên PostgreSQL 16 trống và cô lập. Nếu chưa xác định được mốc so sánh, job cũng chạy kiểm tra. Image chỉ được đẩy sang GHCR sau khi bước này thành công hoặc được bỏ qua.

Job `deploy` đợi cả hai job thành công, rồi chuyển thông tin release qua SSH và kéo đúng image theo digest do `build_image` trả về. Compose dùng project `zalocrm-production` với volume và network riêng. PostgreSQL và Redis chỉ chạy trong Docker. Release và backup nằm trong thư mục `~/.local/share/zalocrm-production` của tài khoản SSH. Virtual host do pipeline quản lý nằm trong `/etc/nginx/conf.d/zalocrm-production.conf` cùng chứng chỉ riêng.

Trước khi migrate, pipeline tạo và kiểm tra backup PostgreSQL. Sau khi bật bản mới, nó xác minh HTTPS, UI và health của đúng release, cùng OAuth discovery và yêu cầu xác thực nếu MCP bật. Nếu activation thất bại, pipeline thử khôi phục image và env trước. Migration đã áp dụng cần tương thích với bản trước để app có thể chạy lại trên schema mới. Thay đổi domain, cổng hoặc thông tin DB yêu cầu cutover riêng. Lần đầu deploy và các lần cập nhật sau dùng cùng workflow.

### Chạy test sâu ở local

Chạy từ thư mục `crm/` sau khi đã cài dependency cho backend, frontend và MCP. Bộ test sâu cần Node.js 22, PostgreSQL, Redis, ShellCheck và các thư viện hệ thống để chạy Chromium. Test sử dụng dữ liệu và dịch vụ kiểm thử riêng.

```bash
bash scripts/test-local-deep.sh
```

Lệnh này chạy các suite tích hợp PostgreSQL/Redis, kiểm tra quyền và bốn luồng Playwright từng chạy trên CI. Để thử cài mới qua Docker ở local, build image rồi chạy smoke test bằng image đó. Có thể chạy riêng kiểm tra migration bằng `bash scripts/deployment/test-migrations.sh <image>`.

```bash
docker build -f docker/Dockerfile -t zalocrm:local-smoke .
bash scripts/deployment/ci-smoke.sh zalocrm:local-smoke
```

Để chạy lại riêng nhóm logic của CI, dùng `bash scripts/test-ci-logic.sh` sau khi đã sinh Prisma Client.

Riêng lần nâng cấp sang hàng đợi chatbot hỗ trợ nhiều thao tác, worker cũ và schema mới dùng hai khóa giao nhận khác nhau. Pipeline dừng app cũ, chờ tiến trình kết thúc, rồi mới tạo và kiểm tra bản sao lưu cuối trước khi chạy migration. CRM sẽ gián đoạn trong khoảng này. Những lệnh gọi Zalo còn đang thực hiện khi tiến trình dừng có thể chưa rõ kết quả. Mở `chatbot-unresolved-before-migration.csv` trong thư mục release để tra mã thao tác, trạng thái và mã lần gửi cần đối soát. Nếu kích hoạt thất bại sau khi schema đã đổi hoặc chưa xác định được trạng thái schema, worker cũ phải tiếp tục dừng. Liên kết `current` lúc đó có thể vẫn trỏ vào release cũ. Triển khai bản sửa tương thích với schema mới, kiểm tra các lượt **Chờ đối soát** trong Inbox rồi mới mở lại gửi. Các lần phát hành sau giữa hai bản cùng hỗ trợ schema mới có thể khôi phục image trước như thường lệ.

Để kiểm tra chín tình huống dừng và khôi phục worker trên máy phát triển macOS, chạy từ thư mục `crm/`. Môi trường Linux dùng cùng `flock` và GNU `mv` như máy triển khai.

```bash
docker run --rm --network none -v "$PWD/scripts/deployment:/fixture:ro" python:3.11 python -B -m unittest discover -s /fixture -p test_production_cutover.py
```

### Kiểm tra quyền trước khi phát hành

Áp migration PAT kết hợp trước khi khởi động phiên bản mới. Nếu nâng cấp nhiều replica theo đợt, đặt `MCP_PAT_COMBINED_ENABLED=false` tạm thời và bỏ cấu hình này khi gateway, REST và worker đều đã nâng cấp. Kiểm token cũ, OAuth và stdio trên staging. Cấp một token kết hợp, kiểm `search_contacts`, `list_conversations` và một nick chỉ có quyền đọc. Khi cần rollback, tắt `MCP_PAT_COMBINED_ENABLED` trên toàn bộ replica và giữ migration đã áp dụng. Token kết hợp dừng thực thi và vẫn có thể thu hồi từ phiên bản mới. Token cũ tiếp tục theo chính sách hiện hành.

Chạy `bash scripts/test-authorization.sh` từ thư mục `crm/` sau khi cài dependencies backend và MCP. Script tạo PostgreSQL biệt lập trên Unix socket, chạy migration và kiểm quyền. Fixture realtime có Redis riêng. Bộ test sâu ở local cũng gọi script này.

1. Lưu bản đối chiếu nhóm quyền đang dùng. Chủ tổ chức duyệt quyền lịch hẹn, AI, chatbot, MCP và Public API theo từng nhóm trước khi phát hành. Trưởng phòng mới mặc định có phạm vi theo cây phòng ban. Nhóm hiện hữu giữ cấu hình đã lưu để người quản trị đối chiếu.
2. Để `CONTACT_VIEW_ALL_ENABLED=false` đến khi chủ tổ chức đã rà hết các nhóm có `contact.view_all`. Đây là cờ chung cho tiến trình CRM. Bật cờ sẽ áp dụng quyền xem toàn tổ chức cho mọi nhóm đã có grant đó. Quyền chỉnh sửa vẫn dùng phạm vi bản ghi được giao.
3. Kiểm tra `ACCESS_TOKEN_TTL=15m` và luồng đăng nhập lại. Access token cũ thiếu mã phiên sẽ bị từ chối. Thử logout một thiết bị, khóa nhân viên và thu hồi ACL nick trong khi thiết bị khác đang kết nối.
4. Nghiệm thu AI và chatbot bằng tài khoản chỉ có quyền sử dụng, tài khoản quản trị và người duyệt hành động. Nếu dùng endpoint AI tùy chỉnh, cấu hình danh sách HTTPS origin được phép qua `AI_CUSTOM_PROVIDER_ORIGINS` và khóa riêng của tổ chức cho endpoint đó. Kiểm MCP qua cả HTTP và stdio. Xác nhận thao tác ghi đủ quyền chạy trực tiếp, gọi lại cùng mã không tạo thao tác lặp và yêu cầu bị từ chối sau khi mất quyền.
5. Chuyển từng tích hợp sang khóa Public API mới, giới hạn thao tác và người đại diện theo nghiệp vụ. Chạy migration trên bản sao dữ liệu trước khi cấp khóa. Kiểm tích hợp bằng dữ liệu thử của hai tổ chức và thử thu hồi khóa.
6. Với quản lý MCP theo workspace, áp migration trước rồi đưa toàn bộ backend và worker lên bản hiểu trạng thái tạm dừng/thu hồi. Kiểm một luồng cấp OAuth, gọi tool, tra nhật ký, thu hồi và từ chối lần gọi kế. Kiểm Redis ngắt thì tool tạm không khả dụng và trang quản lý vẫn dùng được nếu PostgreSQL còn hoạt động. Khi buộc quay về bản chưa kiểm quyết định thu hồi của workspace, dừng các luồng MCP bị ảnh hưởng trước khi hạ bản. [Hướng dẫn Cài đặt MCP](../mcp/README.md#cài-đặt-mcp-theo-workspace).
7. Trên staging, cấp một token chỉ đọc, kiểm tool ghi bị từ chối và thu hồi. Mở yêu cầu xác nhận trong CRM, đăng nhập lại nếu phiên chưa có cookie xác nhận và kiểm SDK chỉ nhận một thao tác. Triển khai đủ backend và worker trước khi mở quyền cấp token để cả tác vụ nhắc lịch cùng hiểu chính sách mới. [Hướng dẫn token và xác nhận](../mcp/README.md#token-mcp-cho-codex-và-workflow).

Dừng rollout khi phát hiện dữ liệu vượt phạm vi, thao tác thiếu audit, lỗi phiên tăng bất thường hoặc workflow đã cấp quyền ngừng hoạt động. Tạm dừng tích hợp hoặc hành động tự động bị ảnh hưởng trong khi xử lý.

## Tính năng chính
Chat đa nick Zalo (realtime Socket.IO), danh bạ/CRM + chấm điểm (lead scoring), lịch hẹn & nhắc hẹn,
media (ảnh/video/audio/file qua Cloudflare R2 hoặc ổ đĩa), cầu **Zalo ↔ Telegram**, RBAC + tổ chức + audit,
AI assistant (Anthropic/Gemini/OpenAI/Qwen/Kimi), analytics, PWA mobile + push.

---

## 1. Yêu cầu

- Docker + Docker Compose. VPS gợi ý **2–4 vCPU / 4 GB RAM / 80 GB SSD**.
- URL HTTPS cho app. Nếu dùng R2, chuẩn bị bucket, API key và URL đọc tệp của bucket (xem §5).

---

## 2. Lấy source + tạo `.env`

```bash
git clone https://github.com/locphamnguyen/ZaloCRM.git zalocrm && cd zalocrm
./scripts/generate-production-env.sh --app-url https://sub.domain.com
```

Script dùng OpenSSL để tự sinh `JWT_SECRET`, `ENCRYPTION_KEY` và `DB_PASSWORD` cho cài mới, tạo file với quyền `600` và giữ nguyên file nếu đã có. Có thể chạy riêng trên máy local để chuẩn bị cấu hình. Nếu bỏ `--app-url`, điền `APP_URL` trước khi triển khai.

| Biến | Ghi chú |
|---|---|
| `APP_URL` | URL HTTPS công khai. `CRM_LOGIN_URL` mặc định dùng cùng URL. |
| `STORAGE_DRIVER`, `S3_*` | Chọn `r2` sau khi điền các biến trong [hướng dẫn R2](HUONG-DAN-CAU-HINH-CLOUDFLARE-R2.md). |
| `TELEGRAM_BRIDGE_BOT_TOKEN` | (tuỳ chọn) bật cầu Zalo↔Telegram; để trống = cầu TẮT |
| `ANTHROPIC_AUTH_TOKEN` … | (tuỳ chọn) token AI nếu dùng |

Compose mặc định dùng Postgres và Redis nội bộ. Đặt `COMPOSE_DATABASE_URL` hoặc `REDIS_URL` khi có endpoint riêng.

> `.env` đã được `.gitignore` + `.dockerignore` — không commit, không lọt vào image.

---

## 3. Build + chạy + tạo DB

```bash
# clamav + backup là service tuỳ chọn (antivirus mặc định TẮT: MEDIA_AV_ENABLED=0)
# → chỉ chạy core services:
docker compose up -d --build app db redis     # ~3-8 phút lần đầu
docker compose ps                                              # app/db/redis "Up"

# App KHÔNG tự migrate — chạy thủ công:
docker exec zalo-crm-app npx prisma migrate deploy            # → "All migrations ... applied"
docker compose restart app                                    # boot sạch sau khi có bảng
```

Kiểm tra nhanh:
```bash
curl -s -o /dev/null -w "root / -> %{http_code}\n" http://localhost:3080/        # 200
curl -s http://localhost:3080/api/v1/setup/status                               # {"needsSetup":true}
docker logs zalo-crm-app 2>&1 | grep -i "running on"                            # Zalo CRM running on ...
```

> 🛑 **KHÔNG dùng `-v` khi rebuild — sẽ MẤT DATABASE.** Xem [§3a](#3a-an-toàn-dữ-liệu-khi-rebuild-đừng-mất-database).

---

## 3a. An toàn dữ liệu khi rebuild (ĐỪNG mất database)

> Triệu chứng khi làm sai: **rebuild xong đăng nhập lại bị đá về `/setup-password`** (hoặc `/setup`
> báo `needsSetup:true`). Đó KHÔNG phải bug — là do **database đã bị xoá**: tài khoản mất → app về
> first-run → owner tạo lại có `passwordChangedAt = null` → router guard ép đổi mật khẩu lần đầu.

Postgres, Redis và file local nằm trong Docker named volumes. File R2 nằm trong bucket và có vòng đời riêng.

| Lệnh | DB/tài khoản | Khi nào dùng |
|---|---|---|
| `docker compose up -d --build app` | ✅ GIỮ | **Rebuild thường (mặc định)** — đổi code, fix |
| `docker compose restart app` | ✅ GIỮ | Đọc lại `.env` sau khi sửa (không đổi code) |
| `docker compose down` | ✅ GIỮ | Tắt tạm; `up -d` lên lại còn nguyên dữ liệu |
| `docker compose down **-v**` | 🛑 **XOÁ SẠCH** | **CHỈ** khi cố ý reset từ đầu |

**Vì sao đôi khi vẫn phải `-v`?** Mật khẩu `DB_PASSWORD`
được **"đóng băng" vào volume lúc khởi tạo lần đầu**. Đổi các mật khẩu này về sau → muốn áp được
**bắt buộc** `down -v` (và **mất dữ liệu**). → Hãy **chốt mật khẩu ngay từ đầu** (§2). Nếu buộc phải
đổi mà muốn giữ dữ liệu: backup trước rồi restore sau khi recreate.

```bash
# Backup trước mọi thao tác mạo hiểm:
docker exec zalo-crm-db pg_dump -U crmuser zalocrm > backup-$(date +%F-%H%M).sql
```

---

## 4. Tạo tài khoản chủ (owner) lần đầu

Mở `https://sub.domain.com` → trang **/setup** tự hiện → tạo tổ chức + owner. Kiểm tra:
```bash
curl -s https://sub.domain.com/api/v1/setup/status   # {"needsSetup":false} sau khi tạo
```
Sau đó **Cài đặt → Tài khoản Zalo → Thêm nick → quét QR** (KHÔNG mở Zalo Web cùng lúc).

---

## 5. HTTPS qua Cloudflare Tunnel

Đặt origin HTTPS của ứng dụng trong `APP_URL`. Nếu dùng tunnel trên dashboard Cloudflare,
thêm một route từ hostname của ứng dụng tới cổng local. Cùng hostname phục vụ giao diện,
REST, WebSocket, `/mcp` và OAuth. Khi bật MCP, xem các biến cần thiết trong [hướng dẫn MCP](../mcp/README.md#https-và-oauth-nội-bộ).

| Public hostname | Service |
|---|---|
| `crm.example.com` | `http://localhost:3080` |

Local storage phục vụ file dưới `/files/`. Với R2, đặt `S3_PUBLIC_URL` là URL HTTPS dùng để đọc file từ gốc bucket. URL này được cấu hình trên R2. [Hướng dẫn R2](HUONG-DAN-CAU-HINH-CLOUDFLARE-R2.md)

Kiểm tra ứng dụng qua HTTPS bằng `curl -fsS https://crm.example.com/health`.

---

## 6. Nâng cấp bản đang chạy lên **v3.4** (từ bản cũ → mới)

> **Idempotent + GIỮ dữ liệu.**

**Có gì mới ở v3.4:** cầu **Zalo ↔ Telegram** (2 chiều, media), media forward/mirror đầy đủ,
clamav image tag `1.4`, nhiều fix hiệu năng & UI. **Migration mới** (additive — an toàn):
`telegram_bridge_phase0` và một số migration phụ. **Biến `.env` mới (tuỳ chọn):**
`TELEGRAM_BRIDGE_BOT_TOKEN`.

```bash
# B1 — BACKUP DB trước (bắt buộc)
docker exec zalo-crm-db pg_dump -U crmuser zalocrm > backup-truoc-nang-cap-$(date +%F-%H%M).sql
ls -lh backup-truoc-nang-cap-*.sql        # phải > 0 byte

# B2 — Lấy code mới
git pull

# B3 — Kiểm .env: GIỮ NGUYÊN JWT_SECRET / ENCRYPTION_KEY / DB_PASSWORD và thông tin kho lưu trữ hiện hành (đổi = mất phiên/dữ liệu).
#      (Tuỳ chọn) thêm TELEGRAM_BRIDGE_BOT_TOKEN để bật cầu Telegram.

# B4 — Build lại, GIỮ DB (KHÔNG -v — xem §3a)
docker compose up -d --build app

# B5 — Migrate DB (BẮT BUỘC — LUÔN deploy, KHÔNG "migrate dev")
docker exec zalo-crm-app npx prisma migrate deploy

# B6 — Cutover: ép mọi user đăng nhập lại 1 lần (đóng token cũ)
docker exec zalo-crm-db psql -U crmuser -d zalocrm -c "UPDATE users SET jwt_token_version = jwt_token_version + 1;"
docker compose restart app
```

> 🛑 **CHỈ `up -d --build app`, KHÔNG `down -v`** (down -v xoá DB → mất tài khoản → đăng nhập lại bị
> đá về `/setup-password`). Đổi `crmuser`/`zalocrm` nếu `.env` đặt `DB_USER`/`DB_NAME` khác.

**B7 — Kiểm tra sau nâng cấp:**
```bash
curl -s -o /dev/null -w "root → %{http_code}\n" http://localhost:3080/                 # 200
curl -sI http://localhost:3080/ | grep -i content-security-policy                       # có header CSP
docker exec zalo-crm-db psql -U crmuser -d zalocrm -tAc "SELECT count(*) FROM users;"   # >0 (DB còn nguyên)
```
> User cần **đăng nhập lại 1 lần** sau B6 (đúng, không phải lỗi). Đăng nhập xong vào thẳng dashboard.

**B8 — Siết bảo mật sau khi kiểm tra:** Đặt `CSP_MODE=enforce` trong `.env` sau khi kiểm tra log `report-only`, rồi chạy `docker compose up -d app`.
Socket.IO luôn yêu cầu access token của phiên đăng nhập còn hiệu lực. Tài khoản dùng token cũ cần đăng nhập lại.
Font giao diện được phục vụ cùng origin. CSP cho phép Cloudflare Web Analytics chèn tự động
script beacon và gửi số liệu về `/cdn-cgi/rum` trên cùng domain.

Trên bản Community, màn Chat ẩn mẫu tin nhắn và theo dõi bằng Automation vì các API này thuộc bản Extension.
Sau nâng cấp, kiểm tra tab Network → WS khi mở Chat: một kết nối Socket.IO đang mở trong mỗi tab có màn dùng realtime.
Thử mất mạng rồi nối lại trong khi hội thoại đang mở. Chat tải bù qua API theo từng trang tới phần lịch sử đã có,
đồng thời tiếp tục nhận sự kiện mới. Test QR riêng bằng cách mở hộp quét mã rồi ngắt và nối mạng.
Triển khai frontend và backend cùng bản để frontend nhận xác nhận đã vào room QR và con trỏ tải bù tin nhắn.
Kiểm tra bằng hai tài khoản cùng tổ chức với quyền nick khác nhau. Sau khi thu hồi ACL, tài khoản bị thu hồi
ngừng nhận sự kiện của nick ngay cả khi tab vẫn mở. Với nick riêng tư, xác nhận chỉ tab của chính chủ có cookie
mở khóa còn hiệu lực nhận được nội dung. Các thao tác mở và khóa phiên Privacy sẽ kết nối lại Socket.IO.

### Kiểm tra cách ly PostgreSQL trên staging

Ứng dụng lấy kết nối từ `DATABASE_URL`, do Compose cấp từ `COMPOSE_DATABASE_URL`.
Prisma CLI ưu tiên `MIGRATION_DATABASE_URL` khi biến này có trong tiến trình chạy migration.
Nạp DSN migration từ kho bí mật vào tiến trình migration riêng. DSN runtime dùng một role
PostgreSQL chỉ có quyền dữ liệu, độc lập với role quản lý schema. Cấu hình Compose mặc định
tiếp tục dùng cơ chế kết nối hiện tại.

1. Trên bản sao staging, chạy đầy đủ migration bằng role schema. Cấp quyền cho role runtime đã
   tạo qua [tenant-runtime-role.sql](../backend/prisma/rls/tenant-runtime-role.sql), truyền tên
   role bằng `psql -v ON_ERROR_STOP=1 -v runtime_role=crm_runtime`. Chạy lại script sau migration
   tạo bảng mới. Role runtime phải có LOGIN và quyền dữ liệu cần thiết. Script kiểm role có thể
   nhận đặc quyền quản trị schema, quyền thay policy hoặc quyền truy cập bảng migration.
2. Khởi động staging bằng DSN runtime, `RLS_SET_CONFIG=true` và `TENANT_GUARD_MODE=warn`.
   Chạy các luồng đăng nhập, refresh, token lịch hẹn, worker, Chatbot, MCP, Public API và Socket.IO
   với hai tổ chức mẫu. Kiểm tra log tenant guard và phân loại từng query thiếu scope theo nguồn.
3. Dùng role schema chạy [tenant-rls.sql](../backend/prisma/rls/tenant-rls.sql) trên bản sao đó.
   Script kiểm các FK trực tiếp đến dữ liệu tenant trước khi áp policy, trong cùng một transaction.
   Nếu script báo quan hệ lệch tổ chức, sửa dữ liệu trên bản sao theo nghiệp vụ và kiểm tra lại.
4. Chạy lại canary với `TENANT_GUARD_MODE=enforce`. Đối chiếu số bản ghi và tác vụ hợp lệ,
   truy vấn liên tiếp qua connection pool và tình huống mất context. Lưu revision, kết quả, role
   dùng kiểm tra và cảnh báo còn lại. Khi có hồi quy, dừng rollout và giữ bản hardened tương thích
   với schema để kiểm lại quyền của role và luồng nghiệp vụ.

Đăng nhập, tra fingerprint credential, đổi refresh token và tìm mã ngắn lịch hẹn cần truy vấn
bootstrap trước khi biết tổ chức. Các đường này khai báo system scope trong source.
Worker discovery chỉ lấy trường cần để xác định công việc, rồi xử lý theo scope tổ chức.

### Đổi `S3_PUBLIC_URL` trên hệ đang chạy (2 việc hay quên)
```bash
docker compose up -d app   # a. restart KHÔNG đủ — phải recreate để đọc lại .env
# b. URL ảnh cũ lưu TUYỆT ĐỐI trong DB → rewrite:
docker exec zalo-crm-db psql -U crmuser -d zalocrm -c \
  "UPDATE media_blobs SET public_url = replace(public_url, '<URL-CŨ>', '<URL-MỚI>') WHERE public_url LIKE '<URL-CŨ>%';"
```

### Rollback (nếu sự cố nặng)

Kiểm tra phiên bản đích hỗ trợ schema giao nhận hiện tại trước khi dùng lệnh dưới đây. Khi cần quay về worker có khóa giao nhận cũ sau migration nhiều thao tác, giữ app dừng và chuẩn bị khôi phục dữ liệu trên bản sao riêng, có đối chiếu cả tin đã phát sau thời điểm backup.

Với bot dùng **Lập kế hoạch gửi theo thứ tự**, bật khả năng đọc kế hoạch v3 trên backend, frontend và worker trước khi bật tùy chọn bot. Để quay về cách soạn cũ, tắt tùy chọn trên bot và dùng bản phát hành còn đọc được v3 để xem lại nháp, lịch sử và xử lý các lượt đang đối soát. Cutover tự động kiểm và chặn lùi về binary không đọc được khi còn bản ghi v3. Giữ bản ghi và biên nhận để đối soát, kể cả khi đã tắt media tự động.

```bash
git checkout <branch-hoặc-commit-cũ> && docker compose up -d --build app
# Migration additive (không drop dữ liệu) → thường KHÔNG cần rollback DB. Nếu cần:
cat backup-truoc-nang-cap-*.sql | docker exec -i zalo-crm-db psql -U crmuser zalocrm
```

---

## 7. Giấy phép

ZaloCRM được phát hành theo [giấy phép MIT](../LICENSE).

---

## 8. Sự cố thường gặp

| Triệu chứng | Xử lý |
|---|---|
| **Rebuild xong đăng nhập bị đá về `/setup-password`** | DB bị xoá do rebuild kèm **`down -v`**. Dùng `docker compose up -d --build app` (giữ volume). Xem [§3a](#3a-an-toàn-dữ-liệu-khi-rebuild-đừng-mất-database). |
| `migrate deploy` báo lỗi quan hệ/cột | DB thiếu bảng → chụp log gửi dev; KHÔNG `migrate dev` |
| Build fail `npm run build` | `cd backend && npx tsc` xem lỗi thật → vá rồi build lại |
| `clamav/clamav:1.x not found` khi `docker compose up` (không kèm tên service) | clamav/backup tuỳ chọn — chạy `docker compose up -d --build app db redis` |
| Boot đầu log lỗi liên quan bảng chưa tồn tại | transient trước `migrate deploy`; sau migrate + `restart app` hết |
| Ảnh chat không hiển thị | `S3_PUBLIC_URL` chưa HTTPS công khai / chưa thêm hostname `file.domain.com` (§5) |
| Mất kết nối Zalo | tự reconnect ~30s; không được → Tài khoản Zalo quét QR lại (KHÔNG mở Zalo Web) |
