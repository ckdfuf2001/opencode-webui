# 결정 기록 (Decisions)

형식: ID — 결정 / 이유 / 근거 커밋. 뒤집으려면 새 항목으로 기록하고 기존 항목에 "대체됨: Dxx".

## 아키텍처·프로토콜
- D01 디스크가 원본, 서버는 Yjs를 영구 저장하지 않음. room은 메모리에만 있고, 연결이 0개가 되면 30초 TTL 뒤 소멸.
- D02 transport는 `@hono/node-ws` + y-websocket 호환 프로토콜. prod(bun exe)도 `@hono/node-server`로
  서빙하므로 bun 어댑터 대신 사용. (0.12.49)
- D03 메시지 타입: 0 sync, 1 awareness는 relay. 3(query awareness)은 조용히 무시.
  99/100(room meta push: ownerClientId, lastHash, epoch, externalChanged, aiBlockedAt)/101(owner 전용 reset 요청)은 서버 전용 타입.
- D04 owner 선출은 백엔드가 함(lib 아님). 첫 awareness conn이 owner, 끊기면 earliest 승계,
  everOwner 우선 복원. 명시적 handoff 없음(`/handoff`는 410 스텁).
- D05 저장 충돌 판정은 서버 room.lastHash 기준(클라이언트 baseHash는 진단용).
  applySave는 room별 saveChain으로 직렬화, temp에 쓴 뒤 rename. 저장 중에는 watcher 무시.
- D06 epoch/resume: room 생성 시 epoch(UUID) 발급. 재연결은 /session(resumeEpoch, knownHash) 후
  같은 Y.Doc으로 재접속. viewer 리마운트·doc 재생성 금지.
  room이 살아 있으면 서버 lastHash로 판정, room이 없을 때만 knownHash 사용.
- D07 half-open 감지: lastRxAt 기준 25초 무수신이면 재연결, 서버 sweepDeadConns.
- D08 owner write-back/seed는 synced(step2 수신) && isOwner일 때만(클라이언트·서버 이중 가드).
  빈 바이트 저장 거부, 자동 경로는 배너 없이 스킵 + 500ms 후 1회 재시도.

## PPT
- D10 이미지: lib runtime.createImageUrl을 data: URL로 고정(blob:은 Y.Doc로 넘어가면 죽음).
  base64로 +33% 메모리 비용 감수. (8aeac39, f13d7a9)
- D11 image_loss 가드: 서버가 media/관계 수가 줄어든 저장을 409로 거부.
  `x-collab-allow-image-loss: 1`(사용자가 확정 버튼 누름)일 때만 통과. 이후 write-back 중지. (c7d0399, 97405fd)
- D12 4001 room_reset: owner가 type 101 전송 → 서버가 전원 close 4001 + room 해체.
  클라이언트는 dropCollabSession 후 파일 기준으로 재로드. 참가자가 있으면 확인창. (86589d5)
- D13 슬라이드 위치 게이트: 1 이상은 즉시 게시, 0은 300ms 지연 후 재확인.
  slideCount > 0이 되면 arm, getActiveSlideIndex로 실제 index 동기화. (c5c6b72, b0ab4f7, cbd69cd, aa47a9f)
- D14 PPT 동결(c638efa). 예외는 AGENTS.md C4절.

## Presence·UI
- D20 awareness는 `setLocalStateField('app', ...)`만 사용. 신원 정보의 단일 출처는
  `app.{id,name,color,mode,device,slide,where}`. 최상위 userName/userColor 게시 제거. (53a0c9d)
- D21 같은 app.id는 대표 상태 1개만 표시(app.slide 있음 > lastUpdated > clientID).
  lib slide fallback 제거. (4fb5d4b)
- D22 위치 텍스트("슬라이드 N", "Sheet1!B3")는 화면에 렌더하지 않음.
  app.slide/app.where와 data-slide는 내부·테스트용으로 유지. (c638efa)
- D23 참가자 표시는 상단 바 1곳 + 탐색기 숫자. lib의 공유/아바타 UI는 숨김(hiddenDialogs share). (fbf12c4)
- D24 입장/퇴장 토스트는 trace 모드에서만. 연결됨 배지는 에러일 때만 표시.
- D25 이름: 서버 `/suggest-name`(user1, user2…)으로 발급. 'You' 기본값 금지.
  코멘트는 작성자 이름 필수.
- D26 원격 마우스 커서 제거
  - 결정: 원격 마우스 커서는 게시·표시하지 않는다. 참가자 바, 도형 선택 외곽선, 슬라이드 위치만 유지한다.
    presence(awareness)는 SSE가 아니라 collab WebSocket으로 오간다. awareness 송신은 최대 4회/초.
  - 이유(측정 근거): 마우스 이동마다 상태 전체를 JSON 직렬화해 송신하고, 수신 측 projector가
    매번 React 리렌더를 유발한다. lib에 커서 토글 옵션이 없어 전송 계층에서 제거했다.
  - 금지: 커서 좌표를 awareness에 다시 게시하지 않는다. presence 전체를 지우지 않는다
    (원격 선택 외곽선이 `selectedElementId`에 의존).
  - 관련 커밋: 1d9a710, fbf12c4
  - 회귀 검사: 3-1(신규 presence 필터 금지 — 미활성), 3-2(`collabPresenceFilter.test.ts` 21건)

  근거 (lib 4.33.0 / ooxml-ui 1.8.0):
  - `chunk-552NAFTD.js:12570-12590` — pointermove마다 `broadcastPresence({cursorX, cursorY, activeSlideIndex})`.
  - `BROADCAST_THROTTLE_MS = 50` (`chunk-MCHPNO42.mjs:31551`) → 초당 20회 갱신.
  - 갱신 1회마다 상태 전체를 JSON 직렬화해 송신하고, 수신 측에서는 awareness
    'change'+'update' 두 이벤트마다 projector를 돌려(`chunk-552NAFTD.js:388-402`) React 리렌더가 뛴다.
  - 끄는 옵션이 없다: `CollaborationConfig`(`ooxml-ui/dist/pptx/types.d.ts:181-237`)과
    `ViewerDialogId`(`customization-types.d.ts:166`)에 커서 토글이 없다.
    → lib 패치 없이 **전송 계층**에서 제거한다.
  - 구현: `frontend/src/lib/collabPresenceFilter.ts`. y-protocols의
    `modifyAwarenessUpdate`(awareness.js:219)로 송수신 양쪽에서 좌표를 뺀다.
    로컬 state는 건드리지 않는다(C5의 setLocalState 금지 유지).
    커서만 바뀐 갱신은 생략하고 나머지는 초당 4회 + trailing.
  - `presence` 전체를 지우면 안 된다 — 원격 선택 외곽선(E3)이
    `selectedElementId`에 의존한다(`chunk-552NAFTD.js:12628`).
  - 수신에서 좌표를 빼면 `clampCursorPosition(undefined) = 0`이라 좌상단에 유령 커서가
    생긴다(`chunk-MCHPNO42.mjs:31626`). 표시 차단은
    `[data-testid='remote-user-cursors'] { display: none }`로 한다.
  - 보존 확인: `app.{id,name,color,mode}`, `presence.{userName,userColor,role,
    activeSlideIndex,selectedElementId}`는 그대로 전송된다.

- D27 재사용(풀) 원칙
  - 결정: 문서 뷰어의 네이티브 리소스(canvas, 디코드 이미지, ImageBitmap)는 원칙적으로 재사용(풀/LRU)한다.
    단, 순서가 있다: **먼저 유휴 상태의 "다시 그리기 자체"를 0회로 만든다.** 실제로 버려지는 객체가
    측정될 때만 풀링한다. React가 소유한 DOM은 풀링하지 않고 key 안정화·prop 참조 고정으로 리마운트를 막는다.
  - 이유(측정 근거): 이 네이티브 메모리는 JS heap 밖이라 V8 GC가 늦게 돌고 레이아웃 객체가 고원까지 쌓인다.
    M7-2 실측에서 canvas/OffscreenCanvas/getContext/size 재설정/img.src 대입/data URL/ImageBitmap/blob URL
    생성은 편집 3분간 **전부 0회**였다. 원인은 유휴 재렌더 2종(슬라이드 점 paint 자기 루프, usePeers 1Hz tick)이었다.
    → 풀링 대상 0건. 풀링보다 먼저 "다시 그리기 0회"가 정답이었다. (M7-2)
  - 금지: 추측으로 풀링을 먼저 넣지 않는다(측정 → 원인 → 수정). React 소유 DOM을 풀링하지 않는다.
  - 관련 커밋: 43232e2, 199bc09
  - 회귀 검사: 3-2(`memoryRender.test.ts` — 유휴 리렌더 0회 단언), 3-3(E2E 유휴 렌더 카운터)

- D28 스트림 출력 상한 통일 (결정됨, 4b-2에서 적용)
  - 결정: **실행 중 출력은 꼬리 20k자, 끝난 출력은 앞 20k자.** 전체 출력은 턴이 끝난 뒤 fetch로 받는다.
    상수는 1곳에만 둔다.
  - 이유(측정 근거): 코얼레싱을 해도 화면에 그릴 때 합치는 비용이 상한 크기에 비례하므로 꼬리를 120k로
    두면 델타마다(또는 100ms마다) 240KB 문자열을 복사한다. 현재는 주석("꼬리 120k")과
    코드(120k 초과 시 20k만 유지)가 어긋나고, 규칙이 3개(120k head / 120k→20k tail / 20k head)로 갈렸다.
  - 금지: 스트림 출력 상한 숫자를 상수 파일 밖에 두지 않는다(3-1은 현재 경고, 4b-2 적용 후 error로 전환).
  - 관련 커밋: f466c97(문서), 4b-2에서 코드 적용
  - 회귀 검사: 3-1(상한 상수 위치 — 현재 경고), 3-2(4b-2에서 추가)

## 세션·메모리

> 번호 매핑(M8 인계안 → 실제 파일). 인계안 D26/D27/D28은 그대로 D26/D27/D28.
> 인계안 D29 → D29(빈 번호). 인계안 D30(유휴 렌더 0회) → **D35**(기존 D30은 "세션 해제 = lease"로 별개).
> 인계안 D31(뷰어 닫기 = 언마운트) → **기존 D32**(내용 동일). 인계안 D32(collab 세션 수명) → **기존 D30+D31**(내용 동일).
> 인계안 D33(SSE 안전망) → **D36**(기존 D33은 octet-stream 저장).

- D29 폴링은 앱당 1개 + 상황별 주기
  - 결정: 같은 query key에서 `refetchInterval`을 가진 observer는 **최상위 1곳뿐**이다
    (`frontend/src/components/Pollers.tsx`). 나머지는 `refetchInterval: false`로 캐시만 읽는다.
    세션 상태는 busy면 1200ms, idle이면 5000ms, 숨김 탭에서는 정지한다.
  - 이유(측정 근거): 이전에는 상태를 쓰는 컴포넌트 9개가 각자 1.2초 타이머를 가져
    유휴 상태에서도 초당 수 번 폴링이 돌았다. observer 9개 × 1.2s = interval 실행 7.9/s,
    PPT 편집 모드 증가율이 +0.42 → +0.26MB/s로 내려갔다(M7-4 E-a vs E-g 실측).
  - 금지: 같은 query key에 `refetchInterval`을 새로 추가하지 않는다. 허용 목록에 넣으려면
    D29 근거와 측정값이 필요하다(`pnpm check:memory`가 걸러낸다).
  - 관련 커밋: 8683102
  - 회귀 검사: 3-1(`refetchInterval` 허용 목록 + **같은 query key 중복 검사**), 3-2(`memoryPolling.test.ts` —
    주기 1200/5000, 캐시 전용 observer는 타이머를 만들지 않음 / `memoryObserver.test.ts` —
    queryCache 기준 폴링 observer 1개 + 앱 소스가 조건부 폴링을 유지하는지), 3-3(E2E 유휴 interval run/s)

- D30 탭당 파일당 세션 1개(registry). release는 acquire가 준 lease 토큰으로만(1회성, entry 소유 확인).
  path 기반 release API는 삭제. (8604b47, 28bf811)
  - 결정: collab 세션은 registry가 소유하고, 해제는 lease 토큰으로만 한다.
  - 이유(측정 근거): path 기반 release + "누가 null이어도 해제" 조합은 다른 뷰어가 쓴 세션을 죽였다.
  - 금지: path 기반 release API를 다시 만들지 않는다.
  - 관련 커밋: 342035c, 28bf811
  - 회귀 검사: 3-1(`releaseCollabSession` export 금지), 3-2(`collabSessionRegistry.test.ts` 6건)

- D31 4001 reset은 dropCollabSession 필수. drop 시 같은 세션을 쓰던 다른 보유자에게 통지. (342035c, 28bf811)
  - 결정: 4001 reset은 `dropCollabSession`으로만 처리한다.
  - 이유(측정 근거): reset을 drop 없이 처리하면 화면과 서버 상태가 어긋나 조용한 유실이 생긴다.
  - 금지: 4001을 "재연결"로 대체하지 않는다.
  - 관련 커밋: 342035c, 28bf811
  - 회귀 검사: 3-2(`collabSessionRegistry.test.ts`)

- D32 뷰어 닫기 = 언마운트. 숨겨서 유지 금지. (d95f8e7)
  - 결정: 뷰어는 닫을 때 언마운트한다(`isOpen && <Viewer/>`). 숨김(display:none, visibility)으로 닫지 않는다.
    `FileBrowserSheet` 닫기는 경로 선택 UI만 닫는 것이고, 인라인 미리보기는
    "미리보기 닫기"(`explorerSelectedPath` 비움)로만 해제된다. **이것은 의도된 설계다.**
  - 이유(측정 근거): 닫은 뒤에도 뷰어 루프·presence 10초 재게시·Y.Doc(data: 이미지)이 살아 있어
    메모리가 반환되지 않았다. 언마운트로 소거시킨다.
  - 금지: 닫은 뷰어를 display:none으로 숨겨 두지 않는다. 시트 닫기와 파일 닫기를 같은 것으로 취급하지 않는다.
  - 관련 커밋: d95f8e7
  - 회귀 검사: 3-3(`viewer-unmount.spec.ts` — 닫은 뒤 viewer-root 0, `__openSockets()` 0)

- D33 저장은 octet-stream 바이너리로 보내고 base64는 만들지 않음.
  같은 바이트는 재전송 생략(sha256, room 20개 상한). (0.12.64)
- D34 React Query 전역 gcTime 10초. 숨김 탭 30초 후 messages/message-list/last-message 캐시를
  type:'inactive'로 정리. (8607716)

- D35 유휴 상태 렌더 0회
  - 결정: 데이터가 바뀌지 않으면 렌더하지 않는다. 1Hz 시각 tick은 시각을 표시하는 컴포넌트
    하위에만 공급한다(`NowCtx`/`NowProvider`). paint는 멱등으로 하고, 강제 리플로우
    (offsetWidth 등 읽기 후 쓰기)는 금지한다.
  - 이유(측정 groundwork): M7-2 실측에서 슬라이드 점 paint 자기 루프와 usePeers 1Hz tick이
    유휴 재렌더의 원인이었다. 레이아웃 8.6/s → 0/s, DOM mutation 73~147/s → 0/s, PptxViewer 렌더 2.6/s → 0/s.
  - 금지: 유휴 상태에서 setState를 호출하는 tick을 새로 넣지 않는다. 1Hz tick을 트리 전체에 공급하지 않는다.
  - 관련 커밋: 43232e2, 199bc09
  - 회귀 검사: 3-1(`setInterval` 허용 목록), 3-2(`memoryRender.test.ts` — 같은 데이터면 렌더 증가 0),
    3-3(E2E 유휴 렌더 카운터)

- D36 SSE 정상일 때 폴링은 안전망만 (결정됨, 4b-2에서 적용)
  - 결정: SSE on에서 폴링이 더 빨라지는 구조(`usePollLastMessage` 380ms)는 금지한다.
    SSE off이면서 busy일 때만 2000ms로 돌고, idle이면 정지하며 busy→idle 전환 시 최종 1회 fetch한다.
    세션당 EventSource는 1개다(전송용과 ephemeral이 공용 레지스트리 1개를 공유).
    델타는 100ms 코얼레싱으로 처리한다. SSE 정상 중에는 60개 전체 invalidate를 하지 않는다.
  - 이유(측정 groundwork): 4b-0 코드 조사에서 SSE on이 오히려 폴링을 5배 빠르게 만든 것을 확인했다
    (`useOpenCode.ts:1396` — `mergePartial ? 380 : 2000`, `mergePartial = sseOn`).
    델타 1개당 setQueryData 1회 + 할당 5개 + 누적 문자열 전체 복사가 붙는다.
    `part.delta`는 무조건 append이므로 스트림이 2개면 텍스트가 중복될 수 있다(정합성 버그).
  - 금지: SSE on에서 폴링 주기를 380ms로 두지 않는다. 세션당 EventSource를 2개 열지 않는다.
  - 관련 커밋: 4b-P0 / 4b-2에서 적용
  - 회귀 검사: 3-1(`new EventSource` 1곳 허용 — 현재 경고, 4b-P0 후 error), 3-2(중복 델타 1벌 테스트),
    3-3(E2E 세션당 소켓 1개)

- D37 자기 저장은 해시로 식별한다 (M10, 2026-10-20)
  - 결정: 자기 저장은 **내용(해시)** 으로 식별한다. 시간 창 방식은 금지한다.
    `applySave` 는 rename **전에** 새 해시를 `room.pendingHashes`(최근 3개)에 넣고,
    rename 이 끝나면 `room.lastHash` 를 갱신하면서 pending 에서 제거한다.
    watcher 는 디스크 해시가 `lastHash` 또는 `pendingHashes` 에 있으면 자기 저장으로 보고 무시한다.
    watcher 는 temp 파일명(`.tmp-*`)을 무시하고, 짧게 디바운스한 뒤 **최종 경로에서만** 해시를 계산하며,
    읽기 실패/크기 0 이면 판정을 보류하고 재시도한다.
  - 진짜 외부 변경의 대응: `externalChanged` 플래그와 lock/meta 통지만 한다.
    **방, owner, epoch는 유지한다.** 방 재설정은 owner 의 명시적 "파일 기준으로 다시 열기"(type 101 → 4001)로만 한다.
    owner 가 사라지는 경로는 conn close 와 TTL 뿐이어야 하며, 살아 있는 edit conn 이 있는데 owner 가 없으면
    `owner_cleared_unexpected` 오류 로그를 남긴다.
  - 이유(측정 근거): V1(E2 실패)의 근본 원인은 **동시 세션 POST 경합**이었다.
    `createSession` 에 경합 가드가 없으면 같은 파일에 방이 2개 만들어지고, rooms 맵에는 나중 것만 남아
    앞의 방은 고아가 된다. **고아 방의 watcher 도 살아 있어** 자기 방의 오래된 lastHash 와 디스크를 비교하면서
    다른 방이 방금 쓴 파일을 "외부 변경"으로 오인했다 → externalChanged → 클라이언트 재접속 → 409 →
    owner 상실 → 편집이 디스크에 반영되지 않음.
    증거: 백엔드 로그에 같은 room id 로 "created"가 1ms 간격 2회, 그 406ms 뒤 "external change detected".
    (`main.tsx` 의 `<StrictMode>` 가 dev에서 세션 POST 를 2회 호출해 이 경합을 드러낸다.)
  - 금지: 시간 창(저장 후 N초 내의 watcher 이벤트는 무시)으로 자기 저장을 판별하지 않는다.
    방 생성에 경합 가드를 두지 않는다. 외부 변경으로 방/owner/epoch를 없애지 않는다.
  - 관련 커밋: 705e63c (backend), T2f/T2g/T2h (backend/test/routes/collab-relay.test.ts)
  - 회귀 검사: 3-2(relay T2f 자기저장=외부변경 아님 / T2g 외부변경=방·owner 유지 / T2h 동시 세션 POST=방 1개)

- D38 저장 바이트의 출처와 편집 종료 순서 (M12/M14, 2026-10-20)
  - 결정(1): **저장 바이트는 Y.Doc 가 아니라 lib 뷰어의 직렬화 결과(getContent)다.**
    `PptxViewer.handleWriteBack(bytes)`(`frontend/src/components/file-browser/PptxViewer.tsx:554`)는
    lib 의 `onWriteBack` 이 넘긴 바이트를 그대로 `persistBytes` 로 보낸다.
  - 결정(1-정정, M14 실험): "커밋 후 A 의 뷰어 DOM 이 갱신되지 않아 구 내용이 직렬화된다"는
    **해소되었다**(실험: 커밋 +0.4초에 DOM 은 커밋 반영). 실제 원인은
    **커밋 직후 lib 의 write-back 이 호출되지 않는다**(타임라인에 `writeback.enter` 없음) +
    편집 모드 종료로 인한 **리마운트가 그 미처리 write-back 을 유실**시키는 것이다.
    ⇒ "lib 내부 문제"가 아니라 **앱이 리마운트를 너무 일찍 한다**는 문제다.
  - 결정(2): **편집 모드 종료는 flush(저장) await → viewerKey 변경(리마운트) 순서**다.
    flush 는 커밋 반영을 기다린 뒤(getContent) 저장하고, 실패하면 편집 모드를 유지하고 배너를 띄운다.
    (P1-6 "편집 종료는 flush 가 끝날 때까지 기다린다" 의 Escape 경로 적용.)
  - 결정(2-대기, M16): **커밋 반영 대기는 하지 않는다.** 앵커(바이트 비교)는 원리상 틀렸다 —
    앵커는 "마지막으로 실행된 write-back" 이므로 Escape 시점의 커밋 write-back(아직 예약 상태)과 다르다.
    바이트가 같아지는 순간은 오히려 구 내용을 "반영 완료"로 오판한다(실측 8145→8140).
    또 직렬화 시점마다 바이트가 달라 **정상 저장을 전부 막을 수 있다**(M15 결함 4).
    ⇒ **취소 대신 실행**으로 해결한다: lib 이 리마운트/role 변경 cleanup 에서 예약한 write-back 을
    `cancel()` 으로 버리는 것을 패치로 막는다.
  - 결정(2-취소, M18): **lib 패치로 write-back 예약을 취소하지 않는다.**
    `ooxml-ui/dist/pptx/chunk-MCHPNO42.mjs` 의 `createWriteBackScheduler` 에 `flush()` 를 추가하고,
    `pptx-react-viewer/dist/chunk-552NAFTD.js` 에 effect **두 개**를 둔다.
    - **(1) 언마운트 전용 effect**(`deps: [scheduler]`): cleanup 이 `flush()` 를 호출한다.
      언마운트 시 cleanup 은 선언 순서대로 실행되므로 (1) 이 먼저 flush 하고 (2) 의 cancel 은 예약이 없어 noop.
    - **(2) 원래 cancel effect 를 되살린다**(`deps: [scheduler, doc, role, hasWriteBack, externalSession]`):
      문서/role/외부 세션이 **바뀌면** 예약은 취소된다(강등·세션 교체 시 남은 예약 실행 금지).
    - **flush 실행 조건**: owner 인 경우(`pendingConfig.role === 'owner'`) **그리고**
      앱이 `flushOnUnmount !== false` 로 명시한 경우(기본 true).
      4001 리셋처럼 "이번 언마운트가 리셋" 인 경우는 **앱이 `flushOnUnmount=false` 로 알린다**
      (`PptxViewer` 의 `onReset` → `resetInFlightRef` → config). 리셋이면 예약은 취소된다.
    - **flush 는 scheduler 의 generation 과 분리된 자체 토큰**을 쓴다(M19).
      cancel() 은 generation 만 올리므로 **flush 를 무효화하지 않는다**(언마운트 시 저장 보존).
      명시적 중단이 필요할 때만 `abortFlush()` 를 쓴다(리셋 전용).
    - **언마운트 판정**: lib 안의 `unmountingRef` 로 구분한다.
      (1) 언마운트 전용 effect 가 cleanup 에서 `unmountingRef=true` → `flush({ allow })`.
      (2) 원래 cancel effect 는 `unmountingRef` 가 false 일 때만 cancel → 문서/role/세션 교체 시 취소.
    - **`flushOnUnmount` 은 최신 값**으로 읽는다(예약 당시 config 는 항상 true 라 잘못 판정된다).
      lib 의 cleanup 이 `latest.current.config?.flushOnUnmount` 를 읽어 `flush({ allow })` 로 전달.
    - **조용한 반환 금지**: skip 사유(not_ready/not_current/no_ydoc/no_source/error)를 로그로 남긴다.
    - **실행 시점은 시간 추측이 아니라 조건**: 로컬 편집이 Y.Doc 에 반영된 `update`
      (origin=`LOCAL_SYNC_ORIGIN`) **뒤**에 실행. 오지 않으면 상한 2초 뒤 실행하고 로그로 남긴다.
    - **실패를 조용히 삼키지 않는다**: 직렬화/저장 실패는 `console.error("[collab] write-back flush failed")`.
    근거: `chunk-552NAFTD.js:11437-11440`(cancel), `:11451`(owner 일 때만 전달),
    `chunk-MCHPNO42.mjs:33003`(스케줄러), `LOCAL_SYNC_ORIGIN`(`chunk-MCHPNO42.mjs:65`),
    바이트 출처는 `deps.serialize`/`getSourceBytes`(DOM 불필요).
  - 결정(2-범위, M15): `fileFullscreenChange`(전역 이벤트)는 **파일 식별자를 포함**해 전달하고,
    수신자는 **자기 파일만** 처리한다. `editing` 이 아니거나 `endingEdit` 중이면 무시한다.
    (B1(b): 한 뷰어의 Escape가 다른 파일의 편집까지 종료시키지 않게 한다.)
  - 결정(3): **저장 직전까지 "직전 성공 저장 이후 리마운트" 상태를 기록**하고,
    owner 인데 3초 이상 저장 요청이 없으면 `writeback_stalled` 로 경고한다(조용한 유실 탐지).
  - 이유(측정 근거): M14 실험.
    - 커밋 방식 3종 비교: **Escape=유실**(리마운트), 바깥 클릭=반영(2.5초 뒤 write-back), 다른 도형 클릭=반영.
      → 피해는 "Escape 로 끝낼 때"로 좁혀진다.
    - 커밋 반영 지연 ≈ 100ms(커밋 +0ms 에는 편집 상태, +300ms 에 반영) → flush 는 이 대기를 해야 한다.
    - P0 시나리오(A 먼저 접속·보기 / B 편집): **A 는 owner 가 아니었고(역할 viewer), B(편집)가 owner** 였다.
      서버 owner 규칙에 "편집 모드" 조건은 없으나, **owner 가 보기 모드일 때 아무도 저장하지 않는
      구조는 이 시나리오에서 재현되지 않았다**(단, B=owner 의 커밋이 같은 결함으로 유실됨).
  - 금지: **리마운트(언마운트) 이후의 flush**(M13 0-2). Y.Doc 을 앱에서 직접 직렬화.
    고정 sleep(커밋 반영 대기 대신). 시간 창 추측. lib 내부 write-back 스케줄에 의존한 암묵적 저장.
    **바이트 비교로 커밋 반영을 판정하는 것**(앵커 방식 — 원리상 틀리고 정상 저장까지 막는다).
    (PptxViewer 안에서 `fileFullscreenChange` 를 듣는 방식은 금지 — `setEditing(false)` 와 경합해
     리마운트와 race happened. 종료 직렬화는 `setEditing` 을 가진 쪽(DocumentPreview) 한 곳에서만.)
  - 관련 커밋: 705e63c(백엔드 경합·해시 식별), ee12673(타임라인 계측), 06ca84c(no-store, **원인 아님** —
    파일 본문 캐시가 아니었다. 무해하므로 유지하되 "원인 아님"으로 기록), M16 패치(① lib cancel→flush)
  - 회귀 검사: 3-2(E2b — 편집 모드 종료 후 디스크에 편집이 남는지), 3-3(E2/E2b/E2c/E4 디스크 반영 계열)

- D41 owner 규칙 (M18/M19, 2026-10-20)
  - 결정: **저장은 owner 만** 한다. 서버 `checkSave`(`backend/src/services/collab-rooms.ts:691`)가
    `isCurrentOwner` 로 막고, 아니면 409 `not_owner` 로 거절한다. (M18 1절에서 owner 가드가
    붕괴되지 않았음을 확인 — relay 경로 + 코드 확인.)
  - owner 선출: `reevaluateOwner` — edit 모드 conn 중 가장 먼저 들어온 conn. **view 모드 conn 은 owner 가 될 수 없다**
    (`connMode` 가 'view' 면 건너뛴다). owner 가 없으면 저장 자체가 막힌다.
  - 근거/주의: 이 규칙은 decisions 에 기록되어 있지 않아 코드에서만 존재했다(리뷰 지적).
    E4(2인 동시 편집)에서 **서버 owner 는 존재하는데 화면 `data-owner="true"` 가 0개**로 표시됐다
    ⇒ 저장 가드는 정상, **표시 경로(peer 칩의 owner 매칭) 문제**로 판정(1절 표의 (가)).
  - 관련 커밋: 705e63c(경합), ae29f89/이 커밋(패치), E4 표시는 v0.13.
  - 회귀 검사: 3-2(relay T2i — owner 가 아닌 conn 의 저장이 409), 3-3(E4 owner 표시)

- D42 lib 패치 적용 판정 기준 (M21, 2026-10-20)
  - 결정: **lib 패치는 "런타임 표식 단언" + "빌드 산출물 grep" 이 둘 다 통과해야 적용으로 간주한다.**
    dist 파일을 수정했다는 사실만으로는 판정하지 않는다.
  - 이유: M16~M20 동안 **훅 패치가 CJS 빌드(`dist/chunk-552NAFTD.js`)에 붙어 있고,
    브라우저가 로드하는 ESM 빌드(`dist/chunk-DD3ARHEW.mjs`)에는 없었다.**
    ⇒ 그 기간의 lib 로그 미수집·flush 미동작은 "패치 미적용" 때문이었고,
    "패치를 적용했다"는 주장으로는 판정이 안 된다.
    표식은 `globalThis.__ooxmlPatches = { ui|viewer: "M21" }` 처럼 모듈 최상단에 두되
    `'use strict'` directive 와 import 문 **뒤**에 둔다(directive 앞에 넣으면 파일이 sloppy 모드가 된다).
  - 관련 커밋: 34bc932(표식 도입), M21(ESM 빌드 적용 + fire() 버그 수정 + deadline 저장 금지)
  - 회귀 검사: 3-3(E2E 시작 조건 `assertLibPatchesLoaded` — ui/viewer=M21 아니면 즉시 실패),
    3-2(빌드 산출물 grep 검사)
  - X2a 추가 표식 (2026-10-27): `core: "X2a-core-esm"`(ooxml-core `dist/collab/index.mjs`,
    presence userId 전달+sanitize), `uiXlsx: "X2a-ui"`(ooxml-ui `dist/xlsx.js`,
    user.id 전달+people userId+타이틀바 userId 묶기). `ui: "M21"`은 유지한다.
  - X2a 판정 기록: pnpm 9에서는 patchedDependencies를 `package.json`과 lockfile에 기록한다.
    "lockfile이 적용을 담당한다"는 이전 해석은 철회한다. 전역 pnpm 11.x는 경고를 찍은 뒤
    `packageManager`(9.15.0)로 위임하므로, 패치 작업은 `npx --yes pnpm@9.15.0`으로 고정 실행한다.
    설치 전 `$env:NODE_ENV='development'` 필수(production이면 루트 devDependencies가 조용히 빠진다).

## XLSX/DOCX (A1′)
- D40 YCollabSession mode: 'own'(PPT, 기존 경로 그대로)과 'transport'(XLSX/DOCX, lib provider가 doc/awareness 소유).
  transport 모드에서는 호스트 소유 doc을 destroy하지 않음. (e0a901d)
- D41 awareness 인스턴스는 1개만. `ycs.awareness === session.awareness` 단언(C7).
- D42 Yjs 타입 상수는 lib에서 import(SHEETS=getMap, YDOC_SLIDES_KEY=getArray).
  XLSX 빈 방 판정은 isSharedWorkbookEmpty.
- D43 lib의 createDepartureChannel(BroadcastChannel)은 pagehide 시 로컬 awareness만 정리하고
  transport가 아니므로 허용(D01 원칙 위반 아님).

## 메모리 규칙 보정 (M24, 2026-10-20) — D38 관련 정정

- **superseded 판정 정정**: lib 의 publish 가드 `slides === superseded` 는 **참조 비교**라
  로컬 커밋이 slides 배열을 in-place 로 바꾸면(참조가 그대로) 커밋 전체가 reconcile 에서 건너뛰어진다.
  ⇒ **직전 상태의 serialized 비교**로 바꾼다(옛 로컬 상태 기준). 대입은 setSlides **전** 값,
  해제는 reconcile 성공 시와 reset 시.
  (계측 근거: `pub.call{len:10860, sameAsLastSynced:false}` → `pub.skip{superseded}` → 수정 후 `pub.reconcile`.)
- **flush 규칙 정정(M24, 실측 기준)**: 예약 있음 → **타이머를 앞당겨 즉시 실행**(예약=reconcile 반영 증거).
  예약 없음 → 1틱 대기 후 예약이 생겼으면 즉시 실행, 아니면 `nothing_pending`. allow=false(4001) → 예약 취소.
- **금지 추가**: **flush 가 lib 의 디바운스 예약을 clearTimeout 으로 지우는 것**(예약이 사라져 저장이
  아예 일어나지 않음 — 반드시 유지하거나 즉시 실행한다).
- **M22 반례 철회**: "예약 있음 → 즉시 실행은 E2/E2b 실패로 기각"은 **철회**한다.
  그때 실패는 clearTimeout 회귀(flush 가 예약을 지움) 때문이었고, 수정 후
  E2/E2b/E2f/E2g 8건이 모두 통과했다.
- **패치 관리**: `patches/*.patch` 는 **직접 편집 금지**(hunk 헤더 불일치로 설치가 실패한다).
  `pnpm patch <pkg>` → 파일 수정 → `pnpm patch-commit` 으로만 재생성한다.
  (M24: 손으로 편집한 패치가 `hunk header integrity check failed` 로 설치를 막은 것을 확인.)
- **테스트 결과(2026-10-20)**: E2 · E2b · E2f · E2g × chromium × repeat-each=2 = **8건 통과**.
  flush 로그: `wb.flush.start{hadSchedule:true}` → `wb.flush.run{bytes:8144/8145}` (직접 저장).

## D46 백엔드는 스스로 대기를 끝낸다 (B0, 2026-10-22)
- 결정(1): **에러 로그는 원인이 보여야 한다.** 링 버퍼(`GET /api/system/logs`)가 Error 를
  `JSON.stringify` 하면 AbortError/TimeoutError(DOMException)가 `{}` 로 찍혀 "타임아웃인지
  단절인지" 구분할 수 없다(무음 실패). ⇒ Error 는 name/message/code/cause 로 펼친다
  (`backend/src/utils/error-detail.ts` + `logger.serializeArg`).
- 결정(2): **턴 종료는 서버가 스스로 감지한다.** opencode 가 턴을 끝냈는데 응답만 오지 않으면
  백단은 600초(`SEND_HEADERS_TIMEOUT_MS`)까지 기다린다. ⇒ 세션 상태 폴러가 이미 관측하는
  busy/idle 을 재사용해 "발송 이후 busy 관측 → idle 관측"이 확인되면 붙어 있는 요청을 abort 한다.
- 안전장치: ① busy 를 한 번도 관측하지 못하면 끊지 않는다(오발 방지) ② 발송 중에는 큐 항목을
  제거하지 않는다(발송 실패 시 메시지 유실 방지) ③ 우리가 끊은 요청은 정상 종료로 기록한다.
- 금지: **클라이언트 단절을 업스트림 fetch 에 전파하지 않는다**(탭을 닫거나 페이지를 옮길 때
  진행 중이던 턴이 죽는다 — 실사용 회귀). 백단 대기는 서버 측 감지로 끝낸다.
- 관련 커밋: 611857a(B0-1 원인 노출), 4070622(B0-2 턴 종료 감지)
- 회귀 검사: 3-2(`backend/test/utils/logger.test.ts`, `error-detail.test.ts`,
  `backend/test/services/chat-queue-turn-end.test.ts` — 수정 전 실패 확인)

## D46 후속 (B0-3 · B0-5 · B0-6, 2026-10-28)
- 결정(3, B0-3): **직접 전송(proxy) 경로에도 턴 종료 감지를 적용한다.**
  큐 경로와 같은 규칙이다. POST `/session/:id/(message|command|shell|summarize)` 발송을
  세션별 AbortController로 추적하고(`proxy-turn-end.ts`), 상태 폴러가 "발송 이후 busy
  관측 → idle 관측"을 확인하면 붙어 있는 업스트림 요청을 끊는다. 발송 전에 헤더가
  나가지 않은 상태면 합성 200(`{ok, turnEnd:'idle-observed'}`)을 돌려준다.
  프론트는 settled refetch로 끝난 턴을 읽는다.
- 결정(4, B0-5): **SSE가 꺼져 있어도 bash 타일은 같은 컴포넌트·같은 모양이다.**
  원인 확정: 폴링 응답은 모드와 무관하게 동일하고(`useMessages`는 SSE 분기가 없다),
  input도 opencode DB에 있다. 안 보인 것은 렌더 분기였다(`MessageThread`가 미완료 툴을
  compact 행으로 그렸다). ⇒ compact 분기 제거, 같은 `ToolCallPart`로 통일한다.
  64KB 초과 capped 경로에서 떨어지던 `state.input`은 32KB 상한으로 보존한다(제목 폴백 유지).
  비교 함수에는 tool part의 `state.status`·`time.end`·`input` 유무를 넣는다. 특히
  last-message 병합 가드는 같은 출력에 상태 뒤집힘(running→completed)이 묻히면
  "변경 없음"으로 버리던 것을 교체로 바꾼다(`lastMessageMerge.ts` 추출).
- 결정(5, B0-6): **1분 reconcile sweep은 안전망으로만 남긴다.**
  전역 `setInterval(60s)` 하나(unref, 재진입 가드, D29 등록). 후보가 0이면 opencode를
  호출하지 않는다. 판정은 세션별·part별로 한다.
  세션 정리(DB busy 행, sending 큐, in-flight)는 idle 2회 연속(60초 간격) 관측 뒤에만 하고,
  큐 항목은 지우지 않고 기존 idle 확정 경로에 맡긴다.
  part 정리는 opencode에서 running으로 남은 tool part만 본다(2분 초과).
  세션이 busy면 건드리지 않는다. opencode idle 2회 연속이면 우리 DB에 고아 표시를 남기고
  `[reconcile] part-orphan`을 기록한다. opencode에서 끝난 part의 표시는 즉시 치우고
  `[reconcile] part-mismatch` 경고를 남긴다(버그 감시용).
  프론트는 기존 상태 폴러 값(`orphanParts`)만 읽어 타일에 "종료됨 · 응답 없음"을 표시한다.
  새 폴링은 만들지 않는다.
- 금지: **자동 abort 금지, opencode 데이터 쓰기 금지, 1회 관측으로 정리 금지.**
  클라이언트 단절 전파 금지(D46 유지). 세션 busy 중 running part는 구분 불가이므로
  경과 시간과 "중단" 버튼만 표시하고 손대지 않는다.
- 관련 커밋: b6a98c4·116a35a(B0-5 렌더·타일) · e552661·9106618(B0-5 capped input)
  · bad3218·d541473·3f03d4e(B0-5 확장 equality·merge가드·인코딩 복원)
  · c51b2c4·09870f9(B0-3) · 63e843f·1c60984·290ee88(B0-6)
- 회귀 검사: 3-2(`toolPartRender.test.ts`, `session-message-part.test.ts`,
  `messageListEquality.test.ts`, `lastMessageMerge.test.ts`,
  `proxy-turn-end.test.ts`, `reconcile-sweep.test.ts` — 수정 전 실패 확인)

## D46 재재수정 (P0-2 · P1-1~P1-4 · P2, 2026-10-28)
- P0-1 정정: 정리 타이머의 턴 판정은 **폴러 스냅샷**(`turn-verdict.ts`)으로만 한다.
  전역 `/session/status` 단독 조회는 레포 세션을 빠뜨려 busy를 idle로 오판한다(실측:
  전역 `{}` vs 디렉터리 busy). 스냅샷이 없거나 오래됐거나(15초) 해당 디렉터리 조회가
  실패·미시도면 `unknown`으로 처리하고 정리하지 않는다. 새 opencode 호출은 없다.
- P0-2 판정: backend tsc 47은 **기존 것**이다. c21c335(2026-10-25)에서 같은 47개가
  같은 내용으로 나온다(줄번호만 이동). blame상 9~10월 커밋이 원인이라 X1c의
  "백엔드 tsc 0"은 다른 범위 측정으로 본다. 이번 14개 커밋은 +0.
- P1-1: 고아 쿼리에 시간 하한을 둔다(`time_updated` BETWEEN now-24h AND now-2m).
  82일 묵은 잔재는 대상에서 빠진다("손대지 않음"과 일치). part 상태는 라운드당
  1회 배치 조회로 재사용한다(`getToolPartStatesBatch`, open 200회 → 1회).
- P1-2: 이미 표시된 고아는 다시 세지 않는다(재표시·`observed_at` 갱신·로그 반복 금지).
  표시는 opencode에서 끝난 것이 확인될 때만 치우고 `part-mismatch` 경고를 남긴다.
  7일 prune은 그때 유효해진다.
- P1-3: proxy abort 전에 3초 유예를 둔다(`PROXY_IDLE_GRACE_MS`, 폴러가 매 틱 통지).
  응답 헤더 뒤 본문 대기 중 abort 경합을 막는다. 합성 200(`{ok, turnEnd}`)은
  프론트에서 메시지 형태로 파싱하지 않는다 — `sendPrompt`는 `response.data`를
  그대로 돌려주고(`opencode.ts:197-200`), `onSuccess`/`onSettled`는 invalidate만
  한다(`useOpenCode.ts:1984-1986, 2024-2030`). 끝난 턴은 다음 폴링이 읽는다.
- P1-4: X0a-9 red는 수정 전 커밋(9bc434e)에서 신 단언을 1회 실행해 확보했다.
  `expect(bannerVisible || !typed).toBe(true)` → `Expected: true / Received: false`
  (`x0a9-red.spec.ts:115`, 배너 요소 없음 + 입력 차단 없음).
- P1-a red는 동작으로 확보했다: pump의 unknown 분기를 무력화하면 신 테스트 2건이
  실패한다(`expected [[],[],[],[sid]] to deeply equal [[],[],[],[]]`,
  `expected ['ses-proxy-unknown-only'] to deeply equal []`). 유예 재시작이 없으면
  3.5초 idle에 끊는다.
- P1-b 판단: `directory === 'global'`인 세션도 `unknown`으로 둔다(okDirs-'global'
  방식은 채택하지 않음). 전역 조회가 레포 busy를 빠뜨리는 것이 실측됐으므로,
  전역 부재를 idle 근거로 쓸 수 없다. 전역 세션은 B0-3/B0-6 대상에서 제외되고
  600초 timeout에 의존한다.
- P2: merge 가드에 상태 순서를 넣는다(pending < running < completed/error).
  역행(completed → running)은 교체하지 않는다(늦은 폴링이 화면을 되돌리지 않게).
  orphan 표시는 `listSessionStatus` 행에만 붙으므로, 30일 정리로 행이 지워진
  세션의 고아는 표시되지 않는다 — P1-1의 24h 하한으로 사실상 문제가 없어 기록만 한다.

## D45 편집 화면은 전체를 덮는다 / 닫기 가드는 넣지 않는다 (2026-10-22)
- 편집 화면은 `fixed inset-0 z-[100] bg-background flex flex-col` 로 뷰포트를 전부 덮고, 그 헤더가
  `aria-label="Close preview"` 버튼을 가로챈다(Playwright call log: `subtree intercepts pointer events`).
  `document.fullscreenElement` 는 `null`. ⇒ **편집 중 이탈 경로는 Done/Escape(`endEditing`)뿐**이다.
- 닫기 가드는 넣지 않는다. M34 의 document capture 클릭 가로채기는 비소유자/보기 모드에서
  미리보기를 닫지 못하게 하는 실사용 회귀였다 ⇒ M36 에서 revert.
- E2f-strict 는 "편집 → Done/Escape(`endEditing` 이 flush 를 await) → 곧바로 닫기" 를 검증한다.
  M31 grace 를 포함한 **언마운트 flush 경로는 미검증 안전망**으로 남는다(사용자가 닿을 수 없는 경로).

## D47 미리보기 닫기 = 탐색기 접기, 편집 액션 = 타이틀바 슬롯 (U1~U3, 2026-10-22)
- 결정(1): **미리보기를 닫는 별도 버튼을 두지 않는다.** 닫기는 탐색기 접기 하나로 일원화한다
  (패널이 언마운트되면 뷰어·Y.Doc·소켓이 함께 정리된다). D45 의 "편집 헤더가 Close preview 를
  가로챈다" 관찰은 이 결정으로 사라졌다 — 편집 중 이탈은 여전히 Done/Escape(`endEditing`)뿐이다.
- 결정(2): **편집 액션은 PPT 타이틀바의 기존 `actions` 슬롯**에 둔다(기능 search 오른쪽 `.end`).
  lib 에 슬롯을 새로 만들지 않는다. PPT 는 `chunk-MCHPNO42.mjs` 의 자체 `PptxTitleBar` 를 쓰므로
  베이스 `office-ui-title-bar`(chunk-O7APCA5N)에 슬롯을 추가해도 PPT 에는 반영되지 않는다.
- 결정(3): **AutoSave 표시는 호스트가 끌 수 있어야 한다** — `autosave.available === false` 면
  라벨/스위치를 숨긴다(앱이 저장을 소유하므로 lib 의 토글은 오해를 만든다).
- 결정(4): XLSX/DOCX 는 아직 타이틀바 슬롯이 없으므로 `DocumentPreview` 헤더를 유지한다.
  PPT 만 편집 중 헤더를 숨긴다. xlsx/docx 슬롯 지원은 v0.13 검토 항목.
- 관련 커밋: 8519875(U1), 7e737da(U2), c13b912(U3), 20281bf(M6b 테스트 보정)
- **패치 범위 확장(D42 기록)**: `actions` 슬롯은 ooxml-ui 에 원래 있었지만, 그 슬롯에 앱 내용을
  넣으려고 pptx-react-viewer 패치에 ① `titleBarSlot` prop ② `<div slot="actions">` 투영
  ③ 타입 선언 2곳(`dist/index.d.ts`, `dist/viewer/index.d.ts`)을 추가했고, ooxml-ui 패치에는
  ④ `autosave.available === false` 일 때 AutoSave 를 숨기는 hunk 를 추가했다. 즉 **lib 패치 2개가
  늘었다**(새 슬롯 정의가 아니라 호스트 주입 통로 추가).
- **패치 키 버전 고정**: `pnpm.patchedDependencies` 키를 `pptx-react-viewer@4.33.0` 으로 바꿨다.
  버전 키는 루트 의존성을 요구하지 않으므로 루트 devDependencies 의 `pptx-react-viewer` 를 제거했다
  (lockfile 에 jszip 3.10.1/3.10.2 두 스냅샷이 생기던 원인). clean install 후에도 런타임 표식
  `ui=M21`, `viewer=M21-esm` 과 `slot: "actions"` 가 설치본에 존재함을 확인했다.
- **패치 범위 추가(C3 follow, P-7b)**: 같은 `patches/pptx-react-viewer@4.33.0.patch`에
  `dist/chunk-LOBNIIFQ.mjs` + `dist/chunk-JL7A7NDD.js` 2 hunk를 추가했다.
  lib의 broadcast auto-follow(`useBroadcastFollower`가 viewer를 owner에게 자동 추적)가
  앱 unfollow와 무관하게 움직여 B를 끌고 가므로 `paused: true`로 끈다(앱이
  CollabPresenceBar로 follow를 전담한다; XLSX lib에는 해당 기능이 없다). 런타임 표식
  `viewerBroadcastFollow: "off"`를 같은 hunk에 두었다(ESM/CJS 양쪽). E2E 게이트
  `assertLibPatchesLoaded`가 이 표식까지 단언한다.
- **Save 경로 확인**: Save 버튼 → `officeSaveRequest` → `PptxViewer.onSave` → `h.getContent()`
  → `persistBytes` → `saveSerializer.request`(`PptxViewer.tsx:735`). M32 의 serializer 우회 경로가 아니다.
- **기준선 대조(2026-10-22)**: `v0.12.70` worktree 와 HEAD 에서 동일 명령
  (`pptx-collab.spec.ts`, chromium, workers=1)으로 전수 실행. 양쪽 모두 **17 failed / 17 passed /
  1 skipped / did-not-run 0**, 실패 테스트 이름 집합이 **완전히 동일**(E3, E4, E7, E8, E9, E12, E15,
  E16b, E18, E19b, E20, E20s, E21, E21b, E11m/E1m·E2m·E3m). ⇒ HEAD-only 회귀 0건.
  전수 실행에서만 보였던 E5 는 재실행에서 통과(플레이크). 17건은 기존 실패로 백로그 처리한다.


## D48 XLSX 동시편집은 lib 가 방을 갖는다 (X0a/X1a/X1b, 2026-10-24)
- **배치**: PPT 는 앱이 Y.Doc/awareness/owner/write-back 를 직접 운영한다(`ycollab.ts` + `externalSession`).
  XLSX 는 ooxml-ui 의 xlsx 편집기가 **자체로** 방(Yjs)·presence·문서 공유를 구현한다
  (`collaboration` 옵션: `roomId` + `serverUrl` + `user`). ⇒ 앱은 **방을 만들고 옵션을 넘기는 배선**만 한다.
  앱 세션(`YCollabSession`)을 그대로 넘길 수 없다 — xlsx 는 ooxml-core `CollabSession` 인터페이스를 요구한다.
- **저장 경로(X1b 정정)**: XLSX 저장은 **`/api/collab/save`(applySave) 하나**로 통일한다.
  `/api/files` 덮어쓰기를 쓰면 방의 `lastHash` 가 갱신되지 않아 뒤에 참가자가 "낡은 방"으로
  판정되고, watcher 가 자기 저장을 외부 변경으로 오인한다.
  - 낙관적 잠금(base hash): 클라이언트는 **방이 알려준 해시**(`session.lastHash`)를 base 로 보낸다.
    방이 앞서 있으면 `conflict_room` → 클라이언트가 **방 상태를 다시 직렬화해 1회 재시도**한다.
    (모두 같은 방 상태를 갖고 있으므로 안전하다.)
  - `conflict_external`: 디스크 해시를 방이 모른다 = **외부 변경**(AI 편집·보기 모드 코멘트).
    재시도하지 않는다(덮어쓰면 조용한 유실). 배너 + "내 사본 다운로드" 로 알린다.
  - **정정**: 이전 문장의 "두 편집자가 저장해도 각자 병합된 방 상태를 쓰므로 실질적으로 같은 내용"은
    **틀렸다**. A 가 t1 에 직렬화한 바이트가 B 의 t2 바이트보다 늦게 도착하면 옛 내용이 이긴다
    (PPT 의 M26~M37 in-flight 역전과 같다). base hash 낙관적 잠금이 이 경합을 막는다.
- **낡은 방 차단은 서버가 판정한다(X1b 정정, C2-a 개정)**: 예전에는 클라이언트 해시 비교에
  `crypto.subtle` 을 썼다. `http://IP:포트` 로 접속하면 보안 컨텍스트가 아니라 **항상 실패** →
  fail-closed 로 붙지 않았다. C2-a부터 knownHash는 **서버가 준 ETag(바이트와 같은 응답)** 다.
  서버 ETag = `sha256 hex` 로 클라이언트 해시와 동알고리즘이고, `Cache-Control: no-store` 라
  304가 없으므로 매번 읽힌다(e2e C2-a-304가 200+ETag를 단언한다). `hashBytesHex`·`sha256Hex`·
  M1 재전송 생략을 삭제했고, 프론트에 `crypto.subtle`·`crypto.randomUUID` 를 쓰는 곳은 0곳이다
  (`getRandomValues` 기반 UUIDv4를 `frontend/src/lib/ooxmlGuid.ts` 로 합쳤다).
  `session(strict)` 가 디스크 해시·`room.lastHash`·`knownHash` 를 비교해
  `stale_room`/`stale_client` 코드를 돌려주는 것은 그대로다.
- **단독 편집 폴백 없음(C2-b)**: "단독 편집으로 진행합니다" 문구는 저장소 전체에서 0곳이다.
  ETag를 못 받으면 파일을 한 번 다시 받고(`onRequestReload`), 그래도 없으면 보기 전용 +
  "다시 연결" 버튼이다. 연결 상한(15초)을 넘겨도 보기 전용 + "다시 연결"이다.
  서버에 닿지 못한 경우(응답 없음)에만 단독 편집을 허용하고, 이때도 If-Match 잠금은 유지한다.
- **stale 자동 복구(C2-b)**:
  - `stale_client` 는 파일을 다시 받아서 1회 재참가한다(같은 응답의 ETag로 knownHash를 갱신).
    재시도 중 겹친 join 시도는 조용히 둔다(재시도 rerun이 판정한다).
  - `stale_room` 인데 방이 비어 있으면(붙었다 나간 고아, TTL 30초 안) 서버가 디스크 기준으로
    리셋하고 host로 만든다. 방 내용은 낡았고 남은 사람이 없으므로 디스크가 최신이다
    (`createSession` strict 분기, `rooms.get(id) === 기존` 가드 — 재생성 경합 방지).
    한 번도 붙지 않은 방(host 오는 중)은 건드리지 않는다.
  - `stale_room` 인데 편집자가 있으면 strict 없이 참가해 방 내용을 따라가고 외부 배너를 띄운다.
    방 내용이 디스크보다 최신일 수도 있으나, 참가자 전원이 같은 방을 보는 쪽을 택한다.
    복구 불가(재시도 후에도 stale)면 보기 전용 + "다시 연결"이다.
- **XLSX owner 자동 저장(C2-c)**: `reevaluateOwner` 의 xlsx skip 을 지웠다. 방 참가자 중
  edit 모드가 가장 먼저 들어온 conn 이 owner 다. `broadcastMeta` 는 xlsx 를 건너뛰므로
  (type 100 을 lib 이 모른다) 와이어는 그대로고, `checkSave` 도 xlsx 를 건너뛰므로
  저장은 그대로 낙관적 잠금으로 판정한다. owner 판정은 서버 `rooms()` 참가자 목록의
  `owner` 플래그로 읽는다. 편집이 멈추면 2.5초 디번스로 owner만 `/api/collab/save` 로
  저장한다(keepEditing 유지, 성공 토스트 생략, 실패는 토스트+배너+내 사본). 폴링은 없고,
  workbook 변경 이벤트 때만 예약한다. Save 버튼은 "지금 저장"으로 남는다.
  owner가 나가면 서버가 남은 편집자에게 위임하고, 다음 자동 저장이 그를 따라간다.
- **저장은 편집을 유지한다(X1b)**: 저장은 편집 모드를 끝내지 않는다(`keepEditing`).
  XLSX 는 lib 이 방 세션을 소유하므로 편집기가 내려가면 방에서 나가고 presence 가 사라진다.
  "Done" 만 편집기를 내리므로 그때 방 세션·소켓도 끝난다(X-M6).
- **코멘트는 동시편집 중 차단**: 코멘트 저장은 파일 바이트를 직접 고쳐 쓰고 뷰어를 재마운트한다.
  방이 살아 있으면 재마운트 뒤 **방의 내용이 이겨** 코멘트가 조용히 사라진다 ⇒ 편집 중에는
  버튼부터 비활성화하고 툴팁으로 알린다.
- **xlsx 방은 type 100 room meta 를 받지 않는다**: lib 클라이언트는 그 메시지 타입을 모른다.
  ⇒ `xlsx` 방은 meta 방송을 하지 않는다. XLSX 의 외부 변경은 **저장 시 서버 판정(409)** 으로 알린다.
- **X1c — 단독 저장도 잠근다(P0)**: 방에 못 붙은 사용자의 `/api/files?overwrite=1` 저장에도 잠금이 있다.
  - raw GET 이 **ETag(따옴표 없는 hex SHA-256)** 를 준다. HTTP 표준처럼 따옴표를 감쌀 수도 있으므로
    서버는 If-Match 비교 시 양쪽 따옴표를 벗겨 비교한다.
  - 단독 저장은 `If-Match` 를 보내고, 디스크가 그 사이 바뀌었으면 서버가 **409 `conflict_external`** 로 거부한다
    (조용한 유실 금지). `crypto.subtle` 이 필요 없어져 http 접속(폰)에서도 잠금이 동작한다.
  - 단독 저장 성공 응답에는 `body.etag`(헤더에도)가 담기고 클라이언트는 이 값으로 ETag 를 갱신한다
    — 방 저장(`applySave`)의 `newHash` 로도 갱신한다(방 저장이 디스크를 바꿨기 때문).
- **X1c — 모든 저장 실패에 다운로드+Done 확인(P0)**: `conflictBytes` 는 실패 분기 전부 room·solo 공통으로
  채워진다(최대 1개, D27). 실패 바이트가 있는 상태에서 Done 을 누르면 확인 대화상자가 먼저 뜬다
  — 그냥 닫히면 편집 내용이 사라진다.
- **X1c — 방 참가 전 편집 차단(P1)**: 참가 판정이 끝날 때까지 `connecting` 상태로 편집을 막는다
  (`collab.joined === true` 가 넘어오면 해제). 마운트 직후 입력이 "방의 문서가 이긴다" 규칙으로
  덮이는 조용한 유실을 막는다(X0a-9).
- **X1c — 서버 강제 규칙**: xlsx 방 저장은 `baseHash` 필수(없으면 400). `session(strict)` 의
  stale 판정은 해시 읽기 실패 시 stale 로 처리(fail-closed).
- **X1d — 잠금 필수 검사는 옵션을 넘긴 호출자에만**: `useOfficeSave` 의 ifMatch 체크 throw 는
  `requireIfMatch: true` 옵션을 넘긴 호출자(XlsxViewer)에만 적용된다. DOCX 등 다른 뷰어는
  If-Match 없이 기존대로 저장한다(서버도 없으면 덮어쓴다). 첫 구현의 무조건 throw 는
  DOCX 저장을 통째로 막았다(X-B2 회귀).
- **X1d — 연결 대기 상한 15초**: lib 의 `active` 는 공유 시작의 뜻일 뿐 소켓이 열렸다는 뜻이
  아니다(WebSocket 차단 테스트 X0a-10 에서 조기 해제 발견). 잠금 해제는
  `active && status==='connected' && synced` 세 조건으로 강화했고, 15초 안에 참가가 안 되면
  단독 편집으로 전환한다(배너 "연결 시간 초과"). 단독 전환이라 If-Match 잠금이 적용되어 안전하다.
- **X1d — Done 확인은 확인 시 닫힌다**: 실패 사본이 있는 상태에서 Done → 확인(OK)을 누르면
  **닫는다**(저장 실패여도 사용자가 확인했다는 뜻).
- **XLSX 는 v1 에서 수동 저장**: U2 의 "항상 자동 저장" 원칙은 이번 v1 의 XLSX 에는 적용하지 않는다
  (방 세션 수명과 편집기 수명이 같아 자동 저장이 바로 뒤엉킨다 — 자동 저장은 v0.13 에서 재검토).
- **v0.13 백로그(X1c·X1d 시점 추가)**: `conflict_external` 이후 복구 경로가 없다(방 리셋 4001과 함께 처리).
  `stale_room` 방은 TTL 이 끝날 때까지 새 참가자가 계속 단독으로 빠진다. 저장 재시도의 재직렬화에는
  아직 전파되지 않은 상대 편집이 빠질 수 있다(자동 저장을 붙일 때 재검토). 서버 로그가 `cid=0` 이라
  누가 저장했는지 추적할 수 없다(lib awareness clientID 로 교체). 폰(http)은 `knownHash` 를 raw ETag 로
  주면 동시편집에 참가할 수 있다 — 본 범위에서는 "참가하거나 409" 중 하나면 충분하다. `/api/files` 의
  If-Match 비교와 실제 쓰기가 원자적이지 않다(같은 경로 저장을 같은 체인으로 직렬화).
- v1 범위 밖(백로그): 보기 모드 참가, 소유자/위임 저장, 외부 파일 변경(AI 편집) 동기화,
  방 리셋(4001) 처리, 방 TTL 후 재접속, 코멘트와 동시편집 공존.
- 관련 커밋: 553fcbe(X0a/X1a) · 0aa90fa(X1b 테스트) · bb8942c(X1b 백엔드) · 0db32c9(X1b 프론트)
  · 31ca9d4(X1c 테스트) · 14c81c2(X1c 백엔드) · b1230ec(X1c 프론트) · 7cd9b56(X1c ETag 동기화)
  · e402d29(X1d 테스트) · e497aa0(X1d 수정)
- **X2a — 서버 participants 는 app/presence 두 키를 읽는다**: XLSX lib 은 `presence` 키로
  알리므로 기존 `app` 키 판정에서 0명으로 나왔다. `shared` 파서(`readLibPresence`)를 재사용하고,
  mode 는 `app.mode` 우선, 없으면 `presence.role==='viewer'`→view, 그 외 edit.
  `connMode`도 같은 판정. xlsx 방은 owner 로직 제외. clientId 가 viewer 인 xlsx 저장은 403 view_only
  (단 clientId 는 클라이언트 보고값이라 UI 차단과 함께 쓰는 보조 장치).
- **X2a — 묶기 키는 브라우저별 id다**: `readCollabUser().id`는 `u-<시간><난수>`로 localStorage에
  저장된다(같은 브라우저 탭은 같은 id, PC·폰은 다른 id). 앱이 이를 `collaboration.user.id`로
  넘기고, lib 패치가 presence `userId`로 싣고, 서버가 같은 `userId`를 하나로 센다.
  lib 은 `userId`를 기본 presence 에 싣지 않으므로 공개 API 로는 묶을 수 없어 패치했다.
- **X2a — viewer 는 방을 seed 하지 않는다**: ooxml-core `dist/collab/index.mjs:440`(`settle`),
  `:460`(`handleLoad`) 모두 `canWrite()`일 때만 쓰고, viewer 는 `canWrite`가 거짓.
- **X2a-③ — viewer 따라가기는 앱에서 처리한다**(lib 패치 없음). viewer-first 는 빈 방에서
  자기 파일을 보여 주고, 나중에 들어온 seed 를 따라가지 못한다(xlsx `bindWorkbookSession` 의
  settle 이 `!settled` 일 때 dirty 를 버린다 — `ooxml-core/dist/xlsx/collab/index.mjs:1115-1147`,
  특히 `:1140-1143`. `peers` 이벤트도 `waiting` 일 때만 settle 한다(`:1161-1163`).
  `synced` 는 변경 시에만 재발행이라 seed 도착을 알리지 않는다(`dist/collab/index.mjs:1145-1149`).
  그래서 공개 이벤트 `collaboration-change` 의 people 에서 편집자 수가 0→1 이상으로 바뀌면
  viewer 에디터를 한 번 리마운트한다(에디터 `key` 의 viewer 세대 번호).
  리마운트 때 방이 아직 비어 있을 수 있으므로(편집자 presence 가 seed 보다 먼저 온다),
  같은 이벤트에서 rooms() 의 `seeded` 를 확인하고, 비었으면 단발 3초 뒤 1회만 다시 확인한다
  (새 폴링/interval 없음). `unsent` 등 바인딩 플래그는 클로저 지역 변수라 리마운트 때 버려진다.
  prop 변경 자체는 lib 가 처리한다(`want()` 가 이전 연결을 정리하고 새로 연결 —
  `ooxml-ui/dist/xlsx.js:15421-15426`, React 래퍼 전달 `index.js:130`).
  X-M6 기대도 바뀌었다: Done 뒤 viewer 로 다시 붙어 방이 유지되므로, 방 해제는 미리보기 닫힘에서
  확인한다(X-M6-ext 가 마지막 viewer 퇴장을 확인).
  관련 커밋: 748b911·d63a501(X2a-① 테스트·수정) · b78a715(합친 mode) · a5cd867·9eed89b(X2a-1 테스트)
  · 0b0e354(ooxml-core 패치) · 1f330ef(ooxml-ui 패치) · 3c1610d(앱 user.id 전달)
  · c0783ad(rooms `seeded`) · 40d2605(X2a-③ 테스트) · d4733ee(X2a-③ 구현) · 9334d5a(X-M6 개정)

- **D48 보완 (C3)**: 동기화 범위·잠금 판정표는 `frontend/src/lib/xlsxCollabGuard.ts`가
  유일한 출처다. kind `annotations`는 전부 막고, format/structure/sheets는 unsynced
  라벨만 막는다(그 외·`view`·`batch`·undo/redo 중 셀 편집은 통과).
  잠금은 `collab?.joined && xlsxPeople.length >= 2`일 때만 켜진다(혼자면 항상 허용 —
  C3-release). 방에 실리지 않는 부분(보기·서식 일부)은 저장한 owner의 로컬 상태가
  이긴다(같은 save 경로로 디스크에 그대로 반영, 상대 화면은 방 동기화분만 받는다).
  보기류 실측: 픽스처 `collab-features.xlsx`의 `xl/tables/table1.xml` `<autoFilter>` 1건과
  `sheet1·2.xml` `<pane>` 각 1건이 UI owner 저장본(`c3img2`, 2026-10-30 e2e 산출물) zip에
  그대로 있다. 숨김 행/열은 픽스처에 없어 미확인이다. 전용 freeze/filter/zoom e2e는 없다.
  gap(v0.13): 붙여넣기 부가 요소(programmatic fill은 lib readOnly를 우회한다, X2a-③ 관측),
  `Clear formats` 부수효과, batch `Clear Comments and Notes`(ooxml-core
  `dist/xlsx/ui/index.mjs` clear 메뉴 batch, 설치본 30060행대)의 undo — 바깥 라벨이 차단
  목록에 없어 잠금 중 undo가 통과한다(실행 시점 차단은 됨; 다른 batch 호출점은
  format/view/cells만 담아 해당 없음). 이번에는 고치지 않는다.
  1→2 전이는 owner만 즉시 저장한다(`shouldFlushOnPeerArrive`, 2.5s 디바운스 건너뜀).
  XLSX 핸들은 React 래퍼 ref(`O()`)가 구 API 부분집합이라 `reveal`/`updateCollabIdentity`가
  없으므로, 패치된 `xlsx-editor` element에 있으면 effect에서 1회만 위임으로 채운다
  (인라인 ref 콜백은 detach/attach 무한 루프를 일으킨다).
## D49 접속자 표시는 하나로 통일한다 (C1, 2026-10-29)
- **단일 출처**: `frontend/src/components/collab/CollabPresence.tsx`가 참가자 표시의
  단일 출처다. PPT(`PptxViewer`)는 기존 칩(NowProvider·chip·self marker)을 그대로 옮겨
  쓰고, 바깥에 `collab-presence` 셸을 둔다(기존 `collab-presence-bar`는 E11m 회귀 때문에
  안쪽에 유지). XLSX(`DocumentPreview`)는 같은 testid·마크로 바를 그린다.
- **금지**: 팔로우 이동에 `select()`를 쓰지 않는다(내 선택을 바꾸면 상대 화면에 내 커서가
  튀고 루프가 된다). XLSX는 `setActiveSheet`로 시트만 옮긴다. 상대 범위는 lib 원격
  선택 표시가 그린다. 프로그램 이동 중에는 `followNavigatingRef`로 이동 콜백을 제외한다.
- **people이 운반한다**: 패치된 ooxml-ui `state().people` 항목은
  `role`+`sheet`(공유 키)+`range`(A1)+`sheetIndex`(로컬 해석)를 싣는다.
  `role`은 lib `CollaborationRole` 그대로(앱이 edit→`collaborator`, view→`viewer`로 넘긴다).
  서버 저장 판정(`collab-rooms.ts` 403 view_only)은 role이 있을 때도 그대로 동작한다.
- **신원 갱신은 원본을 고친다**: `updateCollabIdentity({name,color})`는
  `session.identity` 원본을 고치고 `updatePresence`로 즉시 알린다(스로틀 적용).
  빈 이름은 저장하지 않고 `false`를 돌려준다. 앱은 `collab-user-changed`를 들으면
  lib 세션에 반영한다(리마운트 없음).
- **seeder 공백**(실측): 참가 직후 게시는 shared.sheets가 준비되기 전이라 sheetKey가
  풀리지 않아 조용히 버려진다. seeder는 synced 때도 아직 비어 있다(ready/settle 뒤에
  채워진다). ⇒ `peers`·`synced`·`ready` 때 현재 선택을 다시 게시한다.
  `publish`는 값이 같으면 no-op이라 반복해도 브로드캐스트가 나가지 않는다.
  근거: P-2 red→green (seeder self에 sheet 없음 → peers+ready 재게시 후 `zyolen-0/A1/0` 확인).
- **패치 범위**: ooxml-ui `dist/xlsx.js` 1파일 5 hunk(표식·재게시·updateCollabIdentity·
  state·element). d.ts는 손대지 않는다(앱은 구조적 타입으로 읽는다).
- 관련 커밋: 6405a89(C1 red P-1~P-4) · 1d27f6c(공유 컴포넌트+PPT) ·
  2f2e0f0(people·updateCollabIdentity) · 53e81ec(peers·ready 재게시) ·
  cffb58d(XLSX 바·follow·identity sync) · cc9443a(allowlist 경로)
- **베이스라인**: 모바일 E11m/E1m·E2m·E3m 3건 실패는 v0.12.70 대조 때와 같은 기존 실패다.
  이번 실패 지점은 `gotoSlide` 썸네일 버튼 타임아웃으로 presence 래핑과 무관하다.

- **D49 보완 (C3)**: unfollow 조건은 캔버스 직접 조작(pointerdown/wheel/key,
  팝오버 바깥 클릭)뿐이다. 썸네일 내비게이션(aside)·툴바·팝오버 같은 UI 크롬 조작은
  따라가기를 유지한다(상호 팔로우 P-7c 성립 조건). 연속 이동 보장은 목표로 중복을
  가린다(PPT/XLSX 모두 lastNav key; 리마운트 뒤엔 핸들 기준으로 재탐색).
  게이트 disarm은 진짜 리마운트(viewerKey 변경) 때만 한다(lib 핸들 객체는 부모 리렌더마다
  새로 생길 수 있어 ref 콜백에서 잠그면 slide 1 게시 300ms 타이머가 매번 취소된다 —
  P-7a 3→1 유실). arm은 onSlideCountChange 그대로라 W1/E20s 방어는 유지된다.
  Esc는 window 캡처에서 선점 차단한다(입력칸 제외). FileBrowser 모달 닫힘·전체화면
  종료 → endEditing 전파를 막아 따라가기 중 편집 모드가 풀리는 일을 없앤다(P-7d).
  팝오버는 제출·바깥 클릭·Esc·재클릭에 닫히고 열려 있을 때만 DOM에 둔다.
  이름 변경은 제출 시 닫고 다시 열어 "(Me)"를 확인한다.
- **v0.13 백로그(성능, C3 측정)**: PPT 뷰어가 유휴 상태에서도 약 5회/초 리렌더하고
  lib 핸들이 매번 새로 생겨 ref 콜백이 ~3회/초 재발화한다(10초 관측: render 48회·
  refires 33회, `PptxViewer.tsx` setViewerRef). 원인은 미확정(usePeers bump 후보:
  `frontend/src/lib/usePeers.ts` awareness change + onMeta/subscribe). v0.13에서
  렌더 원인 프로파일링 후 D29 허용 목록 여부를 판단한다. Esc 리스너는 팝오버가
  열릴 때만 붙고 닫히면 0개가 됨을 CDP getEventListeners로 확인했다.
## D50 시트 개체는 서버 표 + 락으로 동기화한다 (C4-2 1단계, 2026-10-31)
- **범위**: image/chart(위치)/sp/smartArt 이동·크기·삭제 허용. 삽입·차트 내용·
  코멘트·조건부서식·테이블·시트 보호는 잠금 유지. EMB는 C5로 분리
  (실물은 `mc:AlternateContent`로 drawings에 없어 session op 불가).
- **키**: 서버 발급 `o1, o2, …`. 대응은 "해시 H인 파일의 시트별 개체 순서".
  `cNvPr` id 사용 금지(저장 시 재부여 실측). 순서는 signature(시트·종류별 개수)로
  대조하고, 해시가 달라도 순서가 같으면 같은 키를 재사용한다
  (lib 직렬화물은 바이트만 달라져서, 해시마다 키를 새로 발급하면 참가자끼리
  키가 어긋나 잠금·이동이 빗나간다). 어긋나면 fail-closed.
- **락**: 10초 임대, move 갱신, grant-on-write(락 없이 쓰면 홀더 없을 때 즉시 발급).
  awareness 소멸 시 즉시 해제. 탭을 닫으면 상대가 옮길 수 있다(e2e 확인).
- **송신**: 스냅샷 비교 송신(`workbook-change` external 제외, trailing debounce
  500ms + 체인 실행시점 재확인). 수신은 `applyExternal`(undo 미기록), 수신 후
  기준점 갱신으로 메아리 방지. 서버 anchor가 null이면 적용을 스킵한다
  (null은 "모름"이지 삭제가 아님 — 로컬 실측을 null로 덮으면 깨진다).
- **거부 복구**: 409 후 기준점(lastSent)으로 되돌린 뒤 서버 표를 따라잡는다.
  이동은 anchor 덮어쓰기, 삭제는 스택 꼭대기가 Delete일 때만 undo로 되살린다
  (사용자 경로가 아니라 가드 우회 플래그로 허용).
- **삭제 undo/redo는 막는다**: 서버 부활 API 없이 되살리면 표·상대가 어긋나
  조용히 발산한다 (fail-closed). 이동 undo/redo는 그냥 이동이라 허용·전파된다.
- **오프라인이면 개체 op를 전부 막는다**: 서버 강제가 안 되니 로컬 적용 후
  재접속 때 엎어쓰기/유실되는 대신 fail-closed. `navigator.onLine` 즉시 판정 +
  lib 연결 상태 판정.
- **등록**: 같은 키 완료분은 스킵, 모델 미로딩이면 키를 소비하지 않고 재시도
  (join 직후 마운트 레이스 영구 미등록 구멍). 등록 태그 직후 서버 표를 모델에
  적용한다 (입장 브로드캐스트가 태그보다 먼저 오면 영원히 구모델).
- **구현 중 잡은 서버 결함**: (1) `broadcastObjects`가 `getRoomObjects(room객체)`를
  불러 유령 error-102를 뿌리던 문제 (`room.id`로 수정). (2) 폐기된 방 참조
  브로드캐스트 스킵 + 새 conn에 현 상태 즉시 전송. (3) 등록 응답 anchor null.
- 관할 커밋: fd49732(표·락·이동·삭제+방송) · 069d474(실상태 방송+join) ·
  e85e1c6(클라이언트 표·가드·락 배선) · a1cc8e2(해시 달라도 같은 순서면 같은 키) ·
  480c13b(거부 되돌리기+등록 재시도) · 03552ca(오프라인 fail-closed) ·
  3566261(등록 태그 직후 수렴) · c43f34a·4920976(e2e).
## D51 개체 선택 표시는 에코와 진짜 변경을 구분한다 (C4-3, 2026-10-31)
- lib `selection-change`는 개체 클릭에도 발화한다. detail이 클릭 전 선택과 같으면
  에코이므로 무시한다 (스냅샷 `getSelection()` == `detail.ref` 비교).
  에코에 락 해제를 걸면 POST→GET→DELETE race로 락이 즉시 풀린다.
- presence clear(`range/sheet` null)는 lib `peers`·`synced` 재게시가 되돌리므로,
  clear 당시 선택과 같은 publish는 skip한다 (`hideCell`). 다음 진짜 선택 변경 때
  resume + 재게시한다 (릴리스 후 박스 복귀는 릴리스를 유발한 선택 변경이 담당).
- 관할 커밋: e021ec8(F1) · b747941(F3) · 8c4218d(F4) · 78327fa(F2 patch) ·
  8be63ec(F4-follow 테스트 폴링) · d3cc70b(red 선행).
## D52 사용자 표시는 타이틀바 actions 슬롯 한 곳 (C4-4 G2, 2026-10-31)
- C4-3 F2(타이틀바 숨김) 결정을 번복한다: lib 자체 표시는 계속 숨기고, 앱의
  CollabPresence(아바타·팝오버·이름 변경·따라가기·"(Me)")를 lib 타이틀바
  actions 슬롯(검색창 오른쪽)에 둔다. PPT는 titleBarSlot prop,
  XLSX/DOCX는 shadow DOM 타이틀바에 div[slot=actions] + createPortal.
  lib 패치 없이 앱 코드로만 구현한다.
- 예외: PPT 보기 모드에는 lib 타이틀바가 없어 헤더 presence를 유지한다.
  편집 모드에서는 타이틀바만 보인다 (화면에 항상 한 곳).
- 세션 공유(XLSX 기본안)는 보류: 공유 Y.Doc에서 두 에디터의 selection 게시가
  peers 에코로 핑퐁한다. 표시·서버·owner가 이미 1명으로 수렴하므로 WS 2개만 남는다.
## D53 같은 userId의 원격 셀 박스는 숨긴다 (C4-5, 2026-11-01)
- 아바타 묶음(F1)·서버 dedupe와 같은 규칙을 셀 박스에도 적용한다.
- lib `.xg-remote`를 userId 기준으로 `display:none` (노드 유지, 해제 시 원복).
  presence·서버 상태는 건드리지 않으므로 다른 사용자에게 영향이 없다.
- 관할: test(c4-5) red → fix(c4-5).
## D54 탭당 같은 파일은 편집기 하나로, viewer는 셀을 게시하지 않는다 (C4-6, 2026-11-01)
- D53(C4-5 DOM 숨김) 결정을 번복한다: 같은 파일 2에디터 자체를 없앤다.
  FilePreview가 surface(panel/sheet)를 등록하고, 남이 쓰면 placeholder로 양보한다.
  편집 중 화면은 절대 양보하지 않는다 (데이터 보호). 닫으면 remount로 복귀.
  C4-4 G1의 "2마운트" 전제도 H2로 대체한다 (같은 파일 2세션 유지는 끝).
- viewer selection 미게시는 lib 1 hunk (`session.role==="viewer"` 가드)로 막는다.
  에디터 박스는 viewer에 그대로 보이므로 따라가기·협업 인식은 유지된다.
- panel/시트 selection은 양방향 공유(기존 설계)라 서로 다른 파일 고정은 불가 —
  테스트 전제로 삼지 않는다.
- 관할: H1(1e91e11)·revert C4-5(fd8615b)·H2(e03cf67)·H3(57ae135).
## D55 기존 OLE 첨부는 앱 오버레이로 보고 lib 저장을 고친다 (C5-1, 2026-11-01)
- 결정: 기존 임베딩은 lib 렌더를 그대로 두고 앱 오버레이(`ole-icon` 1개)로
  보고 다운로드한다 (package 그대로, oleObject는 CFB→Ole10Native 풀기,
  `application/octet-stream` 고정). XLSX 이동·삭제는 읽기전용 가드 토스트 1회.
- lib 저장은 fail-closed 2곳을 패치한다: (1) `runIsSafe`가 단일 `w:object` 런 허용
  (원본 노드 재사용이라 바이트 보존), (2) `appendInlineNode` 병합 가드에
  `!previous.object`(뒤에 타이핑한 텍스트가 ole 런에 합쳐져 조용히 유실되던 버그).
- spec 탐색은 seg 스코프로 고정한다: data-path는 선행 슬래시 없는 상대경로라
  `endsWith('/seg')`가 항상 빗나가 첫 폴더(c51dl)로 들어가 다른 레포 파일을
  열고 저장하던 문제. 동일 파일명 행은 `seg/name` 정규화 매칭 + 마킹 후 클릭.
- 관할: test red(0263dff) → oleExtract(874f8d2) → chore 패치(41d7880) →
  fix lib(f715c41) → feat 오버레이(8643142) → fix nits(c583ff3) → test 보정(3dba991).
## D56 solo ole 이동 저장 (S1, 2026-11-01)
- 결정: solo 자동저장 skip은 신원 미발급 탓이라 편집 진입 시 자동 발급한다 (표시명 불변). 방에 나 혼자면 self-owner로 저장한다.
- lib가 unsupported drawing을 원본 보존해서 앵커 이동이 유실되므로, 저장 직전 개체 변경을 flush한 뒤 서버 수용 앵커로 drawing XML from/to만 패치한다. 그 외 바이트는 손대지 않는다 (oleObject 보존 S1 assert).
## D57 ole 앵커 UX (S2, 2026-11-01)
- 결정: 분리된 좌상단 버튼 대신 lib 도형 위에 아이콘을 앵커한다. 아이콘은 affordance 전용(hover 파일명, dblclick 다운로드)으로 두고, 이동은 lib 도형에서 직접 한다 (저장은 S1 보장).
- shadow 렌더에는 컨테이너 MO가 안 먹혀 shadowRoot까지 관찰한다 (observeDeep).
## D58 C5-2 embed (2026-11-01)
- 결정: INSERT는 서버 조립 + 방 리셋으로 기존 첨부로 취급한다 (lib 패치 없음). 4001 재입장은 새 바이트를 먼저 받고 한다 (안 그러면 stale 호스트가 방을 오염시킨다).
- solo viewer 첨부는 허용한다 (편집자 있을 때만 viewer 거부 — 볼 것만 보는 방에 unsaved 상태가 없음). dirty는 disk!=lastHash 또는 baseHash stale이면 409.
## D59 C5-2 xlsx/docx (2026-11-01)
- xlsx 앵커 위치는 사용 영역 아래 빈 행(겹침 회피, 이동은 S1 저장으로 조정). VML/drawing 파트가 없으면 생성한다.
## D60 첨부 진입점=리본 add-in 탭 (2026-11-01)
- 결정: 헤더 "문서 첨부" 버튼을 걷고 공식 ribbonAddIns "첨부" 탭으로 옮긴다 (사용자 선택: 공식 add-in 탭, lib 수정 안 함). Insert 안에 직접 주입은 lib 내부 구조 의존이라 업데이트마다 깨질 수 있어 기각.
- 편집 모드=리본 탭, 보기 모드=헤더 버튼 유지 (리본이 없어 solo 보기 첨부 흐름 보존).
- 추기(판단1): Insert 탭에 그룹 추가도 불가 확인. xlsx/docx 렌더러(chunk-W6AV3GHC.js:60-110)는 기존 패널을 건드리지 않고 새 div 패널만 append하고, pptx 렌더러(chunk-LOBNIIFQ.mjs:3580)는 TOOLBAR_SECTIONS 뒤에 add-in 탭 버튼을 별도로 렌더한다. built-in 패널 내부 주입 경로가 없으므로 탭 방식 유지.
- 추기(보완2): 보기 모드 헤더 버튼도 삭제한다. 첨부는 디스크를 바꾸는 편집 행위라 진입점을 편집 모드로 통일한다 (solo는 Edit 후 첨부). 별도 D 번호 없이 본 항에 기록 (리뷰는 D61 지목, D61은 xdr로 선점됨).
## D61 xlsx append는 자립형 네임스페이스 (2026-11-01)
- 결정: 서버가 덧붙이는 oleObject는 xdr 선언을 스스로 가진다. 호스트 선언 상태(신규 생성 vs lib 저장본 append)와 무관하게 유효.
## D62 xlsx 보기 모드 리본 표시 + unsupported ole 카드 (2026-11-02)
- 결정: 보기 모드에도 리본을 보여준다 (Insert 탐색). readOnly라 lib가 편집 커맨드를 비활성화한다. 보기 모드 첨부 탭은 숨긴다 (첨부는 편집 행위).
- 결정: lib 미렌더 ole 자리 표시자는 오버레이 카드(실제 파일명 + 형식 아이콘)로 덮는다. 바이트를 건드리지 않는다. 카드는 표시 전용으로 두고 조작(dblclick 다운로드·드래그)은 기존 아이콘/도형에 둔다.
## D63 C5-3 첨부 편집 (package 파트 교체 + 잠금 + 하트비트) (2026-11-03)
- 결정: 첨부는 `package`만 열고 편집한다. xlsx/docx/pptx 호스트의 임베딩 파트만 교체 PUT하고 나머지는 바이트 동일 유지.
  PDF는 새 탭 미리보기, CFB(OLE)는 다운로드. 편집 중 자동저장 금지, 명시 저장만. 닫기 시 dirty면 확인.
- 결정: 첨부 잠금은 `path+part` 단위, TTL 60초. PUT은 잠금 보유자만. 409는 `dirty_room`/`stale`/`locked`/`no_lock`/`view_only`로 구분한다.
  PUT 성공은 방 리셋(4001) 후 재입장으로 반영하고, 부모 방 미저장 편집은 보존한다 (E2-unsaved).
- 결정: 잠금 하트비트는 편집기 마운트 중에만 20초 간격으로 갱신한다. 언마운트 시 clearInterval + 잠금 해제, 숨김 탭에서는 갱신을 건너뛴다.
  이유(측정 근거): TTL 60초 안에 갱신 3회 기회를 주되, 편집기를 닫으면 타이머와 잠금을 함께 소거한다 (D32 언마운트 원칙).
  E2E에서 하트비트 없이 잠금이 만료되면 409 `no_lock`이 나므로, 편집 세션 동안의 갱신은 필수다.
- 회귀 검사: e2e c5-3 14종 (E1 라벨 5, E2 편집 8, E3 보기 리본 1), backend `embed-attachment.test.ts` 15건.
- 추기(판단1, 2026-11-03): package 오피스 파트의 더블클릭은 편집기로 통일한다. C5-1:133·C5-2 P2-1/P2-3의
  다운로드 단언은 구 UX(편집기 부재 시절)라 신 단언으로 교체한다 — 바이트 보존 의도는 디스크
  embeddings와 첨부 파일 직접 비교로 유지한다. oleObject/CFB는 다운로드 그대로.
  근거: 동일 조건(view, anchored, package)에서 구 단언(다운로드)과 신 단언(편집기)이
  동시에 성립 불가 — 신 스펙(C5-3 E2, red 66df4fe6)이 우선한다.
- 추기(판단2, 2026-11-03): 선저장 실패해도 방이 미시드면 임베드 POST를 진행한다.
  근거: 서버 시드는 originated 업데이트 때만 생긴다(collab-rooms.ts) — 미시드면 로컬에
  플러시할 내용이 없어 디스크 기준 조립이 안전하다. 서버 dirty_room 검사가 디스크
  레이스를 막고, 409 재시도 경로도 그대로 둔다. 미시드가 아니면(시드됨·조회 실패) 기존대로 중단한다.
  계기: P2-4가 편집 없이 바로 첨부하면 선저장(not_seeded/empty)으로 중단돼 풀런에서만 실패.
- 추기(판단3, 2026-11-03): AttachmentEditor는 FilePreview에서 lazy 로딩한다.
  근거: FilePreview 정적 import가 PPT 보기 모드 collab join을 멈췄다
  (c3 P-9a·P-5a·P-6a·P-7 계열 실패, view 페이지 collab-status가 connecting에 60초+ 정체).
  bisec: 1cab443c·debaa62e 통과 → 0a0c22fe 실패 → 5개 파일 단위 되돌리기에서
  FilePreview만 되돌리면 통과, 다시 올리면 실패. FilePreview diff는 import 1줄+상태/리스너/조건부 렌더뿐이라
  모듈 로드 순서가 원인으로 확정 (조건부 렌더는 attachTarget=null이라 no-op).
  - 제외 (a) yjs 이중 로드: 실패 trace에 "Yjs was already imported" 없음.
    node_modules에 yjs@13.6.33 단일, ooxml-core는 yjs/y-protocols를 외부 의존으로 선언 (번들 내장 아님).
  - 의심 (b) 모듈 로드 시점 초기화, 파일:줄:
    PptxViewer.tsx:41 `ensurePptxImagesSyncable()` (lib/pptxImageSync.ts:35 — ooxml-core 프로토타입 패치),
    PptxViewer.tsx:46-52 i18n `createInstance().init()`.
    정적 import는 이들을 앱 시작 시점으로 앞당긴다 (원래는 첫 pptx 열 때 lazy 평가).
    lib WS/sync가 멈추는 정확한 경로는 미확정 — 정적 import로 되돌리는 것은 하지 않는다
    (회귀 위험 > 이득). 회귀 잠금: c3 P-9a (보기 join 10초 타임아웃 단언).
  lazy 전환 후 P-9a 26초대 복귀 + pptx-collab 18 passed/1 skipped. 편집기 자체는
  E2가 여는 시점에 로드되므로 기능 영향 없음 (E2-unsaved·E2-pptx-edit 통과로 확인).
## D64 편집은 URL 단위로 분리한다 (C5-4, 2026-11-03)
- 결정: 편집 모드마다 개별 URL을 갖는다. 본 파일 편집 `/edit/<워크스페이스 경로>`,
  첨부 편집 `/edit/<부모 경로>/-/<파트 경로>`. `/-/`를 구분자로 고정한다
  (경로와 파트에 모두 `/`가 들어가므로). 미리보기 Edit 버튼·첨부 더블클릭은
  `window.open(url, '_blank')`로 새 탭을 연다 (클릭 핸들러 안에서 동기 호출).
- 이유: 세션 수명 문제를 구조적으로 없앤다. 탭을 닫거나 다른 주소로 나가면 페이지가
  통째로 사라지고 WS가 닫히므로, "보는 중" 잔존·언마운트 순서·grace 타이머·registry
  수리 대신 사라진다. 한 탭 한 편집기라 C4-6 H2 충돌·미리보기/큰화면 충돌도 없다.
  첨부 편집기가 부모 방과 분리되고, U3 "편집은 전체화면 에디터만"도 자연 충족.
  exe는 `bun build --compile` 서버(내장 웹뷰 없음)라 window.open 정상 동작 — 0절 확인.
- URL로 해결되지 않는 것 (빠뜨리면 조용한 유실):
  - 같은 첨부 동시편집: 탭 분리 후에도 나중 저장이 앞 저장을 덮는다. 락 대신
    **partHash 낙관적 잠금** — 열 때 받은 파트 해시와 PUT의 basePartHash가 다르면
    409 stale + "내 사본 다운로드". **부모 해시가 아니라 파트 해시로 비교**
    (부모 자동 저장 때마다 해시가 바뀌어 첨부 저장이 항상 409가 되는 것을 방지).
  - 부모 방 생존: 첨부 저장 후 부모 자동 저장이 옛 첨부로 덮는다. 서버가 PUT 성공 후
    부모 방 리셋(4001) + 부모 탭 "첨부가 갱신되어 다시 불러왔습니다" 토스트 1회.
    dirty_room의 동탭 이벤트(`officeSaveRequest`)는 다른 탭·PC에 안 닿으므로,
    서버가 WS로 부모 방 owner에게 flush를 요청하는 방식으로 바꾼다 (최대 8초 대기,
    초과 시 409 dirty_room + 사본 다운로드 안내).
- 정리 (없앨 것): 앱 안 편집 전체화면 경로, AttachmentEditor 오버레이 다이얼로그,
  ATTACHMENT_OPEN_REQUEST/EVENT 2단계 열기, 첨부 락 API(`/embed/lock`) + 하트비트
  (PUT의 lockId 필수 해제 — 서버 코드는 커밋 하나로 삭제). openFileRegistry(H2)
  편집 경로 분기는 보기 전용 남김 여부를 0절 측정 후 판단. 보기는 그대로.
- 종료 보장: pagehide에서 provider 정리, 서버는 WS close만으로 participants 제거.
  모바일 백그라운드 얼림은 awareness 타임아웃(약 30초)에 맡기고 남는 표시는 허용.
- 범위 밖 (백로그): path#part 키 첨부 전용 방(동시편집 2단계), 첨부 안의 첨부는
  열기 차단 + 다운로드만 (1단계 미지원).
- 기준: 원격 최신(7570a926 — "원격 상단 e783efe" 보고는 stale, e783efe는 조상),
  출시 0.12.81, 태그 보류. C5-3 오버레이 미커밋 4파일은 revert하고 D63 판단3만
  남겼다 (오버레이 코드는 C5-4 삭제 대상이라 커밋해도 dead code).
  C5-3 red/green 테스트 커밋(b5a11ca2·94437f7c)은 history로 유지, U-*로 대체한다.
- 회귀 검사: U-open/U-close/U-stale/U-parent/U-parent-autosave/U-http/U-deeplink
  (U-parent가 최중요: 부모 미저장 편집 + 첨부 변경 둘 다 디스크 생존).
  멈춤 조건: 부모 flush에 lib 패치 필요 / U-parent 어느 한쪽 유실 / exe 새 창 불가.
## D66 U-parent: 서버 WS flush 요청 + preFlush 수렴 (C5-4, 2026-11-04)
-결정: PUT /embed는 방에 편집자가 있으면 서버가 부모 방 owner에게 WS 103 flush를
 요청하고 104 ack를 최대 8초 기다린다. ack ok면 교체, 초과·실패·도달 불가는 409
 dirty_room. 편집 conn 없이 떨어진 기록(lastEditorDropAt)이 있으면(오프라인·크래시)
 교체하지 않는다 — clean close(1000)는 기록을 지운다. 4001 리셋 사유를 살려 부모 탭에
 "첨부가 갱신되어 다시 불러왔습니다" 1회 토스트.
-수렴성: flush 저장 자체가 lastHash를 움직여 재시도가 영원히 stale이 된다.
 base가 flush 전 해시(preFlushHash)와 같아도 받아들인다 — 그 사이 부모 저장은
 flush 저장에 포함되어 보존된다(조립은 flush 후 디스크 기준).
-클라: ycollab(own·transport 공통, 103 소비) + xlsx 탭 transport가 officeSaveRequest
 {keepEditing:true}로 즉시 저장하고 officeSaveDone를 104 {ok}로 답한다.
 keepEditing이 없으면 바깥 DocumentPreview가 편집을 끝내버리므로 필수.
-테스트: U-parent(오프라인 부모+첨부 저장→409→복구 후 둘 다 생존, red 확인:
 수정 전 PUT 200 통과), U-parent-autosave(온라인 강제 flush, 디바운스 운 무관),
 U-http(solo HTTP 잠금→읽기→교체, 방 없음), U-deeplink(직접 URL 진입+저장).
-관측: (1) pptx 세션 own 모드에서 103이 직행 분기에 없어 버려졌다 → 100||103으로 수정.
 (2) 재입장 후 자동 저장에 기대면 안 된다 — flush가 부모 저장을 강제하므로 복구는
 attach 재저장으로 한다. (3) 오프라인 30초(room TTL)를 넘기면 재입장이 디스크 기준이
 될 수 있어 테스트는 sweep 안에 복구한다 (범위 밖, 별도 기록).
-회귀: c5-4 16/16, pptx-collab 26+1skip, xlsx-collab 19(+X2a-6 기존),
 c5-3+c5-2 22, c5-1+presence 9, c4-6+ui-layout+viewer-unmount+xlsx-c2+xlsx-ole-solo+xlsx-solo 23
 (+C2-b-1 flake, 단독 green), c3+c4-3+c4-4 47. backend unit 62, frontend unit 20.
 tsc/eslint 신규 0 (backend 기존 에러만).
## 미결정 (사용자 판단 대기)

- Q01 /handoff 410 스텁을 완전히 삭제할지.
- Q02 v0.13에서 이미지를 part 참조로 전환할지(Y.Doc 크기·전송량 문제, W3 측정 선행).
- Q03 C5-4 후 openFileRegistry(H2) 보기 전용 경로 유지 여부 (0절 측정 후 판단).

## D65 E2 디스크 유실: Escape=취소·in-place 커밋·백스톱 시간게이트 (2026-11-04)
-원인 3단: (1) lib 인라인 에디터 Escape=onCancel(파기)라 타이핑이 slides에 안 들어가 publish 미발화.
  (2) ops.updateElementById가 in-place 변이라 동일 참조 → publish effect 미발화(M23 기지).
  (3) 백스톱 8s recent-lib-save 윈도우가 4s 디바운스와 경합해 영구 스킵.
-판단: Escape=커밋(PowerPoint 동일, M31), 커밋 뒤 얇은 복사로 publish 깨우기(M30),
  stale-read(DOM 크로스체크) 방어(M32). 백스톱은 시간→바이트 비교(latestSavedRef)로 교체.
- E2 증거: pub.call 10704→reconcile→save 8144, DISK body2="Hello from Ada". E7(오프라인) 회귀 1건
  발견→M32로 해결(E7 green). E19/E19b/E6 풀런 실패는 격리 재실행 green(로드 플레이크).
- pre-existing 실패 14종(pristine 동일 실패, 베이스라인 대조): E21b/E3/E8/E9/E12/E18/E16b/E21/
  E1m/E2m/E3m/U3/U2/X2a-6. 이번 범위 밖.

## D67 C5-4c: U-parent 보완 + 새 탭 편집 회귀 (B1/B2/B3/B4/C, 2026-11-05)
-배경: 0절 측정(1400x900, 루트 0,0 vs 예전 8,8/1384x884)에서 새 탭 EditPage 구조를
 구 전체화면으로 복원(A1), lib follow-mode-bar를 CSS로 숨기고 우리 팝오버만 유지(A2),
 첨부탭 1개+filechooser+embeddings 증가 lock-in(A3).
-B1(flush 짝짓기): 진행 중 저장의 완료를 flush 응답으로 오인하면 낡은 바이트를 확정한다.
 103 페이로드+104 응답에 requestId를 싣고 같은 id의 done만 ack한다. 즉시-ok(B2)는
 dispatchEvent 안에서 동기로 터지므로 리스너를 dispatch보다 먼저 등록한다
 (역순이면 ack가 증발하고 8초 타임아웃 → U-flush-clean으로 확인).
-B2(깨끗하면 저장 생략): flush 요청 시점에 미저장이 없으면 저장 없이 즉시 ok.
 서버는 docDirty로 재확인한다. xlsx dirtyRef가 non-standalone에서 절대 true가 안 돼
 항상 저장 없이 ack하던 버그 수정 — onWorkbookChange에서 항상 true, room 저장 성공에 false
 (U-parent-autosave 회귀로 확인).
-B3(닫힘 정책): 방 dirty는 마지막 applySave 이후 Y 업데이트(생성 10초 시딩 윈도우 제외,
 DOC_DIRTY_GRACE_MS), clean close 1000/1001은 drop 기록 삭제(1006 유지), 클라는
 pagehide에서 명시 close(1000). applySave 성공 시 dirty 해제+조건부 settle
 (lastRemoteUpdateAt <= lastSaveAt일 때만 — 늦게 도착한 업데이트가 있으면 ack 경로의
 신선 저장을 기다린다).
-C(재선출): dropConn/awareness/addConn에서 needsElection→reevaluateOwner 즉시 재선출
 (폴링 금지). owner 살아있는데 ids가 비면 보수. 단 addConn은 awareness 도착 전
 blind 선출 금지 — view-only 방에 owner가 생긴다 (V5 회귀로 확인, hasKnownMode 게이트).
-B4(장기 오프라인): setOffline은 기존 WS를 끊지 않는다(half-open) — 서버 무수신 정리
 120초+TTL 30초를 기다려야 방이 dispose된다. resume+미저장이면 배너+내 사본 안내.
 재연결 찰나 unsync에 solo 폴백하면 lib이 디스크 기준으로 리마운트해 미저장이 증발하므로
 한 번 gate된 뒤 30초 유예한다 (초기 마운트는 P0-2 seed-금지라 유예 제외).
 회복·배경 저장이 편집을 끝내면 배너가 함께 사라지므로, 전역 officeSaveDone은
 endEditing이 요청한 저장(Done)에만 반응한다 (Save ≠ Done, X1b).
-테스트(c5-4 신규 5종, 모두 red 확인): U-flush-race(진행 중 저장+103, 같은 id만 ack),
 U-flush-clean(깨끗하면 저장 0회·507ms), U-close-save(정상 종료+dirty→409→재열람 저장 후 200),
 U-offline-long(180초+poll 적응형 대기→resume→배너→저장, chromium+msedge),
 O-1(A 종료→B owner→저장→A 재입장, Ada/Grace owner 플래그 판정).
-회귀: c5-4 전체(chromium 전부, 변경분 msedge 전부 green) · xlsx-collab(X2a-6 기존 제외)
 · pptx-collab(신규 0; D26/E3/E12/E18/E16b/E20s/E21/E8/E9/모바일 3종은 베이스라인 동일 실패)
 · c5-1/2/3 · c3 · presence · c4-3/4/6 · xlsx-c2/solo · ui-layout.
 backend unit(collab-rooms 30/objects/participants/image-count/relay 17) green.
 frontend tsc 0, backend tsc 기존 에러만, eslint 동일(6e+11w), encoding/memory clean.
-교훈: (1) 동기 dispatch+나중 리스너 등록은 ack 증발 — 리스너 먼저.
 (2) e2e 재현에 half-open 소켓을 가정하지 말 것 — 서버 sweep(drop 120s+TTL 30s)을 적응형으로
 기다려라 (rooms 목록 소멸 poll). (3) UI 경로 작업은 예전 exe와 나란히 놓은 스크린샷을
 완료 보고에 필수 첨부 (AGENTS.md 규칙 제안).

## D68 C6 DOCX 동시편집 + R-ribbon 회귀: 타이틀바 presence 공통 게이트 (2026-11-06)
-배경: C6은 xlsx처럼 lib 소유 Yjs 방 + tap transport(103/104 가로채기)로 relay 방에 붙는다.
 서버는 docx를 lib 방 종류로 취급한다(RoomKind + isLibRoomKind: meta 미방송·owner/seeded 면제·
 baseHash 필수·viewer 저장 거부·조건부 conflict_room). 가드는 hiddenActions prop + 토스트 1회.
-회귀: 미커밋 C6 코드가 R-ribbon DOCX를 328px 깨뜨렸다. 원인은 타이틀바 actions 슬롯에
 빈 CollabPresenceShell/Bar(px-3 py-1 border-b 빈 막대)를 무조건 포털한 것 — 슬롯 존재만으로
 마운트하면 타이틀바 레이아웃이 밀린다. join·세션·hiddenActions·import를 전부 비활성화해도
 재현됐고, 픽셀 diff 클러스터(행 0~14, x-run 7개)가 슬롯 쪽을 가리켜 확정했다. 베이스라인은
 동시간대 4회 passed라 환경 원인이 아니다. 분류: C6 미커밋 코드가 만든 회귀, 커밋 전 해소.
-결정: (1) `shouldShowPresence(joined, peopleCount)` 공용 게이트 1곳 — xlsx/docx가 같이 쓰고
 형식별 조건 복사를 두지 않는다 (PPT는 titleBarSlot에 Shell을 꽂지 않아 제외). (2) 픽셀 옆에
 DOM 단언을 둔다: solo는 슬롯 내 presence 0개(R-ribbon), joined는 presence 1개(W0-1).
 다음엔 바이섹트 없이 원인이 보인다. (3) 재연결 출렁임은 W0-9a(순수 offline→복귀, 폴백 없음)/
 W0-9b(이탈 후 재참가)로 확인한다. (4) TextDecoder fatal은 이미 유효한 UTF-8 오독(U+020E/022D류)을
 못 잡는다 → C6a에서 경고 패턴으로 보완 (18a8292 handoff에 U+020E 2건이 살아남은 것이 근거).

## D69 C6b PPTX OLE 도형 dblclick + 좁은 창 리본 늘어짐 (2026-11-06)
-배경: 게이트 파일(embedded docx) 도형을 더블클릭해도 하위 문서 편집이 안 열린다.
 lib(pptx-react-viewer) handleElementDoubleClick은 OLE에 no-op(방정식/텍스트만 처리)이고,
 편집은 Properties "Edit content..." 버튼(OleEditorDialog)에만 있다. 우리 칩(클립)은
 구석 28px 아이콘이라 발견이 어렵다. 좁은 창(~900px)에서는 리본이 160→223px로 늘어
 슬라이드를 밀어낸다(Font/Clipboard 세로 스택).
-원인1: lib dblclick이 OLE를 무시한다. e2e probe(1137px edit)에서 frame center dblclick이
 무응답(POPUP=none, dialog=0)임을 확인. 우리 컨테이너에는 dblclick 라우팅이 없었다.
-원인2: ooxml-ui ribbon CSS `@media (pointer:coarse),(max-width:900px)`가 버튼 min-height를
 22→44px로 올린다(!important). 그룹 접기(overflow loop)는 너비만 보고 접으므로 wrap 없는
 채로 키만 커져 루프가 멈춘다. probe: 1000px h160/22px → 900px h223/44px, 800px 동일,
 700px MobileToolbar. 동일 규칙 5곳(animations/font/clipboard/list/sound).
-결정: (1) OleAttachmentOverlay에 컨테이너 캡처 dblclick 라우팅을 둔다(pptx만 —
 xlsx/docx 도형 dblclick은 lib 동작 유지). posMap rect 히트 + 순수 함수
 findOleEntryAtPoint(좁은 쪽 우선) + 단위 6건. 칩/버튼/링크/입력/다이얼로그 위는
 lib에 맡긴다(푸터 Download/Open 동작 유지). 열기는 칩과 같은 openOrDownload
 (package+office=새 탭 편집, pdf=미리보기, 그 외/CFB=다운로드). CFB(oleObject) 편집은
 미지원 — 서버 GET이 CFB를 풀지 않아 다운로드만 된다(제한으로 기록).
 (2) ooxml-ui 패치: 5곳의 `(pointer:coarse),(max-width:900px)` → `(pointer:coarse)`
 (터치 기기는 유지, 데스크톱 좁은 창은 22px 한 줄 + 그룹 접기). pnpm patch-commit이
 행에 걸려(10분 timeout) 패치 파일은 커밋됐고 live node_modules는 수동 동기화 —
 fresh install은 patches/*.patch에서 재생성된다. .mjs/.cjs 쌍 모두 수정.
-회귀 유의: useRef/useEffect를 early return(`entries.length===0`) 뒤에 두면
 React #310(훅 순서)으로 미리보기가 깨진다 — ref 거울 + 리스너를 return 앞에 둔다.
 리스너 effect deps는 [anchor, entries] (마운트 시 root가 없어 1회 등록이면 안 붙는다).
-테스트: U-open-part-pptx-shape(도형 본문 dblclick→/edit/…/-parents… popup, chromium+msedge),
 R-ribbon-narrow(900px: 작은 버튼 22px + ribbon content <200px, chromium+msedge),
 oleHitTest 단위 6건. red 원문: popup timeout / min-height 44px.
-회귀: c5-4 전체 25/26(U-open-part-pptx 풀런 실패는 base 전체에서도 동일 — 기존 순서
 플레이크), c5-1 5/5, c5-2 P2-5 단독 green, c5-3 E2-pdf-preview는 base 단독도 실패(기존),
 xlsx-ole-solo 재실행 2/2, ui-layout 3/3, pptx-collab 27(모바일 포함), unit 신규 실패 0
 (config-migration/repo-tracking bun:sqlite 2건 + office-embed 1건은 base 동일).

## D70 C6c 하위문서 공동편집 — 파트 방 (2026-11-07)
-배경: /edit/부모/-/파트 새 탭은 standalone+독점 잠금이라 둘이 열면 한쪽이 읽기 전용이었다.
 요구: 하위문서도 상위처럼 바로 공동편집. 권한 체크는 나중. URL 규칙(/edit/문서,
 /edit/부모/-/파트 모두 무조건 편집모드)은 이미 성립하므로 변경 없음.
-결정: 파트를 가상 문서로 취급하는 part-room. 방 id = f_sha256("embed-part\n부모abs\n파트").
 서버(CollabRoom.part): seed/lastHash/저장/disk판정/watcher 전부 파트 바이트 기준,
 저장은 replaceEmbedPart + 부모 방 adopt(lastHash 갱신+resetRoomByServer — PUT과 동일).
 부모 flush(열린 에디터 있으면 requestParentFlush, dirty 잔류면 dirty_room 409)도 PUT과
 동일 순서. kind는 파트 확장자로 판정한다(xlsx/docx lib 규칙·baseHash 필수 동일 적용).
 pptx 파트의 이미지 손실 가드는 파트 파일명으로 판정한다.
-클라이언트: AttachmentEditor가 먼저 파트 세션에 붙고 성공하면 잠금 없이 viewer를
 방 모드로 마운트한다(path=부모 유지 + part prop + etag=파트 해시 + standalone=false).
 실패(오프라인 등)하면 기존 독점 잠금+PUT으로 폴백한다. stale은 폴백하지 않고 에러로
 알린다(조용한 덮어쓰기 금지). viewer 3종은 part로 세션에 붙고(Docx/Xlsx strict,
 Pptx 세션키도 파트별로 분리), Nested attach 탭·부모 officeSaveRequest 수신·
 registerSaver를 파트에 맞게 분기한다(룸 저장 슬롯 등록).
-회귀 유의: (1) /save dirty_room 메시지는 기존 PUT UX 문구('부모 파일을 먼저 저장하세요')
 그대로 — U-parent/U-close-save 단언이 서버 메시지에 의존한다. (2) 룸 모드 자동저장이
 돌므로 U-stale-1은 저장 전 5초 settle + 토스트 다건 허용(not.toHaveCount(0))으로 바꿨다.
 E2-lock은 의도된 동작 변경이라 E2-join(같이 편집)으로 교체했다. (3) 파트 방은 부모
 watcher 디렉터리를 공유하므로 watcher 해시도 파트 기준이어야 한다(아니면 부모 저장
 때마다 externalChanged 오탐). (4) CFB(oleObject) 파트는 편집 불가라 기존대로 다운로드만
 된다(서버 GET이 CFB를 풀지 않음). (5) edit 훅 순서: C6b와 같은 #310 함정에 주의
-추가: 세션 실패 시 잠금 폴백 경로. 파트 세션(join)이 실패하면(오프라인·서버 오류) 기존 독점 잠금(acquireAttachmentLock, TTL 60s+renew)으로 폴백한다 (AttachmentEditor useEffect, retryKey로만 재실행). 잠금 실패(locked)면 읽기 전용+보유자 표시, 그 외 실패도 읽기 전용으로 열고 토스트로 알린다. 공동편집도 잠금도 안 되면 편집 자체를 막는다 — 조용한 쓰기 유실이 없다.
 (AttachmentEditor useEffect는 early return 뒤에 없음 — 확인됨).

## D71 C6c-e 리셋 경계를 넘어온 옛 저장 차단 — epoch 대조 (2026-11-09)
- 배경(P0): 미뤄진 병합 저장은 lastHash를 M으로 올리지만 클라이언트 메모리에는 옛 파트를 든 바이트가 남는다. 리셋 뒤 같은 base(M)로 도착하는 옛 저장은 base 대조를 통과해 200으로 옛 파트를 덮는다 ((나)와 같은 유실). 방 세대(epoch)가 바뀌었으면 막아야 한다.
- 선택지: (권장) 저장마다 epoch 전송, 방 epoch와 다르면 409 stale_client (재시도 금지·다시 불러오기) vs (대안) bases+part 목록 TTL 연장. epoch을 선택한 이유: 미뤄진 리셋 뒤에는 lastHash가 같아도 바이트가 다를 수 있어 base 대조만으로는 부족하다 (P0-2 "epoch 불필요" 판단 정정). epoch은 방 생성 시 1회 발급, 재입장 때만 갱신되므로 전송 비용 없이 방 세대 판정이 된다. TTL 연장은 경계 자체를 못 막는다 (옛 epoch 저장이 새 방에 들어오는 순간을 가릴 수 없음). xlsx/docx도 같은 경로를 탄다 (POST /save → applySave 단일 게이트, epoch 검사는 part 방 제외 모든 부모 방에 적용).
- 결정: applySave opts에 epoch 추가, 부모 방에서 rooms.get 최신 방과 대조 후 불일치면 409 stale_client (part 방 제외). 라우트는 x-collab-epoch 헤더 + JSON epoch 필드 전달. pptx/xlsx/docx 모두 save()에 epoch 전송, stale 수신 시 재시도 없이 4001과 같은 재입장 경로로 수렴 (pptx: reloadAfterServerReset 공용 콜백, xlsx: reconnectCollab, docx: 세션파괴+joinKey).
- 검증: 단위 collab-epoch-stale.test.ts 3건 (1 red → fix 후 green). e2e D3 (c6d.spec.ts, pptx 1건): 리셋 경계를 넘긴 옛 저장을 forge로 재현 — pre-fix 200 무음 덮개(red), post-fix 409 stale_client + 디스크 보존 + 재저장 200 (green, 무한 409 루프 없음). item 2 e2e D4 (닫기 중 미룸): 즉시 dispose 증명(늦은 저장 404 fail-closed) + 재입장 후 정상 저장. item 3 단위 1건: 미룸 중 첨부삭제 — rel 없는 파트는 다시 끼우지 않음 (200 + 디스크에 부활 없음).

## D72 C7m pptx 파싱분은 lib 네이티브만 보인다 (2026-11-18)
- 배경: lib 렌더 + 우리 오버레이가 동시에 보여 중복이었다. 사용자 결정 — lib 기본만 쓴다.
  lib는 hover 파일명·Download 버튼을 자체 렌더하고, dblclick 열기는 lib이 no-op이라
  컨테이너 캡처 라우팅으로 연다 (C6b 유지).
- 결정(1): lib 도형과 짝지어진 파싱분은 우리 img·칩·캡션·다운로드를 그리지 않는다
  (피어 배지만 유지). extras(106 백그라운드 삽입분, lib 도형 없음)는 PptxImgEntry를 유지한다.
  파싱분/백그라운드분 구분은 extras 멤버십이 아니라 **lib claim 성공 여부**
  (`posMap.libClaimed`)다 — 서버가 방 생성 시 디스크에서 knownEmbeds를 seed하고
  join 때 106으로 재전송하므로, 파싱분도 extras에 들어있어 멤버십 판별은 틀렸다
  (D25 red로 확정: ole-img 1).
- 결정(2): claim은 exact 매칭만 시도한다 (폴백이 엉뚱한 도형을 잡는 C7 보호 유지).
  대신 lib 짧은 자동 이름(WORDDocument.docx) ↔ part 전체 이름
  (Microsoft_Word_Document.docx) 매칭을 위해 textContainsName을 양방향으로 넓혔다
  (확장자 포함 전체 파일명이 한쪽에 온전히 들어있을 때만 — report/report-final은
  어느 쪽도 상대 전체를 포함하지 않아 제외, 단위 가드).
- 결정(3): 종류별 아이콘(swap)은 유지한다 (lib-only 방향과 일치 — 도형·상호작용 유지,
  img src만 교체). 9b9abe0의 결함 2건은 가드로 막는다: 실패 표식
  (`data-ole-swap-failed`, 복원 후에도 유지 — 재swap 금지, 새 요소는 1회 swap),
  동일값 setState 스킵(mergePosMap, D35). 1-c 실측: xlsx/docx 파싱분 흐름에는
  24px 이상 img가 없어 swap이 걸리지 않는다 (결함 아님, 기록만).
- 결정(4): 칩·캡션·커버 3곳의 inner key가 바깥 span key와 중복돼 React가
  duplicate-key 경고를 냈다 (자식 복제/누락 가능 — 사용자 중복 표시의 한 원인).
  inner key를 제거한다 (D22 콘솔 단언 31건 red → green).
- 결정(5): E1 단언과 충돌하면 lib 기준으로 고친다. 캡션을 flex+버튼으로 바꾸자
  E1-xlsx-pic 말줄임이 깨져서 (flex에선 scrollWidth가 줄지 않음) block+absolute
  버튼으로 되돌렸다. 사용자 최종 결정으로 pptx 캡션·버튼 자체를 없앴다
  (우리 렌더 0개: ole-img·ole-label·ole-download 모두 0 단언).
  E1-pptx·D13·D25·U-open-part-pptx·K-dbl 라벨부는 lib 프레임 단언으로 교체했다.
- 범위 밖 (사용자 보고 후 판단 대기): (가) xlsx 크래시
  (`Cannot read properties of null (reading 'useRef')`) — embed-docx/embed-pdf/
  collab-features/embed-pics2 4종 미리보기 무재현, React 단일 사본 확인.
  재현 파일+단계(미리보기/편집, dev/exe) 필요, 바이섹트는 재현 후.
  (나) docx 이동/리사이즈 — lib이 docx OLE 자리를 렌더하지 않음 확인
  (libOle 0, 오버레이 표시 없음). 지시대로 구현 없이 멈춤, docx 칩 유지.
- 관련 커밋: 7fa9f766(D25 red) · e171b19c(양방향 red) · 8e3ea9f8(C1 lib-only+매칭) ·
  e5374c3e(1-a/1-b 가드) · f3db322e(D21 스코프) · 0fd14c59(D22 key 단언 red) ·
  45a40f45(key 제거) · c72f6486(오타) · a8eaa777(D13/U-open) · 0fb6aaf1(E1 복구) ·
  b9973eec(캡션 block) · 150045b2(T1) · 5666f1b1(C1 제거) · f296c008(T2) ·
  9c6e52b9(주석).
- 회귀: D25/D21/D22/D13/U-open(+shape)/E1-pptx/E1-xlsx-pic green (chromium, msedge는
  D25·D21·U-open·E1pic green 확인). c6d 나머지 실패는 베이스 동일
  (D1×3·D3·D6·D8·D9-xlsx·D17·D19) + 풀런 flake 격리 green
  (D9-pptx·D10·D12·D15·D21 msedge) . k-dbl pptx/docx/nested/nosubtle + c5-3 E1/E2 +
  c5-4 U-parent + backend relay T2c/T2d·merge 1건은 베이스 동일 실패 (C7m 무관).
  backend unit 755 passed + 기준선 3 + 베이스 동일 3. eslint 신규 0 (전체 342는
  C7m 이전 증가분, C7m 파일 4건은 기저 유형), tsc 신규 0, encoding clean.
- 주의: C7j 미커밋분(lib 숨김)은 lib-only 방향과 반대라 버렸다. C7b 106 late-join
  재전송과 서버 knownEmbeds 시딩이 extras 판별을 깨뜨린 것이 근본 원인이다.
- 추기(사용자 요청): Retry 버튼 1클릭 → 최대 3회 자동 재시도 (예산, 무한 루프 금지).
  바운더리가 자식을 seq 키로 감싸 AttachmentEditor처럼 바깥 key가 없는 경로에서도
  재시도가 동작한다. 성공 유예 8초 안에 에러가 없으면 예산 회수 (늦은 무관 에러는
  자동 재시도 안 함). 에러 화면에 component stack 펼침 + 콘솔 미러를 둬서
  다음 크래시부터 발생 컴포넌트가 바로 보이게 했다.

## D73 C7n xlsx/docx 첨부는 ppt와 같은 미리보기 + 드래그 이동 (2026-11-19)
- 배경: docx·xlsx 첨부는 옮길 수 없고 칩이 너무 작다는 사용자 보고.
  원인은 (1) 작은 뱃지 칩만 표시, (2) PUT /embed/pos가 pptx 전용이라 이동 불가.
- 결정(1): xlsx/docx 앵커분도 ppt와 같은 96x48 미리보기 이미지로 표시한다
  (lib 자리가 작거나 없어도 고정 크기, 가운데 정렬, 드래그 가능).
- 결정(2): 서버에 moveXlsxEmbed/moveDocxEmbed를 추가하고 PUT /embed/pos를
  3종 호스트로 확장한다 (xlsx 셀 / docx 블록, dirty_room·view_only 가드 동일).
  docx는 텍스트 우선 매칭 (서버 disk 블록 인덱스와 클라이언트 lib 문단 순서가
  다를 수 있어 텍스트 힌트가 정합성을 보장한다).
- 결정(3): docx resolveExtraPos는 보이는 문단만 본다 (deep collect + 비제로 rect).
  lib는 rect 0인 측정용 <p>를 섞어 두어 flat query로는 앵커를 못 잡는다.
- C7d-1 유지: 위치를 모르는 첨부는 그리지 않는다 (폴백 없음).
- 검증: D26(xlsx 드래그→디스크 DRAW 변경) + D27(docx 드래그→w:object 이동)
  green (양 브라우저). 회귀: D22/D23/D24(칩→img), D18(드래그 시작점),
  P2(존재 단언), E1-docx(허용오차 5px) 갱신 후 green.
- 알려진 이슈(범위 밖): lib 프레임이 없는 fresh 삽입은 새로고침 전까지
  오버레이 img만 보이고 lib 네이티브는 안 보인다 (C7 배경 병합 설계).
  E1-cover-long/E2류(앵커 없는 직접 zip 삽입)는 C7d-1과 충돌 — 별도 트랙에서
  다룰 것 (C7n 범위 밖).

## D74 C7n-resize xlsx 모서리 드래그 크기 조절 (2026-11-20)
- 배경: xlsx 첨부는 이동만 되고 크기 조절이 안 됐다 (모서리 핸들 없음).
- 결정(1): 선택된 xlsx 미리보기에 모서리 리사이즈 핸들을 둔다 (docx/pptx 제외).
  드롭 지점을 to 셀로 바꿔 PUT /embed/pos {toCol,toRow}만 보낸다 (from은 서버 유지).
- 결정(2): xlsx 미리보기를 앵커 크기대로 렌더한다 (pos.w/h 셀 수 × 실측 셀 크기,
  최소 96x48). 고정 96x48 대신 리사이즈 결과가 바로 보인다. 배치는 좌상단 앵커
  기준 (W==pos.w이면 기존 중앙 배치와 같은 위치).
- 결정(3): moveXlsxEmbed는 to만 오면 자리를 유지하고 to만 바꾼다
  (w/h pos 반환). to<=from이면 400 bad_pos.
- 검증: D28 green (양 브라우저, [2,12,3,15]→[2,12,6,18], 박스 96x60→256x120).
  단위 moveXlsx resize 2건 포함 7건 green. 회귀 D26/D27 green (chromium).
- 테스트 수정: D28 화면 단언은 before 박스 대비 증가로, 디스크 단언은
  toCol/toRow 증가 폴링으로 바꿨다 (고정 96*48·형태만 단언은 앵커 크기 렌더에서
  vacuous — 초기 96x60이 바로 통과하고 디스크 반영을 안 기다린다).
- 남음: D22/D23/D24·D18·P2·E1-docx·K-dbl-xlsx 회귀.

## D75 C7n-resize E1 회귀 복구 (2026-11-20)
- 배경: C7n-resize가 오버레이를 앵커 좌상단 배치 + posMap 96x48 floor로 바꿔
  E1-xlsx-pic(라벨 중앙 16px 어긋) · E1-xlsx-cover-short(카드 96 > 박스 74.875) red.
  red 원문: c5-3 양 브라우저 20 failed 중 해당 4건 (나머지는 C7d-1 문서화 베이스 실패).
- 결정: posMap은 lib 실측 그대로 둔다 (라벨 중앙·커버 폭 계약).
  96x48 최소 렌더와 중앙 배치는 XlsxDocxImgEntry 표시 시점에 적용한다.
  리사이즈 프리뷰 델타도 표시 기준에서 계산 (드래그 시작 점프 방지).
- 검증: E1-pic·E1-cover-short green (양 브라우저), D24·D28 green 유지 (chromium).
- 범위 밖 (손대지 않음): E1-xlsx-cover-long·E2류 8건 — 앵커 없는 직접 zip 삽입이
  C7d-1과 충돌하는 문서화 베이스 실패 (D73과 동일).

## D76 탐색기 파일 전환 즉시 선택 + office 본문 fetch 생략 (2026-11-21)
- 배경: 파일 A를 연 뒤 B를 누르면 한참 뒤에 열리고, 그동안 반응이 없어 보였다.
- 원인 3건: (1) `GET /api/files/경로` 전체 base64 응답이 올 때까지
  `setSelectedFile`을 안 해서 행 하이라이트·미리보기가 그대로였다 (U4 red로 확정).
  (2) office는 `file.content`를 안 쓰는데(`FilePreview`→`DocumentPreview`가
  `?raw=true`로 다시 받음) 매 클릭마다 전체를 base64로 내려받았다 — 2중 다운로드.
  (3) 마운트 후 lib 파싱 + collab 참가까지 추가 대기.
- 결정: 클릭 즉시 행 info로 `setSelectedFile` (피드백) + office는 content fetch
  생략 (path 기반 렌더). 텍스트 등은 기존 fetch 유지하되 시퀀스 가드로
  늦은 응답이 최신 선택을 덮지 않게 한다. `onFileSelect` 호출 시점은 유지
  (office 즉시 1회 / 텍스트 fetch 후 1회).
- 검증: U4 red→green (chromium, 5초 지연 하에서도 2초 내 행+헤더 전환).
  회귀 U1~U3 green. tsc clean.
- red 원문: U4 `bg-blue-500` 2초 poll 실패 (`run-u4red.txt`).

## D77 조회모드 xlsx/docx lib 리본 숨김 (2026-11-21)
- 배경: 조회모드에서 xlsx/docx lib 리본 전체가 보였다 (pptx는 숨김).
  코드는 예전부터 조회 표시였으나(xlsx e3e227e7의 "Insert/첨부 진입점" —
  첨부탭은 조회에 숨겨져 근거 소멸), 사용자는 숨겨진 상태를 정상으로 본다.
- 결정: pptx와 동일하게 `showToolbar={editing || narrowViewport}`로 통일
  (모바일은 시트 이동용으로 유지). docx `WordEditor` + xlsx `SpreadsheetEditor`.
- 검증: U5 red→green (chromium, 조회 숨김 + 편집탭 표시).
  회귀 U1~U4 green. tsc clean.
- red 원문: U5 `office-ui-ribbon` visible 2초 poll 실패.
## D78 F1-5 HTML 미리보기 화면/소스 탭 (2026-11-21)
- 배경: html은 텍스트로만 보여서 렌더 결과를 볼 수 없었다.
- 결정: `[화면]/[소스]` 탭 (기본 화면). 화면은 `/api/html-view` iframe,
  `sandbox="allow-scripts allow-forms allow-popups"`에서
  `allow-same-origin` 제외 (앱 API 같은 출처 호출 차단).
  소스는 기존 텍스트 뷰어. 탭 기억은 `localStorage html-preview-tab`.
  상대 리소스는 `<base href="/api/html-view/asset/...">`로 해결됨을 확인
  (서버 수정 없음 — 0단계에서 base 주입 + 에셋 라우트 동작 확인).
- 검증: H5 red→green. red 초반은 테스트 하네스 문제였고(행 탐색·에셋 경로),
  진짜 red는 iframe 부재였다. 회귀: xlsx 미리보기에 탭 없음.
  tsc clean.

## D79 F1-3 채팅 큐 전체보기 (2026-11-21)
- 배경: 큐 행은 truncate 한 줄이라 전문을 볼 방법이 없었다.
- 결정: 목록 위 미리보기 영역 (hover=일시, click=고정·다시 클릭 해제, Escape 해제).
  행 버튼은 전파 차단. 고정 항목 삭제 시 자동 닫힘.
  sending 행·접힌 칩 hover에도 같은 미리보기 (접힌 칩 클릭은 기존 펼치기 유지).
- 검증: Q3 red→green (chromium). 회귀: 큐 e2e 신설이라 기존 영향 없음.
  tsc clean.
- red 원문: `queue-preview` testid 부재 (hover 후 5초 poll 실패).
- 주의: e2e에서 일시정지 고정이 필요했다 — 리로드 시 마운트 효과가
  localStorage 미러로 paused를 풀어 자동 발송되므로, 테스트는 localStorage에
  `queue-paused:<id>=1`을 먼저 박는다 (제품 동작이 아니라 테스트 하네스).

## D80 F1-4 세션 상태 파비콘 (2026-11-21)
- 배경: 탭 아이콘이 항상 기본이라 작업 중·승인 대기를 탭만 보고 알 수 없었다.
- 결정: `useFaviconStatus` 훅 — 헤더 배지와 같은 판정
  (승인 대기 > 작업 중 > 취소 > 평소)을 같은 값으로 받아 data URL로 교체.
  타이머·점멸·폴링 없음 (상태 바뀔 때만 교체, 언마운트 시 복원).
  `/edit/*`는 SessionDetailHeader를 안 쓰므로 기본 유지 (범위 제외).
- 검증: 단위 8건 green (매핑+우선순위+색 토큰+script 부재).
  e2e F4 red→green (chromium, /api/session-status 목으로 4상태 순환 + 이탈 복원).
  회귀: U1~U4 영향 없음 (헤더 이외 호출 없음). tsc clean.
- red 원문: 단위 import 실패 (모듈 부재) + e2e 훅 제거 시 working에서 href 불변.
- 주의: `isCancelledBadge`는 메시지가 있어야 참이라 e2e에서 한 번 전송이
  필요하다. e2e에 유효 모델이 있어 실제 전송·완료까지 기다린다.

## D81 F1-1 모델 새로고침 + 없어진 모델 (2026-11-21)
- 배경: 모델 목록 새로고침 수단이 없고, 없어진 모델이 조용히 사라졌다.
- 결정(1): 헤더 새로고침 버튼 (진행 중 스피너, 중복 클릭 무시).
  커스텀 provider 전부에 refresh 호출, 실패는 토스트 후 계속.
- 결정(2): 성공할 때마다 provider별 모델 id 스냅샷을 서버 설정에 저장
  (`modelSnapshots`, shared 스키마 + backend 검증 통과).
  스냅샷은 합집합으로 누적한다 (덮어쓰면 제거 판정이 증발한다).
- 결정(3): 스냅샷에는 있는데 업스트림에 없는 모델은 회색 행 + `--` +
  "제공 중지" 배지, 선택 불가. refresh 응답에 `models: ids`를 추가했다
  (config에는 추가만 되므로 제거 감지에 필요).
- 결정(4): 없어진 행만 삭제 가능. 커스텀은 config에서 models 항목 삭제
  (PUT 전체 content), 카탈로그는 스냅샷에서만 삭제. 사용 중이면 2단계 확인.
- 결정(5): 사용 중/기본값 모델이 제공 중지 행에 있거나 목록에 없으면
  맨 위에 경고 (resolveUsableModel과 같은 판정 기준).
- 검증: 단위 4건 green + e2e F1 red→green (chromium, stub /models +
  DB 직접 provider 등록 — HTTP 등록은 opencode를 재시작시켜 e2e가 깨진다).
  회귀: U1~U4·H5·Q3·F4 green 유지. tsc clean.
- red 원문: 단위 import 실패 + e2e refresh 버튼 부재 + removed 행 부재.

## D82 F1-2 검색 3단계 펼침 (2026-11-21)
- 배경: 검색 결과가 낱개 메시지 나열이라 턴 맥락이 안 보였다.
  검색어가 응답에만 있으면 어떤 턴인지 알 수 없었다.
- 결정(1): backend `attachTurnRefs` — hit마다 `turnUser`(턴 주인)와
  `turnLast`(마지막 assistant 응답)를 붙인다 (user→다음 user 경계,
  turnSelection과 같은 규칙). `/messages`와 recall에 연결.
- 결정(2): `shared/src/lib/searchTurns.ts` — 턴 그룹화 공용 구현
  (`groupSearchHits`, `isResponseHit`). 단위 4건 green.
- 결정(3): `SessionJumpDialog` 3단계 — 0단계 사용자 행만
  (+응답에서 일치 배지), 1단계 마지막 응답 펼침 (`turnLast`, 서버 조회
  없음), 2단계 `/messages/expand` 1회 + 턴 캐시 (`detailCache`).
- 결정(4): 상세는 사용자 메시지부터 다음 사용자 전까지 자른다
  (히트 최소 turnIndex가 아니라 `turnUser` 기준 — 응답에만 일치해도
  사용자 행이 상세에 포함된다).
- 검증: 단위 4건 green + e2e F2 red→green (chromium+msedge).
  tsc clean, eslint 0 errors (기존 exhaustive-deps warning 3 유지),
  encoding clean.
- red 원문: `jump-turn-row` 30초 미노출 + "No messages found".
  trace: GET#1 `hits:1` (turnUser/turnLast 포함) → reindex `indexed:0` →
  GET#2 `hits:[]`. 원인: 다이얼로그 진입 reindex의
  `syncSessionMessages` (`DELETE NOT IN oc.message`)가 하네스 시드를
  지웠다. 서버 응답 시점에는 정상이었고 프론트 매핑도 정상이었다.
- 주의: e2e는 reindex를 먼저 round-trip drain한 뒤 시드한다 (같은 세션은
  60초 fresh라 재실행 없음). 제품 코드는 그대로 둔다. node 호환 sqlite
  환경에서 reindex가 실패할 수 있어 하네스가 FTS에 직접 INSERT한다.
  reindex 실패 자체는 이번에 고치지 않음 (게이트와 엮이면 D82에 근거).

## D83 검색/출력의 사용자 채팅을 턴 트리로 표시 (2026-11-30)
- 결정(1): 채팅 검색 결과와 선택 출력(md/txt/html/pdf)은 사용자 메시지를
  루트로 두고 그 아래 assistant 응답을 `├ / └` 트리로 붙인다. 메시지가
  섞여 전부 납작하게 나열되던 문제를 제거한다.
- 결정(2): 트리 경계는 D82의 `groupSearchHits` 규칙(사용자 → 다음 사용자
  전까지, 세션별)을 재사용한다. 신규 공용 함수 `groupExportTurns`,
  `buildTurnTreeText`를 `shared/src/lib/searchTurns.ts`에 두고 검색 화면과
  출력 포맷이 함께 쓴다.
- 결정(3): 검색 화면에서 사용자 히트는 접힌 상태로 두고, 같은 턴의 assistant
  히트는 들여쓴 자식 행으로만 보여준다. 행을 열면 `/messages/expand`로 그 턴
  전체를 불러와 같은 트리 모양으로 펼친다. 체크박스는 기존 턴 선택 규칙을 유지한다.
- red 원문: `TypeError: (0 , groupExportTurns) is not a function` —
  `test/lib/search-turns.test.ts` 3건 실패(5 passed, 3 failed).
- 검증: 해당 테스트 7건 green, frontend tsc clean, eslint 신규 0
  (기존 Search.tsx any/empty-block 등은 유지), encoding strict clean.

## D84 Go to message 전체 목록도 턴 트리로 (2026-11-30)
- 배경: 사용자가 지목한 것은 전역 `/search`가 아니라 채팅의
  `Search / Go to message` 다이얼로그였다. D82의 검색 결과만 트리이고,
  검색어가 없는 전체 목록은 여전히 메시지가 전부 평면으로 나왔다.
- 결정(1): 검색어 없는 목록도 사용자 메시지를 루트로, 같은 턴의 assistant를
  `├ / └` 자식 행으로 표시한다. 사용자 행 클릭은 펼침/접기로 바꾸고,
  실제 이동은 펼친 영역의 `이동` 버튼이 담당한다. 범위 선택 모드에서는
  기존처럼 클릭이 범위 지점이 된다.
- 결정(2): 추가 네트워크 로드는 하지 않는다. 이미 받아둔 `/list`의 role·preview만
  사용하고, 펼침 시 `/messages/expand`를 호출하지 않는다. 검색어 입력 시의
  3단계 로딩(D82)은 그대로 유지한다.
- 결정(3): 공용 `groupTurnItems`를 `shared/src/lib/searchTurns.ts`에 추가해
  전체 목록과 출력 트리가 같은 경계 규칙을 쓰게 한다. `groupExportTurns`는
  이 함수를 감싸도록 정리했다.
- red 원문: `TypeError: (0 , groupTurnItems) is not a function` —
  `test/lib/search-turns.test.ts` 2건 실패(7 passed, 2 failed).
- 검증: 해당 테스트 9건 green, frontend tsc clean, eslint 0 problems,
  encoding strict clean.

## D85 Go to message 사용자 질문 펼침 상세 (2026-11-30)
- 배경: D84는 preview만 보여줘서 질문/답변이 잘렸고 한 번에 한 행만 열렸다.
  사용자가 요청한 형태는 `사용자 질문 전체 → ㄴ load all... → ㄴ 마지막 답변 전체`이며
  여러 행을 동시에 열 수 있어야 한다.
- 결정(1): D84 결정(2)의 "펼침 시 로드 없음"을 대체한다. 사용자 질문 클릭 시
  `/messages/expand`를 **그 턴당 1회만** 호출하고 `entryTurnCache`에 캐시한다.
  캐시가 있으면 재클릭·재개방에 재요청하지 않는다 (로딩 중 ref 가드 포함).
- 결정(2): 공용 `sliceTurnRows(rows, userMessageId)`로 사용자 메시지부터 다음
  사용자 전까지 자른다. 루트에는 질문 전체, 자식에는 `load all...` 토글과
  마지막 assistant 응답 전체를 보여준다. `load all...`은 추가 fetch 없이
  캐시된 턴 전체를 `├ / └`로 펼친다.
- 결정(3): 펼침 상태를 단일 키에서 `Set`으로 바꿔 여러 사용자 턴을 동시에 열 수
  있게 한다. 범위 선택 모드의 클릭 동작과 `이동` 버튼은 유지한다.
- red 원문: `TypeError: (0 , sliceTurnRows) is not a function` —
  `test/lib/search-turns.test.ts` 2건 실패(9 passed, 2 failed).
- 검증: 해당 테스트 11건 green, frontend tsc clean, eslint 0 problems,
  encoding strict clean.

## D86 행 클릭은 이동하지 않고 각 행에 이동 버튼 (2026-11-30)
- 결정(1): Go to message 목록의 행 클릭은 이동을 일으키지 않는다. 일반 모드에서
  사용자 행은 펼침/접기만 하고, 그 외 행은 아무 동작도 하지 않는다. 범위 선택
  모드에서는 기존처럼 시작·종료 지점으로만 쓰인다.
- 결정(2): 모든 목록 행(전체 목록의 사용자·assistant, 검색 결과의 턴 행)에
  `이동` 버튼을 직접 단다. 버튼 클릭만 `onJump`를 호출하고 행 클릭으로는
  전파되지 않게 stopPropagation한다. 펼친 영역의 중복 이동 버튼은 제거했다.
- 검증: frontend tsc clean, eslint 0 problems, encoding strict clean.
  UI 동작만 바뀌어 신규 단위 테스트는 없음.

## D87 Go to message 행을 헤더/본문으로 분리 (2026-11-30)
- 결정(1): 한 줄에 메타·본문·버튼이 몰리던 행을 헤더와 본문으로 나눈다.
  헤더에는 누구인지(You/Asst), 일시, `이동` 버튼을 두고, 본문은 아래에
  최대 두 줄로 표시한다. 선택 체크박스는 헤더 왼쪽에 유지한다.
- 결정(2): 다이얼로그 폭을 `max-w-lg`에서 `max-w-2xl`로 넓히고 행 패딩을
  `px-2 py-1.5` → `px-3 py-2`로 늘려 행이 좁아 보이던 문제를 해소한다.
- 결정(3): 펼친 사용자 질문은 본문 영역에서 스크롤 가능한 전체 텍스트로 보여주고,
  접힌 행은 `line-clamp-2`로 두 줄만 노출한다. 검색 턴 행의 `응답에서 일치`
  배지는 헤더에 남긴다.
- 검증: frontend tsc clean, eslint 0 problems, encoding strict clean.
  UI 레이아웃만 바뀌어 신규 단위 테스트는 없음.

## D88 load all은 본문을 교체하고 마지막 답변 행 제거 (2026-11-30)
- 결정(1): `ㄴ 마지막 답변 전체` 행을 없앤다. 마지막 응답만 따로 노출하면
  중간 응답이 사라진 것처럼 보이고 항목이 중복되기 때문이다.
- 결정(2): `load all...`은 아래에 트리를 덧붙이지 않는다. 누르면 헤더는 그대로
  두고 **본문 영역 자체**를 캐시된 턴 전체(사용자 + 중간 + 마지막)로 교체한다.
  다시 누르면 `전체 닫기`로 요약 본문으로 돌아간다.
- 결정(3): 전체보기 안에서는 각 메시지를 `You/Asst #turnIndex` 라벨과 본문으로
  단순 나열해 중간 메시지가 빠지지 않음을 보장한다. 추가 fetch는 없다.
- 검증: frontend tsc clean, eslint 0 problems, encoding strict clean.
  UI 레이아웃만 바뀌어 신규 단위 테스트는 없음.

## D89 전체보기 본문 카드 정리 (2026-11-30)
- 결정(1): D88의 전체보기가 메시지를 한 줄씩 쏟아내 보기 어려웠다. 검색 화면의
  펼침과 같은 형태로, 메시지마다 별도 카드를 두고 헤더(`You/Asst #turnIndex`)와
  본문을 분리한다.
- 결정(2): 사용자 메시지는 강조 카드, assistant 응답은 들여쓴 카드에 `├ / └`를
  붙여 턴 구조를 유지한다. 전체보기 영역은 `max-h-72` 스크롤로 길이를 제한한다.
- 결정(3): 헤더/요약 본문 2줄 구조(D87)와 `load all` 본문 교체(D88)는 그대로 유지한다.
- 검증: frontend tsc clean, eslint 0 problems, encoding strict clean.
  UI 레이아웃만 바뀌어 신규 단위 테스트는 없음.

## D90 Go to message 표현 계층 단일화 (2026-11-30)
- 결정(1): `TurnRow`와 `JumpRow`가 각각 구현하던 행 셸을 공통 `JumpRowShell`로
  합쳤다. 상태·쿼리·핸들러(`toggleTurn`, `loadTurnDetail`, `loadEntryTurn`,
  캐시/removeQueries)는 건드리지 않고 마크업과 클래스만 바꿨다.
- 결정(2): 헤더는 체크박스·역할 배지·메타·`이동` 버튼만 두고, 본문은 `text-sm`
  한 단계로 통일했다. `#번호`와 `text-[10px]/[11px]` 혼합, `text-blue-500` 같은
  고정색을 제거하고 디자인 토큰(`primary`, `muted`, `accent`, `border`)만 쓴다.
  죽은 `nested`/`last` prop도 제거했다.
- 결정(3): 트리는 문자 기호(`├`, `└`) 대신 `ml-5 border-l border-border pl-4`
  하나로 통일했다. 행 전체를 `role=button`, `tabIndex=0`, Enter/Space 처리로
  키보드에서 열 수 있게 하고, 체크박스·`이동`·상세 버튼은 전파를 막는다.
- 결정(4): 툴바는 검색창 전체 폭 → 상태/액션 한 줄로 정리했고, 선택이 없으면
  `선택 해제`/선택 출력을 숨긴다. 안내 문구는 범위 선택 버튼의 title로 옮겼다.
  로딩은 작은 스피너 + 한국어 문구로, `(empty)`는 `(빈 메시지)`로 통일했다.
- 결정(5): 기존 e2e가 쓰는 `jump-turn-row`, `jump-turn-last`,
  `jump-turn-detail-btn`, `jump-row-move`, `응답에서 일치`, `이동`은 유지했다.
- 검증: frontend tsc clean, eslint 0 problems, encoding strict clean,
  playwright `--list` 492건 파싱 확인(실제 e2e 미실행).

## D91 Go to message 화면 면 정리와 라벨 확정 (2026-11-30)
- 결정(1): D90의 배지(`질문`/`답변`)는 `사용자`(굵게) / `AI`(연하게) 텍스트로
  바꾼다. 턴 번호(`#N`)는 사용자에게 의미가 없어 전부 제거한다.
- 결정(2): `DialogContent`에 `p-0 gap-0 overflow-hidden`을 적용하고 헤더·툴바·목록을
  border로만 나눈다. 툴바는 `h-10` 한 줄, 상태는 왼쪽·버튼은 오른쪽, 선택이 없으면
  `선택 해제`/내보내기를 숨긴다.
- 결정(3): AI 답변과 상세는 `ml-3 border-l-2 border-border pl-3`로 묶고, 질문 사이는
  `border-b border-border/60`로 구분한다. 트리는 기본 세로선 하나만 쓴다.
- 결정(4): 행의 키보드 핸들러에 `e.target !== e.currentTarget` 가드를 넣어 체크박스나
  `이동` 버튼에 포커스가 있을 때 Enter로 행이 열리지 않게 한다.
- 결정(5): 빈 문구는 `내용 없음`, 응답 전용 히트 배지는 `답변에서 일치`로 확정하고
  `session-jump.spec.ts`의 텍스트 의존 선택자를 함께 갱신했다. `data-testid`와
  `data-turn-key`는 그대로 유지한다.
- 검증: frontend tsc clean, eslint 0 problems, encoding strict clean,
  playwright `--list` 492건 파싱 확인(실제 e2e 미실행).

## D92 턴 묶음 테두리와 개별 답변 체크 복원 (2026-11-30)
- 결정(1): D91의 질문 사이 구분선 대신, 원본 질문 행과 펼쳐진 AI/상세 영역을
  `rounded-md border border-border/60 p-1` 하나로 묶는다. 목록은 `space-y-2`로
  간격을 둔다. 펼친 영역은 `ml-4 border-l-2 border-border pl-4`로 한 번 더 들여써
  원본 행과 구분한다.
- 결정(2): 전체 불러오기와 상세의 각 `MessageBlock`에 체크박스를 복원한다.
  `selectedIds`/`toggleSelect`를 그대로 사용해 사용자·AI 메시지 각각 선택할 수
  있고, 선택 출력(내보내기)에 그대로 반영된다.
- 결정(3): 검색 모드의 `AI · 마지막 답변` 블록에도 `turnLast.messageId` 기준
  체크박스를 둔다. 턴 전체 체크는 기존처럼 유지하며, 개별 해제도 가능하다.
- 결정(4): 상태·쿼리·캐시·핸들러 로직은 바꾸지 않고 프롭과 마크업만 추가했다.
- 검증: frontend tsc clean, eslint 0 problems, encoding strict clean,
  playwright `--list` 492건 파싱 확인(실제 e2e 미실행).

## D93 사용자 질문 중복 표시 제거 (2026-11-30)
- 결정(1): D92에서 전체 불러오기/상세 목록에 사용자 메시지 카드가 같이 나와
  원본 질문 행과 두 번 보였다. 전체보기·상세 목록에서는 `role === 'user'` 행을
  제외하고 AI 답변만 `MessageBlock`으로 렌더한다.
- 결정(2): 질문 전체는 원본 행의 본문 영역에만 둔다. 펼쳤을 때 `fullUserText`로
  교체하고 `max-h-24 overflow-y-auto`로 길이를 제한해 아래 목록과 시각적으로
  겹치지 않게 한다.
- 결정(3): `전체 불러오기 (N)`의 N도 사용자 행을 뺀 AI 답변 수로 표시한다.
  답변이 없으면 `AI 답변이 없습니다`를 보여준다.
- 검증: frontend tsc clean, eslint 0 problems, encoding strict clean.

## D94 첫 펼침에 마지막 답변 표시 + 단일 들여쓰기 (2026-11-30)
- 결정(1): 전체 목록에서 사용자 행을 처음 클릭하면 질문 전체(원본 행 본문)와
  함께 캐시된 마지막 AI 답변을 바로 보여준다. `전체 불러오기`를 누르면 같은
  영역이 중간 답변을 포함한 전체 AI 답변 목록으로 교체된다.
- 결정(2): D92의 이중 들여쓰기를 제거한다. 부모 영역만 `ml-4 border-l-2
  border-border pl-4`를 갖고, `MessageBlock`은 자기 자신을 다시 들여쓰지 않는다.
  검색 모드의 상세 목록도 같은 규칙을 쓴다.
- 결정(3): 답변 카드마다 체크박스를 유지해 출력 선택이 가능하다. 로딩 중에는
  같은 자리에 `전체 불러오는 중…`을 표시한다.
- 검증: frontend tsc clean, eslint 0 problems, encoding strict clean.

## D95 답변 카드별 개별 스크롤 (2026-11-30)
- 결정(1): 여러 답변을 감싼 컨테이너 하나에 스크롤을 두면 어느 답변이 잘렸는지
  구분이 어려웠다. 컨테이너의 `max-h-*/overflow-y-auto`를 제거하고, 각 답변
  본문에 `h-24 overflow-y-auto`를 둬서 카드마다 고정 높이와 자체 스크롤을 갖게 한다.
- 결정(2): 검색 모드의 `AI · 마지막 답변` 카드도 같은 높이/스크롤을 적용한다.
  전체 불러오기와 상세 목록의 세로선·체크박스·선택 동작은 그대로 유지한다.
- 검증: frontend tsc clean, eslint 0 problems, encoding strict clean.

## D96 단일 답변 버튼 은닉과 출력 포맷 원복 (2026-11-30)
- 결정(1): AI 답변이 1개면 마지막 답변이 곧 전체이므로 `전체 불러오기` 버튼을
  숨긴다. 로딩 중이거나 답변이 2개 이상일 때만 버튼을 보여준다.
- 결정(2): D83에서 `sessionExport.ts`까지 턴 트리로 바꾼 것을 되돌린다.
  md/txt/html/pdf 출력은 원래 화면처럼 메시지별 섹션(`You`/모델명 + 시간 + 본문)을
  납작하게 나열한다. 검색/이동 화면의 트리 표시는 그대로 유지한다.
- 결정(3): 공용 `groupExportTurns`/`buildTurnTreeText`는 검색 화면의 Recalls
  블록에서 계속 사용하므로 삭제하지 않는다. PDF용 `<script>` 닫는 태그는 문자열
  분리로 표현해 eslint 경고도 제거했다.
- 검증: frontend tsc clean, eslint 0 problems, encoding strict clean.

## D97 AI 답변 카드 메타/이동 추가와 높이 가변화 (2026-11-30)
- 결정(1): `MessageBlock`에 `created`/`onMove`를 추가해 AI 답변마다 시간과
  `이동` 버튼을 표시한다. 전체 불러오기·상세의 각 답변은 `row.ts`와
  `onJump(row.messageId)`를 그대로 사용한다.
- 결정(2): 검색 모드의 `AI · 마지막 답변`도 같은 헤더 구성을 따르고, 턴의
  `created`와 `turnLast.messageId`로 시간·이동을 채운다.
- 결정(3): D95의 `h-24` 고정 높이를 `max-h-24`로 바꿔 짧은 답변은 짧게 보이고,
  긴 답변만 카드 안에서 스크롤된다.
- 검증: frontend tsc clean, eslint 0 problems, encoding strict clean.

## D99 AI 답변 앞 공백 제거 (2026-11-30)
- 결정(1): AI 답변 본문이 앞줄 개행으로 시작해 카드마다 빈 줄이 보였다.
  `MessageBlock`과 검색 모드의 `AI · 마지막 답변` 본문에 `trim()`을 적용해
  맨 위 공백을 제거한다. 내용이 공백뿐이면 `내용 없음`/`아직 답변이 없습니다`를 보여준다.
- 검증: frontend tsc clean, eslint 0 problems, encoding strict clean.

## D100 범위 선택 끝 포함과 AI 답변 선택 (2026-11-30)
- 결정(1): 범위 선택이 끝 행만 더하고 끝 사용자 턴의 답변을 놓쳤다. 공용
  `idsInRangeWithTurns(ids, roles, from, to)`를 추가해 양 끝이 사용자면 그 턴
  전체를, AI면 속한 턴의 사용자부터 끝까지 포함한다. 역방향 선택도 정렬된
  순서로 같은 결과를 낸다.
- 결정(2): `handleRowClick`이 이 헬퍼를 사용한다. 턴 단위 범위 선택
  (`handleTurnRowClick`)도 기존처럼 턴 전체를 유지한다.
- 결정(3): AI 답변 카드(`MessageBlock`)와 검색 모드의 `AI · 마지막 답변` 카드를
  클릭 가능하게 만들어 범위 선택의 시작/끝 지점으로 쓸 수 있게 했다. 체크박스·
  `이동` 버튼은 `stopPropagation`으로 카드 클릭과 분리된다.
- red 원문: `TypeError: (0 , idsInRangeWithTurns) is not a function` —
  `test/lib/search-turns.test.ts` 3건 실패(11 passed, 3 failed).
- 검증: 해당 테스트 14건 green, frontend tsc clean, eslint 0 problems,
  encoding strict clean.

## D101 사용자 행 순번 표시 (2026-11-30)
- 결정(1): 전체 목록은 `entryItems`에서, 검색 결과는 사용자 히트를 가진 턴에서
  사용자 메시지 순번을 매겨 `사용자 #N` 형태로 헤더에 표시한다. AI 행은 `AI`로 유지한다.
- 결정(2): `응답에서 일치`처럼 사용자 히트가 없는 검색 턴은 순번을 붙이지 않는다.
  순번은 화면 표시용이며 선택·이동·범위 선택 동작에는 영향을 주지 않는다.
- 검증: frontend tsc clean, eslint 0 problems, encoding strict clean.

## D102 opencode retry 상태 표시 (2026-12-06)
- 실측 원문: opencode v1의 `session.status` payload는
  `{ type: "retry", attempt, message, next }`이며, 무료 한도 소진 시
  `message`는 `Free usage exceeded, add credits https://opencode.ai/zen` 형태다.
  PR #46994/#49195에서 v1은 재시도를 멈추고 Go upsell status를 남긴다.
- 결정(1): 백엔드는 retry를 세션별 메모리 저장(`lib/retry-store.ts`)에 보관하고
  `/api/events` snapshot과 `session.retry` 이벤트로 프론트에 전달한다. busy는 유지하고
  idle/error에서 비운다. 폴링은 추가하지 않는다.
- 결정(2): 프론트는 주황 배너로 "오늘의 무료 한도를 소진했습니다. HH:MM에
  초기화될 예정입니다"(날짜가 다르면 "내일 HH:MM")와 원문 message, `재시도 #N`,
  [중단] 버튼, 다른 모델 안내를 표시한다. 카운트다운은 두지 않는다.
- 결정(3): 공식은 카운트다운만 표시하지만 우리는 초기화 **예정 시각**을 표시한다.
  `next`는 retry-after 기반이라 실제 초기화 시각과 다를 수 있다.
- red 원문: `Cannot find module '../src/lib/retryBanner'` / `Cannot find module
  '../src/services/session-events'` — 테스트 3건+2건 실패 후 구현.
- 결정(4): v2(2.0 브랜치)는 `session.status` 대신 `message.part.updated`의
  `type:"retry"` part(`attempt`, `error`, `time.created`)로 온다. `retry-after`/
  `retry-after-ms` 헤더로 `next`를 계산해 동일한 배너 경로로 합친다. v1 payload와
  함께 지원하며 idle에서 둘 다 비운다.
- 결정(5): 배너는 한 줄 요약(`원인 — HH:MM 재시도/초기화 · 다른 모델 추천 (#N)`)만
  표시하고 긴 원문은 `title` 툴팁으로 옮긴다. 오류 원문은 대부분 길어 화면을
  가리므로 짧은 라벨(연결 끊김/요청 제한/무료 한도 소진)로 분류한다.
- 검증: 관련 테스트 19건 green, frontend tsc clean, 신규 eslint 0.

## D103 API 문서 수정 기록 주석 (2026-12-09)
- 결정: collab API로 문서를 수정하면 `AI #N: <도구> <요약>` 형식의 주석을 문서에 남긴다.
  N은 문서 안 기존 `AI #N` 주석의 최댓값+1이라 순서가 유지된다.
- DOCX는 `python-docx` comments, XLSX는 셀 코멘트(openpyxl)로 기록하고 저장은
  기존 collab save 경로를 그대로 탄다 (외부 변경 배너 없음).
- PPTX는 `python-pptx`가 코멘트를 지원하지 않아 별도 텍스트 주석/COM 경로가 필요하다.
- 검증: office-mcp pytest 395건 green.
