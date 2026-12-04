# Kiến trúc code ZCRM

Sơ đồ kiến trúc của ZCRM (fork `upstream` — CRM quản lý nhiều nick Zalo cá nhân trên 1 web app), tạo ngày **2026-06-16** bằng `/diagram`.

Mỗi sơ đồ có bộ 3 file:
- `.mmd` — nguồn Mermaid (sửa file này rồi re-render là cách cập nhật chuẩn).
- `.excalidraw` — mở tại [excalidraw.com](https://excalidraw.com) (File → Open) để kéo-thả, sửa tay.
- `.svg` / `.png` — ảnh vector + raster để nhúng vào docs/chat.

> Đối chiếu với code thật ngày 2026-06-16: backend **23 module**, frontend **25 views** (+ automation/rbac/settings), Prisma **93 model**, entry `backend/src/app.ts`, realtime `backend/src/shared/realtime`.

---

## 1. Kiến trúc tổng thể

![System architecture](./zalocrm-system-architecture.png)

- **Frontend** (Vue 3 + Vite + Pinia + Vuetify): 25 views, gọi backend qua REST (composables `use-*`) và nhận patch realtime qua Socket.IO client.
- **Backend** (Node ESM + Fastify 5 + Prisma 7): entry `app.ts` → 23 module nghiệp vụ → ghi DB và phát event qua `shared/realtime`.
- **Data layer**: PostgreSQL 16 (93 model) + Redis 7 (cache/queue) + Cloudflare R2 (media/attachment).
- **Zalo** dùng `@softtynet/zca-js` với pool và listener riêng theo từng nick. CRM xác minh các đích WebSocket chính và dự phòng trước khi mở listener. Luồng đồng bộ bạn bè và tin nhắn chạy tuần tự theo từng nick để giới hạn tần suất.

Socket.IO xác minh phiên đăng nhập khi kết nối và kiểm lại quyền nhận lúc phát. Nội dung nick thường yêu
cầu ACL hoặc quyền sở hữu nick, cùng quyền truy cập nghiệp vụ tương ứng. Nội dung nick riêng tư yêu cầu
chính chủ và phiên Privacy hợp lệ của kết nối. Redis gom các sự kiện typing để phân phối theo cùng
quy tắc. Cấu hình Community dùng một Socket.IO server với adapter trong bộ nhớ. Khi triển khai
nhiều instance, việc phân phối giữa các instance cần adapter dùng chung hỗ trợ `fetchSockets()`.
Payload đã kiểm quyền được gửi theo ID kết nối dưới dạng volatile để tránh lưu và phát lại.
Chat có thể tải bù dữ liệu qua REST sau khi kết nối lại.

## 2. Bản đồ 23 module backend

![Backend modules](./zalocrm-backend-modules.png)

| Nhóm | Module |
|---|---|
| Identity & Access | `auth`, `rbac`, `privacy` |
| Zalo Integration | `zalo`, `system-notifications` |
| CRM Core | `contacts`, `chat`, `tags`, `lead-pool`, `search` |
| Growth & Intelligence | `scoring`, `engagement`, `automation`, `campaign`, `ai` |
| Reporting | `analytics`, `dashboard` |
| Platform / Shared | `api`, `integrations`, `notifications`, `branding`, `activity`, `media` |

## 3. Mô hình dữ liệu gốc — Contact vs Friend

![Data model](./zalocrm-data-model.png)

Quyết định gốc: mô hình **"2 cuốn sổ"**.
- **`Contact`** = KH Cha, góc nhìn manager/danh sách/dashboard — lưu thuộc tính con người + aggregate (score/status/counter cache). KH Cha hiển thị = `contacts WHERE merged_into IS NULL`.
- **`Friend`** = phiếu chăm sóc con, góc nhìn sale/nick — mỗi row là 1 cặp `zaloAccount × identity`; lưu UID/tên/alias/labels/relationship per-nick.
- 1 Contact → N Friend. **Score chính nằm ở Friend**; `Contact.leadScore` là aggregate (MAX) theo thiết kế. Breakdown 4 chiều: Engagement / Intent / Fit / Velocity.
- `relationship_kind` hợp lệ: `friend` / `pending_friend` / `chatting_stranger` / `ghost` (giá trị `none` là rác → FE ép thành `chatting_stranger`, render màu xanh).

---

### Cập nhật sơ đồ
Sửa file `.mmd` tương ứng rồi chạy lại `/diagram` (re-render từ nguồn). Hoặc sửa `.excalidraw` trên excalidraw.com rồi re-render từ scene đã sửa.


## Trợ lý trực kênh

Listener ghi tin và sự kiện chatbot trong cùng transaction. Worker theo nick gộp sự kiện, kiểm chính sách, chụp phiên bản trợ lý và gọi model ngoài transaction. Quyết định tạo nháp, chuyển nhân viên hoặc xếp yêu cầu gửi có liên kết đến lượt chạy. Trước khi gọi SDK, worker giành quyền gửi trong PostgreSQL rồi kiểm lại phiên, nguồn và trạng thái tiếp quản. Phản hồi SDK thiếu mã xác nhận đi vào đối soát theo cuộc trò chuyện. Mỗi sự kiện lưu danh tính kênh và tài khoản. Bản triển khai kết nối Zalo cá nhân. [Module chatbot](../../backend/src/modules/chatbot/) · [Hướng dẫn vận hành](../huong-dan-tro-ly-chatbot.md).
