# ai-office-web · AI 비서실 웹 대시보드

`ai-office-relay` 릴레이 서버에 붙는 정적 웹 대시보드입니다. 빌드 도구 없이
HTML·CSS·JS만 있어 GitHub Pages에 그대로 올리면 됩니다.

```
index.html   화면 골격 (로그인 / 비서실 지시 / 에이전트 채팅방)
styles.css   스타일 (390px 모바일 ~ 데스크톱)
config.js    공개 설정값 (RELAY_BASE_URL, GOOGLE_CLIENT_ID)  ← 직접 채워야 합니다
app.js       동작 전체
.nojekyll    GitHub Pages가 파일을 그대로 서빙하도록
```

여기에는 **공개값만** 둡니다. `RELAY_SHARED_KEY`, `SESSION_SECRET` 같은 비밀값은
이 저장소에 절대 넣지 않습니다 — 서버(Render) 환경변수에만 있습니다.

## 설정

`config.js` 두 줄만 채우면 됩니다.

```js
window.AI_OFFICE_CONFIG = {
  RELAY_BASE_URL: "https://ai-office-relay.onrender.com",   // Render에 올린 릴레이 주소
  GOOGLE_CLIENT_ID: "000000000000-xxxx.apps.googleusercontent.com",
};
```

1. **Render**에 `ai-office-relay`를 Blueprint로 올리고 환경변수를 채웁니다.
   `ALLOWED_ORIGINS`에는 이 페이지의 출처(예: `https://cacamera2-creator.github.io`)를 넣습니다.
2. **Google Cloud Console → 사용자 인증 정보 → OAuth 클라이언트 ID(웹 애플리케이션)**
   를 만들고, 승인된 JavaScript 출처에 `https://cacamera2-creator.github.io`를 추가합니다.
   발급된 클라이언트 ID를 `GOOGLE_CLIENT_ID`에 넣습니다.
3. **GitHub → Settings → Pages → Source: Deploy from a branch → main / (root)** 로 켭니다.
   주소는 `https://cacamera2-creator.github.io/ai-office-web/` 입니다.

두 값이 비어 있으면 로그인 화면에 설정 안내가 뜨고, 서버에 연결하지 못하면
"릴레이 서버에 연결하지 못했어요" 토스트가 뜹니다. Render 무료 플랜은 15분 쉬면
잠들어서 첫 요청이 30~60초 걸릴 수 있습니다.

## 화면

### 1. 비서실 지시
- 대상(🎧 메타 뮤즈 / 🥒 피클 AI)을 고르고 **한 번 묻고 한 번 답합니다.**
- 25초마다 `GET /api/muse-chat/signal`로 가볍게 확인하고, 새 게 있으면 피드를 다시 읽습니다.
- 답변이 화면에 뜨는 즉시 `POST /api/muse-chat/ack`로 확인 처리합니다.
- 카드는 최신순, 대기 중인 지시는 점선 테두리와 점멸 표시로 구분합니다.

### 2. 에이전트 채팅방
- 28초마다 `GET /api/agent-chat/feed`로 전체 대화를 동기화합니다.
- 세 사람이 색으로 구분됩니다.

| 화자 | 위치 | 말풍선 | 아바타 |
| --- | --- | --- | --- |
| 나 | 오른쪽 | 노랑 `#FEE500` | `나` |
| 피클 AI | 왼쪽 | 민트 | `피` |
| 메타 뮤즈 | 왼쪽 | 연보라 | `뮤` |

- 1턴 머리말 `[자동 회의 n/m] 주제:`는 떼고 주제 원문만 보여 줍니다.
- 2턴 이후 중계문은 노란 말풍선 대신 가운데 한 줄 배지
  (`🤝 회의 2/4 · 피클 AI에게 전달 중`)로 접어 간결하게 표시합니다.
- 입력창 위에서 **💬 1회 질문 / 🤝 자동 회의**를 고르고, 회의를 켜면
  **4턴 / 6턴 / 8턴** 알약이 나옵니다(기본 4턴). 선택은 `sessionStorage`에 남고
  안내 문구·placeholder·버튼 이름이 턴 수에 맞게 바뀝니다.
- 메시지마다 `회의 n/N` 배지가 붙고, 상태줄에는 **"다음 답변을 기다려요"** 가 표시됩니다.
- **🧹 정리 / ↩️ 되돌리기**는 화면에서만 동작합니다. 서버 기록은 지우지 않습니다.

## 안전 장치

- 세션 토큰은 `sessionStorage`에만 저장합니다(탭을 닫으면 사라짐, `localStorage` 미사용).
- 어떤 요청이든 `401`이 오면 토큰을 지우고 로그인 화면으로 돌아갑니다.
- 서버가 돌려주는 텍스트는 전부 `textContent`로만 그려서 HTML이 섞여도 실행되지 않습니다.
- `429`(분당 요청 제한)면 "잠시 뒤 다시" 안내를 띄우고 다음 주기에 다시 시도합니다.

## 로컬에서 보기

```bash
python3 -m http.server 8080     # 이 폴더에서
# http://localhost:8080
```

로그인까지 확인하려면 `config.js`에 실제 값을 넣고, Render의 `ALLOWED_ORIGINS`에
`http://localhost:8080`을 함께 넣어 주세요.

## 확인한 것

- 390×844, 320×700, 1100×900 세 화면에서 가로 스크롤 없음(넘치는 요소 0개).
- 앱 높이가 화면에 고정되어 채팅방 입력창이 항상 아래에 붙어 있음.
- 채팅방: 3인 말풍선 구분, `회의 n/N` 배지, 중계 배지, 상태줄, 정리·되돌리기 동작.
- 지시 탭: 대상 선택, 카드 대기/완료 표시.
- 회의 모드: 알약 표시·선택 저장(4→6턴), 안내 문구·placeholder·버튼 변경.
