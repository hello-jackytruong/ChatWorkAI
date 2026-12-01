# ZaloCRM MCP nội bộ

ZaloCRM MCP dùng cùng bộ tool qua stdio local và Streamable HTTP với OAuth. Cả hai gọi REST API bằng quyền của danh tính CRM đang dùng. Chạy `npm ci` trong thư mục này trên Node.js 22.18 trở lên.

## Kết nối stdio local

Trong client MCP, thêm server `zalocrm` với cấu hình tương đương dưới đây. Dùng đường dẫn tuyệt đối đến Node.js và checkout nếu client khởi chạy từ môi trường riêng. Truyền JWT qua biến môi trường hoặc kho bí mật của client.

```json
{
  "mcpServers": {
    "zalocrm": {
      "command": "node",
      "args": ["/absolute/path/to/ZaloCRM/mcp/src/index.ts"],
      "env": {
        "ZALOCRM_URL": "http://localhost:3080",
        "ZALOCRM_TOKEN": "<CRM access JWT>",
        "ZALOCRM_UPLOAD_DIR": "/absolute/path/to/files-to-send"
      }
    }
  }
}
```

Khi token hết hạn, cấp access token mới rồi khởi động lại MCP. Thư mục upload chỉ cần khi gửi tệp. Dùng tên file tương đối trong thư mục này.

## HTTPS và OAuth nội bộ

MCP OAuth tự bật khi có các khoá và đăng ký client bên dưới. Đặt `MCP_OAUTH_ENABLED=false` để tắt hoặc `MCP_OAUTH_ENABLED=true` để yêu cầu bộ cấu hình đầy đủ khi ứng dụng khởi động. UI, MCP Streamable HTTP tại `/mcp` và issuer OAuth dùng cùng origin `APP_URL`. Redis lưu grant, token OAuth và nonce.

| Cấu hình OAuth | Giá trị cần cung cấp |
|---|---|
| `MCP_OAUTH_COOKIE_KEY` | Secret riêng có ít nhất 32 ký tự. |
| `MCP_OAUTH_JWKS_JSON` | JWKS ký riêng gồm private JWK có `kid`. |
| `MCP_OAUTH_CLIENTS_JSON` hoặc `MCP_OAUTH_CIMD_CLIENTS_JSON` | Đăng ký client OAuth tương ứng. |

Giữ nguyên cookie key, JWKS và dữ liệu Redis sau khi khởi động lại. Cấu hình OAuth được đọc từ cùng file env với CRM. Gateway dùng REST trên loopback để áp dụng quyền nghiệp vụ của CRM.

### Reverse proxy và tunnel

Chuyển toàn bộ hostname tới cổng ứng dụng, giữ `Host`, path, query và header `Authorization`. Cùng URL công khai phục vụ các tính năng khác nhau theo đường dẫn. Hai endpoint discovery là `/.well-known/oauth-protected-resource/mcp` và `/.well-known/oauth-authorization-server`. HTTPS là bắt buộc khi dùng domain công khai.

Trên macOS, `scripts/zalo-dev-tunnel.sh` hỗ trợ `start`, `status`, `stop` và `restart`. Đặt cấu hình máy trong `~/.config/zalocrm/tunnel.conf` bằng các biến `ZALO_TUNNEL_NAME`, `ZALO_TUNNEL_ID` và `ZALO_TUNNEL_HOST`. Đặt `ZALO_TUNNEL_ORIGIN_PORT` nếu app dùng cổng khác 3080. Tunnel có thể kết nối tới Cloudflare trước khi Docker chạy. Giữ file cấu hình và thông tin Cloudflare ngoài checkout.

### Đăng ký và kết nối client

`MCP_OAUTH_CLIENTS_JSON` là mảng đăng ký tĩnh. Mỗi host hoặc workflow có client ID riêng. Ví dụ sau minh họa một client public và một workflow chỉ đọc.

```json
[
  {
    "client_id": "zalocrm-claude",
    "client_name": "Claude Code",
    "application_type": "native",
    "token_endpoint_auth_method": "none",
    "grant_types": ["authorization_code", "refresh_token"],
    "response_types": ["code"],
    "redirect_uris": ["http://localhost:8788/callback"]
  },
  {
    "client_id": "zalocrm-workflow",
    "token_endpoint_auth_method": "client_secret_basic",
    "client_secret": "<random-secret-at-least-32-characters>",
    "grant_types": ["client_credentials"],
    "response_types": [],
    "redirect_uris": [],
    "worker": { "userId": "<crm-user-id>", "orgId": "<crm-org-id>", "scopes": ["crm:read"] }
  }
]
```

| Client | Cấu hình và đăng nhập |
|---|---|
| **ChatGPT** | Tạo kết nối thử trong workspace có quyền tạo custom MCP. Nhập URL HTTPS và chọn OAuth với CIMD. Trang quản lý hiển thị client metadata URL và redirect URI chính xác. Thêm hai giá trị vào `MCP_OAUTH_CIMD_CLIENTS_JSON` cùng URL JWKS do ChatGPT công bố, khởi động lại issuer rồi kết nối. [OpenAI OAuth](https://developers.openai.com/plugins/build/auth) |
| **Codex CLI** | Đăng ký client public và callback đúng theo cấu hình OAuth của Codex đang dùng. Với phiên bản hỗ trợ đăng ký tĩnh, dùng `codex mcp add zalocrm-http --url https://mcp.example.com/mcp --oauth-client-id zalocrm-codex`, rồi `codex mcp login zalocrm-http` nếu chưa đăng nhập. [Codex MCP](https://developers.openai.com/codex/mcp) |
| **Claude Code** | Dùng `claude mcp add-json zalocrm-http '{"type":"http","url":"https://mcp.example.com/mcp","oauth":{"clientId":"zalocrm-claude","callbackPort":8788,"scopes":"crm:read crm:write"}}'` rồi `claude mcp login zalocrm-http`. Callback phải khớp phiên bản Claude Code. [Claude Code MCP](https://code.claude.com/docs/en/mcp) |
| **Cursor** | Trong `mcp.json`, đặt `url` và `auth.CLIENT_ID` bằng client đã đăng ký. Thêm `auth.scopes` với danh sách quyền phù hợp và `offline_access` nếu cần refresh. Đăng ký callback desktop `http://localhost:8787/callback` hoặc callback web theo tài liệu Cursor. [Cursor MCP](https://cursor.com/docs/mcp) |

Với CIMD, `MCP_OAUTH_CIMD_CLIENTS_JSON` là mảng với các trường `clientId` (URL metadata HTTPS nguyên văn), `name`, `redirectUris` (mảng URI HTTPS chính xác) và `jwksUri` (URL HTTPS public JWKS cho `private_key_jwt`). Sử dụng URL và callback mà trang quản lý ChatGPT hiển thị. Khi ChatGPT chọn callback ổn định, các giá trị là `https://chatgpt.com/oauth/client.json`, `https://chatgpt.com/connector_platform_oauth_redirect` và `https://chatgpt.com/oauth/jwks.json`. Gateway công bố scope `crm:read`, `crm:write` và `group:admin`. Challenge mặc định xin quyền đọc. Khi tool cần thêm quyền, gateway trả 403 cùng danh sách scope cần cấp. Quyền hiệu lực là scope đã cấp kết hợp với quyền CRM hiện hành.

Người dùng đăng nhập bằng email hoặc SĐT CRM và xác nhận quyền ở issuer. Sau khi chọn **Cho phép** hoặc **Từ chối**, trình duyệt tự quay lại ứng dụng. Nếu dừng ở trang **Đang chuyển trang…**, bấm **Tiếp tục nếu trình duyệt chưa tự chuyển** để hoàn tất lượt kết nối đang mở.

Workflow lấy access token bằng `client_credentials` với HTTP Basic, `resource` bằng URL MCP và scope đã đăng ký. Dùng Bearer token trên cùng endpoint MCP. Access token sống 5 phút. Với client CIMD đã cấu hình như ChatGPT, kết nối OAuth có thể tự gia hạn trong phiên ZaloCRM ngay cả khi request chỉ có scope nghiệp vụ. Client tương tác có thể xin refresh ngoài phiên bằng `offline_access` và `prompt=consent` nếu đã đăng ký grant `refresh_token`. Workflow xin access token mới khi hết hạn.

### Vận hành và kiểm thử

- Thu hồi token qua endpoint trong `revocation_endpoint` của issuer. Với kết nối người dùng, thu hồi refresh token để vô hiệu grant. Khi cần khóa toàn bộ kết nối của một người, khóa tài khoản hoặc dùng luồng CRM đặt lại mật khẩu. Để khóa workflow, gỡ client khỏi cấu hình trên mọi replica và khởi động lại hoặc khóa tài khoản CRM chuyên dụng. Client secret của workflow có vòng đời riêng với mật khẩu CRM, nên thu hồi hoặc đổi secret tại đăng ký workflow khi cần.
- Log MCP ghi tool, kết quả, actor, client và tổ chức. Khi thử ghi, chọn nick, hội thoại và dữ liệu thử riêng. Kiểm tra một ca đọc, một ca ghi đủ quyền và một ca bị từ chối trước khi thêm người dùng khác.
- Chỉ bật `send_attachments` qua HTTP khi gateway có `MCP_UPLOAD_ROOT` và một thư mục thật `<MCP_UPLOAD_ROOT>/<crm-user-id>` cho danh tính gọi tool. Cấp quyền đọc thư mục cho tiến trình gateway, rồi truyền tên tệp tương đối qua tool.
- Để rollback, tắt `MCP_OAUTH_ENABLED` và khởi động lại backend. Kiểm tra CRM `/health` và chạy lại stdio trước khi kết thúc.
- Kiểm tra discovery tại `/.well-known/oauth-protected-resource/mcp` và `/.well-known/oauth-authorization-server` trên cùng origin ứng dụng. POST `/mcp` thiếu token phải trả 401 kèm `WWW-Authenticate`.
- Kiểm thử tích hợp local cần cài npm dependencies của cả backend lẫn MCP và có `redis-server` trong PATH. Chạy `MCP_OAUTH_E2E=1 npm --prefix backend test -- tests/mcp-auth.test.ts tests/mcp-oauth-provider.test.ts`. Test dùng Redis riêng, tài khoản mô phỏng và REST fixture. ChatGPT, Codex, Claude Code và Cursor cần nghiệm thu trên HTTPS staging bằng client thật.

## Danh mục tool

| Nhóm | Tool |
|---|---|
| Tra cứu | `search_contacts`, `list_conversations`, `get_conversation`, `list_conversation_messages`, `list_appointments` |
| Nhắn tin | `open_direct_conversation`, `search_stickers`, `send_message`, `send_attachments`, `send_sticker`, `send_link`, `send_contact_card`, `add_message_reaction`, `remove_message_reaction` |
| Thẻ | `list_tags`, `create_tag`, `list_contact_tags`, `assign_contact_tag`, `list_friend_tags`, `assign_friend_tag` |
| Nhóm | `list_zalo_accounts`, `list_zalo_friends`, `list_live_zalo_friends`, `lookup_zalo_user_by_phone`, `list_groups`, `get_group_details`, `list_group_members`, `create_group`, `add_group_members`, `remove_group_members`, `rename_group`, `add_group_deputy`, `remove_group_deputy`, `transfer_group_ownership`, `open_group_conversation` |

Tìm khách bằng `search_contacts` với `{"search":"Lan"}`. Để nhắn vào nhóm, chọn nick qua `list_zalo_accounts`, lấy UID qua `list_zalo_friends` hoặc `list_group_members` và lấy ID hội thoại CRM qua `open_group_conversation`. Khi tạo nhóm, kiểm tra `group.groupId`, `group.sucessMembers` và `group.errorMembers` từ Zalo để thấy kết quả từng thành viên.

### Đọc danh sách với ít dữ liệu hơn

Truyền `detail: "summary"` cho `search_contacts`, `list_conversations` hoặc `list_conversation_messages` khi cần tìm đúng hồ sơ, hội thoại hoặc đọc nội dung trao đổi. Kết quả có `detail: "summary"` và giữ thông tin phân trang, ID, trạng thái liên quan, nguyên văn tin nhắn hiển thị, tệp đính kèm, trích dẫn và dấu hiệu nội dung bị che theo quyền CRM. Ví dụ gọi `list_conversation_messages` với `{"conversationId":"crm-conversation-id","limit":5,"detail":"summary"}` để đọc năm tin gần nhất.

Để lấy thêm dữ liệu như avatar, thông tin nội bộ hoặc nội dung tin trước khi chỉnh sửa, truyền `detail: "full"` hoặc bỏ tham số `detail`. Hai cách này trả cùng dữ liệu đầy đủ như các lời gọi hiện có.

### Chăm sóc khách, hộp thư và quản trị nhóm

| Nghiệp vụ | Tool |
|---|---|
| Hồ sơ và nhật ký | `get_contact`, `list_contact_notes`, `add_contact_note` |
| Pipeline và thẻ | `list_contact_statuses`, `update_contact_status`, `remove_contact_tag`, `remove_friend_tag` |
| Lịch hẹn | `create_appointment`, `update_appointment`, `update_appointment_status` |
| Hộp thư | `mark_conversation_read`, `forward_message`, `edit_message`, `recall_message`, `pin_conversation`, `unpin_conversation`, `remove_zalo_message_reaction` |
| Link mời và yêu cầu vào nhóm | `get_group_invite_link`, `set_group_invite_link_enabled`, `list_pending_group_members`, `review_pending_group_members` |
| Chặn và cài đặt nhóm | `list_blocked_group_members`, `block_group_member`, `unblock_group_member`, `update_group_settings` |
| Bình chọn nhóm | `create_group_poll`, `list_group_polls`, `get_group_poll`, `vote_group_poll`, `lock_group_poll` |

Dùng `list_contact_statuses` để lấy `statusId`. Lịch hẹn sử dụng ngày `YYYY-MM-DD` và giờ địa phương `HH:mm`. Sau khi khách xác nhận, agent có thể lưu ghi chú, chuyển trạng thái và đặt hẹn theo thứ tự đó.

`forward_message` nhận các hội thoại trên cùng nick và tải media từ Zalo hoặc kho tệp CRM. Kiểm tra số `forwarded` và `failed` trước khi thử lại. `edit_message` sửa bản ghi CRM và trả `zaloSynced: false`. `recall_message` gọi Zalo và phụ thuộc điều kiện thu hồi của Zalo và cần client message ID từ sự kiện đồng bộ. `remove_zalo_message_reaction` gỡ cảm xúc của nick trên tin nhắn và đồng bộ CRM; thao tác tác động đến toàn bộ cảm xúc của nick trên tin đó.

Đọc `get_group_details` trước khi gọi `update_group_settings`. Truyền đủ chín cờ mà SDK hỗ trợ để bảo toàn giá trị các cờ muốn giữ. `review_pending_group_members` trả mã kết quả theo từng UID, với `0` là thành công. Với bình chọn, lấy `poll_id` từ `create_group_poll` hoặc `list_group_polls`, và lấy `option_id` từ `get_group_poll`.

### Bắt đầu chat với khách chưa có hội thoại

Chọn nick qua `list_zalo_accounts`. Nếu có CRM Friend ID, gọi `open_direct_conversation` với `friendId`. Nếu biết số điện thoại, gọi `lookup_zalo_user_by_phone` với nick đó. Khi kết quả có `found: true`, dùng cùng `accountId` cùng `zaloUid` nhận được để gọi `open_direct_conversation`. Có thể truyền thêm `zaloGlobalId` từ trường `globalId` của kết quả tra cứu. `list_live_zalo_friends` cũng trả UID từ danh bạ live của nick, kể cả khi bạn bè chưa đồng bộ vào CRM.

Tool mở chat trả `conversationId` và `created` để biết hội thoại vừa được tạo hay đã có trước đó. Nếu chỉ mở, Zalo chưa gửi tin đến khách. Dùng `send_message` hoặc tool gửi khác khi cần gửi thật.

### Tìm và gửi sticker

Gọi `search_stickers` với `{"keyword":"cảm ơn","limit":5}`. Chọn một kết quả, truyền `stickerId`, `cateId` và `type` cùng `conversationId` vào `send_sticker`. Tìm sticker cần ít nhất một nick Zalo đang kết nối mà tài khoản CRM được phép truy cập.

Dùng `list_group_members` để tìm UID theo đúng nick và nhóm. Trường `status` cho biết danh sách đã đủ, còn thiếu, đang tải hoặc đã cũ. Khi cần gọi cả nhóm, gửi nội dung có `@All` cùng mention `{"uid":"-1","text":"@All"}`. Zalo quyết định quyền gửi.

Gửi tin có mention bằng `send_message` với tham số ví dụ sau. `occurrence` bắt đầu từ 1 khi một chuỗi xuất hiện nhiều lần. Gửi caption có mention qua `send_attachments` với một ảnh JPEG, PNG hoặc WebP cho nhóm.

```json
{
  "conversationId": "crm-conversation-id",
  "content": "Chào @Lan",
  "echoId": "sample-intent-001",
  "mentions": [{ "uid": "123456789", "text": "@Lan" }]
}
```

Dùng một `echoId` riêng cho mỗi ý định gửi text. Dùng lại ID khi cần đối chiếu lần thử đó. CRM nhận diện ID sau khi lưu tin. Với timeout hoặc lỗi giữa chừng, kiểm tra lịch sử trước khi gửi lại. `remove_message_reaction` xóa reaction trong CRM theo khả năng route hiện tại.

Chạy `npm test` để kiểm tra stdio qua MCP client và fixture HTTP. Chạy `npm run check` để kiểm tra TypeScript. Khi chạy trực tiếp, chọn tài khoản, nick và nhóm thử được phép sử dụng.
