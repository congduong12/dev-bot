# dev-bot · CLI v0.1

Khi một PR sửa hàm TypeScript, những chỗ nào đang dùng hàm đó mà reviewer dễ bỏ qua? `dev-bot` đối chiếu hai commit Git, tìm nơi sử dụng trực tiếp và xuất báo cáo. Máy chạy cần Git và Node.js từ 22.14.0. Phần phân tích dùng TypeScript 6.0.3, chạy cục bộ, không cần khóa AI.

## 1. Thử FIN-14

Chạy từ thư mục `dev-bot`. Bước cài đặt chỉ cần khi tải repo lần đầu hoặc khi lockfile thay đổi.

```sh
npm ci --ignore-scripts
npm run demo
```

[Demo](scripts/demo.mjs) tạo hai commit trong một repo tạm. PR giả lập thay `return amount` bằng `return Math.round(amount)` trong `ledger.ts`. Kiểu trả về vẫn là `number`. Nếu số tiền có phần thập phân, reviewer cần kiểm tra hai nơi gọi sau.

| Vị trí | CLI quan sát được gì? |
| --- | --- |
| `fees.ts:2:29` | Gọi trực tiếp `insertEntry(1000)`. |
| `transfer.ts:2:43` | Gọi `record(500_000)`. Tên `record` được import từ `insertEntry`. |
| `audit.ts` | Có hàm cùng tên với khai báo riêng. CLI loại vị trí này. |

Mở `reports/demo/report.md` và `reports/demo/report.json`. Có **4 file trong project**, **1 file thay đổi được so sánh** và **2 lời gọi bên ngoài các file thay đổi**. Mỗi lần chạy có thể tạo SHA khác. Script dọn repo tạm và giữ lại báo cáo.

**Bài tập nhỏ** — Trong demo, đổi `return Math.round(amount)` ở phiên bản thứ hai thành `return amount` kèm một comment mới rồi chạy lại. Git vẫn ghi nhận thay đổi ở file. Dự đoán số hàm thay đổi trước khi mở báo cáo. Sau bài tập, khôi phục dòng đã chỉnh.

## 2. Phân tích một repo khác

Thay `../finance-app` bằng đường dẫn tới repo TypeScript đã có ít nhất hai commit. Chạy các lệnh từ `dev-bot`.

```sh
npm run build
node dist/bin.js --help
npm run analyze -- --repo ../finance-app --base HEAD~1 --head HEAD
```

- `--base` và `--head` là hai mốc được so trực tiếp trong repo đích. Chọn đúng commit nếu muốn phân tích nhiều commit trong PR. File chưa commit nằm ngoài phép so sánh.
- `--tsconfig` mặc định là `tsconfig.json`, tính từ gốc repo đích. Nếu project Vite có cấu hình gốc chỉ liệt kê các project con, thử `--tsconfig tsconfig.app.json`. Mỗi lượt chạy chọn một project.
- `--output-dir` mặc định là `./reports`, tính từ nơi chạy lệnh. Lần chạy sau thay thế `report.json` và `report.md` ở thư mục này.
- Nếu đã có merge commit hai parent, thử `npm run analyze -- --repo ../finance-app --merge HEAD`. CLI so parent thứ nhất với bản merge. Nó tìm thấy cả những lời gọi mới trên nhánh đích trước khi merge.

## 3. Đọc kết quả

| Trạng thái | Mã thoát | Cách hiểu |
| --- | --- | --- |
| `complete` | 0 | Đã kiểm tra trong phạm vi hỗ trợ. Vẫn cần reviewer đánh giá logic. |
| `partial` | 0 | Đọc cảnh báo và các vị trí cần xác minh, chẳng hạn khi thiếu dependency. |
| `not_applicable` | 0 | Không có file TypeScript cần so sánh, ví dụ PR chỉ sửa README. |
| `failed` | 1 | Kiểm tra revision, project và đường dẫn ghi báo cáo. |

Sai cú pháp CLI trả mã 2. Nếu không ghi được báo cáo, CLI in lỗi ra stderr và trả mã 1.

- `baseSha`, `headSha`, `analyzedSha` tương ứng với bản gốc, nhánh gửi PR và bản được kiểm tra. Với cặp commit tường minh, hai giá trị cuối giống nhau. Với `--merge M`, ba giá trị lần lượt là `M^1`, `M^2` và `M`.
- `filesAnalyzed` đếm file repo trong project được nạp ở bản kiểm tra, sau khi loại thư viện. Bộ lọc `vendor/`, `dist/`, `generated/`… chỉ áp dụng cho file ngoài project và có cảnh báo khi bỏ qua file liên quan. `changedFilesCompared` đếm file TypeScript có thay đổi mà CLI so sánh được.
- `call` là một lời gọi, `reference` là cách sử dụng khác như truyền hàm vào callback hoặc re-export từ file khác. Nếu một hàm có nhiều tên export, các tên còn lại nằm trong `aliases`. `outsideDiff` xét theo **file**. Dòng và cột bắt đầu từ 1. Khi xóa hàm, xem vị trí cũ bằng SHA của chính vị trí đó. Đổi tên có thể hiện thành một lần xóa và một lần thêm.
- `unverified` là các chỗ trùng tên chưa xác nhận, ví dụ `api.add()` khi `api` có kiểu `any`. JSON giữ mọi tham chiếu đã xác nhận, tổng `unverifiedCount` và tối đa 50 ứng viên cho mỗi hàm. Markdown rút gọn danh sách.

## 4. Đọc code theo luồng chạy

1. [cli.ts](src/cli.ts) đọc tham số và điều phối. [git.ts](src/git.ts) lấy nội dung đã commit từ Git vào hai thư mục tạm, giữ nguyên nhánh và file bạn đang sửa.
2. [symbols.ts](src/symbols.ts) so sánh cây cú pháp để chọn hàm export thay đổi. Chú ý khác biệt giữa sửa khoảng trắng và xuống dòng sau `return`.
3. [typescript.ts](src/typescript.ts) gọi `LanguageService.findReferences()` trong project đã chọn. Xem [các ca kiểm thử](tests/typescript.test.ts) để hiểu cách phân biệt alias, tên trùng và tham chiếu cũ.
4. [report.ts](src/report.ts) rút gọn kết quả cho reviewer. [action.ts](src/action.ts) dùng lại CLI và ghi GitHub Job Summary.

Phạm vi chính là `export function f()` và `export const f = () => …` ở cấp module. Chưa bao phủ mọi method, default export, JSX hoặc cách gọi động. CLI không cài dependency hay chạy script của repo cần phân tích. Vì vậy, các import bên ngoài có thể thiếu kiểu. Nếu `createTransfer()` ghi bảng `ledger_entries` và `getMonthlyExpenses()` chỉ đọc bảng đó, v0.1 chưa suy ra quan hệ qua dữ liệu. Hãy kiểm tra bằng test nghiệp vụ.

## 5. Kiểm tra và dùng trên CI

```sh
npm run check
npm run bundle
```

`check` chạy kiểm tra kiểu, ESLint, Prettier và Vitest. `bundle` tạo `release/` chứa action, JavaScript và thư viện TypeScript. [CI của repo này](.github/workflows/ci.yml) kiểm tra mã nguồn và đóng gói. Việc phát hành là bước riêng.

- **Job A** — [Workflow mẫu](examples/impact-analysis.yml) đọc code với `contents: read`. Trước khi cài vào repo khác, cần phát hành toàn bộ nội dung `release/` ở gốc một revision riêng, kể cả `node_modules/typescript`. Thay `OWNER/dev-bot@RELEASE_COMMIT_SHA` bằng repo và SHA đầy đủ của revision đó. Commit mã nguồn thông thường thiếu `dist/`. Nếu revision phát hành vẫn giữ `.gitignore` của repo này, thêm file bằng `git add -f` để Git không bỏ qua `dist/` và `node_modules/`. Action kiểm tra SHA của nhánh gửi PR, ghi Job Summary và trả đường dẫn `report-dir` trên runner. Workflow mẫu lưu thư mục này thành artifact `dev-bot-report`.
- **Job B tùy chọn** — [Ví dụ PR-Agent](examples/pr-agent.yml) đứng riêng và mặc định tắt. Chỉ bật sau khi duyệt quyền ghi, model và phạm vi gửi mã nguồn. Ví dụ dùng biến `ENABLE_PR_AGENT=true` và secret `OPENAI_KEY`, bỏ qua fork, Dependabot và PR nháp. Ghim mã action và kiểm tra riêng phiên bản image trước khi triển khai. Xem [hướng dẫn PR-Agent](https://docs.pr-agent.ai/installation/github/).

Kết quả gắn với SHA của sự kiện. Rerun một sự kiện cũ có thể dùng lại bản merge cũ. Xem [sự kiện pull_request](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request) và [chạy lại workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs).
