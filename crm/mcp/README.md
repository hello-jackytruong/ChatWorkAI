# ZaloCRM MCP nội bộ

ZaloCRM MCP dùng cùng bộ tool qua stdio local và Streamable HTTP với OAuth. Cả hai gọi REST API bằng quyền của danh tính CRM đang dùng. Chạy `npm ci` trong thư mục này trên Node.js 22.18 trở lên.

## Kết nối stdio local

Stdio cần Redis trên backend và mặc định hoạt động độc lập với OAuth. Tài khoản cần quyền MCP và quyền nghiệp vụ tương ứng. Mỗi thao tác stdio xin credential riêng, dùng một lần, gắn với phiên CRM hiện hành và REST method/URL. Token đăng nhập CRM được gửi đến điểm cấp credential. Với HTTP, phiên OAuth còn hiệu lực và scope của tool là hai điều kiện bổ sung. Khi thu hồi quyền MCP, lần gọi tiếp theo bị từ chối.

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

Với CIMD, `MCP_OAUTH_CIMD_CLIENTS_JSON` là mảng với các trường `clientId` (URL metadata HTTPS nguyên văn), `name`, `redirectUris` (mảng URI HTTPS chính xác) và `jwksUri` (URL HTTPS public JWKS cho `private_key_jwt`). Sử dụng URL và callback mà trang quản lý ChatGPT hiển thị. Khi ChatGPT chọn callback ổn định, các giá trị là `https://chatgpt.com/oauth/client.json`, `https://chatgpt.com/connector_platform_oauth_redirect` và `https://chatgpt.com/oauth/jwks.json`. Gateway công bố scope `crm:read`, `crm:write`, `group:admin` và `crm:admin`. Tool quản trị mới yêu cầu `crm:admin` cùng quyền tương ứng của người gọi. Cấp lại quyền cho client tương tác nếu cần và khai báo scope rõ ràng cho workflow được phép. Challenge mặc định xin quyền đọc. Khi tool cần thêm quyền, gateway trả 403 cùng danh sách scope cần cấp. Quyền hiệu lực là scope đã cấp kết hợp với quyền CRM hiện hành.

Người dùng đăng nhập bằng email hoặc SĐT CRM và xác nhận quyền ở issuer. Sau khi chọn **Cho phép** hoặc **Từ chối**, trình duyệt tự quay lại ứng dụng. Nếu dừng ở trang **Đang chuyển trang…**, bấm **Tiếp tục nếu trình duyệt chưa tự chuyển** để hoàn tất lượt kết nối đang mở.

Workflow lấy access token bằng `client_credentials` với HTTP Basic, `resource` bằng URL MCP và scope đã đăng ký. Dùng Bearer token trên cùng endpoint MCP. Access token sống 5 phút. Với client CIMD đã cấu hình như ChatGPT, kết nối OAuth có thể tự gia hạn trong phiên ZaloCRM ngay cả khi request chỉ có scope nghiệp vụ. Client tương tác có thể xin refresh ngoài phiên bằng `offline_access` và `prompt=consent` nếu đã đăng ký grant `refresh_token`. Workflow xin access token mới khi hết hạn.

### Cài đặt MCP theo workspace

Mở **Cài đặt → MCP** để xem kết nối OAuth gọi vào ZaloCRM. Người dùng xem và thu hồi kết nối của chính mình bằng phiên CRM hiện hành. Quyền `mcp_workspace.access` cho xem kết nối toàn tổ chức, thêm `mcp_workspace.edit` để thu hồi kết nối của người khác và tạm dừng hoặc mở lại. Quyền `mcp_audit.access` cho xem nhật ký của mình. Thêm `mcp_audit.view_all` để xem toàn workspace. Quyền `mcp.access` vẫn kiểm khi dùng tool và `mcp.edit` vẫn dành cho kết nối đi ra ngoài từ Trợ lý.

Kết nối OAuth cũ được đồng bộ theo lô. Ô thời điểm trống có nghĩa là nguồn cũ chưa ghi nhận thời điểm đó. Nếu trạng thái là **Chưa xác định**, kiểm tra trạng thái dịch vụ OAuth và Redis. Thu hồi từ Cài đặt ghi quyết định vào PostgreSQL ngay. OAuth sẽ dọn các token liên quan khi Redis sẵn sàng. Grant đã thu hồi cần được cấp lại qua luồng OAuth mới.

Tạm dừng chặn thao tác MCP mới và các tác vụ chưa được phép thực thi. Tác vụ đã qua bước cho phép gửi có thể hoàn tất. Các trang CRM thông thường và phần tự thu hồi kết nối vẫn truy cập được theo quyền. Mở lại workspace cho phép những kết nối còn hợp lệ tiếp tục chạy.

Nhật ký giữ metadata đã lọc trong 90 ngày. Có thể tìm theo mã truy vết, người gọi, kết nối, tool, thời gian và kết quả. Một tác vụ **Đã tiếp nhận** có thể có mã thao tác riêng để tra kết quả cuối khi backend có biên nhận. Nếu kết quả chưa xác định, tra mã trước khi gửi lại. Nhật ký không chứa token, nội dung tin nhắn hoặc prompt.

Client stdio hiện tại tự xin credential dùng một lần cho mỗi REST operation. Chỉ dùng `MCP_LEGACY_STDIO_ENABLED=true` tạm thời nếu phải chuyển một client còn gửi JWT trực tiếp kèm marker stdio. Mặc định đường cũ bị tắt.

### Token MCP cho Codex và workflow

Trong **Cài đặt → MCP → Token**, chọn danh tính và xem trước quyền trước khi cấp. Theo mặc định, một token có thể kết hợp công cụ Workspace và công cụ từ các nick được chọn. Đặt `MCP_PAT_COMBINED_ENABLED=false` để tắt chế độ kết hợp. Chọn **Toàn bộ quyền khả dụng**, **Chọn theo mẫu** hoặc **Tùy chỉnh** theo nhóm và từng công cụ. Mẫu tích hợp gồm **CSKH chỉ đọc**, **CSKH trả lời**, **Báo cáo CRM** và **Vận hành nick Zalo**. Người có quyền quản lý MCP của workspace có thể lưu, sao chép, chỉnh sửa và lưu trữ mẫu dùng chung.

Màn xem trước hiển thị quyền còn thiếu và danh sách nick theo mức đọc, gửi và quản trị. Công cụ Workspace dùng phạm vi dữ liệu CRM của danh tính được cấp. Chọn nick chỉ giới hạn công cụ theo nick. `Tất cả nick đủ điều kiện` lấy danh sách nick tại thời điểm cấp. Máy chủ kiểm lại quyền trước khi cấp và lưu cụ thể công cụ, đường dẫn API và trần quyền nick. Việc thêm công cụ vào danh mục hoặc sửa mẫu chỉ có hiệu lực đối với lần cấp mới. Khi tắt chế độ kết hợp, form cấp token tách riêng Workspace và nick. Để cấp token workflow, dùng tài khoản CRM chuyên dụng có quyền cần thiết trong cùng workspace.

Dùng **Tạo token thay thế** trong danh sách để cấp secret mới theo quyền cũ hoặc cập nhật theo mẫu/danh mục. Xem phần quyền thay đổi, chuyển cấu hình client, thử một công cụ đọc rồi thu hồi token cũ. Dùng **Xoay token** khi chỉ cần đổi secret và thời hạn trên cùng token.

- Các nhóm bổ sung gồm tìm khách và lịch hẹn, Inbox và lịch sử tin nhắn, quản lý hội thoại CRM, nhãn CRM/Zalo, sticker, sức khỏe nick và giới hạn SDK của tổ chức. Chọn đúng nick cho các truy vấn danh sách, đếm, lọc và xem tin. Tool sửa nội dung tin nhắn chỉ chỉnh bản text gửi đi trong CRM.
- Danh mục còn bao gồm Trợ lý, AI nội bộ, chatbot, kiến thức, truy vết, quản trị tổ chức, Inbox, phương tiện, nick và nhóm Zalo, cùng tệp khách hàng Marketing. Tìm theo tên tool để xem quyền cần có và màn hình CRM tương ứng cho thao tác chỉ dùng trên web.
- Danh mục bao phủ 431 tên MCP. Trong cấu hình mặc định, 263 công cụ có thể cấp theo quyền và phạm vi, còn 168 công cụ dẫn đến màn CRM.
- Với các nhóm mới, quyền cấp hộ thuộc quản trị tổ chức có quyền quản lý tương ứng. Người cấp và người được cấp cần có đủ quyền nghiệp vụ và cùng được truy cập nick đã chọn. Khi quyền của người cấp thay đổi, token cấp hộ được kiểm lại.
- Công cụ gắn với phiên trợ lý, tùy chọn, thư mục hoặc dữ liệu cá nhân hiển thị **Chỉ tự cấp token**. Người sở hữu tự cấp và xoay vòng các token này.
- Gửi thẻ liên hệ và xóa một báo cáo đã lưu đi qua bước xác nhận trên web CRM. Tương tác Zalo như ghim, chuyển tiếp, thu hồi và reaction có liên kết đến màn nghiệp vụ.
- Bật hoặc tắt bot, xuất bản Trợ lý trong phạm vi được cấp và gửi thông báo bàn giao cần người có quyền xác nhận. Bản xem trước của bot gắn với phiên bản cấu hình và các nick bị ảnh hưởng. Kết nối có bí mật, thay đổi quyền truy cập và các thao tác Zalo cần phiên người dùng được quản lý trong CRM.
- `sync_zalo_nicks` qua PAT đồng bộ danh bạ của nick được chọn. Đồng bộ lịch sử Zalo thực hiện từ màn quản lý nick trong CRM. Lịch hẹn nhập từ tin nhắn Zalo có thể được mở từ màn Lịch hẹn theo quyền CRM.

- `mcp_token.create` cho phép cấp token. `mcp_token.edit` cho phép xoay vòng. Kết hợp quyền quản lý workspace khi cấp hoặc xoay vòng cho người khác. Người dùng có thể tự thu hồi token qua phiên CRM khi mất quyền MCP hoặc workspace đang tạm dừng.
- Token mới mặc định có hạn 30 ngày trong giới hạn của tổ chức. Admin có thể đặt giới hạn và bật lựa chọn vô thời hạn. Màn chính sách cho xem trước số token bị ảnh hưởng. Thu hồi, xoay vòng và siết thời hạn có hiệu lực với credential đã phát. Mở lại hoặc nới chính sách không kích hoạt lại token đã bị thu hồi.
- Sao chép secret lúc cấp hoặc xoay vòng và lưu trong trình quản lý bí mật của client. Server chỉ lưu hash và fingerprint. Token dùng Bearer tại `/mcp`.

Nạp secret vào biến `ZALOCRM_MCP_TOKEN` trong môi trường chạy Codex, rồi đăng ký máy chủ HTTP.

```sh
codex mcp add zalocrm --url https://crm.example.com/mcp --bearer-token-env-var ZALOCRM_MCP_TOKEN
```

Để thử local, dùng URL `http://127.0.0.1:3080/mcp` với backend dev và PAT từ biến môi trường `ZALOCRM_MCP_TOKEN`. Mẫu **CSKH chỉ đọc** với một nick thử cho phép dùng cùng kết nối để gọi `search_contacts` và `list_conversations`.

### Thực thi thao tác ghi

Một lệnh MCP hợp lệ thực thi trực tiếp và trả kết quả CRM. Hệ thống kiểm quyền workspace, token hoặc kết nối, nick và bản ghi tại thời điểm thực thi. Chat riêng của Trợ lý dùng danh tính CRM của người đang thao tác. Quyền ghi trong bản trợ lý đã xuất bản và các cấu hình `CHATBOT_LIVE_SEND_ENABLED`, `CHATBOT_MCP_WRITES` chi phối việc gửi từ Trợ lý.

Dùng một `echoId` cho mỗi tin nhắn và giữ nguyên mã khi thử lại. Với công cụ nhận `idempotencyKey`, dùng lại mã và tham số để đối chiếu lần gọi trước. Lệnh đã hoàn tất trả `duplicate: true` cùng `operationId`. Khi nhận `MCP_WRITE_OUTCOME_UNKNOWN`, tra mã thao tác trong nhật ký và đối chiếu hội thoại hoặc dữ liệu đích trước khi gửi với mã mới.

Gửi tệp hỗ trợ một tệp JPEG, PNG, WebP hoặc PDF tối đa 512 KiB mỗi lượt. Các thao tác như chuyển tiếp và gửi block thực hiện từ màn nghiệp vụ CRM tương ứng.

### Vận hành và kiểm thử

- Thu hồi token qua endpoint trong `revocation_endpoint` của issuer. Với kết nối người dùng, thu hồi refresh token để vô hiệu grant. Khi cần khóa toàn bộ kết nối của một người, khóa tài khoản hoặc dùng luồng CRM đặt lại mật khẩu. Để khóa workflow, gỡ client khỏi cấu hình trên mọi replica và khởi động lại hoặc khóa tài khoản CRM chuyên dụng. Client secret của workflow có vòng đời riêng với mật khẩu CRM, nên thu hồi hoặc đổi secret tại đăng ký workflow khi cần.
- Log MCP ghi tool, kết quả, actor, client và tổ chức. Khi thử ghi, chọn nick, hội thoại và dữ liệu thử riêng. Kiểm tra một ca đọc, một ca ghi đủ quyền và một ca bị từ chối trước khi thêm người dùng khác.
- Chỉ bật `send_attachments` qua HTTP khi gateway có `MCP_UPLOAD_ROOT` và một thư mục thật `<MCP_UPLOAD_ROOT>/<crm-user-id>` cho danh tính gọi tool. Cấp quyền đọc thư mục cho tiến trình gateway, rồi truyền tên tệp tương đối qua tool.
- `MCP_PAT_ISSUE_ENABLED=false` dừng cấp và xoay vòng. `MCP_PAT_ENABLED=false` dừng nhận token. `MCP_INTERNAL_ENABLED=false` dừng adapter của chat riêng. Muốn dừng toàn bộ HTTP MCP, tắt cả OAuth và PAT. Để dừng stdio, đặt `MCP_STDIO_ENABLED=false`. Khởi động lại backend và kiểm tra CRM `/health`.
- Các nhóm PAT mở rộng bật mặc định. Đặt `false` cho `MCP_PAT_INBOX_ENABLED`, `MCP_PAT_ASSISTANT_ENABLED`, `MCP_PAT_ORGANIZATION_ENABLED` hoặc `MCP_PAT_ZALO_ENABLED` để dừng cấp và thực thi nhóm tương ứng. Khi cập nhật nhiều replica, tạm tắt nhóm mở rộng và dừng cấp/xoay vòng trước khi chạy migration, rồi mở lại sau khi gateway, REST và worker đều dùng bản mới. Giữ migration cộng thêm khi quay image. Replica cũ từ chối token mới có snapshot theo từng cặp tool và API. Token được phát trước thay đổi này vẫn dùng quyền ban đầu. Migration đóng các yêu cầu duyệt cũ chưa thực hiện và giữ mã của các thao tác đã thực hiện để chống lặp.
- Kiểm tra discovery tại `/.well-known/oauth-protected-resource/mcp`. `/.well-known/oauth-authorization-server` có mặt khi OAuth bật. Chế độ chỉ dùng PAT vẫn cần Redis để xác thực yêu cầu nội bộ dùng một lần. POST `/mcp` thiếu token phải trả 401 kèm `WWW-Authenticate`.
- Kiểm thử tích hợp local cần cài npm dependencies của cả backend lẫn MCP và có `redis-server` trong PATH. Chạy `MCP_OAUTH_E2E=1 npm --prefix backend test -- tests/mcp-auth.test.ts tests/mcp-oauth-provider.test.ts`. Test dùng Redis riêng, tài khoản mô phỏng và REST fixture. ChatGPT, Codex, Claude Code và Cursor cần nghiệm thu trên HTTPS staging bằng client thật.

## Báo cáo, trạng thái nick và AI

| Nhu cầu | Tool để bắt đầu |
|---|---|
| Đọc dashboard hoặc báo cáo | `get_crm_dashboard`, `get_crm_report`, `get_crm_analytics`, `run_custom_report`. Dùng `list_saved_reports` để tìm báo cáo đã lưu. `export_crm_report` trả XLSX có MIME, tên tệp và dữ liệu base64 được giới hạn. |
| Xem trạng thái nick | `list_zalo_account_health`, `get_zalo_account_health`, `get_zalo_health_summary`, `get_zalo_account_sdk_limits`. `statusSource` cho biết trạng thái đến từ pool hay dữ liệu lưu. `unknown` nghĩa là chưa xác nhận được trạng thái hiện tại. Uptime tính từ nhật ký kết nối. |
| Chỉnh AI Chat nội bộ | `get_ai_config`, `list_ai_provider_models`, `update_ai_config`, `get_ai_assistant_config`, `update_ai_assistant_config`. Việc nhập khóa và đổi endpoint đi qua trang cài đặt ZaloCRM. Endpoint HTTP hoặc mạng nội bộ cần nằm trong biến `*_BASE_URL` của provider trên máy chủ. Quyền ghi dùng cho các action phát sinh usage hoặc ghi dữ liệu. |
| Đọc lịch sử và chạy lại bot | `list_chatbot_conversations`, `list_chatbot_runs`, `get_chatbot_run`, `get_chatbot_trace`, `compare_chatbot_runs`. Xem chi tiết bước, nguồn và nội dung có quyền bằng các tham số tùy chọn. |

Gọi `start_chatbot_replay` với `runId`, `revision` và `idempotencyKey`, rồi theo dõi `operationId` bằng `get_chatbot_replay_operation`. Dùng lại cùng key và input khi cần xác nhận yêu cầu sau khi mất kết nối. `original` dùng dữ liệu gốc có thể kiểm chứng. `current` dùng cấu hình đang xuất bản. Replay dùng model và quota, chạy với quyền nguồn hiện tại và không gửi Zalo, hiển thị typing hay thực thi công cụ ghi. Review hồi quy dùng `create_chatbot_case` và `run_chatbot_case`. Ngoài tiêu chí văn bản, có thể đặt `expectedMessageCount`, `expectedReaction` và `expectedReactionTarget`. Đích là vị trí tin khách trong lượt, bắt đầu từ 1. Lịch sử trả trạng thái theo từng thao tác, kể cả lượt chỉ thả cảm xúc.

Các nhóm mới mặc định bật. Đặt `MCP_REPORTS_ENABLED=false`, `MCP_ZALO_HEALTH_ENABLED=false`, `MCP_INTERNAL_AI_ENABLED=false` hoặc `MCP_CHATBOT_HISTORY_ENABLED=false` trong môi trường tương ứng của backend và tiến trình stdio để tắt theo nhóm. Đặt `MCP_CHATBOT_REPLAY_ENABLED=false` để tắt riêng việc gửi yêu cầu chạy lại mới. Tool đọc lịch sử và theo dõi trạng thái tác vụ vẫn có thể dùng khi nhóm lịch sử đang bật. Với HTTP dùng thiết lập trên backend, sau khi chạy migration. Với stdio khởi động lại server để cập nhật danh sách tool.

## Quản trị trợ lý, tổ chức và vận hành

| Nghiệp vụ | Luồng qua MCP |
|---|---|
| Trợ lý tổ chức và Bot trực | Dùng `list_chatbot_assistants`, `update_chatbot_assistant` và `publish_chatbot_assistant` để quản lý cấu hình và quyền truy cập skill, tài liệu, bài học và MCP theo phiên bản trợ lý. Dùng `list_chatbot_bots` và `update_chatbot_bot` để xem hoặc cập nhật cấu hình trực theo kênh, giờ trực, đối tượng trả lời và chuyển người phụ trách. |
| Hành vi trả lời | Trong `update_chatbot_bot`, dùng `config.replyBehavior` để đặt công tắc kết lời, cảm xúc, bảng ký hiệu và số tin. Chế độ `single` gửi một tin. Chế độ `contextual` dùng `maxMessages` từ 1 đến 10, mặc định 3. |
| Duyệt bản nháp | Đọc `list_chatbot_thread_drafts` để xem từng tin và đích cảm xúc. Với nháp nhiều thao tác, gửi `replyPlan` phiên bản 1, `expectedRevision`, `expectedEpoch` và `confirmSend` vào `approve_chatbot_reply_draft` sau khi người vận hành xác nhận. `operationIds` giữ thứ tự các tin chữ rồi đến cảm xúc. Dùng `reconcile_chatbot_delivery` theo từng thao tác chưa rõ kết quả. |
| Thử bản nháp | Dùng `start_chatbot_draft_trial` với bot, lượt chạy nguồn và phiên bản bản nháp. Theo dõi bằng `get_chatbot_draft_trial`, sau đó đọc `get_chatbot_draft_trial_trace`. Phép thử dùng model và quota, chỉ mô phỏng hướng xử lý. |
| Quyền, tích hợp và API | Tra cứu hồ sơ, phòng ban, nhóm quyền, nhật ký và trạng thái tích hợp. Các thao tác quản trị dùng scope `crm:admin` và quyền CRM hiện tại. Các tool trả trạng thái và đường dẫn thao tác khi cần nhập hoặc xem mật khẩu, khóa API, thông tin Telegram hoặc proxy. |
| CRM và hộp thư | Dùng `filter_crm_contacts` hoặc `filter_crm_inbox` để tìm khách và hội thoại. MCP hỗ trợ lịch hẹn, ghi chú, phân loại, scoring, thư viện media và các thao tác trên hội thoại theo quyền CRM. |
| Nick, nhóm và tệp khách hàng | Dùng `get_zalo_account_health` để xác nhận kết quả của `reconnect_saved_zalo_nick`. `sync_zalo_nicks` trả mã yêu cầu riêng cho từng nick. Đọc tiến độ bằng `get_zalo_sync_operation` theo ID hoặc theo lượt mới nhất của nick. Sau timeout, tra lại trạng thái trước khi gửi lại cùng `idempotencyKey`. `start_zalo_group_scan` trả ID để theo dõi bằng `get_zalo_group_scan`. `preview_customer_list_import` đọc số liệu dự kiến, còn `import_customer_list` tạo tệp khách hàng từ dữ liệu đã xác nhận. |

Mỗi yêu cầu dùng danh tính CRM, tenant và quyền hiện tại của nick hoặc tài nguyên. Các tool có thể gửi tin, xuất bản nội dung, cấp quyền hoặc xóa dữ liệu yêu cầu xác nhận theo schema. Nếu một thao tác yêu cầu `operationId`, giữ lại ID và input ban đầu khi kiểm tra sau timeout. Để kết nối MCP có xác thực cho trợ lý, mở trang **Kết nối MCP** trong workspace Trợ lý, lưu mã truy cập cho URL đã chọn rồi dùng mã tham chiếu khi cập nhật cấu hình. Các tool upload ảnh và tài liệu nhận tối đa 512 KiB dữ liệu tệp trực tiếp qua MCP. Tệp lớn hơn tải qua CRM. Kết nối có Bearer token dùng `TOKEN_ENCRYPTION_KEY` của backend để mã hóa khi lưu. Giá trị này dùng chung với token tích hợp đã lưu.

| Tắt nhóm MCP | Biến môi trường |
|---|---|
| Quản trị Trợ lý và Bot trực | `MCP_CHATBOT_ADMIN_ENABLED=false` |
| Dừng nhận bản nháp thử mới, giữ chức năng theo dõi | `MCP_CHATBOT_DRAFT_ENABLED=false` |
| Quản trị tổ chức | `MCP_ORGANIZATION_ENABLED=false` |
| CRM và hộp thư | `MCP_CRM_MANAGEMENT_ENABLED=false` |
| Tạm dừng ghi từ nhóm CRM mới, giữ đọc | `MCP_CRM_MANAGEMENT_WRITES_ENABLED=false` |
| Vận hành nick, bạn bè và nhóm | `MCP_ZALO_OPERATIONS_ENABLED=false` |
| Tệp khách hàng | `MCP_MARKETING_ENABLED=false` |

### Hồ sơ khách hàng mở thẻ

Dùng `list_customer_profiles` để tìm theo tên hoặc số điện thoại với `q`, theo đúng sáu số cuối CCCD với `cccdLast6`, hoặc lọc theo trạng thái hồ sơ, dòng thẻ và kích hoạt. Dùng `get_customer_profile` với `profileId` để xem chi tiết. `list_card_products` trả các dòng thẻ đang sử dụng để chọn khi tạo hoặc sửa hồ sơ.

Các tool đọc yêu cầu `crm:read`. `create_customer_profile` và `update_customer_profile` yêu cầu `crm:write`, quyền CRM tương ứng và `confirm: true`. Dữ liệu và phạm vi quyền giống màn **Khách hàng → Hồ sơ khách hàng**. Kết nối PAT chỉ dùng được những công cụ và thao tác đã có trong quyền của token. Hai cờ nhóm CRM và ghi CRM hiện có áp dụng cho các tool này, mặc định bật.

Để bật, chạy migration theo quy trình triển khai CRM, sau đó khởi động backend và tiến trình stdio với thiết lập cùng nhau. Để tắt một nhóm, đặt cờ tương ứng trên cả hai tiến trình và kiểm tra lại `tools/list` sau khi khởi động. Theo dõi các tác vụ đã nhận đến khi hoàn tất trước khi tắt toàn bộ nhóm quản trị.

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
