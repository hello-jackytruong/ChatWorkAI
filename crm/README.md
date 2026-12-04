# ZCRM v3.4 — Quản lý nhiều tài khoản Zalo cá nhân

Hệ thống quản lý tập trung nhiều tài khoản Zalo cá nhân trên 1 giao diện web. Chat real-time, gửi ảnh/video/audio/file qua Cloudflare R2, cầu **Zalo ↔ Telegram** 2 chiều, AI assistant, tích hợp đa nền tảng, analytics nâng cao, PWA mobile.

**Mã nguồn mở** theo [giấy phép MIT](LICENSE).

## Ảnh chụp giao diện

| Dashboard | Báo cáo |
|---|---|
| ![Dashboard](docs/release-images/v3.4/01-dashboard.png) | ![Báo cáo](docs/release-images/v3.4/07-reports.png) |

| Chat | Khách hàng |
|---|---|
| ![Chat](docs/release-images/v3.4/02-chat.png) | ![Khách hàng](docs/release-images/v3.4/03-contacts.png) |

| Nhóm | Lịch hẹn |
|---|---|
| ![Nhóm](docs/release-images/v3.4/05-groups.png) | ![Lịch hẹn](docs/release-images/v3.4/06-appointments.png) |

> 📖 Hướng dẫn cài đặt & triển khai đầy đủ: [docs/HUONG-DAN-TRIEN-KHAI-PRODUCTION-COMMUNITY.md](docs/HUONG-DAN-TRIEN-KHAI-PRODUCTION-COMMUNITY.md).
> 📣 Changelog đầy đủ (mọi phiên bản): [CHANGELOG.md](CHANGELOG.md).

## Tag thành viên nhóm Zalo

Trong hội thoại nhóm, gõ `@` và chọn thành viên theo tên hoặc UID. CRM lưu danh sách theo nick đang gửi và nhóm, kể cả người chưa nhắn. Khi danh sách chưa đầy đủ, ô chọn cho phép thử lại. Khi trả lời có trích dẫn, chọn **Tag người gửi** để thêm mention của người đó. Chọn **@All · Tất cả thành viên** để gọi cả nhóm khi Zalo cho phép. Gõ chữ `@All` đơn thuần sẽ gửi văn bản.

## Tính năng

### Trợ lý trực tin nhắn

Cấu hình bot theo nick, tạo bản nháp cho nhân viên hoặc trả lời tự động. Mỗi lượt có lịch sử gắn với tài liệu, công cụ và trạng thái giao nhận. [Hướng dẫn thiết lập và kiểm tra câu trả lời](docs/huong-dan-tro-ly-chatbot.md).

### Hồ sơ khách hàng mở thẻ

Mở **Khách hàng → Hồ sơ khách hàng** để tạo, tìm và theo dõi hồ sơ theo trạng thái. Trên điện thoại, có thể mở thẳng từ nút **Hồ sơ** ở cuối thanh menu dưới. Tên và số điện thoại chính là hai trường bắt buộc. CRM gắn hồ sơ vào khách hàng đã có cùng số chuẩn hóa, với tối đa một hồ sơ cho mỗi khách. Tìm theo tên, số điện thoại hoặc đúng sáu số cuối CCCD. Phần **Mở thẻ** cũng có trong chi tiết khách hàng, cùng ghi chú và lịch sử hiện có.

Người có quyền cài đặt quản lý dòng thẻ trong **Cấu hình dòng thẻ**. Khi chọn dòng thẻ, CRM áp dụng số ngày kích hoạt và số tháng miễn phí thường niên cho hồ sơ. Hạn tính từ ngày duyệt, với mặc định 30 ngày để kích hoạt. Hồ sơ cũ giữ cấu hình đã áp dụng. [Tra cứu và chỉnh sửa hồ sơ từ MCP](mcp/README.md#hồ-sơ-khách-hàng-mở-thẻ).

### Đồng bộ lịch sử chat Zalo

Mở **Tài khoản Zalo → Chi tiết nick → Đồng bộ lịch sử**. Chủ nick có thể bấm **Đồng bộ tất cả** và xác nhận trên Zalo điện thoại. CRM chạy phần điện thoại trước, sau đó lấy lịch sử còn lại từ Zalo và hiển thị trạng thái từng nguồn. CRM xác nhận yêu cầu và chạy đồng bộ nền. Mở lại chi tiết tài khoản để xem tiến độ, số tin đã nhập, khoảng thời gian đã thấy và phần còn thiếu. Có thể dừng hoặc tiếp tục một lượt gián đoạn theo quyền. Với nick riêng tư, chủ nick cần mở phiên riêng tư. Lịch sử nhóm có điểm tiếp tục. Phạm vi tin nhắn cá nhân còn phụ thuộc hàng đợi Zalo công bố qua SDK.

CRM lưu tệp lịch sử khi có kho riêng tư. Docker dev cấp volume mặc định tại `/var/lib/zalo-crm/history-media`. Với cài đặt local khác, `ZALO_HISTORY_MEDIA_PRIVATE_DIR` phải là thư mục có sẵn trên volume bền, nằm ngoài thư mục tải lên công khai và thư mục static. Với R2, `ZALO_HISTORY_MEDIA_PRIVATE_BUCKET` phải là bucket riêng tư, khác bucket công khai. URL nguồn được mã hóa bằng `ZALO_HISTORY_MEDIA_URL_KEY` dạng hex 32 byte nếu được cấu hình, hoặc khóa dẫn xuất riêng từ `ENCRYPTION_KEY`. Giữ ổn định khóa và kho lưu trữ. `ZALO_HISTORY_MEDIA_ENABLED=0` tạm dừng tải tệp. Bản sao được đọc qua API CRM có kiểm tra quyền. Tệp lỗi tạm thời có thể thử lại qua đồng bộ lịch sử. Đường lưu hiện giới hạn 24 MiB mỗi tệp. CRM giữ dòng chat và chú thích khi thiếu tệp hoặc vượt giới hạn.

Mục Điện thoại hiển thị trên mọi nick. Chủ nick xác nhận một lần trên Zalo sau khi mở khóa với nick riêng tư. CRM giữ gói tối đa 32 MiB trong Redis ở dạng mã hóa tối đa 2 giờ, gắn với người xác nhận, nick và tài khoản Zalo. `ENCRYPTION_KEY` phải có ít nhất 32 ký tự. Nút **Tiếp tục đồng bộ** sử dụng lại gói và giữ nguyên quyền kiểm tra của lượt mới. CRM dọn gói sau khi hoàn tất hoặc khi chủ nick dừng tác vụ. Bộ nhập đọc các tệp có cấu trúc `ChatContent` được hỗ trợ, đối chiếu ID với dữ liệu đã có và dùng API SDK để ánh xạ ID. Tin có hẹn giờ tự xóa được đếm riêng và không lưu thành tin lâu dài. Tệp không có nguồn khả dụng vẫn giữ dòng chat. CRM chỉ tải gói từ hostname Zalo đã xác minh, có thể đặt hostname bằng `ZALO_PHONE_PROBE_HOSTS`. `ZALO_PHONE_PROBE_DISCOVER_HOST=1` với danh sách trống chỉ ghi nhận hostname.

### Mới trong v3.4
- **Giao diện mới** — Redesign toàn diện UI: layout, theme sáng/tối, responsive desktop/mobile
- **Giao diện Dashboard mới** — Trang điều hành thiết kế lại, biểu đồ + KPI trực quan hơn
- **Nâng cao bảo mật** — Access token ngắn + **refresh token rotation**, CSP + security headers, RBAC phòng ban/đội nhóm, audit log, Privacy PIN
- **Quét nhóm Zalo** — Quét nhóm & danh sách thành viên (GroupMember/GroupScan) bằng worker nền, trong menu Marketing
- **Bộ báo cáo mới** — Tổng quan điều hành · Vận hành Nick Zalo · Hiệu suất Sale & Team · Tương tác khách hàng · Audit & Sức khoẻ hệ thống · **Phân tích nâng cao**
- **Cầu Zalo ↔ Telegram** — Mirror tin nhắn **2 chiều** (vào/ra) giữa Zalo và Telegram, kèm **media** (ảnh/video/audio/file, giữ tên file gốc), realtime + badge chống lặp
- **Chuông "đang theo dõi"** sau tên khách trong chat + **Phạm vi làm việc** (scope thành điều kiện load hội thoại)
- **AI** — Quản lý API key + model provider per-org ngay trên giao diện
- **API hoàn chỉnh cho ZCRM Mobile App** — Bộ REST API đầy đủ phục vụ ứng dụng di động (auth, chat, contacts, lịch hẹn, báo cáo, push)
- **Public REST API** (X-API-Key) + tài liệu API (vi/en) + Postman collection

### Mới trong v3.3
- **Media forward đầy đủ** — Chuyển tiếp hình ảnh, video, audio trong chat thay vì chỉ chuyển tiếp text
- **Inbound media mirror** — Ảnh/video khách gửi đến được mirror/backfill từ Zalo CDN sang Cloudflare R2 để CRM kiểm soát file tốt hơn
- **Cloudflare R2 support** — `.env.example` có block R2, dùng cấu hình S3-compatible cho dev và production
- **Env parser chắc hơn** — Secret/password có ký tự `#` không còn bị hiểu nhầm là comment khi đọc `.env`
- **Video thumbnail + drag/drop** — Sửa thumbnail video và khôi phục kéo thả file/hình/video vào màn hình chat
- **Privacy/RBAC/Zalo redesign** — Privacy PIN V2, RBAC phòng ban, Zalo Accounts metrics/status, reaction/read receipt/typing dots
- **Fix issues #24/#25** — Fallback JSON lỗi từ `getFriendOnlines` và nhận diện message type `webchat`

### v3.2 (21/05/2026)
- **Lead Scoring** — Signal detector, auto-decay, 7 auto tag, stuck lead dashboard, scoring settings
- **UI redesigns** — Appointments, Friends, Zalo Accounts, Settings layout
- **Touch profile + alias sync** — Bổ sung thông tin khách từ SDK và đồng bộ alias Zalo Real ↔ CRM

### v3.1 (04/2026)
- **CrmTag system** — Quản lý tag riêng cho CRM, Settings tabs, optimistic UI
- **Notes thread** — Ghi chú CRM-style trong tab Hồ Sơ, AI suggest lịch hẹn
- **Zalo Labels 2-way sync** — Native dropdown, on-demand mode, auto-sync khi reconnect
- **DM history backfill** — Endpoint `/sync-history` + nút đồng bộ lịch sử DM
- **Duplicate review** — Dialog 3 cột để rà soát/gộp khách hàng trùng

### v3.0 (2026)
- **📎 Chat attachments** — Gửi/nhận hình ảnh, video, file (PDF, Excel, Word, ZIP…) qua composer chat, mirror lên kho lưu trữ để hiển thị trong CRM
- **🎬 Video player inline** — Tin nhắn video render trực tiếp với controls trong bubble (không cần download)
- **🎨 UI refactor 3 trang** — Chat / Contacts / Friends thiết kế Smax style, layout cố định, badge số tin chưa đọc
- **👥 Friend model + aggregates** — Model `Friend` + `FriendshipAttempt` riêng, đếm nick CRM đang chăm khách (`chattingNicksCount`, `acceptedNicksCount`)
- **😀 Reaction multi-emoji** — Đổng bộ 2 chiều Zalo ↔ CRM, mỗi user 1 reaction/emoji
- **🎟️ Sticker animated** — Render sticker động Zalo qua proxy `getStickersDetail` + picker gửi sticker từ CRM
- **🏦 Bank/QR card render** — Hiển thị card chuyển khoản, QR theo style zinstant của Zalo, clickable
- **👤 Zalo user info popup** — Click vào avatar trong nhóm xem thông tin user
- **🔗 Contact merge by Zalo globalId** — Gộp khách hàng cha-con tự động, policy hard/soft merge
- **🌐 Proxy per-account UI** — Cấu hình proxy HTTP/SOCKS5 cho từng Zalo qua giao diện (mặc định: kết nối thẳng internet)
- **🗃️ Cloudflare R2** — Lưu tệp đính kèm qua API tương thích S3
- **🐛 Fix: Dup message** — Đúng shape `sendResult.message.msgId` của zca-js
- **🐛 Fix: Image preview rỗng** — Upload `uploadAttachment` lấy hdUrl thật trước khi lưu Message
- **🐛 Fix: Reply preview JSON** — Hiển thị `[Hình ảnh]`/`[Video]`/`[Tệp]` thay vì raw JSON khi reply attachment
- **🐛 Fix: @mention không bôi lố** — Mention tô đúng vùng, ellipsis tên nhóm dài
- **⚡ Performance** — Cải thiện độ trễ khi đổi hội thoại + nhóm

### v2.1 (16/04/2026)
- Tab "Khác": ẩn hội thoại không quan trọng, chuyển tab bằng chuột phải
- Tên KH 2 lớp: CRM Name + Zalo Name, ưu tiên CRM Name
- Bộ lọc hội thoại: chưa đọc, chưa trả lời, thời gian, tags
- Template nhanh: gõ `/` để chèn mẫu tin nhắn với biến động
- Tin nhắn đặc biệt: hiển thị sticker, ảnh, video, file, chuyển khoản, cuộc gọi
- Đồng bộ tin nhắn: lấy 50 tin cũ, selfListen dedup, tự tạo contact
- Fix: tên "Unknown", PWA setup, tin nhắn trùng lặp khi gửi

### v2.0 (31/03/2026)
- AI Assistant: gợi ý trả lời, tóm tắt, phân tích cảm xúc
- Workflow Automation: tự động gửi tin, phân loại khách
- Integration Hub: Google Sheets, Telegram, Facebook, Zapier
- Mobile PWA: offline, responsive, installable
- Contact Intelligence: gộp trùng, lead scoring, auto-tag
- Advanced Analytics: funnel, team perf, report builder
- Multi-Provider AI: Anthropic, OpenAI, Qwen, Kimi
- Proxy per-account: cấu hình proxy riêng cho từng Zalo
- Fix: loại bỏ tin nhắn hiển thị trùng

### Cốt lõi (v1.0)
- **Quản lý nhiều Zalo** — Đăng nhập QR, tự kết nối lại, lưu phiên đăng nhập
- **Chat real-time** — Gửi/nhận tin nhắn, ảnh, file, sticker, nhóm chat
- **Quản lý khách hàng** — Pipeline (Mới → Đã liên hệ → Quan tâm → Chuyển đổi → Mất)
- **Lịch hẹn** — Tạo, theo dõi, nhắc nhở tự động hàng ngày
- **Dashboard** — Biểu đồ tin nhắn, KPI, nguồn khách hàng, trạng thái pipeline
- **Báo cáo** — Xuất Excel, lọc theo thời gian
- **Phân quyền** — Owner / Admin / Member, quản lý đội nhóm, phân quyền Zalo
- **API công khai** — REST API với xác thực API key cho tích hợp bên ngoài
- **Webhook** — Nhận thông báo khi có tin nhắn mới, khách hàng mới, Zalo kết nối/ngắt
- **Chống block Zalo** — Giới hạn 200 tin/ngày, phát hiện gửi quá nhanh
- **Thông báo** — Tin chưa trả lời >30 phút, lịch hẹn sắp tới, Zalo mất kết nối
- **Tìm kiếm toàn hệ thống** — Tìm khách hàng, tin nhắn, lịch hẹn
- **Giao diện** — Theme tối/sáng, thiết kế Liquid Silicon

## Yêu cầu hệ thống

| Thành phần | Tối thiểu | Khuyến nghị |
|-----------|----------|------------|
| CPU | 2 vCPU | 4 vCPU |
| RAM | 2 GB | 4 GB |
| Ổ cứng | 20 GB | 40 GB SSD |
| Hệ điều hành | Ubuntu 20.04+ | Ubuntu 22.04 LTS |
| Phần mềm | Docker + Docker Compose | Docker 24+ |

> Production dùng PostgreSQL và Redis trong Compose. Có thể dùng Cloudflare R2 để lưu tệp từ cả dev và production.

## Cài đặt mới

### ⚡ Cách nhanh nhất — 1 lệnh (tự động)

**1 lệnh** — tự kiểm tra & cài Docker/Compose/git nếu thiếu, tải/cập nhật mã nguồn, build, migrate (cài mới **hoặc** nâng cấp đều được, tự backup DB):

```bash
curl -fsSL https://raw.githubusercontent.com/locphamnguyen/ZaloCRM/main/scripts/install.sh | bash
```

> Tự cài vào `~/zcrm` (đổi: `ZCRM_DIR=/srv/zcrm curl ... | bash`). Đã có mã nguồn thì chạy thẳng:
> ```bash
> git clone https://github.com/locphamnguyen/ZaloCRM.git && cd ZaloCRM && ./scripts/zalocrm-deploy.sh
> ```

Truy cập **http://IP-server:3080** → trang `/setup` tạo tổ chức + tài khoản chủ.

### Hoặc thủ công từng bước

```bash
git clone https://github.com/locphamnguyen/ZaloCRM.git
cd ZaloCRM
./scripts/generate-production-env.sh --app-url https://crm.example.com
docker compose up -d --build
```

Thay `https://crm.example.com` bằng URL production của bạn. Để chỉ tạo cấu hình production trên máy local, chạy riêng script. Script dùng OpenSSL để sinh ba secret độc lập từ một mẫu chung, tạo `.env` với quyền `600` và giữ nguyên file đã có. Git và Docker build context đều bỏ qua file này.

Truy cập **http://IP-server:3080** → Tạo tài khoản admin lần đầu.

> 📘 Hướng dẫn triển khai production đầy đủ: [docs/HUONG-DAN-TRIEN-KHAI-PRODUCTION-COMMUNITY.md](docs/HUONG-DAN-TRIEN-KHAI-PRODUCTION-COMMUNITY.md)

Để tự động triển khai từ nhánh `crm` trên máy chủ ChatWorkAI, dùng [hướng dẫn CI/CD với Nginx](docs/HUONG-DAN-TRIEN-KHAI-PRODUCTION-COMMUNITY.md#triển-khai-tự-động-từ-nhánh-crm).

### Chạy local bằng Docker

Dùng chung file mẫu với production. Tạo `.env.dev` với quyền chỉ chủ file đọc và ghi, rồi điền `JWT_SECRET`, `ENCRYPTION_KEY` và `DB_PASSWORD` bằng ba giá trị riêng từ `openssl rand -hex 32`.

```bash
(umask 077; set -C; cat .env.example > .env.dev)
docker compose --env-file .env.dev -f docker-compose.dev.yml up -d --build --wait
```

Dev mount trực tiếp source backend. Prisma Client, thư viện npm và các migration nằm trong image. Khi đổi nhánh hoặc cập nhật schema, kiểm tra database đích (kể cả `COMPOSE_DATABASE_URL`), xem các migration chờ chạy và sao lưu dữ liệu cần giữ trước khi dùng lệnh có `--build` ở trên. Restart riêng container app sẽ dùng lại Prisma Client cũ. Lỗi thiếu bảng quota hoặc thiếu `groupRoster.updateMany` là dấu hiệu cần kiểm tra cả database và image.

Mở [http://localhost:5173](http://localhost:5173) để phát triển giao diện với Vite HMR. Vite chuyển tiếp API, file upload và Socket.IO tới backend. Backend tự khởi động lại khi sửa mã trong `backend/src`. Compose chạy Prisma migration trước app khi khởi động stack.

Cổng [http://localhost:3080](http://localhost:3080) phục vụ API, OAuth/MCP và giao diện đã build trong image để kiểm tra qua tunnel. Đặt `APP_URL` trong file env riêng khi dùng HTTPS. Khi đổi dependency, cấu hình build, Prisma schema hoặc cần xem giao diện mới qua cổng 3080, chạy lại lệnh `up -d --build --wait` phía trên. [Cấu hình MCP](mcp/README.md#https-và-oauth-nội-bộ)

Ở production, dùng `.env` với `docker-compose.yml`. Cả hai chế độ dùng chung image ứng dụng. `APP_PORT` đổi cổng backend trên host, `DEV_FRONTEND_PORT` đổi cổng Vite local, `DB_USER` và `DB_NAME` mặc định là `crmuser` và `zalocrm`. Đặt `COMPOSE_DATABASE_URL` nếu cần chỉ định DSN riêng. Mã hoá ký tự đặc biệt trong thông tin đăng nhập theo chuẩn URL.

### Tạo secret keys
```bash
# JWT_SECRET (32+ chars)
openssl rand -hex 32

# ENCRYPTION_KEY (32 bytes = 64 hex chars)
openssl rand -hex 32
```

## Nâng cấp lên v3.4 (từ v3.x)

> 📘 Hướng dẫn triển khai production đầy đủ: [docs/HUONG-DAN-TRIEN-KHAI-PRODUCTION-COMMUNITY.md](docs/HUONG-DAN-TRIEN-KHAI-PRODUCTION-COMMUNITY.md)

> ⚠️ **Backup database trước khi nâng cấp.** v3.4 thêm **cầu Zalo ↔ Telegram** (migration additive an toàn, chỉ thêm bảng/field mới), cùng Privacy/RBAC/Zalo UI, media forward và object storage mirror. Không commit `.env` thật lên git.

```bash
# 1. Backup database
docker exec zalo-crm-db pg_dump -U crmuser zalocrm > backup-v3.x-$(date +%Y%m%d-%H%M).sql

# 2. Pull code mới nhất
cd /path/to/ZaloCRM
git fetch origin
git checkout main
git pull origin main

# 3. Đồng bộ biến môi trường mới
#    Mở .env.example mới và copy các biến còn thiếu sang .env thật.
#    Nếu dùng Cloudflare R2, dùng endpoint/account/key của R2 trong block S3_*.
diff .env .env.example

# 4. Rebuild app
docker compose up -d --build app

# 5. Áp migration (migrate deploy thủ công) rồi restart app
docker exec zalo-crm-app npx prisma migrate deploy
docker compose restart app

# 6. Verify
curl http://localhost:3080/
docker logs zalo-crm-app --tail 50 | grep -E "telegram|media|storage|listener|cron"
```

### Biến môi trường cần rà soát ở v3.4

| Nhóm | Biến cần kiểm tra | Ghi chú |
|---|---|---|
| Lưu trữ R2 | `STORAGE_DRIVER`, `S3_ENDPOINT`, `S3_PUBLIC_URL`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` | Dùng cùng cấu hình biến cho cả dev và production |
| Telegram bridge | `TELEGRAM_BRIDGE_BOT_TOKEN` | (tuỳ chọn) bật cầu Zalo ↔ Telegram, để trống = tắt |
| Security | `JWT_SECRET`, `ENCRYPTION_KEY`, `DB_PASSWORD` | Không để trống ở production |

### Cấu hình Cloudflare R2 cho dev và production

```env
STORAGE_DRIVER=r2
S3_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com
S3_PUBLIC_URL=https://<public-r2-domain-or-custom-domain>
S3_BUCKET=zalocrm-attachments
S3_REGION=auto
S3_ACCESS_KEY=<r2-access-key-id>
S3_SECRET_KEY=<r2-secret-access-key>
```

Đặt các biến trong `.env.dev` hoặc `.env`. Dùng bucket và key riêng cho mỗi môi trường. `S3_PUBLIC_URL` là địa chỉ đọc tệp tới gốc bucket. Xem [hướng dẫn cấu hình R2 và chuyển dữ liệu cũ](docs/HUONG-DAN-CAU-HINH-CLOUDFLARE-R2.md).

### Backfill media cũ từ Zalo CDN

Sau khi cấu hình storage đúng, chạy lại job/script backfill media của hệ thống nếu DB còn message có URL dạng `zpc.zdn.vn`. Mục tiêu là object mới xuất hiện trong kho lưu trữ đang dùng và message trong DB trỏ về URL storage mới.

### Rollback về bản v3.x cũ

```bash
docker compose down
git checkout <tag-v3.x-cu>
docker exec zalo-crm-db psql -U crmuser -d zalocrm < backup-v3.x-<datetime>.sql
docker compose up -d --build
```

---

## Nâng cấp từ v3.1 lên v3.2

> ⚠️ **Backup database trước khi nâng cấp.** Schema v3.2 thêm các bảng Phase 6 (ScoringConfig, ScoreSignalRule, StageTransitionRule, StuckThreshold, NbaTemplate) + field `Organization.timezone`, `Contact.priorityScore/priorityUpdatedAt`.

```bash
# 1. Backup database
docker exec zalo-crm-db pg_dump -U crmuser zalocrm > backup-v3.1-$(date +%Y%m%d-%H%M).sql

# 2. Pull code v3.2
git pull origin main

# 3. Rebuild + restart (entrypoint tự `prisma db push --accept-data-loss`)
docker compose up -d --build app

# 4. Verify
curl http://localhost:3080/                                                              # HTTP 200
docker logs zalo-crm-app --tail 30 | grep -E "scoring|stuck|cron-scheduler"
```

### Tính năng mới v3.2

#### 📊 Lead Scoring (Phase 6) — chấm điểm + phát hiện KH đình trệ
- Scoring engine: signal detect (inbound/outbound/meeting) + auto decay
- Auto-tag 7 tags: `cold-lead`, `warm-lead`, `hot-lead`, `champion`, `cooling`, `at-risk`, `dormant`
- Stuck detection cron + `/leads/stuck` dashboard riêng
- Stage promotion logic + breakdown modal explainability
- `/settings/crm/scoring` để cấu hình weights + thresholds

#### 🎨 UI redesigns lớn
- **AppointmentsView** redesign theo Airtable-design spec
- **FriendsView** flat per-pair table + kind tabs
- **ZaloAccountsView** dashboard 2-axis status
- **Settings layout** overhaul: nav nhóm Personal / Team / CRM / Channels / Dev
- **Responsive overhaul** per Airtable breakpoints

#### ⚙️ Other
- ContactProfileView, CustomerActivityLogView
- Touch-profile endpoint: fill gender/phone/birthday/hasZalo từ SDK khi click conv
- Alias 2-way sync: `Friend.aliasInNick` Zalo Real ↔ CRM (pagination 200/page)
- Scripts mới: `deploy-local.sh`

### Rollback về v3.1
```bash
docker compose down
git checkout v3.1.2
docker exec zalo-crm-db psql -U crmuser -d zalocrm < backup-v3.1-<datetime>.sql
docker compose up -d --build
```

---

## Nâng cấp từ v3.0 lên v3.1

> ⚠️ **Backup database trước khi nâng cấp.** Schema v3.1 thêm các bảng mới: `statuses`, `zalo_labels`, `notes`, `crm_tags` và một số field FK trên `contacts`, `friends`, `zalo_accounts`.

```bash
# 1. Backup database
docker exec zalo-crm-db pg_dump -U crmuser zalocrm > backup-v3.0-$(date +%Y%m%d-%H%M).sql

# 2. Pull code v3.1
cd /path/to/ZaloCRM
git fetch origin
git checkout main
git pull origin main

# 3. Rebuild + restart (Dockerfile entrypoint tự `prisma db push --accept-data-loss`)
docker compose up -d --build app

# 4. Verify
curl http://localhost:3080/                                                          # HTTP 200
docker exec zalo-crm-db psql -U crmuser -d zalocrm -c "\dt statuses zalo_labels notes crm_tags"
docker logs zalo-crm-app --tail 30 | grep -E "listener|backfill"
```

### Tính năng mới v3.1
| Tính năng | Mô tả |
|-----------|-------|
| **CrmTag system** | Quản lý tag riêng cho CRM, Settings tabs, optimistic UI |
| **Notes thread** | Ghi chú CRM-style trong tab Hồ Sơ, AI suggest lịch hẹn |
| **Zalo Labels 2-way sync** | Native dropdown, on-demand mode (5s cooldown) |
| **DM history backfill** | Endpoint `/sync-history` + UI button — port openzca CLI `db sync` |
| **AI parse fallback** | Rule-based khi Gemini quota 429 |
| **Phone normalization** | `phoneNormalized` canonical, resolve-by-keys |
| **DuplicateReviewDialog** | 3-column compare UX, filter, dismiss |

### Rollback về v3.0
```bash
docker compose down
git checkout v3.0
docker exec zalo-crm-db psql -U crmuser -d zalocrm < backup-v3.0-<datetime>.sql
docker compose up -d --build
```

## Chuyển kho lưu trữ cũ sang R2

Nếu bản đang chạy còn tệp trên MinIO hoặc ổ đĩa, sao lưu dữ liệu, chuyển object và kiểm tra URL cũ theo [hướng dẫn migration R2](docs/HUONG-DAN-CAU-HINH-CLOUDFLARE-R2.md) trước khi dừng kho cũ.

## Công nghệ sử dụng

| Thành phần | Công nghệ |
|-----------|----------|
| Backend | Node.js 22 / Fastify 5 / Prisma 7 |
| Frontend | Vue 3 / Vuetify 3 / TipTap / Chart.js / Pinia |
| AI | Anthropic Claude / OpenAI / Gemini / Qwen / Kimi |
| Cơ sở dữ liệu | PostgreSQL 16 |
| Real-time | Socket.IO |
| Object Storage | Cloudflare R2 (S3-compatible) |
| Cache / Event Buffer | Redis 7 |
| Zalo | `@softtynet/zca-js` 2.3.13 |
| Mobile | PWA (Service Worker + Web App Manifest) |
| Triển khai | Docker Compose |

## API & Webhook

> 📖 [Tài liệu API tiếng Việt](docs/zalocrm-api/api-documentation-vi.md)

### Xác thực API
Tạo khóa riêng cho mỗi tích hợp tại **Cài đặt → API & Webhook**. Chọn thao tác, ID bản ghi được duyệt và thời hạn. [Xem quy trình chuyển khóa cũ](docs/zalocrm-api/api-documentation-vi.md#quản-trị-và-chuyển-khóa).

```
Header: X-API-Key: your-api-key
```

### Endpoint chính
| Phương thức | Đường dẫn | Mô tả |
|------------|----------|-------|
| GET | `/api/public/contacts` | Danh sách khách hàng |
| POST | `/api/public/contacts` | Tạo khách hàng mới |
| POST | `/api/public/messages/send` | Gửi tin nhắn text |
| POST | `/api/v1/conversations/:id/attachments` | Gửi ảnh/video/file (multipart) |
| GET | `/api/public/appointments` | Danh sách lịch hẹn |
| PUT | `/api/v1/zalo-accounts/:id/proxy` | Cập nhật proxy |

### Sự kiện Webhook
| Sự kiện | Mô tả |
|---------|-------|
| `message.received` | Tin nhắn mới đến |
| `message.sent` | Tin nhắn gửi đi |
| `contact.created` | Khách hàng mới |
| `zalo.connected` | Zalo kết nối |
| `zalo.disconnected` | Zalo mất kết nối |

## Cộng đồng

### Nhóm hỗ trợ Zalo
Tham gia nhóm Zalo để được hỗ trợ nhanh, hỏi đáp và cập nhật:

<p align="left">
  <a href="https://zalo.me/g/lyyt7xg9lynqaitrl26l">
    <img src="docs/release-images/qr-group-zalo.png" alt="Zalo Group QR" width="200" />
  </a>
</p>

- 📲 **Quét QR** bằng app Zalo, hoặc
- 💬 **Zalo:** [Tham gia nhóm hỗ trợ](https://zalo.me/g/lyyt7xg9lynqaitrl26l)

### Nhóm Telegram
Tham gia nhóm Telegram để trao đổi, hỏi đáp, nhận thông báo bản phát hành mới:

<p align="left">
  <a href="https://t.me/+KKJ3SJSx6PA3NDE1">
    <img src="docs/release-images/qr-group-telegram.png" alt="Telegram Group QR" width="200" />
  </a>
</p>

- 📲 **Quét QR** ở trên bằng app Telegram, hoặc
- 💬 **Telegram:** [Tham gia group](https://t.me/+KKJ3SJSx6PA3NDE1)

## Dịch vụ & Hỗ trợ

Bạn cần triển khai ZCRM cho doanh nghiệp, tùy chỉnh tính năng hoặc tích hợp với hệ thống có sẵn? Thông tin website và email dưới đây là dữ liệu mẫu.

- 🌐 **Website:** [https://example.com](https://example.com)
- 📧 **Email:** [contact@example.com](mailto:contact@example.com)
- 💬 **Telegram:** [Tham gia group](https://t.me/+KKJ3SJSx6PA3NDE1)

### Dịch vụ cung cấp
- **Setup & deploy** ZCRM trên server riêng (VPS / dedicated / cloud)
- **Customize** giao diện, workflow, AI prompt theo nghiệp vụ doanh nghiệp
- **Phát triển tính năng mới** theo yêu cầu (CRM module, AI agent, automation, dashboard riêng)
- **Tích hợp** với hệ thống có sẵn: ERP, CRM khác (HubSpot, Salesforce), payment gateway, kế toán
- **Đào tạo & support** team sử dụng, vận hành, troubleshoot
- **Mở rộng tích hợp Zalo** — sửa lỗi, thêm tính năng đặc thù và tối ưu giới hạn gửi

## Miễn trừ trách nhiệm & Thông báo pháp lý

**ZCRM** là dự án mã nguồn mở độc lập, không chính thức, do bên thứ ba phát triển. Dự án **không** liên kết, không được tài trợ, không được chứng nhận và không có bất kỳ mối quan hệ nào với Zalo hoặc Công ty Cổ phần VNG.

"Zalo" là nhãn hiệu đã đăng ký của Công ty Cổ phần VNG. Mọi nhãn hiệu, nhãn hiệu dịch vụ và tên thương mại được nhắc tới trong dự án này thuộc sở hữu của chủ sở hữu tương ứng, được sử dụng duy nhất cho mục đích nhận diện và mô tả.

Phần mềm này được cung cấp **chỉ cho mục đích học tập, nghiên cứu cá nhân và tự động hoá cá nhân hợp pháp**. Đây là công cụ dành cho lập trình viên để khám phá API nhắn tin từ góc độ nghiên cứu.

Backend ZCRM tích hợp Zalo qua thư viện mã nguồn mở [`@softtynet/zca-js`](https://github.com/softtyos/zca-js) (giấy phép MIT). **Không có mã nguồn độc quyền nào thuộc về Zalo hoặc VNG được sử dụng trong dự án này.**

Việc sử dụng công cụ tự động hoá **có thể vi phạm Điều khoản Dịch vụ của Zalo** và có thể dẫn tới việc tài khoản bị khoá hoặc hạn chế. Người dùng **chịu hoàn toàn trách nhiệm** đảm bảo việc sử dụng tuân thủ pháp luật hiện hành, các quy định liên quan, và Điều khoản Dịch vụ của Zalo.

Phần mềm được cung cấp **"nguyên trạng" (as is)**, không kèm bất kỳ bảo đảm nào, dù rõ ràng hay ngầm định. Tác giả và những người đóng góp **không chịu trách nhiệm** đối với bất kỳ thiệt hại nào phát sinh từ việc sử dụng phần mềm này.

Khi sử dụng ZCRM, bạn xác nhận rằng đã đọc, hiểu và chấp nhận các điều khoản trên, đồng thời tự chịu trách nhiệm và rủi ro khi sử dụng công cụ này.

---

### Disclaimer & Legal Notice (English)

**ZCRM** is an independent, unofficial, third-party open-source project. It is **not** affiliated with, endorsed by, sponsored by, or associated with Zalo or VNG Corporation in any way.

"Zalo" is a registered trademark of VNG Corporation. All trademarks, service marks, and trade names referenced herein are the property of their respective owners and are used solely for identification and descriptive purposes.

This software is provided **for educational purposes, personal research, and legitimate personal automation only**. It is intended as a developer tool for exploring messaging APIs from a research perspective.

The ZCRM backend integrates with Zalo through the open-source [`@softtynet/zca-js`](https://github.com/softtyos/zca-js) library (MIT license). **No proprietary code belonging to Zalo or VNG Corporation is included in this project.**

Using automation tools **may violate Zalo's Terms of Service** and could result in account suspension or restrictions. Users are **solely responsible** for ensuring their use complies with all applicable laws, regulations, and Zalo's Terms of Service.

This software is provided **"as is"**, without warranty of any kind, express or implied. The authors and contributors **shall not be held liable** for any damages arising from the use of this software.

By using ZCRM, you acknowledge that you understand and accept these terms and that you use this tool **at your own risk and responsibility**.

## Giấy phép

ZaloCRM được phát hành theo [giấy phép MIT](LICENSE). Bạn có thể sử dụng, chỉnh sửa và phân phối phần mềm, kể cả cho mục đích thương mại. Bản sao hoặc phần đáng kể của phần mềm phải kèm thông báo bản quyền và giấy phép MIT.

Thông báo bản quyền và giấy phép của mã nguồn bên thứ ba được ghi trong [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md).

---

## Lời cảm ơn

Xin chân thành cảm ơn:
- [Nhóm đóng góp mã nguồn](https://github.com/hsholding) — vì những đóng góp ý tưởng, kinh nghiệm thực tế quý báu và codebase giúp đưa các logic và chức năng thiết thực vào sản phẩm
- [vuongnguyenbinh/ZaloCRM](https://github.com/vuongnguyenbinh/ZaloCRM) — vì những ý tưởng và codebase cho dự án này
- [darkamenosa/openzca](https://github.com/darkamenosa/openzca) — vì đóng góp CLI tích hợp Zalo cho hệ sinh thái mã nguồn mở


Trên cơ sở những đóng góp ý tưởng và code của các tác giả trên, tôi xây dựng tiếp và phát triển ZCRM thành phiên bản hiện tại.
