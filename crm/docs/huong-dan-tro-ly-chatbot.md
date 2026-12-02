# Trợ lý trực tin nhắn Zalo

Vào **Trợ lý** trên thanh điều hướng CRM. Người quản lý cấu hình trợ lý và bot. Nhân viên xử lý cuộc trò chuyện trong phạm vi nick được cấp quyền. **Trợ lý** giữ chuyên môn, tài liệu, skill và model. **Bot** gắn trợ lý với một hoặc nhiều nick, chọn người được trả lời và điều kiện gửi.

## Thiết lập lần đầu

1. Cấu hình nhà cung cấp AI trong cài đặt của tổ chức. Tạo trợ lý, nhập vai trò và hướng dẫn, chọn model, mức suy luận và công cụ mà model hỗ trợ. Tạo skill cho quy tắc nghiệp vụ cần tái sử dụng, gắn vào trợ lý và xuất bản.
2. Trong **Tài liệu**, tải TXT, Markdown, PDF có lớp văn bản hoặc XLSX, tối đa 5 MiB/tệp. Có thể nhập liên kết Google Docs/Sheets mà máy chủ được phép đọc. Xem bản trích xuất và vị trí đoạn, kiểm tra phạm vi trợ lý, nick, cuộc trò chuyện và thời gian hiệu lực trước khi xuất bản. PDF ảnh cần có lớp văn bản. Khi nhập lỗi, xem lý do rồi thử lại hoặc thay nguồn.
3. Trong **Bot**, tạo bot, chọn nick, trợ lý và chế độ. Mỗi nick có một bot phụ trách. Bot mới ở trạng thái tắt. Trong **Bot trả lời ai**, chọn một trong bốn chế độ. **Tự động hóa tất cả** bật mọi chat và tự đánh giá trong nhóm, có điều chỉnh ngưỡng theo phản hồi bộ phán xử. Kiểm tra cách lên tiếng trong nhóm, dấu đang soạn, giờ trực, thời gian chờ gom tin và nhường sau tin tay. Điền nhãn bỏ qua, ngoại lệ tin riêng, hành vi khi gặp câu khó và người phụ trách theo nhu cầu.
4. Chọn **Thử** với câu hỏi đại diện cho khách. Thử một câu có nguồn, một câu thiếu dữ liệu và một câu ngoài phạm vi. Sau đó bật **Nháp** cho nick thử. Chuyển sang **Tự gửi** khi đã kiểm tra trên đúng tài khoản và đúng nhóm.

Trong nhóm Zalo, dấu **Đang soạn** xuất hiện khi bot ở chế độ **Tự gửi** và bắt đầu soạn phản hồi. Nếu dùng **Tự đánh giá**, bot đợi bộ phán xử cho phép trả lời. Bot làm mới dấu trong lúc soạn và dừng trước khi chuyển tin sang hàng đợi gửi.

Tải lên và xuất bản nguồn ở **Trợ lý → Tài liệu**. Chọn phạm vi của trợ lý khi tải lên để dành riêng nguồn cho trợ lý đó. Sau đó mở tab **Trợ lý**, chọn trợ lý cần sửa, chọn nguồn trong **Tài liệu của trợ lý** rồi bấm **Lưu và xuất bản**. Danh sách tài liệu áp dụng cho các bot dùng trợ lý này và phiên chat riêng. Tài liệu cần còn hiệu lực. Nguồn riêng theo nick hoặc hội thoại chỉ được truy xuất trong đúng phạm vi đó. Lượt mới dùng phiên bản có hiệu lực hiện tại của các tài liệu đã chọn.

Trong cấu hình trợ lý, chọn **Mức quyền**, **Công cụ được phép** và các công cụ tại **Công cụ và kết nối MCP**. Mức **Chỉ gợi ý** dùng trích đoạn hệ thống tra sẵn và không gọi công cụ. **Đọc tài liệu** cho phép các công cụ tài liệu đã cấp. MCP ngoài cần quyền **Ghi CRM** hoặc cao hơn. Công cụ ghi CRM cần thêm quyền thực thi theo nick và cấu hình OAuth. Dùng **Kiểm tra kết nối** để xác nhận kết nối MCP có thể khám phá công cụ. Trong **Bot trực**, chọn tài khoản kết nối, trợ lý phụ trách, đối tượng trả lời, giờ trực và quy tắc vận hành. Ngoại lệ tin riêng có thể chỉnh thời gian gom tin.


Khi endpoint OpenAI-compatible của tổ chức công bố `gpt-5.6-luna`, có thể chọn model này cùng mức suy luận Medium và ba công cụ tài liệu. Runtime gọi `/v1/responses` cho model này.

| Trong Inbox | Hành vi |
|---|---|
| Nhân viên | Nhân viên giữ quyền trả lời. Có thể dùng luồng gợi ý tin nhắn hiện có. |
| Nháp | AI tạo bản nháp riêng. Nhân viên sửa, duyệt gửi hoặc bỏ qua. Tin mới và thay đổi quyền tiếp quản có thể làm nháp hết hiệu lực. |
| Tự gửi | Bot được gửi khi thỏa chính sách, quyền, hạn mức và điều kiện nguồn. Nhân viên có thể chuyển riêng cuộc trò chuyện về Nhân viên. |

## Khi AI trả lời sai

Từ Inbox mở **Xem lượt AI**, hoặc vào **Trợ lý → Lịch sử** rồi chọn cuộc trò chuyện theo khách, nhóm hoặc nick. Ô tìm kiếm hỗ trợ tên có dấu và không dấu. Mở **Bộ lọc** để chọn loại lượt, kết quả hoặc thời gian. Hội thoại hiển thị tin đầu vào và nội dung trợ lý tạo theo thứ tự thời gian. Bấm **Chi tiết lượt AI** dưới phản hồi để xem các lần gọi model, bước công cụ hoặc MCP, nguồn tài liệu, phiên bản cấu hình và giao nhận. Mở **Dữ liệu bước này** để xem thông tin kỹ thuật đã lưu, gồm số tin theo vai trò và công cụ có sẵn khi gọi model. Với tin khách đã nhận, xem trạng thái SDK chấp nhận, đã giao hoặc đã đọc trong phần **Giao nhận**.

Ví dụ, nếu bot tư vấn sai giá HSK3, mở đoạn được trích dẫn và kiểm tra lớp, số tiền, phạm vi và ngày hiệu lực. Thay bảng học phí và xuất bản phiên bản mới. Chạy lại với cấu hình gốc rồi với cấu hình hiện hành để so sánh. Trong **Ca hồi quy**, nhập tiêu chí, bấm **Lưu ca hồi quy**, rồi chọn **Chạy ca hồi quy**. Hệ thống dùng cấu hình hiện tại trên tình huống gốc và ghi kết quả từng tiêu chí cùng liên kết đến lượt chạy. Nếu cần sửa cho khách, đưa nội dung sang ô soạn của đúng cuộc trò chuyện, đọc lại rồi gửi. Bài học nghiệp vụ có thể tạo từ lượt đã xem. Sau khi duyệt, trợ lý tra dữ kiện mới trong đúng phạm vi đã cấp. Thu hồi sẽ loại dữ kiện khỏi các lượt sau.

Nếu lượt gửi hiện **Chờ đối soát**, kiểm tra trong Zalo của đúng nick và cuộc trò chuyện. Người có quyền quản trị nick ghi nhận kết quả trong Inbox. Để xác nhận đã gửi, chọn tin đã đồng bộ từ danh sách đối chiếu theo thời điểm và mã Zalo. Hệ thống giữ lịch sử lần gửi ban đầu và ghi người xác nhận. Tin khách gửi tiếp ở cuộc trò chuyện này chờ kết quả đối soát.

## Vận hành máy chủ

Chạy các migration của bản phát hành trước khi khởi động ứng dụng mới. Khi database còn thiếu migration, Inbox hiển thị chế độ Nhân viên và trang quản trị Trợ lý báo cần nâng cấp. AI gợi ý tiếp tục dùng cách tính hạn mức của phiên bản CRM đang chạy. Với Docker dev, rebuild image và chạy migration theo [hướng dẫn local](../README.md#chạy-local-bằng-docker). Ba cờ dưới đây mặc định bật khi bỏ trống. Cấu hình `false` hoặc `0` để tắt từng tính năng, rồi khởi động lại backend. Bot mới vẫn ở trạng thái tắt cho đến khi người quản trị bật.

| Cấu hình để tắt | Tác dụng |
|---|---|
| `CHATBOT_ENABLED=false` | Dừng xử lý tin mới của bot, gửi qua kênh và ghi CRM qua MCP. |
| `CHATBOT_LIVE_SEND_ENABLED=false` | Dừng tác động qua kênh, gồm gửi tự động và gửi nháp đã duyệt. Đồng thời dừng ghi CRM qua MCP. |
| `CHATBOT_MCP_WRITES=false` | Dừng thao tác ghi CRM qua MCP. Khi bật, vẫn cần MCP OAuth, đăng ký worker và quyền ứng với nick cùng tổ chức. |

Quyền **Trợ lý**, **Tài liệu trợ lý**, **Xuất bản**, **Bot**, **Bật tự động**, **Lịch sử**, **Duyệt tác động** và **MCP** được cấp riêng trong Phân quyền. Để chạy một lượt cần thêm quyền **AI**. Nội dung hội thoại và tài liệu gắn nick chỉ xuất hiện khi nhân viên có quyền đọc hội thoại, có quyền trên nick, và đáp ứng điều kiện mở khóa đối với nick Riêng tư.

Worker kiểm lại quyền của tài khoản bot, quyền trên nick và phiên bản trợ lý trước khi gửi. Với tác động do nhân viên duyệt, worker cũng kiểm tra phiên và quyền của người duyệt. Sau nâng cấp, các lượt gửi chờ duyệt từ bản cũ thiếu thông tin phiên hoặc phiên bản sẽ bị hủy khi đến lượt. Nhân viên cần tạo hoặc duyệt lại đề xuất mới sau khi kiểm tra nội dung.

MCP dùng công cụ khai báo trước. Công cụ tài liệu gồm `list_documents`, `search_documents` và `read_document`. Với MCP ghi CRM, đăng ký client chuyên dụng trong cấu hình OAuth hiện có với `worker.chatbot=true`, đúng `orgId`, `userId` và scope `crm:write`. Tài khoản thực thi phải được quyền trên nick, khách và thao tác tương ứng. Trong triển khai hiện tại, đường MCP của bot cần được định tuyến về tiến trình backend đã mở lượt chạy để kiểm lại quyền theo lượt. Hai thao tác hỗ trợ là thêm ghi chú khách và tạo lịch hẹn. Nháp và chạy lại có thể hiển thị đề xuất thao tác. Phê duyệt thao tác là hành động riêng.

Để kết nối MCP ngoài, quản trị viên triển khai khai báo `CHATBOT_MCP_CONNECTIONS_JSON` trên backend. Mỗi mục có `id`, `orgId`, `name`, `url` HTTPS, danh sách tên `readOnlyTools` và `token` Bearer tùy chọn. Thêm `"readOnlyCredentials":true` sau khi xác minh ở dịch vụ đích rằng tài khoản kết nối chỉ có quyền đọc. Giữ token trong cấu hình của máy chủ. Ví dụ không có token:

```json
[{"id":"catalog","orgId":"<organization-id>","name":"Danh mục khóa học","url":"https://mcp.example.com/mcp","readOnlyTools":["lookup_course"],"readOnlyCredentials":true}]
```

Chỉ đăng ký endpoint tin cậy do quản trị viên kiểm soát và giới hạn egress đến danh sách endpoint đã duyệt. Công cụ cần khai báo `readOnlyHint` và dùng tham số chuỗi, số hoặc boolean trong schema đối tượng. Các lượt thử có thể gọi công cụ được chọn. Chạy lại không gọi MCP ngoài. Kết quả công cụ ngoài không được lưu làm nguồn để tái hiện. Nếu lượt gốc đã gọi công cụ ngoài, chế độ bản gốc báo thiếu ảnh chụp nguồn. Chế độ hiện tại có thể dùng các nguồn nội bộ được phép.

Trong **Bot**, đặt hạn mức AI dành cho bot. Mặc định bot dùng tối đa 60% trần lượt/ngày của tổ chức. Ngày tính theo múi giờ tổ chức. Thống kê chi phí dùng số token do provider trả và bảng giá do quản trị viên cấu hình trong `CHATBOT_MODEL_PRICES_JSON`. Khi thiếu bảng giá hoặc usage, chi phí hiển thị chưa xác định. PostgreSQL lưu sự kiện, bản nháp, trạng thái gửi và lịch sử. Redis báo cho worker có việc mới, worker cũng quét PostgreSQL để khôi phục khi mất thông báo.

Để dừng một nick, tắt bot hoặc chuyển cuộc trò chuyện sang Nhân viên. Để dừng gửi Zalo và ghi qua MCP CRM, tắt cờ gửi rồi khởi động lại backend. Để dừng kết nối MCP ngoài, bỏ cấu hình kết nối khỏi máy chủ rồi khởi động lại. Đối soát các yêu cầu đã rời máy trước thời điểm dừng. Khi lùi phiên bản ứng dụng, giữ các bảng lịch sử và migration đã áp dụng.
