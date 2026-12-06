import { useState, useMemo, useEffect, useRef, useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { retryKey } from "@/hooks/useServerEvents";
import { formatRetryBanner } from "@/lib/retryBanner";
import { useParams, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { getRepo } from "@/api/repos";
import { MessageThread, isMessageStreaming } from "@/components/message/MessageThread";
import { PromptInput } from "@/components/message/PromptInput";
import { ModelSelectDialog } from "@/components/model/ModelSelectDialog";
import { SessionDetailHeader } from "@/components/session/SessionDetailHeader";
import { SessionJumpDialog } from "@/components/session/SessionJumpDialog";
import { SessionMoreMenu } from "@/components/session/SessionMoreMenu";
import { buildSessionMarkdown, buildSessionText, buildSessionHtml, sessionFileName, downloadTextFile, printSessionPdf } from "@/lib/sessionExport";
import type { SessionExportFormat } from "@/lib/sessionExport";
import { SessionList } from "@/components/session/SessionList";
import { PermissionRequestCard } from "@/components/session/PermissionRequestCard";
import { QuestionRequestCard } from "@/components/session/QuestionRequestCard";
import { SessionFilePanel } from "@/components/file-browser/SessionFilePanel";
import { FileBrowserSheet } from "@/components/file-browser/FileBrowserSheet";
import { CommandsPanel } from "@/components/command/CommandsPanel";
import { PermissionRulesDialog } from "@/components/permission/PermissionRulesDialog";
import { useCommands } from "@/hooks/useCommands";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useSession, useSessions, useAbortSession, useUpdateSession, useOpenCodeClient, useMessages, usePollLastMessage, useEphemeralSessionSSE, useTruncateSession, useReconcileOrphanedStreams, useSessionStatusMap, useCreateSession, useSendPrompt, closeAllSessionSSE, isRecentlyAborted, hasActiveSend, isCancelledUntilNextSend, RECENT_MESSAGE_LIMIT, useRecentTotal, releaseMessageAnchors, reloadMissingPins, ensureMessageLoaded, loadOlderMessages, loadAllSessionMessages, messagesQueryKey, fetchMessageRank, dropBackfilledId } from "@/hooks/useOpenCode";
import { useQueuedChats, chatQueueKeys, useEnqueueQueuedChat, wasRecentlyRemoved } from "@/hooks/useChatQueue";
import { NavigationPanel } from "@/components/navigation/NavigationPanel";
import { ErrorBoundary } from "@/components/ui/error-boundary";
import { AddRepoDialog } from "@/components/repo/AddRepoDialog";
import { useBackendConnection } from "@/hooks/useOpencodeHealth";
import { OPENCODE_API_ENDPOINT, API_BASE_URL } from "@/config";
import { playCompletionTick } from "@/lib/sounds";
import { shouldPlaySound, shouldPush, sendPushNotification } from "@/lib/notifications";
import { useOverrideSource } from "@/hooks/useNotifyOverrides";
import { useSettings } from "@/hooks/useSettings";
import { useKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { useSettingsDialog } from "@/hooks/useSettingsDialog";
import { useQuestionRequests, useLoadPendingQuestions } from "@/hooks/useQuestionRequests";
import { usePermissionRequests, useLoadPendingPermissions, collectDescendantIDs } from "@/hooks/usePermissionRequests";
import { useAutoScroll } from "@/hooks/useAutoScroll";
import { useContextUsage, markSessionCompacted } from "@/hooks/useContextUsage";
import type { CommandWithScope } from "@/hooks/useCommands";
import { Loader2 } from "lucide-react";
import type { PermissionResponse, MessageWithParts, MessageListResponse } from "@/api/types";
import { useCommandRunsBySession } from "@/hooks/useCommandRuns";
import { showToast } from "@/lib/toast";
import { uploadFileWithProgress, isUploadInFlight, DuplicateUploadError } from "@/api/files";
import { UntrackedSuggestionBanner } from "@/components/UntrackedSuggestionBanner";
import { toWsPath, reposDirOf } from "@opencode-webui/shared/lib/repoPath";

interface InjectedFile {
  token: number;
  files: { name: string; path: string }[];
}

export function SessionDetail() {
  const { id, sessionId } = useParams<{ id: string; sessionId: string }>();
  const navigate = useNavigate();
  const repoId = parseInt(id || "0");
  const { preferences } = useSettings();
  // 알림 설정 소스 (백단 API 캐시 + 레거시 폴백). OS 토스트는 백단이 발송, 여기는 틱 소리만.
  const overrideSource = useOverrideSource();
  const messageContainerRef = useRef<HTMLDivElement>(null);
  // 로딩 스피너 조기 리턴 때문에 effect 시점에 컨테이너가 없을 수 있어서
  // 콜백 ref로 실제 노드를 추적하고 리스너 effect 의존성에 넣는다
  const [containerNode, setContainerNode] = useState<HTMLDivElement | null>(null);
  const setContainerRefs = useCallback((el: HTMLDivElement | null) => {
    messageContainerRef.current = el;
    setContainerNode(el);
  }, []);
  // 입력창 오버레이 높이: 메시지 하단 패딩 + 이전보기 바 위치 계산용
  const inputWrapRef = useRef<HTMLDivElement>(null);
  const [inputH, setInputH] = useState(120);
  useEffect(() => {
    const el = inputWrapRef.current;
    if (!el) return;
    setInputH(el.offsetHeight);
    const ro = new ResizeObserver(() => setInputH(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const queryClient = useQueryClient()
  const [modelDialogOpen, setModelDialogOpen] = useState(false);
  const [sessionsDialogOpen, setSessionsDialogOpen] = useState(false);
  const [jumpOpen, setJumpOpen] = useState(false);
  const [fileBrowserOpen, setFileBrowserOpen] = useState(false);
  const [fileBrowserFullscreenOpen, setFileBrowserFullscreenOpen] = useState(false);
  const [commandsOpen, setCommandsOpen] = useState(false);
  const [permissionRulesOpen, setPermissionRulesOpen] = useState(false);
  const [injectedCommand, setInjectedCommand] = useState<{ token: number; text: string; run?: boolean } | null>(null);
  const [injectedFile, setInjectedFile] = useState<InjectedFile | null>(null);
  const [injectedPrompt, setInjectedPrompt] = useState<{ token: number; text: string } | null>(null);
  useEffect(() => {
    if (!sessionId) return
    const key = `pendingPrompt:${sessionId}`
    const pending = sessionStorage.getItem(key)
    if (pending) {
      sessionStorage.removeItem(key)
      setInjectedPrompt({ token: Date.now(), text: pending })
    }
  }, [sessionId])
  const [hiddenAfterID, setHiddenAfterID] = useState<string | null>(null);
  const [highlightedMessageID, setHighlightedMessageID] = useState<string | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string | undefined>();
  // 탐색기(인라인 패널/전체창)에서 고른 파일 — 양쪽이 같은 파일을 보도록 공유한다.
  const [explorerSelectedPath, setExplorerSelectedPath] = useState<string | undefined>();
  const [globalUpload, setGlobalUpload] = useState<{ name: string; loaded: number; total: number; index: number; count: number } | null>(null);
  const [filePanelWidth, setFilePanelWidth] = useState(380);
  const [autoScrollOverride, setAutoScrollOverride] = useState<boolean | null>(null);
  const effectiveAutoScroll = autoScrollOverride ?? (preferences?.autoScroll ?? true);
  const splitContainerRef = useRef<HTMLDivElement>(null);

  const { data: repo, isLoading: repoLoading } = useQuery({
    queryKey: ["repo", repoId],
    queryFn: () => getRepo(repoId),
    enabled: !!repoId,
  });

  const opcodeUrl = OPENCODE_API_ENDPOINT;
  const openCodeClient = useOpenCodeClient(opcodeUrl, repo?.fullPath);

  const repoDirectory = repo?.fullPath;
  // repoId를 넘기면 백엔드 병합 API(현재 경로 + 루트 이동 전 별칭)로 가져온다.
  const { data: sessions } = useSessions(opcodeUrl, repoDirectory, { repoId: repoId || undefined });

  const descendantIDs = useMemo(
    () => sessionId && sessions ? collectDescendantIDs(sessions, sessionId) : [],
    [sessionId, sessions],
  );

  const sessionTitles = useMemo(() => {
    const map: Record<string, string> = {}
    for (const s of sessions ?? []) map[s.id] = s.title
    return map
  }, [sessions]);

  const { currentPermission, pendingCount, dismissPermission } = usePermissionRequests(sessionId, descendantIDs);
  const { currentQuestion, dismissQuestion } = useQuestionRequests(sessionId, descendantIDs);
  
  useLoadPendingPermissions(openCodeClient, sessionId, descendantIDs);
  useLoadPendingQuestions(openCodeClient, sessionId, descendantIDs);

  // 폴링은 최근 N개만 (전체 목록 폴링이 메모리 누수의 주범 — DB 직접 읽기, GB 전체 직렬화 없음).
  const { data: messages, isLoading: messagesLoading } = useMessages(opcodeUrl, sessionId, repoDirectory, RECENT_MESSAGE_LIMIT);
  const { data: queuedForBadge = [] } = useQueuedChats(sessionId ?? '')
  // 고정 개수만 보여준다: DOM에는 항상 최대 WINDOW_SIZE개 (메모리/DOM 절약).
  // - windowStart === null: 하단 고정(마지막 N개)
  // - 위로 스크롤하면 윈도우가 위로 이동(LOAD_STEP), 아래쪽 DOM은 해제
  // - 맨 아래 도달하면 하단 고정으로 복귀
  // 윈도우 이동 시 scrollHeight가 급변하므로 이동 전후 높이 차만큼
  // scrollTop을 보정해 시각 위치를 유지한다 (네이티브 앵커만으론 부족).
  const WINDOW_SIZE = 18;
  const LOAD_STEP = 6;
  const EDGE_PX = 80;
  const EXIT_PX = 220;
  const SHIFT_COOLDOWN_MS = 320;
  const [windowStart, setWindowStart] = useState<number | null>(null);
  const windowStartRef = useRef<number | null>(null);
  // 이전 이동이 커밋되기 전 중복 이동 방지 (rAF마다 shift가 쌓여
  // 한 번에 최상단까지 날아가며 와다다 떨리던 원인)
  const shiftPendingRef = useRef(false);
  // 경계 왕복(나왔다 사라졌다) 방지: shift 직후 앵커 정착 스크롤이
  // 반대쪽 엣지로 보여도 쿨다운 동안은 추가 shift 금지
  const lastShiftAtRef = useRef(0);
  // 프로그램 이동(smooth scrollIntoView) 중에는 엣지 반응 금지.
  // 안 그러면 애니메이션 도중 윈도우가 움직여 타겟이 언마운트되고
  // 스크롤이 중간에 멈춘다. wheel이 오면 사용자가 개입한 것이므로 해제.
  const navLockUntilRef = useRef(0);
  // 하단 근처 여부 (엣지 트리거용: 근처 진입 시 1회만 복귀)
  const wasNearBottomRef = useRef(false);
  // Back to latest 요청 플래그: setWindowStart(null) 커밋 후에 스크롤해야
  // 옛 scrollHeight 기준으로 스크롤하는 레이스를 피할 수 있다
  const pendingLatestPinRef = useRef(false);
  useEffect(() => {
    windowStartRef.current = windowStart;
    shiftPendingRef.current = false;
  }, [windowStart]);
  // 서버 잔여량: 최근 폴링·backfill이 본 total 기준. 추정 분기 없음 —
  // total을 모르면 버튼을 숨긴다 (60개 추정은 오탐이라 제거).
  const [totalKnown, setTotalKnown] = useState<number | null>(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  useEffect(() => {
    setTotalKnown(null);
    setIsLoadingMore(false);
    setTopRank(null);
  }, [sessionId]);
  // 서버 total을 리액티브로 구독 — 폴링마다 갱신돼 새 메시지·캐시 변동에도 잔여 표시가 흔들리지 않는다.
  const liveTotal = useRecentTotal(sessionId);
  useEffect(() => {
    if (liveTotal != null) setTotalKnown(liveTotal);
  }, [liveTotal]);
  // Back to latest: null 커밋 후(새 DOM 반영 후)에 하단 고정.
  // double-rAF + 120ms 폴백으로 늦은 페인트까지 커버한다.
  useEffect(() => {
    if (!pendingLatestPinRef.current || windowStart !== null) return;
    pendingLatestPinRef.current = false;
    const pin = () => {
      const cc = messageContainerRef.current;
      if (cc) cc.scrollTop = cc.scrollHeight;
    };
    requestAnimationFrame(() => requestAnimationFrame(pin));
    const t = setTimeout(pin, 120);
    return () => clearTimeout(t);
  }, [windowStart]);
  const prevMsgLenRef = useRef<number>(0);
  // 세션 변경 시 하단 고정 + 이전 세션 메시지 캐시 해제 (브라우저 메모리 절약).
  // 점프 앵커 핀은 cleanup에서 해제한다 — 세션 전환·언마운트 모두 커버한다.
  useEffect(() => {
    const id = sessionId;
    setWindowStart(null)
    shiftPendingRef.current = false
    lastShiftAtRef.current = 0
    wasNearBottomRef.current = false
    prevMsgLenRef.current = 0
    queryClient.removeQueries({ queryKey: ["opencode", "messages"], type: "inactive" } as never)
    return () => {
      if (id) releaseMessageAnchors(id);
    };
  }, [sessionId, queryClient]);
  // 핀 재로드: GC/리마운트로 캐시가 비면 핀 메시지를 backfill로 되살린다.
  // 전부 있으면 동기 체크만 하고 끝나 네트워크가 나가지 않는다.
  useEffect(() => {
    if (!sessionId || !messages) return;
    void reloadMissingPins(queryClient, opcodeUrl, sessionId, repoDirectory);
  }, [sessionId, opcodeUrl, repoDirectory, messages, queryClient]);
  // S1: 세션 소속 레포를 서버 매핑에 1회 기록 (first-write-wins, 실패 무시).
  // opencode directory와 무관하게 레포별 세션 목록이 유지된다.
  useEffect(() => {
    if (!sessionId || !repoId || Number.isNaN(repoId)) return;
    fetch(`${API_BASE_URL}/api/session-repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, repoId }),
    }).catch(() => {});
  }, [sessionId, repoId]);
  const baseMessages = useMemo(() => {
    if (!messages) return undefined;
    const editIndex = hiddenAfterID ? messages.findIndex((m) => m.info.id === hiddenAfterID) : -1;
    return editIndex >= 0 ? messages.slice(0, editIndex + 1) : messages;
  }, [messages, hiddenAfterID]);
  // scrollToMessage(콜백)에서 최신 목록을 읽기 위한 미러
  const baseMessagesRef = useRef(baseMessages);
  useEffect(() => { baseMessagesRef.current = baseMessages; }, [baseMessages]);
  // 스킬/커맨드 호출 표시: `/이름` 칩을 trigger user 메시지 위에 덧붙인다 (원본 그대로).
  // 단일 진실은 백엔드 run(command_runs): 발송 시 기록되고 턴 종료 후 messageId가 붙는다.
  // 매칭 우선순위:
  //  1) run.messageId → assistant 메시지의 parentID (확정)
  //  2) 발송 중 run(messageId 없음): startedAt 이후 최신 user 메시지 (큐가 순차 발송이라 안전)
  //  3) 텍스트 낙관 매칭: 첫 줄이 `/이름`인 user 메시지 (인텐트·알려진 목록 기준, 히스토리 커버)
  const { data: sessionRuns } = useCommandRunsBySession(sessionId ?? '');
  // 칩 표시용 커맨드 목록. PromptInput과 동일 키(opcodeUrl|directory)라 캐시 공유, 추가 fetch 없음.
  // oneshot(UI 전용: help/new 등)은 서버 실행이 없어 칩 대상에서 뺀다.
  const { commands } = useCommands(opcodeUrl, repoDirectory, sessionId);
  const invocationByMessage = useMemo(() => {
    const map = new Map<string, { name: string; runId: string; args: string | null }>();
    if (!sessionRuns || !baseMessages) return map;
    const byId = new Map(baseMessages.map((m) => [m.info.id, m]));
    const taken = new Set<string>();
    const isTriggerCandidate = (m: MessageWithParts | undefined): m is MessageWithParts =>
      !!m && m.info.role === 'user' && !!m.parts && m.parts.length > 0 &&
      !m.parts.every((p) => (p as { synthetic?: boolean }).synthetic);
    const firstTextOf = (m: MessageWithParts): string => {
      const p = m.parts?.find((x) => (x as { type?: string }).type === 'text') as { text?: string } | undefined;
      return (p?.text ?? '').trim();
    };
    const takeNewestAfter = (
      since: number,
      extra?: (m: MessageWithParts) => boolean,
    ): MessageWithParts | null => {
      let best: MessageWithParts | null = null;
      for (const m of baseMessages) {
        if (!isTriggerCandidate(m) || taken.has(m.info.id) || map.has(m.info.id)) continue;
        if ((m.info.time?.created ?? 0) < since) continue;
        if (extra && !extra(m)) continue;
        if (!best || (m.info.time?.created ?? 0) > (best.info.time?.created ?? 0)) best = m;
      }
      return best;
    };
    // 1) 확정: run.messageId(assistant) → parentID(trigger user)
    // 시간 휴리스틱은 오매칭이 확정적이라 쓰지 않는다 — messageId 없는 레거시는 표시 포기.
    const ordered = [...sessionRuns].sort((a, b) => a.startedAt - b.startedAt);
    for (const run of ordered) {
      if (!run.commandName || !run.messageId) continue;
      const assistant = byId.get(run.messageId);
      const parentId = (assistant?.info as { parentID?: string } | undefined)?.parentID;
      const viaParent = parentId ? byId.get(parentId) : undefined;
      if (isTriggerCandidate(viaParent) && !taken.has(viaParent.info.id)) {
        taken.add(viaParent.info.id);
        map.set(viaParent.info.id, { name: run.commandName, runId: run.id, args: run.args ?? null });
      }
    }
    // 2) 발송 중: messageId가 아직 없어도 run은 발송 시점에 기록된다.
    // 큐가 한 번에 하나씩만 발송하므로 startedAt 이후 최신 메시지가 그 턴이다.
    // 좀비 run(오래 멈춘 started)이 이후 메시지를 가로채지 않게 10분 상한.
    const now = Date.now();
    for (const run of ordered) {
      if (!run.commandName || run.messageId) continue;
      if (now - run.startedAt > 10 * 60_000) continue;
      if (run.status !== 'started' && !(run.finishedAt != null && now - run.finishedAt < 60_000)) continue;
      const best = takeNewestAfter(run.startedAt - 10_000);
      if (best) {
        taken.add(best.info.id);
        map.set(best.info.id, { name: run.commandName, runId: run.id, args: run.args ?? null });
      }
    }
    // 3) 텍스트 낙관 매칭: 알려진 실행 커맨드 목록 기준 (히스토리·재전송 커버).
    // /command 호출은 opencode가 템플릿을 펼쳐 저장해서 원문에 `/이름`이 없고,
    // 스킬 합성 전에도 커버한다. 표시명은 목록 기준 canonical 우선.
    const optimistic = new Map<string, string>();
    for (const c of commands ?? []) {
      if (!c.oneshot) optimistic.set(c.name.toLowerCase(), c.name);
    }
    if (optimistic.size > 0) {
      for (const m of baseMessages) {
        if (!isTriggerCandidate(m) || taken.has(m.info.id) || map.has(m.info.id)) continue;
        const line = firstTextOf(m).split('\n')[0]?.trim() ?? '';
        const cm = line.match(/^\/([^\s/]+)(?:\s|$)/);
        if (!cm) continue;
        const display = optimistic.get((cm[1] ?? '').toLowerCase());
        if (!display) continue;
        taken.add(m.info.id);
        map.set(m.info.id, { name: display, runId: '', args: null });
      }
    }
    return map;
  }, [sessionRuns, baseMessages, sessionId, commands]);
  // 길이 변화 처리: 대량 감소(컴팩트/트렁케이트) → 하단 고정,
  // ON이면 새 메시지가 오면 히스토리 열람 중이라도 최신으로 복귀 + 핀.
  // OFF면 내가 보낸 턴만 하단 고정, 나머지는 화면 유지.
  // 주문형 로드(구형 구간 prepend)는 len이 늘어도 핀하지 않는다 — 점프 중 화면을 유지해야 한다.
  const prevFirstIdRef = useRef<string | null>(null);
  useEffect(() => {
    const len = baseMessages?.length ?? 0;
    const prev = prevMsgLenRef.current;
    prevMsgLenRef.current = len;
    const firstId = len > 0 ? baseMessages![0]!.info.id : null;
    const prevFirst = prevFirstIdRef.current;
    prevFirstIdRef.current = firstId;
    if (len === 0 || prev === 0) return; // 첫 로드/세션전환: 하단 고정 유지
    if (len < prev - 10) {
      setWindowStart(null);
      return;
    }
    if (len <= prev) return;
    // 맨 앞 ID가 바뀌었으면 꼬리 추가가 아닌 구형 prepend → 점프/열람 위치 유지
    if (prevFirst != null && firstId !== prevFirst) return;
    if (effectiveAutoScroll) {
      pendingLatestPinRef.current = true;
      setWindowStart(null);
      return;
    }
    const last = baseMessages?.[len - 1];
    const lastIsUser = !!last && (last.info.role === 'user' || last.info.id.startsWith('optimistic'));
    if (lastIsUser) {
      setWindowStart(null);
    }
    // OFF + 어시스턴트 스트리밍 증가분은 시작점 유지 → 화면 고정 (아무것도 안 함)
  }, [baseMessages?.length, effectiveAutoScroll]);
  // 짧은 메시지만 있으면 윈도우 자체가 무의미 → stale windowStart 정리
  useEffect(() => {
    if ((baseMessages?.length ?? 0) <= WINDOW_SIZE && windowStart !== null) {
      setWindowStart(null)
    }
  }, [baseMessages?.length, windowStart]);
  const maxStart = Math.max(0, (baseMessages?.length ?? 0) - WINDOW_SIZE);
  const start = windowStart === null ? maxStart : Math.min(windowStart, maxStart);
  // 윈도우가 최신까지 포함하면 Show newer/Back to latest가 무의미하다.
  // 짧은 메시지만 있을 때 맨 아래인데도 버튼이 남는 원인이 이것이다.
  const tailVisible = start + WINDOW_SIZE >= (baseMessages?.length ?? 0);
  const visibleMessages = useMemo(() => {
    if (!baseMessages) return undefined;
    if (baseMessages.length <= WINDOW_SIZE) return baseMessages;
    return baseMessages.slice(start, start + WINDOW_SIZE);
  }, [baseMessages, start]);
  // 서버 잔여량: 최근 폴링·backfill이 본 total 기준. 추정 분기 없음.
  const remainingOnServer = totalKnown != null
    ? Math.max(0, totalKnown - (baseMessages?.length ?? 0))
    : 0;
  // 라벨 단일 숫자: 캐시 안 가려진 수 + 서버 잔여. 모드별 다른 숫자 번갈아 표시 금지.
  // 단, 점프 병합 뒤 캐시에 틈이 생기면 위 공식이 gap까지 오래된 쪽으로 잡아
  // 어긋나므로, 윈도우 상단 메시지 기준 rank(서버 COUNT)를 우선한다.
  const [topRank, setTopRank] = useState<{ id: string; older: number } | null>(null);
  const [rankEpoch, setRankEpoch] = useState(0);
  const rankInflightRef = useRef<string | null>(null);
  const prevBaseLenRef = useRef(0);
  const olderAvailable = topRank && baseMessages?.[start]?.info.id === topRank.id
    ? topRank.older
    : start + remainingOnServer;
  const hasMore = olderAvailable > 0;
  // 윈도우 상단이 바뀌면 rank를 다시 센다. 스트리밍 append(상단 동일)는 스킵.
  // truncate 등으로 길이가 줄면 같은 상단이라도 rank가 바뀌므로 epoch으로 재조회한다.
  useEffect(() => {
    const len = baseMessages?.length ?? 0;
    if (len < prevBaseLenRef.current) {
      prevBaseLenRef.current = len;
      setTopRank(null);
      setRankEpoch((e) => e + 1);
      return;
    }
    prevBaseLenRef.current = len;
  }, [baseMessages?.length]);
  useEffect(() => {
    const top = baseMessages?.[start];
    const topId = top?.info.id;
    if (!sessionId || !topId || topId.startsWith('optimistic')) return;
    if (topRank?.id === topId || rankInflightRef.current === topId) return;
    rankInflightRef.current = topId;
    void fetchMessageRank(sessionId, topId).then((older) => {
      if (rankInflightRef.current === topId) rankInflightRef.current = null;
      if (older == null) return;
      const cur = baseMessagesRef.current;
      const curTop = cur?.[Math.min(start, Math.max(0, (cur?.length ?? 0) - WINDOW_SIZE))];
      if (curTop?.info.id !== topId) return; // 이미 다른 위치로 이동 — stale 버림
      setTopRank({ id: topId, older });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, start, baseMessages?.length, rankEpoch]);
  // useAutoScroll의 추종 해제 함수 (아래 useAutoScroll 선언 뒤에 연결)
  const markDisengagedRef = useRef<(() => void) | null>(null);
  // 윈도우 이동 후 시각 위치 유지용: 앵커 메시지 기준 보정.
  // 기존 scrollHeight 차이 보정은 메시지 높이가 들쭉날쭉하면 오차가 커서
  // 보정 후에도 여전히 EDGE 안에 남아 연쇄 페이징(자꾸 넘어감)이 발생한다.
  // 겹치는 구간의 중간 메시지를 앵커로 잡아 그 시각 위치를 유지한다.
  const pendingAnchorRef = useRef<{ id: string; top: number; prevTop: number } | null>(null);
  const pendingCompensateRef = useRef<{ prevHeight: number; prevTop: number } | null>(null);
  useEffect(() => {
    const anchor = pendingAnchorRef.current;
    if (anchor) {
      pendingAnchorRef.current = null;
      pendingCompensateRef.current = null;
      const cc = messageContainerRef.current;
      if (!cc) return;
      requestAnimationFrame(() => {
        const c = messageContainerRef.current;
        if (!c) return;
        const el = document.getElementById(`message-${anchor.id}`);
        if (el) {
          const newTop = el.getBoundingClientRect().top - c.getBoundingClientRect().top + c.scrollTop;
          const delta = newTop - anchor.top;
          if (Math.abs(delta) > 2) c.scrollTop = Math.max(0, anchor.prevTop + delta);
        } else {
          // 앵커가 사라졌으면(트렁케이트 등) 높이 차이로 폴백
          const comp = pendingCompensateRef.current;
          if (comp) {
            const dh = c.scrollHeight - comp.prevHeight;
            if (dh !== 0) c.scrollTop = Math.max(0, comp.prevTop + dh);
          }
        }
      });
      return;
    }
    const comp = pendingCompensateRef.current;
    if (!comp) return;
    pendingCompensateRef.current = null;
    const cc = messageContainerRef.current;
    if (!cc) return;
    requestAnimationFrame(() => {
      const c = messageContainerRef.current;
      if (!c) return;
      const dh = c.scrollHeight - comp.prevHeight;
      if (dh !== 0) c.scrollTop = Math.max(0, comp.prevTop + dh);
    });
  }, [windowStart]);
  // 윈도우 위로 이동. 아래쪽 DOM이 해제되고 위쪽이 붙어 scrollHeight가
  // 커지므로, 위 effect에서 높이 차만큼 보정해 제자리에 유지한다.
  // 이전 이동이 커밋되기 전 중복 이동 금지 (rAF마다 쌓여 한 번에
  // 최상단까지 날아가며 와다다 떨리던 원인)
  const lastShiftDirRef = useRef<'up' | 'down' | null>(null);
  const edgeLockedRef = useRef(false);
  const shiftWindowUp = useCallback(() => {
    if (shiftPendingRef.current) return;
    if (Date.now() - lastShiftAtRef.current < SHIFT_COOLDOWN_MS) return;
    const len = baseMessages?.length ?? 0;
    if (len === 0) return;
    const cur = windowStartRef.current ?? Math.max(0, len - WINDOW_SIZE);
    if (cur <= 0) return;
    const c = messageContainerRef.current;
    if (c) {
      // 겹치는 구간의 중간을 앵커로: [cur-LOAD_STEP, cur+WINDOW_SIZE-LOAD_STEP) 와 [cur, cur+WINDOW_SIZE) 겹침 = [cur, cur+WINDOW_SIZE-LOAD_STEP)
      const anchorIdx = Math.min(len - 1, cur + Math.floor((WINDOW_SIZE - LOAD_STEP) / 2));
      const anchorId = baseMessages?.[anchorIdx]?.info.id;
      const anchorEl = anchorId ? document.getElementById(`message-${anchorId}`) : null;
      if (anchorEl) {
        const top = anchorEl.getBoundingClientRect().top - c.getBoundingClientRect().top + c.scrollTop;
        pendingAnchorRef.current = { id: anchorId!, top, prevTop: c.scrollTop };
      } else {
        pendingCompensateRef.current = { prevHeight: c.scrollHeight, prevTop: c.scrollTop };
      }
      pendingCompensateRef.current = pendingAnchorRef.current ? null : { prevHeight: c.scrollHeight, prevTop: c.scrollTop };
      if (pendingAnchorRef.current) pendingCompensateRef.current = null;
    }
    markDisengagedRef.current?.();
    shiftPendingRef.current = true;
    lastShiftAtRef.current = Date.now();
    lastShiftDirRef.current = 'up';
    edgeLockedRef.current = true;
    // 보상 스크롤이 하단 근처에 떨어져도 즉시 복귀하지 않도록 근처로 표시
    // (다음 실제 스크롤 이벤트에서 위치로 재계산된다)
    wasNearBottomRef.current = true;
    setWindowStart(Math.max(0, cur - LOAD_STEP));
  }, [baseMessages]);
  // 윈도우 아래로 이동 (단계별, 끝에서만 하단 고정 복귀).
  // 위쪽 DOM이 해제되어 scrollHeight가 줄므로 동일하게 보정한다.
  // 최신 근처면 null로 스냅 + 하단 핀.
  const shiftWindowDown = useCallback(() => {
    if (shiftPendingRef.current) return;
    if (Date.now() - lastShiftAtRef.current < SHIFT_COOLDOWN_MS) return;
    const len = baseMessages?.length ?? 0;
    if (len === 0) return;
    const cur = windowStartRef.current;
    if (cur === null) return; // 이미 하단 고정
    const maxS = Math.max(0, len - WINDOW_SIZE);
    if (cur >= maxS) {
      setWindowStart(null);
      return;
    }
    const c = messageContainerRef.current;
    if (c) {
      const next = cur + LOAD_STEP;
      // 아래로도 겹치는 구간 중간을 앵커로 유지
      if (next < maxS) {
        const anchorIdx = Math.min(len - 1, cur + Math.floor((WINDOW_SIZE + LOAD_STEP) / 2));
        const anchorId = baseMessages?.[anchorIdx]?.info.id;
        const anchorEl = anchorId ? document.getElementById(`message-${anchorId}`) : null;
        if (anchorEl) {
          const top = anchorEl.getBoundingClientRect().top - c.getBoundingClientRect().top + c.scrollTop;
          pendingAnchorRef.current = { id: anchorId!, top, prevTop: c.scrollTop };
        } else {
          pendingCompensateRef.current = { prevHeight: c.scrollHeight, prevTop: c.scrollTop };
        }
      } else {
        // 마지막 근처면 높이 보정 대신 하단 핀으로 처리되므로 간단 보정
        pendingCompensateRef.current = { prevHeight: c.scrollHeight, prevTop: c.scrollTop };
      }
    }
    markDisengagedRef.current?.();
    shiftPendingRef.current = true;
    lastShiftAtRef.current = Date.now();
    lastShiftDirRef.current = 'down';
    edgeLockedRef.current = true;
    const next = cur + LOAD_STEP;
    if (next >= maxS) {
      pendingLatestPinRef.current = true;
      setWindowStart(null);
    } else {
      setWindowStart(next);
    }
  }, [baseMessages]);
  // 리스트 상단 "더 보기" 2단 구조.
  // 1단: 캐시 안 이동(기존 shift, 높이 보정 포함).
  // 2단: 캐시 최상단(start==0)인데 서버에 더 있으면 before API로 구형 fetch 후
  //      앞에 prepend. windowStart를 붙은 만큼 밀어 시각 위치를 유지한다
  //      (높이 보정은 기존 [windowStart] effect가 처리).
  const handleLoadOlder = useCallback(async () => {
    if (isLoadingMore || !sessionId) return;
    // 연타 스로틀 (휠·스크롤·버튼이 같은 쿨다운 공유)
    if (Date.now() - lastShiftAtRef.current < SHIFT_COOLDOWN_MS) return;
    if (shiftPendingRef.current) return;
    const len = baseMessages?.length ?? 0;
    if (len === 0) return;
    // shift량은 API loaded가 아니라 병합 전후 실측으로 계산한다.
    // 겹침·스트리밍 tail 증가가 있어도 이전 최상단의 새 인덱스가 정확한 prepend량이다.
    const prevOldestId = baseMessages?.[0]?.info.id;
    // 서버 확정 소진: 같은 최상단에 잔여 0이면 조회 생략 (짧은 채팅에서
    // 위로 올릴 때마다 빈 왕복 + 캐시 재생성으로 화면이 뛰던 원인).
    // rank가 갱신 중이거나 상단이 바뀌면(topRank id 불일치) 정상 조회한다.
    if (prevOldestId && topRank?.id === prevOldestId && topRank.older <= 0) return;
    lastShiftAtRef.current = Date.now();
    setIsLoadingMore(true);
    try {
      const r = await loadOlderMessages(queryClient, opcodeUrl, sessionId, repoDirectory, 30);
      setTotalKnown(r.total);
      const key = messagesQueryKey(opcodeUrl, sessionId, repoDirectory);
      const merged = queryClient.getQueryData<MessageListResponse>(key) ?? [];
      const idx = prevOldestId ? merged.findIndex((m) => m.info.id === prevOldestId) : -1;
      const shift = idx >= 0 ? idx : r.loaded;
      if (shift > 0) {
        const c = messageContainerRef.current;
        if (c) pendingCompensateRef.current = { prevHeight: c.scrollHeight, prevTop: c.scrollTop };
        markDisengagedRef.current?.();
        // 실제로 움직일 때만 pending·락을 건다. shift 없이 걸면
        // [windowStart] effect가 안 돌아 pending이 영구 고착돼 이후 이동이 전부 막힌다.
        shiftPendingRef.current = true;
        lastShiftAtRef.current = Date.now();
        lastShiftDirRef.current = 'up';
        edgeLockedRef.current = true;
        // 보상 스크롤이 상단 근처에 떨어져도 즉시 복귀하지 않도록 근처로 표시
        wasNearBottomRef.current = true;
        const cur = windowStartRef.current ?? Math.max(0, len - WINDOW_SIZE);
        setWindowStart(cur + shift);
      }
    } catch (e) {
      // 실패해도 버튼 유지 — 토스트로 알려주고 재시도 가능
      showToast.error(`이전 메시지를 불러오지 못했어요 (${(e as Error)?.message ?? 'unknown'}). 다시 눌러주세요.`);
    } finally {
      setIsLoadingMore(false);
    }
  }, [isLoadingMore, sessionId, baseMessages, queryClient, opcodeUrl, repoDirectory, topRank]);
  const handleLoadMore = useCallback(() => {
    const len = baseMessages?.length ?? 0;
    const cur = windowStartRef.current ?? Math.max(0, len - WINDOW_SIZE);
    if (cur > 0) {
      shiftWindowUp();
      return;
    }
    void handleLoadOlder();
  }, [baseMessages, shiftWindowUp, handleLoadOlder]);
  // 스크롤 감지: 위 근처 → 위로 2개, 아래 근처 → 아래로 2개(끝에서만 하단 고정)
  // + 끝에 닿은 채 더 밀어도(wheel) 페이지가 넘어가게 wheel도 처리한다.
  // (scroll만으로는 scrollTop=0/맨밑에서 더 밀 때 이벤트가 안 나서 멈춰 보임)
  useEffect(() => {
    const c = containerNode;
    if (!c) return;
    let ticking = false;
    const onScroll = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        if (!c) return;
        // 프로그램 이동 중 엣지 shift 금지 (타겟 언마운트 방지)
        if (Date.now() < navLockUntilRef.current) return;
        const scrollable = c.scrollHeight > c.clientHeight + 40;
        if (!scrollable) return;
        const distToBottom = c.scrollHeight - (c.scrollTop + c.clientHeight);
        // 히스테리시스: 페이징 직후 같은 방향으로 자꾸 넘어가는 것 방지.
        // EDGE 안으로 들어와 페이징한 뒤에는 반대편으로 충분히 빠져나갈 때까지( EXIT_PX ) 재페이징 금지
        if (edgeLockedRef.current) {
          const movedAwayUp = lastShiftDirRef.current === 'up' && c.scrollTop > EDGE_PX + EXIT_PX;
          const movedAwayDown = lastShiftDirRef.current === 'down' && distToBottom > EDGE_PX + EXIT_PX;
          const movedAwayAny = c.scrollTop > EDGE_PX + EXIT_PX && distToBottom > EDGE_PX + EXIT_PX;
          if (movedAwayUp || movedAwayDown || movedAwayAny) {
            edgeLockedRef.current = false;
            lastShiftDirRef.current = null;
          }
        }
        // 위를 우선: 짧은 내용에서 위·아래가 동시에 근처여도 위로만 간다 (왕복 루프 방지)
        if (c.scrollTop < EDGE_PX) {
          if (edgeLockedRef.current && lastShiftDirRef.current === 'up') return;
          const len = baseMessages?.length ?? 0;
          const cur = windowStartRef.current ?? Math.max(0, len - WINDOW_SIZE);
          if (cur > 0) {
            wasNearBottomRef.current = true;
            shiftWindowUp();
            return;
          }
          // 캐시 최상단: 서버에 더 있으면 스크롤로도 가져온다 (쿨다운·로딩 가드는 handleLoadOlder 안)
          void handleLoadOlder();
          return;
        }
        if (distToBottom < EDGE_PX) {
          if (edgeLockedRef.current && lastShiftDirRef.current === 'down') return;
          if (windowStartRef.current !== null) {
            wasNearBottomRef.current = true;
            shiftWindowDown();
          } else {
            wasNearBottomRef.current = true;
          }
        } else if (c.scrollTop >= EDGE_PX + EXIT_PX && distToBottom >= EDGE_PX + EXIT_PX) {
          wasNearBottomRef.current = false;
        }
      });
    };
    // 끝에 닿은 상태에서 방향키로/휠로 더 미는 경우 scroll이 안 나므로 여기서 직접 이동
      const onWheel = (e: WheelEvent) => {
        // 사용자 휠 개입이면 프로그램 이동 락 해제
        navLockUntilRef.current = 0;
        if (e.deltaY < 0 && c.scrollTop <= 0) {
          const len = baseMessages?.length ?? 0;
          const cur = windowStartRef.current ?? Math.max(0, len - WINDOW_SIZE);
          if (cur > 0) shiftWindowUp();
          else void handleLoadOlder();
        } else if (e.deltaY > 0) {
        const distToBottom = c.scrollHeight - (c.scrollTop + c.clientHeight);
        if (distToBottom <= 1 && windowStartRef.current !== null) shiftWindowDown();
      }
    };
    c.addEventListener("scroll", onScroll, { passive: true });
    c.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      c.removeEventListener("scroll", onScroll);
      c.removeEventListener("wheel", onWheel);
    };
    // 컨테이너가 key={sessionId}로 리마운트 + 로딩 후 마운트되므로
    // 실제 노드 기준으로 리스너 재부착
  }, [shiftWindowUp, shiftWindowDown, handleLoadOlder, sessionId, containerNode]);
  const {
    data: dbStatuses,
    isError: statusError,
    isFetching: statusFetching,
    failureCount: statusFails,
  } = useSessionStatusMap();
  const { connected: isConnected, reconnecting: isReconnecting } = useBackendConnection({
    data: dbStatuses,
    isError: statusError,
    isFetching: statusFetching,
    failureCount: statusFails,
  });
  const dbBusy = !!sessionId && dbStatuses?.some((s) => s.sessionId === sessionId && s.status === "busy") === true;
  // B0-6: opencode idle인데 running으로 남은 고아 part id (기존 상태 폴러 값만 읽는다, 새 폴링 없음).
  const orphanPartIds = useMemo(
    () => dbStatuses?.find((s) => s.sessionId === sessionId)?.orphanParts ?? [],
    [dbStatuses, sessionId],
  );
  // 세션 리스트 배지와 동일한 기준: 이 세션 또는 하위 세션이 busy 면 Working.
  const descendantBusy = !!sessionId && dbStatuses?.some(
    (s) => s.status === "busy" && descendantIDs.includes(s.sessionId),
  ) === true;
  // 세션 리스트의 방패 배지와 동일한 데이터: 이 세션(+하위)의 승인 대기 권한 합계.
  const headerPendingPermissions = useMemo(() => {
    if (!sessionId) return 0;
    return (dbStatuses ?? [])
      .filter((s) => s.sessionId === sessionId || descendantIDs.includes(s.sessionId))
      .reduce((sum, s) => sum + (s.pendingPermissions ?? 0), 0);
  }, [dbStatuses, sessionId, descendantIDs]);
  const lastMessage = messages?.[messages.length - 1];
  const recentlyAborted = sessionId ? isRecentlyAborted(sessionId) : false;
  const isStreaming = isConnected && !recentlyAborted && ((!!lastMessage && isMessageStreaming(lastMessage)) || dbBusy || descendantBusy || (sessionId ? hasActiveSend(sessionId) : false));
  // SSE off면 폴링만으로 갱신 (reasoning·응답 실시간 스트리밍 없음).
  // 끄는 순간 진행 중 per-send 스트림까지 kill-switch로 닫는다.
  const sseOn = preferences?.sseStreaming ?? false
  useEffect(() => {
    if (!sseOn) closeAllSessionSSE()
  }, [sseOn])
  const sseEnabled = sseOn && !!sessionId && !recentlyAborted && (hasActiveSend(sessionId) || isStreaming);
  const hasFailedQueue = (queuedForBadge as unknown as Array<{ status?: string }>)?.some((q) => q.status === 'failed') ?? false
  const dbIsCancelled = !!sessionId && (dbStatuses as unknown as Array<{ sessionId: string; isCancelled?: boolean }>)?.some((s) => s.sessionId === sessionId && s.isCancelled) === true
  // 사용자 직접 Cancel(MessageAbortedError + recentlyAborted)은 배찌 제외 — 서버 abort/타임아웃/큐 실패만 표시
  const lastErrorName = (lastMessage?.info as unknown as { error?: { name?: string } })?.error?.name
  const isUserCancel = recentlyAborted && lastErrorName === 'MessageAbortedError'
  const isLastCancelled = !!lastMessage && (
    ((lastErrorName != null && lastErrorName !== 'MessageAbortedError')) ||
    ((lastErrorName === 'MessageAbortedError' && !isUserCancel)) ||
    (((lastMessage.info as unknown as { finish?: string }).finish === 'aborted') && lastErrorName !== 'MessageAbortedError') ||
    hasFailedQueue
  )
  const isCancelledBadge = !!sessionId && !isStreaming && !hasActiveSend(sessionId) && !dbBusy && !descendantBusy && ((dbIsCancelled && !isUserCancel) || isCancelledUntilNextSend(sessionId) || isLastCancelled || hasFailedQueue) && (messages?.length ?? 0) > 0
  // Poll last message even when SSE is active — bash PTY output is not always via SSE delta (tool case), polling is the reliable fallback.
  // SSE off면 완료 메시지만 병합한다 (미완료 partial은 Generating 표시 후 완료 시점에 통째로).
  usePollLastMessage(opcodeUrl, sessionId, repoDirectory, isStreaming, sseOn)
  useEphemeralSessionSSE(opcodeUrl, sessionId, repoDirectory, sseEnabled)
  useEffect(() => {
    if (sessionId && isRecentlyAborted(sessionId)) setHiddenAfterID(null)
  }, [isStreaming, sessionId])
  const { data: session, isLoading: sessionLoading } = useSession(opcodeUrl, sessionId, repoDirectory);
  useReconcileOrphanedStreams(opcodeUrl, repoDirectory);
  const abortSession = useAbortSession(opcodeUrl, repoDirectory);
  const retryInfo = useQuery({
    queryKey: retryKey(sessionId ?? ''),
    queryFn: () => null as { sessionId: string; attempt: number; message: string; next: number } | null,
    enabled: false,
  }).data;
  const updateSession = useUpdateSession(opcodeUrl, repoDirectory);
  const truncateSession = useTruncateSession(opcodeUrl, repoDirectory);
  const ctx = useContextUsage(opcodeUrl, sessionId, repoDirectory);
  // 파괴적 op(truncate/delete/compact) 큐 enqueue + 완료 추적.
  // handleCompact(handleResendEdit/handleDeleteMessage)보다 먼저 선언되어야 한다 (TDZ).
  const enqueueOp = useEnqueueQueuedChat();
  // enqueue 결과에서 잡은 큐 아이템 id 추적: 목록에서 사라지면(실행 완료)
  // 메시지 무효화 + 완료 토스트. X로 지운 건 조용히 해제한다.
  const pendingOpsRef = useRef(new Map<string, { kind: 'truncate' | 'delete' | 'compact' }>());
  useEffect(() => {
    if (pendingOpsRef.current.size === 0) return;
    const gone: string[] = [];
    for (const [id, op] of pendingOpsRef.current) {
      const still = (queuedForBadge as Array<{ id: string }>)?.some((q) => q.id === id);
      if (!still) {
        gone.push(id);
        if (sessionId && !wasRecentlyRemoved(sessionId, id)) {
          if (op.kind === 'compact') markSessionCompacted(sessionId);
          queryClient.invalidateQueries({ queryKey: ["opencode", "session", opcodeUrl, sessionId, repoDirectory] });
          queryClient.invalidateQueries({ queryKey: messagesQueryKey(opcodeUrl, sessionId, repoDirectory) });
          showToast.success(op.kind === 'truncate' ? 'Truncate completed' : op.kind === 'delete' ? 'Message deleted' : 'Session summarized (compact). Context cleaned up.');
        }
      }
    }
    for (const id of gone) pendingOpsRef.current.delete(id);
  }, [queuedForBadge, sessionId, opcodeUrl, repoDirectory, queryClient]);
  const { open: openSettings } = useSettingsDialog();
  const [lengthModal, setLengthModal] = useState<{ open: boolean; messageId: string | null }>({ open: false, messageId: null });
  const [isCompacting, setIsCompacting] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [addRepoOpen, setAddRepoOpen] = useState(false);
  const lastLengthToastRef = useRef<string | null>(null);
  const lastTurnErrorToastRef = useRef<string | null>(null);

  // 응답 완료 똑소리: 카드 상태 기준으로 전환 1회만 재생한다.
  const prevStreamingRef = useRef(false);
  const lastBillingToastRef = useRef<string | null>(null);
  const messagesRef = useRef(messages);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);
  const isBillingQuotaMessage = useCallback((msg: string) => {
    const m = msg.toLowerCase();
    return (
      m.includes("freeusagelimit") ||
      m.includes("insufficient_quota") ||
      m.includes("insufficient balance") ||
      m.includes("payment required") ||
      m.includes("quota exceeded") ||
      m.includes("billing") ||
      m.includes("purchase") ||
      m.includes("add credits") ||
      m.includes("subscriptionusagelimit") ||
      m.includes("usage_not_included") ||
      m.includes("exceeded your current quota")
    );
  }, []);
  // 완료 알림 라벨은 ref로 읽는다. 완료 직후 제목 갱신 invalidate가 session/repo
  // 객체를 갈아엎으면 이 effect가 재실행되어 cleanup이 800ms debounce를 매번
  // 지워버리고, 소리/푸시가 영원히 안 가는 것이 미발송의 원인이었다.
  const repoRef = useRef(repo);
  const sessionRef = useRef(session);
  useEffect(() => { repoRef.current = repo }, [repo]);
  useEffect(() => { sessionRef.current = session }, [session]);
  useEffect(() => {
    const was = prevStreamingRef.current;
    prevStreamingRef.current = isStreaming;
    // cancel/abort 시에도 완료음 재생 — was가 true였다면 streaming이 꺼질 때(또는 abort 직후) 모두 재생
    const aborted = sessionId ? isRecentlyAborted(sessionId) : false;
    const isCancel = aborted;
    const canSound = shouldPlaySound(sessionId, isCancel, preferences ?? {}, repoId, overrideSource);
    const canPush = shouldPush(sessionId, preferences ?? {}, repoId, overrideSource);
    if (was && (!isStreaming || aborted)) {
      // 첫 채팅 등에서 polling/SSE 경합으로 isStreaming이 잠깐 false→true로 튀는 경우 이중 트리거 방지 — 800ms 디바운스
      const debounce = setTimeout(() => {
        void (async () => {
          if (prevStreamingRef.current) return;
          // 큐에 대기 중인 후속 턴이 있으면 아직 완료가 아니다 — 턴 사이 idle 공백
          // (폴러·백오프 지연, 특히 타임아웃 재시도 10s)에 완료 푸시/소리가 나갔다가
          // 다음 턴이 시작되면 "진행 중인데 완료" 오표시가 된다. 백엔드 기준으로
          // fresh하게 재조회 후 판단한다 (2s 폴링 캐시 staleness 방지).
          // 취소 라벨이라도 큐가 남아 있으면 다음 턴이 이어지므로 알림을 보내지 않는다 —
          // 이전 턴 중단 직후 재전송한 경우 턴 사이 공백에 '취소됨'이 오탐으로 간다.
          const readCachedQueue = (): Array<{ status?: string }> => {
            if (!sessionId) return [];
            try {
              return queryClient.getQueryData<Array<{ status?: string }>>(chatQueueKeys.session(sessionId)) ?? [];
            } catch { return []; }
          };
          try {
            if (sessionId) await queryClient.refetchQueries({ queryKey: chatQueueKeys.session(sessionId) });
          } catch { /* 재조회 실패 시 캐시 기준으로 폴백 */ }
          if (readCachedQueue().some((item) => item?.status === 'queued' || item?.status === 'sending')) return;
          if (prevStreamingRef.current) return;
          if (!isCancel) {
            // working 공백(연결 흔들림·자식 세션 종료 등)에 complete가 아닌데 발송하지 않도록
            // 마지막 어시스턴트 메시지 finished + DB busy 아님을 재확인한다
            const cur = messagesRef.current;
            const last = cur?.[cur.length - 1] as any;
            const lastDone = !!last && last.info?.role === 'assistant' && !!((last.info?.time as any)?.completed);
            if (!lastDone) return;
            try {
              const statuses = queryClient.getQueryData<{ sessionId: string; status: string }[]>(["session-status-db"]);
              if (statuses?.some((s) => s.sessionId === sessionId && s.status === 'busy') === true) return;
            } catch {}
          }
          if (canSound) void playCompletionTick();
          if (canPush) {
            const title = isCancel ? '응답이 취소되었습니다' : '응답이 완료되었습니다'
            const curRepo = repoRef.current
            const curSession = sessionRef.current as unknown as { title?: string } | undefined
            const repoLabel = curRepo ? (curRepo.repoUrl ? curRepo.repoUrl.split("/").pop()?.replace(".git","") || curRepo.localPath : curRepo.localPath) : (repoId ? `repo ${repoId}` : 'Workspace');
            const sessLabel = curSession?.title || 'Untitled Session';
            const body = `${repoLabel} · ${sessLabel}`;
            sendPushNotification(title, { body, tag: sessionId }, id ? `/repos/${id}/sessions/${sessionId}` : `/session/${sessionId}`, preferences?.pushNotificationDuration ?? 0)
          }
        })();
      }, 800);
      // 빈 응답 휴리스틱 토스트는 제거함.
      // 스트리밍 플래그가 꺼진 3.5초 뒤 캐시 마지막 메시지로 빈 응답을 판정했는데,
      // SSE-off 5초 폴링 지연·턴 사이 idle 공백·step-only 파트 시점에 마지막이
      // user 메시지나 미완성 assistant로 보여 정상 응답에도 quota 오탐이 났다.
      // 진짜 quota 고갈은 본문 문구 감지(아래 billing effect) + 에러 배지로 그대로 알린다.
      return () => { clearTimeout(debounce); };
    }
    // NOTE: repo/session을 dep에 넣지 말 것 — 완료 후 invalidate로 객체가 바뀌면
    // 예약된 알림 타이머가 취소된다 (라벨은 위 ref로 읽는다).
  }, [isStreaming, preferences, sessionId, repoId, id]);

  // 매 턴 완료 시 제목 변경을 동적으로 반영 (A안: 부담 턴당 HTTP 2회, 2초 폴링과 병행)
  const prevStreamingForTitleRef = useRef(false);
  useEffect(() => {
    const was = prevStreamingForTitleRef.current;
    prevStreamingForTitleRef.current = isStreaming;
    if (was && !isStreaming && sessionId) {
      queryClient.invalidateQueries({ queryKey: ["opencode", "session", opcodeUrl, sessionId, repoDirectory] });
      queryClient.invalidateQueries({ queryKey: ["opencode", "sessions", opcodeUrl, repoDirectory] });
      // 서버 제목 생성이 늦을 수 있어 4초 뒤 한 번 더 확인 (항상 재확인 — Untitled 체크 제거)
      const timer = setTimeout(() => {
        queryClient.invalidateQueries({ queryKey: ["opencode", "session", opcodeUrl, sessionId, repoDirectory] });
        queryClient.invalidateQueries({ queryKey: ["opencode", "sessions", opcodeUrl, repoDirectory] });
      }, 4000);
      return () => clearTimeout(timer);
    }
  }, [isStreaming, sessionId, opcodeUrl, repoDirectory, queryClient]);

  // 권한 요청 도착 시 소리/푸시 (자동승인분도 도착 틱은 울린다 — 레포/전역 룰과 동일)
  const prevPermissionIdRef = useRef<string | null>(null);
  useEffect(() => {
    const pid = currentPermission?.id ?? null;
    if (pid && pid !== prevPermissionIdRef.current) {
      prevPermissionIdRef.current = pid;
      setTimeout(async () => {
        if (prevPermissionIdRef.current !== pid) return;
        // 스냅샷 시점과 현재가 다른 권한이면 무시 (이미 자동승인으로 제거된 경우)
        if (currentPermission?.id !== pid) return
        if (shouldPlaySound(sessionId, false, preferences ?? {}, repoId, overrideSource)) void playCompletionTick();
        if (shouldPush(sessionId, preferences ?? {}, repoId, overrideSource)) {
          const title = '승인이 필요합니다';
          const pattern = (currentPermission as unknown as { pattern?: string[]; permission?: string })?.pattern?.[0] ?? (currentPermission as unknown as { permission?: string })?.permission ?? '';
          const repoLabel = repo ? (repo.repoUrl ? repo.repoUrl.split("/").pop()?.replace(".git","") || repo.workspaceRel : repo.workspaceRel) : `repo ${repoId}`;
          const sessLabel = (session as unknown as { title?: string })?.title || sessionId?.slice(0,8) || '';
          const body = `${repoLabel} · ${sessLabel}${pattern ? ` — ${pattern}` : ''}`;
          sendPushNotification(title, { body, tag: `perm-${pid}` }, id ? `/repos/${id}/sessions/${sessionId}` : `/session/${sessionId}`, preferences?.pushNotificationDuration ?? 0);
        }
      }, 1200);
    } else if (!pid) {
      prevPermissionIdRef.current = null;
    }
  }, [currentPermission?.id, preferences, sessionId, repoId, currentPermission, repo, session]);

  // 질문 요청 도착 시에도 동일하게 알림
  const prevQuestionIdRef = useRef<string | null>(null);
  useEffect(() => {
    const qid = currentQuestion?.id ?? null;
    if (qid && qid !== prevQuestionIdRef.current) {
      prevQuestionIdRef.current = qid;
      if (shouldPlaySound(sessionId, false, preferences ?? {}, repoId, overrideSource)) void playCompletionTick();
      if (shouldPush(sessionId, preferences ?? {}, repoId, overrideSource)) {
        const repoLabel = repo ? (repo.repoUrl ? repo.repoUrl.split("/").pop()?.replace(".git","") || repo.workspaceRel : repo.workspaceRel) : (repoId ? `repo ${repoId}` : 'Workspace');
        const sessLabel = (session as unknown as { title?: string })?.title || sessionId?.slice(0,8) || '';
        const body = `${repoLabel} · ${sessLabel}`;
        sendPushNotification('질문이 도착했습니다', { body, tag: `q-${qid}` }, id ? `/repos/${id}/sessions/${sessionId}` : `/session/${sessionId}`, preferences?.pushNotificationDuration ?? 0);
      }
    } else if (!qid) {
      prevQuestionIdRef.current = null;
    }
  }, [currentQuestion?.id, preferences, sessionId, repoId, currentQuestion, repo, session, id]);

  // billing 문구가 assistant 텍스트에 직접 포함된 경우(스트리밍 본문으로 전달)에도 토스트
  useEffect(() => {
    if (!messages || messages.length === 0) return;
    const last = messages[messages.length - 1];
    if (last.info.role !== "assistant") return;
    if (last.info.id === lastBillingToastRef.current) return;
    const combinedText = last.parts
      .filter((p: any) => p.type === "text" && typeof p.text === "string")
      .map((p: any) => (p.text as string))
      .join(" ");
    if (!combinedText.trim()) return;
    if (isBillingQuotaMessage(combinedText)) {
      lastBillingToastRef.current = last.info.id;
      showToast.error(combinedText.slice(0, 400) + " — free quota/balance exhausted. (https://opencode.ai/zen)", {
        duration: 10000,
      });
    }
  }, [messages, isBillingQuotaMessage]);

  // opencode 통신 실패(APIError 등) — 빈 assistant로 끝나 조용히 넘어가던 것을 토스트로 알린다.
  // MessageAbortedError(사용자 취소)·MessageOutputLengthError(전용 모달 있음)는 제외.
  useEffect(() => {
    if (!messages || messages.length === 0) return;
    const last = messages[messages.length - 1] as unknown as {
      info?: { id?: string; role?: string; error?: { name?: string; data?: { message?: string } } };
    };
    if (last?.info?.role !== 'assistant') return;
    const msgId = last.info?.id;
    if (!msgId || lastTurnErrorToastRef.current === msgId) return;
    const err = last.info?.error;
    if (!err) return;
    const name = err.name ?? 'UnknownError';
    if (name === 'MessageAbortedError') return;
    if (name === 'MessageOutputLengthError') return; // length 전용 처리 있음
    lastTurnErrorToastRef.current = msgId;
    const detail = typeof err.data?.message === 'string' ? err.data.message : '';
    const isConnect = /cannot connect|unable to connect|typo in the url|ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|network|socket|timeout|timed out/i.test(`${name} ${detail}`);
    showToast.error(
      isConnect
        ? `opencode 연결 실패 (${name})${detail ? ` — ${detail.slice(0, 300)}` : ''} — 네트워크·엔드포인트 확인 후 compact·truncate로 컨텍스트를 줄이고 재시도하세요.`
        : `모델 응답 실패 (${name})${detail ? ` — ${detail.slice(0, 300)}` : ''} — truncate 후 재시도하거나 모델을 바꾸세요.`,
      { duration: 10000 },
    );
  }, [messages]);

  const lastCompactAtRef = useRef<number>(0)
  // 컨텍스트 초과(length) — 실제 한계 도달 시에만 표시 (오탐 방지, compact 후 무시)
  useEffect(() => {
    if (!messages || messages.length === 0) return;
    if (ctx.isLoading) return;
    // 가장 최근 length 메시지 찾기 — 마지막 메시지가 length일 때만 유효
    let lengthIdx = -1;
    let lengthMsg: any = null;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m: any = messages[i];
      const finish = (m.info as any)?.finish;
      const errName = (m.info as any)?.error?.name;
      const isLength = finish === "length" || errName === "MessageOutputLengthError" || m.parts?.some((p: any) => p.type === "step-finish" && p.reason === "length");
      if (isLength) { lengthIdx = i; lengthMsg = m; break; }
    }
    if (!lengthMsg) return;
    if (lastLengthToastRef.current === lengthMsg.info.id) return;
    const isLast = lengthIdx === messages.length - 1;
    if (!isLast) return;
    const msgTime = (lengthMsg as any)?.info?.time?.created ?? 0
    if (msgTime && msgTime < lastCompactAtRef.current) return;
    const hasAnyAfter = messages.length - 1 > lengthIdx;
    if (hasAnyAfter) return;
    // Output vs Context 구분: MessageOutputLengthError만 output, 나머지는 context (step-finish length는 usage로 구분)
    const errName = (lengthMsg as any)?.info?.error?.name as string | undefined;
    const isOutput = errName === 'MessageOutputLengthError';
    const isContext = !isOutput;
    // Context limit는 usage가 높을 때만 유효, Output limit는 usage와 무관
    if (isContext && (ctx.usagePercentage == null || ctx.usagePercentage < 85)) return;
    lastLengthToastRef.current = lengthMsg.info.id;
    const pct = ctx.usagePercentage ? Math.round(ctx.usagePercentage) : 0;
    const total = ctx.totalTokens ?? 0;
    const limit = ctx.contextLimit ?? 0;
    const dbg = ` [dbg: usage ${pct}% (${total.toLocaleString()}/${limit ? limit.toLocaleString() : '?'}) tokens, finish=${(lengthMsg as any)?.info?.finish ?? 'length'}, error=${errName ?? 'none'}, isLast=${isLast}, idx=${lengthIdx}/${messages.length - 1}]`;
    showToast.error(
      isOutput
        ? `Output limit reached (finish=length). The model hit its output token limit — try Continue to split and continue.${dbg}`
        : `Context limit reached (finish=length, ${pct ? pct + "%" : "limit exceeded"}). Clean up with summarize (compact) or truncating previous messages.${dbg}`,
      { duration: 8000 }
    );
    setLengthModal({ open: true, messageId: lengthMsg.info.id });
  }, [messages, ctx.usagePercentage, ctx.isLoading, ctx.totalTokens, ctx.contextLimit]);

  const handleCompact = useCallback(async () => {
    if (!sessionId) return;
    setIsCompacting(true);
    try {
      // ctx.currentModel 은 preferences.defaultModel 을 우선하고, 없으면 최신
      // assistant 메시지의 providerID/modelID 로부터 유도된다. 그것조차 없으면
      // 실제 대화 메시지의 model 메타데이터를 역방향으로 탐색한다. 그마저 없으면
      // 하드코딩된 모델로 조용히 진행하는 대신 명확한 오류를 던진다.
      let modelStr = ctx.currentModel;
      if (!modelStr && messages?.length) {
        for (let i = messages.length - 1; i >= 0; i--) {
          const info = (messages[i] as any)?.info;
          if (info && info.providerID && info.modelID) {
            modelStr = `${info.providerID}/${info.modelID}`;
            break;
          }
        }
      }
      if (!modelStr) throw new Error("No model info found. Select a model first, then run summarize (compact).");
      const slashIdx = modelStr.indexOf("/");
      if (slashIdx === -1) throw new Error(`Invalid model info (${modelStr}). Select a model again.`);
      const providerID = modelStr.slice(0, slashIdx);
      const modelID = modelStr.slice(slashIdx + 1);
      if (!providerID || !modelID) throw new Error("Invalid model info.");
      // 큐 최상단에 compact op로 넣는다 — 실행 중 턴이 끝나면 가장 먼저 요약된다.
      // 직접 호출하면 턴 실행 중에 끼어들어 순서가 어긋난다.
      const queue = await enqueueOp.mutateAsync({ sessionID: sessionId, text: '', directory: repoDirectory, kind: 'compact', model: { providerID, modelID }, toTop: true });
      const op = [...queue].reverse().find((q: any) => q?.kind === 'compact');
      if (op) pendingOpsRef.current.set(op.id, { kind: 'compact' });
      lastCompactAtRef.current = Date.now()
      showToast.success("Compact queued at top — runs when the current turn finishes.", { duration: 4000 });
      setLengthModal({ open: false, messageId: null });
      setWindowStart(null);
      // 컴팩트 후에는 최근만 보이고 하단으로
      requestAnimationFrame(() => {
        const c = messageContainerRef.current;
        if (c) c.scrollTop = c.scrollHeight;
      });
    } catch (e) {
      showToast.error((e as Error).message || "Failed to queue compact. Try truncating earlier messages manually.");
    } finally {
      setIsCompacting(false);
    }
  }, [sessionId, ctx.currentModel, messages, enqueueOp, repoDirectory]);

  const handleAutoTruncate = useCallback(async () => {
    if (!messages || !sessionId) return;
    // length 메시지 이전의 유저 메시지부터 잘라내어 최근 턴을 제거
    const lengthIdx = messages.findIndex((m: any) => (m.info as any)?.finish === "length" || (m.info as any)?.error?.name === "MessageOutputLengthError" || m.parts?.some((p: any) => p.type === "step-finish" && p.reason === "length"));
    if (lengthIdx < 0) return;
    // 이전 유저 메시지 찾기 (없으면 length 메시지 자체를 커서로)
    let cursorId: string | null = null;
    for (let i = lengthIdx; i >= 0; i--) {
      if (messages[i].info.role === "user") { cursorId = messages[i].info.id; break; }
    }
    cursorId = cursorId ?? (messages[lengthIdx] as any).info.id;
    if (!cursorId) return;
    try {
      const res = await truncateSession.mutateAsync({ sessionID: sessionId, messageID: cursorId });
      if (res?.success) {
        showToast.success(`Truncated ${res.messagesRemoved ?? ""} previous message(s). Try again.`);
        setLengthModal({ open: false, messageId: null });
      }
    } catch (e) {
      showToast.error((e as Error).message || "Failed to truncate messages.");
    }
  }, [messages, sessionId, truncateSession]);

  const sendPromptContinue = useSendPrompt(opcodeUrl, repoDirectory)
  const handleContinueOutput = useCallback(async () => {
    if (!sessionId) return
    try {
      setLengthModal({ open: false, messageId: null })
      await sendPromptContinue.mutateAsync({ sessionID: sessionId, parts: [{ type: 'text', text: 'Continue from where you left off. Please continue the previous response.' } as never] } as never)
      showToast.success('Continuing output...')
    } catch (e) {
      showToast.error((e as Error).message || 'Failed to continue.')
    }
  }, [sessionId, sendPromptContinue])

  const createSessionMutation = useCreateSession(opcodeUrl, repoDirectory);
  // ... 메뉴: Download all. 출력 시점에 서버에서 전체를 로드해 내보낸다.
  // 채팅 캐시를 통째로 불리지 않게 별도 로컬 배열로 읽는다 (메모리 작업 보호).
  const exportingRef = useRef(false);
  const handleExportFile = useCallback(async (format: SessionExportFormat | 'pdf' | 'json') => {
    if (!sessionId) {
      showToast.error('No session selected.');
      return;
    }
    if (exportingRef.current) {
      showToast.info('Export already in progress…');
      return;
    }
    exportingRef.current = true;
    try {
      showToast.info('Loading all messages for export…');
      const { messages: list, total } = await loadAllSessionMessages(sessionId);
      if (!list || list.length === 0) {
        showToast.error('No messages to export yet.');
        return;
      }
      const title = (session as unknown as { title?: string })?.title || 'Untitled Session';
      const countNote = total > list.length ? ` (${list.length} of ${total})` : '';
      if (format === 'pdf') {
        if (!printSessionPdf(list, title)) {
          showToast.error('Popup blocked — allow popups for this site to print/PDF.');
        } else {
          showToast.success(`Exported ${list.length} message(s) as .pdf${countNote}`);
        }
        return;
      }
      if (format === 'json') {
        downloadTextFile(sessionFileName(title, 'json'), JSON.stringify(list, null, 2), 'application/json');
        showToast.success(`Exported ${list.length} message(s) as .json${countNote}`);
        return;
      }
      const content = format === 'md'
        ? buildSessionMarkdown(list, title)
        : format === 'html'
          ? buildSessionHtml(list, title, true)
          : buildSessionText(list, title);
      const mime = format === 'html' ? 'text/html' : format === 'md' ? 'text/markdown' : 'text/plain';
      downloadTextFile(sessionFileName(title, format), content, mime);
      showToast.success(`Exported ${list.length} message(s) as .${format}${countNote}`);
    } catch (e) {
      showToast.error((e as Error)?.message ?? 'Export failed.');
    } finally {
      exportingRef.current = false;
    }
  }, [opcodeUrl, sessionId, repoDirectory, session]);
  const handleNewSession = useCallback(async () => {
    try {
      const s = await createSessionMutation.mutateAsync({});
      setLengthModal({ open: false, messageId: null });
      navigate(`/repos/${repoId}/sessions/${s.id}`);
      showToast.success("New session created");
    } catch (e) {
      showToast.error((e as Error).message || "Failed to create new session");
    }
  }, [createSessionMutation, navigate, repoId]);

  const { scrollToBottom, markDisengaged, holdFollow, releaseFollowHold } = useAutoScroll({
    containerRef: messageContainerRef,
    containerNode,
    messages,
    sessionId,
    // 히스토리 열람 중(windowStart!==null)에는 자동 추종이 하단으로
    // 끌어당기지 않게 끈다. 하단 고정이면 다시 켠다.
    enabled: effectiveAutoScroll && windowStart === null,
  });
  useEffect(() => { markDisengagedRef.current = markDisengaged }, [markDisengaged]);

  // 세션 변경 시 세션별 임시 오버라이드는 초기화 (설정 기본값으로 복귀)
  useEffect(() => {
    setAutoScrollOverride(null)
  }, [sessionId]);

  // permission/question 카드가 새로 뜨면(allow 버튼 포함) 하단까지 스크롤 — 카드가 길어도 버튼이 보이게
  useEffect(() => {
    if (currentPermission || currentQuestion) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => scrollToBottom())
      })
    }
  }, [currentPermission, currentQuestion, scrollToBottom])

  // 세션 첫 진입/새로고침 시 맨 아래로 스크롤 (?msg= / #message- 지정 진입은 그쪽 우선).
  // 반복 interval로 하단을 계속 강제하면 휠 스크롤과 싸우므로,
  // 즉시 1회 + 콘텐츠가 커질 때만 핀하고 실제 스크롤 제스처가 오면 영구 중단한다.
  // (pointerdown/click은 중단 조건에서 제외 — 클릭 한 번에 보호가 풀리면
  //  뒤늦은 이미지·폰트 성장을 못 따라가 새로고침 시 아래로 안 간다)
  // autoScroll 설정이 꺼져도 첫 진입 1회는 맨 아래로 간다.
  const initialScrollDoneRef = useRef<string | null>(null)
  const stopInitialPinRef = useRef(false)
  useEffect(() => {
    try { history.scrollRestoration = 'manual' } catch {}
    initialScrollDoneRef.current = null
    stopInitialPinRef.current = false
  }, [sessionId])
  useEffect(() => {
    if (!baseMessages || baseMessages.length === 0) return
    if (!visibleMessages || visibleMessages.length === 0) return
    if (initialScrollDoneRef.current === sessionId) return
    // 컨테이너가 아직 마운트 전이면(로딩 스피너) done 표시 없이 빠져나간다.
    // done부터 찍으면 화면이 붙은 뒤 deps 변화가 없어 재실행이 안 되고 맨 위에 멈춘다.
    const mounted = messageContainerRef.current ?? containerNode
    if (!mounted) return
    try {
      const sp = new URLSearchParams(window.location.search)
      const h = window.location.hash
      if (sp.get('msg') || h.startsWith('#message-') || h.startsWith('#msg=')) {
        initialScrollDoneRef.current = sessionId!
        return
      }
    } catch {}
    initialScrollDoneRef.current = sessionId!
    const pin = () => {
      const cc = messageContainerRef.current
      if (!cc) return
      // 페인트 이후 높이 기준으로 하단 고정
      requestAnimationFrame(() => {
        const c2 = messageContainerRef.current
        if (c2) c2.scrollTop = c2.scrollHeight
      })
    }
    let stopped = false
    const stop = () => { stopped = true; stopInitialPinRef.current = true }
    const guardedPin = () => { if (!stopped && !stopInitialPinRef.current) pin() }
    guardedPin()
    // 컨텐츠가 늘어나는 동안(최대 8s) 하단 유지 — 늦은 페인트·이미지·복원
    // 스크롤 대응. 커졌을 때만 핀하므로 휠과 싸우지 않고,
    // 사용자 스크롤이 오면 즉시 영구 중단한다.
    const t0 = Date.now()
    const cc0 = messageContainerRef.current
    let lastH = cc0 ? cc0.scrollHeight : 0
    const iv = setInterval(() => {
      const cc = messageContainerRef.current
      if (stopped || stopInitialPinRef.current || !cc || Date.now() - t0 > 8000) { clearInterval(iv); return }
      if (cc.scrollHeight !== lastH) { lastH = cc.scrollHeight; guardedPin() }
    }, 300)
    // 컨테이너 내 이미지 로드가 끝나도 하단 유지 (capture 단계)
    const onLoadCapture = (e: Event) => {
      if ((e.target as HTMLElement)?.tagName === 'IMG') guardedPin()
    }
    // 웹폰트 스왑으로 늦게 자라는 높이도 따라간다 (1회성)
    try {
      (document as Document).fonts?.ready.then(() => guardedPin()).catch(() => {})
    } catch {}
    const c = messageContainerRef.current
    c?.addEventListener('load', onLoadCapture, true)
    c?.addEventListener('wheel', stop, { passive: true })
    c?.addEventListener('touchmove', stop, { passive: true })
    return () => {
      clearInterval(iv)
      c?.removeEventListener('load', onLoadCapture, true)
      c?.removeEventListener('wheel', stop)
      c?.removeEventListener('touchmove', stop)
    }
  }, [baseMessages?.length, visibleMessages?.length, sessionId, containerNode])

  // 전역 단축키 액션 연결 — 채팅 입력 중이 아닐 때만 발동한다
  // (입력 중은 PromptInput이 설정값으로 직접 처리, undo/redo/fork는 미지원).
  // NOTE: Ctrl+N/W/T 등은 브라우저 예약키라 가로챌 수 없다.
  useKeyboardShortcuts({
    openModelDialog: () => setModelDialogOpen(true),
    openSessions: () => setSessionsDialogOpen(true),
    newSession: () => { void handleNewSession(); },
    closeSession: () => navigate(`/repos/${repoId}`),
    openSettings: () => openSettings(),
    compact: () => { void handleCompact(); },
    submitPrompt: () => {
      const submitButton = document.querySelector(
        "[data-submit-prompt]",
      ) as HTMLButtonElement;
      submitButton?.click();
    },
    abortSession: () => {
      if (sessionId) {
        abortSession.mutate(sessionId);
      }
    },
  });



  

  // 로그/검색/런 패널에서 해당 채팅으로 이동. 타겟이 윈도우 밖이면
  // 먼저 포함되게 옮기고(커밋 후 엘리먼트가 생긴다), 최대 30프레임 재시도한다.
  // 폴링은 최근 N개만 들고 있으므로, 타겟이 캐시에 없으면 range API로
  // 주문형 로드한 뒤 이동한다 (전체 목록 폴링 없이 구형 메시지 접근).
  const scrollToMessage = useCallback((messageID: string) => {
    setHighlightedMessageID(messageID);
    holdFollow();
    stopInitialPinRef.current = true;
    navLockUntilRef.current = Date.now() + 1200;
    const baseOf = (list: MessageWithParts[] | undefined) => {
      if (!list) return undefined;
      const editIndex = hiddenAfterID ? list.findIndex((m) => m.info.id === hiddenAfterID) : -1;
      return editIndex >= 0 ? list.slice(0, editIndex + 1) : list;
    };
    const moveWindowTo = (idx: number, len: number) => {
      const cur = windowStartRef.current ?? Math.max(0, len - WINDOW_SIZE);
      if (idx < cur || idx >= cur + WINDOW_SIZE) {
        setWindowStart(Math.max(0, Math.min(idx - 5, len - WINDOW_SIZE)));
      }
    };
    // 착지 확정: smooth scrollIntoView는 autoScroll 하단핀·보상 스크롤과 싸워
    // 엉뚱한 곳에 멈춘다. 컨테이너 scrollTop을 직접 계산해 중앙에 꽂고,
    // 렌더 지연에 대비해 2.5초까지 재시도한다.
    let tries = 0;
    const t0 = Date.now();
    const attempt = () => {
      const cc = messageContainerRef.current;
      const el = document.getElementById(`message-${messageID}`);
      if (el && cc) {
        const elTop = el.getBoundingClientRect().top - cc.getBoundingClientRect().top + cc.scrollTop;
        cc.scrollTop = Math.max(0, elTop - cc.clientHeight / 2 + el.clientHeight / 2);
        return;
      }
      if (tries++ < 90 || Date.now() - t0 < 2500) requestAnimationFrame(attempt);
    };
    const base = baseOf(baseMessagesRef.current);
    const idx = base ? base.findIndex((m) => m.info.id === messageID) : -1;
    if (idx >= 0 && base) {
      moveWindowTo(idx, base.length);
      requestAnimationFrame(() => requestAnimationFrame(attempt));
      return;
    }
    if (!sessionId) {
      requestAnimationFrame(() => requestAnimationFrame(attempt));
      return;
    }
    void ensureMessageLoaded(queryClient, opcodeUrl, sessionId, repoDirectory, messageID).then((ok) => {
      if (ok) {
        const fresh = queryClient.getQueryData<MessageListResponse>(messagesQueryKey(opcodeUrl, sessionId, repoDirectory));
        const next = baseOf(fresh);
        const i2 = next ? next.findIndex((m) => m.info.id === messageID) : -1;
        if (i2 >= 0 && next) moveWindowTo(i2, next.length);
      }
      requestAnimationFrame(() => requestAnimationFrame(attempt));
    });
  }, [holdFollow, hiddenAfterID, queryClient, opcodeUrl, sessionId, repoDirectory]);

  const [searchParams, setSearchParams] = useSearchParams();

  // 채팅 마크다운 파일 링크 → 세션 파일 탐색기에서 해당 파일 선택.
  // fullscreen=1이면 전체화면 파일 브라우저 시트로 연다 (새 탭에서 링크를 열었을 때).
  const fileFromQuery = searchParams.get('file');
  const fullscreenFromQuery = searchParams.get('fullscreen') === '1';
  useEffect(() => {
    if (!fileFromQuery) return;
    setExplorerSelectedPath(fileFromQuery);
    if (fullscreenFromQuery) setFileBrowserFullscreenOpen(true);
  }, [fileFromQuery, fullscreenFromQuery]);

  // 존재하지 않는 ID로의 반복 range 호출을 막는 가드
  const deepLinkMissRef = useRef<string | null>(null);
  useEffect(() => {
    const msgFromQuery = searchParams.get('msg');
    const hash = window.location.hash;
    const msgFromHash = hash.startsWith('#message-') ? hash.slice(9) : hash.startsWith('#msg=') ? hash.slice(5) : null;
    const msgID = msgFromQuery || msgFromHash;
    if (!msgID) return;
    if (!messages || !baseMessages) return;
    const idx = baseMessages.findIndex((m) => m.info.id === msgID);
    // 캐시에 없어도 scrollToMessage가 range API로 주문형 로드 후 이동한다.
    // 단, 로드 실패한 ID는 폴링마다 재시도하지 않는다.
    if (idx === -1) {
      if (deepLinkMissRef.current === msgID) return;
      deepLinkMissRef.current = msgID;
    } else {
      deepLinkMissRef.current = null;
    }
    // 윈도우 포함 + 스크롤 재시도는 scrollToMessage가 담당하므로
    // 여기서는 파라미터만 소비한다 (재실행돼도 clear済라 바로 리턴, 루프 없음)
    if (msgFromQuery) setSearchParams({}, { replace: true });
    if (msgFromHash) history.replaceState(null, '', window.location.pathname + window.location.search);
    scrollToMessage(msgID);
  }, [searchParams, setSearchParams, messages, baseMessages, scrollToMessage]);

  const handleFileClick = useCallback(async (filePath: string) => {
    const normalizedFilePath = filePath.replace(/\\/g, '/')
    let pathToOpen = normalizedFilePath

    if (repo?.workspaceRel) {
      const repoRoot = repo.workspaceRel
      // 절대경로(file:// URL, 드라이브 문자, workspace 절대경로) → wsPath 환산 시도.
      const absMatch = normalizedFilePath.match(/(?:file:\/{2,3})?(?:[a-zA-Z]:)?\/.*\/repos\/([^/]+)(\/.*)?$/)
      if (absMatch) {
        const [, dirName, rest] = absMatch
        pathToOpen = rest && rest !== '/' ? `${dirName}${rest}` : `${dirName}`
      } else if (normalizedFilePath.startsWith('chat_uploads/')) {
        pathToOpen = toWsPath(normalizedFilePath, repoRoot)
      } else if (!/^[a-zA-Z]:[\\/]/.test(normalizedFilePath) && !normalizedFilePath.startsWith('/')) {
        const candidates = normalizedFilePath.includes('/')
          ? [
              toWsPath(normalizedFilePath, repoRoot),
              toWsPath(`chat_uploads/${normalizedFilePath}`, repoRoot),
              normalizedFilePath,
            ]
          : [
              toWsPath(`chat_uploads/${normalizedFilePath}`, repoRoot),
              toWsPath(normalizedFilePath, repoRoot),
              normalizedFilePath,
            ]
        for (const candidate of candidates) {
          const exists = await fetch(`${API_BASE_URL}/api/files/${candidate}`)
            .then((res) => res.ok)
            .catch(() => false)
          if (exists) {
            pathToOpen = candidate
            break
          }
        }
      }
    }
    
    setSelectedFilePath(pathToOpen)
    // 채팅에서 연 파일이 우선되도록 탐색기 선택은 비운다.
    setExplorerSelectedPath(undefined)
    setFileBrowserOpen(true)
  }, [repo?.workspaceRel]);

  // 채팅 마크다운의 상대 파일 링크는 기본적으로 우리 파일 탐색기에서 연다.
  useEffect(() => {
    const onOpenFile = (e: Event) => {
      const path = (e as CustomEvent<string>).detail
      if (typeof path === 'string' && path) void handleFileClick(path)
    }
    window.addEventListener('webui:open-file', onOpenFile)
    return () => window.removeEventListener('webui:open-file', onOpenFile)
  }, [handleFileClick]);

  const handleSessionTitleUpdate = useCallback((newTitle: string) => {
    if (sessionId) {
      updateSession.mutate({ sessionID: sessionId, title: newTitle });
    }
  }, [sessionId, updateSession]);

  const handleFileBrowserClose = useCallback(() => {
    setFileBrowserOpen(false)
    setSelectedFilePath(undefined)
  }, []);

  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    const container = splitContainerRef.current
    if (!container) return

    const onMove = (ev: MouseEvent) => {
      const rect = container.getBoundingClientRect()
      const nextWidth = Math.min(Math.max(rect.right - ev.clientX, 260), rect.width * 0.6)
      setFilePanelWidth(nextWidth)
    }

    const onUp = () => {
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }

    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, []);

  const handleQuestionReply = useCallback(async (requestID: string, answers: string[][]) => {
    if (!openCodeClient) return
    await openCodeClient.replyToQuestion(requestID, answers)
  }, [openCodeClient]);

  const handleQuestionReject = useCallback(async (requestID: string) => {
    if (!openCodeClient) return
    await openCodeClient.rejectQuestion(requestID)
  }, [openCodeClient]);

  const handlePermissionResponse = useCallback(async (
    permissionID: string,
    permissionSessionID: string,
    response: PermissionResponse
  ) => {
    if (!openCodeClient) return
    if (currentPermission?.v2) {
      await openCodeClient.respondToPermissionV2(permissionID, response)
    } else {
      await openCodeClient.respondToPermission(permissionSessionID, permissionID, response)
    }
  }, [openCodeClient, currentPermission]);

  const handleExecuteCommand = useCallback(async (command: CommandWithScope, run: boolean, args: string) => {
    if (!sessionId) return
    const text = args ? `/${command.name} ${args}` : `/${command.name}`
    setInjectedCommand((prev) => ({
      token: (prev?.token ?? 0) + 1,
      text,
      run,
    }))
  }, [sessionId]);

  const handleRecallUseInChat = useCallback((text: string) => {
    // Recall 검색 결과를 채팅 입력으로 보낸다 — PromptInput이 injectedPrompt를 소비
    setInjectedPrompt((prev) => ({
      token: (prev?.token ?? 0) + 1,
      text,
    }))
  }, []);

  const handleInjectedConsumed = useCallback(() => {
    setInjectedCommand(null)
  }, []);

  const handleInjectedFileConsumed = useCallback(() => {
    setInjectedFile(null)
  }, []);

  // 탐색기 ... 메뉴 "Mention on chat" — FileBrowser가 주는 wsPath 그대로
  // 채팅 입력창에 @"..." 멘션으로 꽂는다 (업로드 흐름과 같은 injectedFile 경로).
  const handleMentionFile = useCallback((file: { name: string; path: string }) => {
    const ws = toWsPath(file.path, repo?.workspaceRel ?? '');
    setInjectedFile((prev) => ({
      token: (prev?.token ?? 0) + 1,
      files: [{ name: file.name, path: ws }],
    }));
  }, [repo?.workspaceRel]);

  const handleEditMessage = useCallback((messageID: string, text: string) => {
    setHiddenAfterID(messageID)
    setInjectedPrompt((prev) => ({
      token: (prev?.token ?? 0) + 1,
      text,
    }))
    // edit 버튼 클릭 시 하단 고정 해제 → 편집 후 재전송 시 하단 고정 복귀
    setWindowStart(null)
    pendingLatestPinRef.current = true
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const c = messageContainerRef.current
      if (c) c.scrollTop = c.scrollHeight
    }))
  }, []);

  const handleCancelEdit = useCallback(() => {
    setHiddenAfterID(null)
    setInjectedPrompt(null)
  }, []);

  // 파괴적 작업(truncate/delete)은 큐에 넣어 순서대로 처리한다.
  // 큐에 있으면 idle이 되는 대로 실행된다.
  // edit-resend는 본문 전송 지점에서 원자 resend 하나로 [truncate, 본문]을 넣는다
  // (enqueueResendBody). 여기서 truncate부터 하면 본문이 큐 맨끝에 밀리고,
  // 본문부터 하면 느린 abort 사이에 본문 발송이 먼저 시작돼 send -> truncate이 된다.
  // truncate/edit-resend는 예외로 sending 중인 턴이 있으면 먼저 취소한다 —
  // toTop만으로는 sending 헤드 뒤(1번)에 들어가 현 턴이 끝난 뒤에 잘라서,
  // 잘라내려는 구간이 이미 전송/생성되는 문제가 있다.
  // erase(delete)는 진행 중 턴과 무관한 단일 턴 삭제라 취소하지 않는다.
  // (enqueueOp/pendingOpsRef/완료 추적은 상단에서 선언 — TDZ 방지)
  // handleResendEdit은 낙관 UI + 취소까지만 하고 enqueue는 호출부가 한다:
  // 가위(truncate 단독)는 여기서 truncate을 넣고, 재전송은 원자 resend를 쓴다.
  const handleResendEdit = useCallback(async (messageID: string): Promise<boolean> => {
    if (!sessionId) return false
    if (messageID.startsWith('optimistic_')) return true // 로컬 전용 — 서버에 없음
    // 낙관 UI: 커서 이후를 즉시 숨긴다 (기존 onMutate와 동일)
    const messagesKey = messagesQueryKey(opcodeUrl, sessionId, repoDirectory)
    await queryClient.cancelQueries({ queryKey: messagesKey })
    const previous = queryClient.getQueryData<any[]>(messagesKey)
    try {
      const cursor = previous?.find((m: any) => m?.info?.id === messageID)
      if (previous && cursor) {
        const cursorTime = cursor.info.time?.created ?? 0
        const removedIds = new Set(
          previous.filter((m: any) => (m?.info?.time?.created ?? 0) >= cursorTime).map((m: any) => m?.info?.id),
        )
        for (const id of removedIds) dropBackfilledId(sessionId, id as string)
        queryClient.setQueryData(messagesKey, previous.filter((m: any) => (m?.info?.time?.created ?? 0) < cursorTime))
      }
      // sending 중인 턴이 있으면 먼저 취소한다 — 백엔드 abort가 sending 큐 슬롯도
      // 함께 비우므로(clearSendingOnAbort) 뒤이은 toTop enqueue가 곧바로 head가 된다.
      // abort 실패해도 truncate 자체는 진행한다.
      const cachedQueue = queryClient.getQueryData<Array<{ status?: string }>>(chatQueueKeys.session(sessionId))
      const queueSending = (cachedQueue ?? (queuedForBadge as Array<{ status?: string }>)).some((q) => q?.status === 'sending')
      if (queueSending || hasActiveSend(sessionId) || isStreaming) {
        try { await abortSession.mutateAsync(sessionId) } catch { /* abort 실패해도 truncate은 진행 */ }
      }
      setHiddenAfterID(null)
      setInjectedPrompt(null)
      // edit & resend 후 스크롤이 위로 튀는 것 방지 — 즉시 맨 아래로 고정
      setWindowStart(null)
      pendingLatestPinRef.current = true
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const c = messageContainerRef.current
        if (c) c.scrollTop = c.scrollHeight
      }))
      return true
    } catch {
      if (previous) queryClient.setQueryData(messagesKey, previous)
      return false
    }
  }, [sessionId, opcodeUrl, repoDirectory, queryClient, abortSession, queuedForBadge, isStreaming]);

  const handleTruncate = useCallback(async (messageID: string) => {
    if (!sessionId) return
    try {
      const ready = await handleResendEdit(messageID)
      if (!ready) return
      const queue = await enqueueOp.mutateAsync({ sessionID: sessionId, text: '', directory: repoDirectory, kind: 'truncate', messageID, toTop: true })
      const op = [...queue].reverse().find((q: any) => q?.kind === 'truncate' && q?.messageID === messageID)
      if (op) pendingOpsRef.current.set(op.id, { kind: 'truncate' })
    } catch {
      /* enqueue 실패는 useEnqueueQueuedChat이 토스트 표시 */
    }
  }, [sessionId, repoDirectory, enqueueOp, handleResendEdit]);

  const handleDeleteMessage = useCallback(async (messageID: string) => {
    if (!sessionId) return
    if (messageID.startsWith('optimistic_')) {
      const key = messagesQueryKey(opcodeUrl, sessionId, repoDirectory)
      queryClient.setQueryData(key, (old: any) => old?.filter((m: any) => m?.info?.id !== messageID))
      return
    }
    // 낙관 UI: 즉시 숨기고 큐에 넣어 순서대로 실행한다
    const key = messagesQueryKey(opcodeUrl, sessionId, repoDirectory)
    await queryClient.cancelQueries({ queryKey: key })
    const previous = queryClient.getQueryData<any[]>(key)
    try {
      dropBackfilledId(sessionId, messageID)
      if (previous) queryClient.setQueryData(key, previous.filter((m: any) => m?.info?.id !== messageID))
      const queue = await enqueueOp.mutateAsync({ sessionID: sessionId, text: '', directory: repoDirectory, kind: 'delete', messageID, toTop: true })
      const op = [...queue].reverse().find((q: any) => q?.kind === 'delete' && q?.messageID === messageID)
      if (op) pendingOpsRef.current.set(op.id, { kind: 'delete' })
      setHiddenAfterID(null)
      setInjectedPrompt(null)
    } catch {
      if (previous) queryClient.setQueryData(key, previous)
    }
  }, [sessionId, opcodeUrl, repoDirectory, queryClient, enqueueOp]);

  const handleInjectedPromptConsumed = useCallback(() => {
    setInjectedPrompt(null)
  }, []);

const handleGlobalDrop = useCallback(async (e: DragEvent) => {
    const files = e.dataTransfer?.files
    if (!files || files.length === 0 || !repo?.workspaceRel) return

    e.preventDefault()
    const uploadDir = toWsPath('chat_uploads', repo.workspaceRel)
    const results: { name: string; path: string }[] = []
    let lastError: string | null = null

    const allFiles = Array.from(files)
    const freshFiles = allFiles.filter((f) => !isUploadInFlight(f))
    if (freshFiles.length < allFiles.length) {
      showToast.info(`이미 업로드 중인 ${allFiles.length - freshFiles.length}개 파일은 제외합니다`)
    }
    if (freshFiles.length === 0) return

    // 영역을 즉시 띄우고 (첫 paint 확보), 진행 콜백은 스로틀로 렌더 폭풍 방지
    setGlobalUpload({ name: freshFiles[0].name, loaded: 0, total: freshFiles[0].size || 1, index: 1, count: freshFiles.length })
    let lastProgAt = 0
    for (let i = 0; i < freshFiles.length; i++) {
      const file = freshFiles[i]
      setGlobalUpload({ name: file.name, loaded: 0, total: file.size || 1, index: i + 1, count: freshFiles.length })
      try {
        const data = await uploadFileWithProgress(`${API_BASE_URL}/api/files/${uploadDir}`, file, (loaded, total) => {
          const now = Date.now()
          if (now - lastProgAt < 150) return
          lastProgAt = now
          setGlobalUpload({ name: file.name, loaded, total: total || file.size || 1, index: i + 1, count: freshFiles.length })
        })
        const savedName: string = data?.name || file.name
        // 백엔드 응답 path는 이미 wsPath (`<repo>/chat_uploads/<saved>`) — 그대로 쓴다.
        results.push({ name: savedName, path: data?.path || toWsPath(`chat_uploads/${savedName}`, repo.workspaceRel) })
      } catch (e) {
        if (e instanceof DuplicateUploadError) continue
        if (!lastError) lastError = e instanceof Error ? e.message : 'Upload failed'
        continue
      }
    }
    setGlobalUpload(null)

if (results.length > 0) {
      setInjectedFile((prev) => ({
        token: (prev?.token ?? 0) + 1,
        files: results,
      }))
      showToast.success(`Uploaded ${results.length} file(s) to project`)
      queryClient?.invalidateQueries({ queryKey: ['files'] })
    } else {
      showToast.error(lastError || 'Upload failed')
    }
  }, [repo?.workspaceRel]);

  useEffect(() => {
    const onDragOver = (e: DragEvent) => e.preventDefault()
    const onDrop = (e: DragEvent) => {
      if (e.dataTransfer?.files?.length) {
        handleGlobalDrop(e)
      }
    }

    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('drop', onDrop)
    }
  }, [handleGlobalDrop]);

  if (repoLoading || sessionLoading) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-gradient-to-br from-background via-background to-background">
        <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!repo || !sessionId) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-gradient-to-br from-background via-background to-background text-muted-foreground">
        Session not found
      </div>
    );
  }
  
  if (!session) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-gradient-to-br from-background via-background to-background text-muted-foreground">
        Session not found
      </div>
    );
  }
  
  
  return (
    <div className="h-dvh max-h-dvh overflow-hidden bg-gradient-to-br from-background via-background to-background flex flex-col">
      <SessionDetailHeader
        repo={repo}
        sessionId={sessionId}
        sessionTitle={session.title || "Untitled Session"}
        repoId={repoId}
        isConnected={isConnected}
        isReconnecting={isReconnecting}
                isStreaming={isStreaming}
                isCancelled={isCancelledBadge}
                pendingPermissions={headerPendingPermissions}
                opcodeUrl={opcodeUrl}
        repoDirectory={repoDirectory}
        onFileBrowserOpen={() => setFileBrowserOpen(true)}
        onSettingsOpen={openSettings}
        onCommandsOpen={() => setCommandsOpen(true)}
        onPermissionRulesOpen={() => setPermissionRulesOpen(true)}
        onSessionTitleUpdate={handleSessionTitleUpdate}
        onNavOpen={() => setNavOpen(true)}
      />
      <div className="flex min-h-0 flex-1">
      {navOpen && (
        <NavigationPanel docked open onClose={() => setNavOpen(false)} onNewRepo={() => setAddRepoOpen(true)} />
      )}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {ctx.contextLimit != null && (ctx.usagePercentage ?? 0) >= 90 && (
        <div className={`px-4 py-1.5 text-xs flex items-center gap-2 border-b shrink-0 ${(ctx.usagePercentage ?? 0) >= 95 ? 'bg-red-500/10 border-red-500/30 text-red-400' : 'bg-yellow-500/10 border-yellow-500/30 text-yellow-600 dark:text-yellow-400'}`}>
          <span className="flex-1 min-w-0 truncate">
            {(ctx.usagePercentage ?? 0) >= 95
              ? `Context ${Math.round(ctx.usagePercentage ?? 0)}% (${ctx.totalTokens.toLocaleString()} / ${ctx.contextLimit.toLocaleString()}) — sending is blocked. Compact or start a new session.`
              : `Context ${Math.round(ctx.usagePercentage ?? 0)}% (${ctx.totalTokens.toLocaleString()} / ${ctx.contextLimit.toLocaleString()}) — compact을 권장합니다.`}
          </span>
          <button
            onClick={handleCompact}
            disabled={isCompacting}
            className="px-2 py-1 rounded-md bg-primary text-primary-foreground text-[11px] font-medium hover:bg-primary/90 disabled:opacity-50 shrink-0"
          >
            {isCompacting ? 'Compacting…' : 'Compact'}
          </button>
          <button
            onClick={() => handleNewSession()}
            className="px-2 py-1 rounded-md bg-[#185A8C] text-white text-[11px] font-medium hover:bg-[#0F4A7E] shrink-0"
          >
            New Session
          </button>
        </div>
      )}

      {retryInfo && (
        <div className="shrink-0 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-amber-700 dark:text-amber-300">
          <div className="flex items-center gap-2 text-xs">
            <span className="font-semibold">재시도 대기</span>
            <span className="min-w-0 flex-1 break-words">
              {formatRetryBanner(retryInfo.message, retryInfo.next, retryInfo.attempt, Date.now())}
            </span>
            <button
              onClick={() => { if (sessionId) abortSession.mutate(sessionId) }}
              className="shrink-0 rounded border border-amber-500/40 px-2 py-0.5 hover:bg-amber-500/20"
            >
              중단
            </button>
          </div>
          <p className="mt-1 break-all font-mono text-[11px] opacity-80">{retryInfo.message}</p>
          <p className="text-[11px] opacity-80">재시도 #{retryInfo.attempt}</p>
          <p className="text-[11px] opacity-80">다른 모델을 선택하면 대기 없이 바로 다시 시도할 수 있습니다.</p>
        </div>
      )}

      <div ref={splitContainerRef} className="flex-1 overflow-hidden flex relative">
        <div className="flex-1 overflow-hidden flex flex-col relative min-w-0">
          <UntrackedSuggestionBanner />
          <div key={sessionId} ref={setContainerRefs} className="flex-1 overflow-y-auto overflow-x-hidden overscroll-contain" style={{ paddingBottom: inputH + 20, overflowAnchor: 'none' }}>
            {/* 상단 고정 바: Load more + … 나란히 중앙 */}
            <div className="sticky top-0 z-10 flex items-center justify-center gap-2 py-2 bg-gradient-to-b from-background to-transparent">
              {hasMore && baseMessages && (
                <button
                  onClick={handleLoadMore}
                  disabled={isLoadingMore}
                  className="text-xs px-3 py-1.5 rounded-full border bg-card hover:bg-accent text-muted-foreground hover:text-foreground shadow-sm disabled:opacity-50"
                >
                  {isLoadingMore ? (
                    <>Loading older…</>
                  ) : (
                    <>
                      <span className="sm:hidden">Load more</span>
                      <span className="hidden sm:inline">Load more — {olderAvailable} older · click or scroll up</span>
                    </>
                  )}
                </button>
              )}
              <SessionMoreMenu
                onExport={handleExportFile}
                onOpenJump={() => setJumpOpen(true)}
                triggerClassName="inline-flex items-center px-2 py-1.5 rounded-full border bg-card shadow-sm text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
              />
            </div>
            {opcodeUrl && repoDirectory && (
              <ErrorBoundary label="MessageThread">
              <MessageThread 
                opcodeUrl={opcodeUrl} 
                sessionID={sessionId} 
                directory={repoDirectory}
                repoRoot={repo.workspaceRel}
                reposRootAbs={reposDirOf(repo.fullPath ?? '', repo.workspaceRel ?? '') ?? ''}
                messages={visibleMessages}
                isLoading={messagesLoading}
                onFileClick={handleFileClick}
                onEditMessage={handleEditMessage}
                onTruncate={handleTruncate}
                onDelete={handleDeleteMessage}
                hiddenAfterID={hiddenAfterID}
                onCancelEdit={handleCancelEdit}
                highlightedMessageID={highlightedMessageID}
                invocations={invocationByMessage}
                onOpenCommandHistory={() => setCommandsOpen(true)}
                actionsDisabled={false}
                orphanPartIds={orphanPartIds}
              />
              </ErrorBoundary>
            )}
            {currentQuestion && (
              <div className="mt-2">
                <QuestionRequestCard
                  question={currentQuestion}
                  onReply={handleQuestionReply}
                  onReject={handleQuestionReject}
                  onDismiss={dismissQuestion}
                />
              </div>
            )}
            {currentPermission && (
              <div className="mt-2">
                <PermissionRequestCard
                  permission={currentPermission}
                  pendingCount={pendingCount}
                  viewedSessionID={sessionId}
                  sessionTitles={sessionTitles}
                  repoId={repoId}
                  onRespond={handlePermissionResponse}
                  onDismiss={dismissPermission}
                />
              </div>
            )}
          </div>
          {opcodeUrl && repoDirectory && (
            <div ref={inputWrapRef} className="absolute bottom-0 left-0 right-0 flex flex-col items-center pb-1 pointer-events-none">
              {windowStart !== null && baseMessages && !tailVisible && (
                <div className="flex justify-center gap-2 py-1 pointer-events-auto">
                  <button
                    onClick={shiftWindowDown}
                    className="text-xs px-3 py-1.5 rounded-full border bg-card hover:bg-accent text-muted-foreground hover:text-foreground shadow-sm"
                  >
                    <span className="sm:hidden">Show newer</span>
                    <span className="hidden sm:inline">Show newer · scroll down</span>
                  </button>
                  <button
                    onClick={() => {
                      releaseFollowHold();
                      pendingLatestPinRef.current = true;
                      setWindowStart(null);
                    }}
                    className="text-xs px-3 py-1.5 rounded-full border bg-card hover:bg-accent text-muted-foreground hover:text-foreground shadow-sm"
                  >
                    <span className="sm:hidden">Back</span>
                    <span className="hidden sm:inline">Back to latest</span>
                  </button>
                </div>
              )}
              <div className="contents pointer-events-auto">
              <PromptInput
                opcodeUrl={opcodeUrl}
                directory={repoDirectory}
                repoRoot={repo.workspaceRel}
                uploadDir={toWsPath('chat_uploads', repo.workspaceRel)}
                sessionID={sessionId}
                disabled={!isConnected}
                onShowModelsDialog={() => setModelDialogOpen(true)}
                onShowSessionsDialog={() => setSessionsDialogOpen(true)}
                onShowHelpDialog={() => {
                  openSettings()
                }}
                injectedCommand={injectedCommand}
                onInjectedConsumed={handleInjectedConsumed}
                injectedFile={injectedFile}
                onInjectedFileConsumed={handleInjectedFileConsumed}
                injectedPrompt={injectedPrompt}
                onInjectedPromptConsumed={handleInjectedPromptConsumed}
                onSubmitted={handleCancelEdit}
                onCancelEdit={handleCancelEdit}
                editTargetMessageID={hiddenAfterID}
                onResendEdit={handleResendEdit}
                autoScrollEnabled={effectiveAutoScroll}
                onAutoScrollChange={setAutoScrollOverride}
                onCompact={handleCompact}
                onNewSession={handleNewSession}
                isStreaming={isStreaming}
                queueActivityLabel={null}
              />
            </div>
            </div>
          )}
          {globalUpload && (
            <div className="absolute bottom-24 left-1/2 -translate-x-1/2 z-40 w-[320px] max-w-[80%] px-3 py-2 rounded-lg text-xs bg-blue-500/10 border border-blue-500/30 text-blue-600 dark:text-blue-400 backdrop-blur-md">
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="truncate">업로드 중 {globalUpload.index}/{globalUpload.count} — {globalUpload.name}</span>
                <span className="font-mono shrink-0">{Math.round((globalUpload.loaded / Math.max(globalUpload.total, 1)) * 100)}%</span>
              </div>
              <div className="h-1.5 rounded-full bg-blue-500/20 overflow-hidden">
                <div
                  className="h-full bg-blue-500 transition-[width]"
                  style={{ width: `${Math.min(100, Math.round((globalUpload.loaded / Math.max(globalUpload.total, 1)) * 100))}%` }}
                />
              </div>
            </div>
          )}
        </div>

        {fileBrowserOpen && (
          <div
            className="w-1.5 shrink-0 cursor-col-resize bg-border/50 hover:bg-blue-500/70 active:bg-blue-500 transition-colors"
            onMouseDown={handleResizeStart}
            title="Drag to resize"
          />
        )}

        {fileBrowserOpen && (
          <SessionFilePanel
            basePath={repo.workspaceRel}
            repoName={repo.repoUrl?.split("/").pop()?.replace(".git", "") || repo.workspaceRel || "Repository"}
            initialSelectedFile={selectedFilePath}
            selectedFilePath={explorerSelectedPath}
            width={filePanelWidth}
            onClose={handleFileBrowserClose}
            onOpenFullscreen={() => setFileBrowserFullscreenOpen(true)}
            onMentionFile={handleMentionFile}
            onFileSelect={(f) => setExplorerSelectedPath(f.path)}
          />
        )}
      </div>
      </div>
      </div>

<FileBrowserSheet
          isOpen={fileBrowserFullscreenOpen}
          // M6: 닫을 때 기억한 파일 경로를 함께 지운다. 남기면 시트를 다시 열 때
          // initialSelectedFile 로 뷰어가 곧바로 재마운트되어 Y.Doc·이미지가 매번 새로 생긴다.
          onClose={() => {
            setFileBrowserFullscreenOpen(false)
            setSelectedFilePath(undefined)
            setExplorerSelectedPath(undefined)
          }}
        basePath={repo?.workspaceRel}
        repoName={repo?.repoUrl?.split("/").pop()?.replace(".git", "") || repo?.workspaceRel || "Repository"}
        initialSelectedFile={explorerSelectedPath ?? selectedFilePath}
        onMentionFile={handleMentionFile}
        onFileSelect={(f) => setExplorerSelectedPath(f.path)}
      />

      <ModelSelectDialog
        open={modelDialogOpen}
        onOpenChange={setModelDialogOpen}
        opcodeUrl={opcodeUrl}
        directory={repoDirectory}
      />

      {/* Sessions Dialog */}
      <Dialog open={sessionsDialogOpen} onOpenChange={setSessionsDialogOpen}>
        <DialogContent className="max-w-4xl max-h-[80vh]">
          <DialogTitle>Sessions</DialogTitle>
          <div className="overflow-y-auto max-h-[60vh] mt-4">
            {opcodeUrl && (
              <SessionList
                opcodeUrl={opcodeUrl}
                directory={repoDirectory}
                activeSessionID={sessionId || undefined}
                repoId={repoId || undefined}
                sessionHrefBase={
                  window.location.pathname.match(/\/repos\/(\d+)\/sessions\//)
                    ? `/repos/${window.location.pathname.match(/\/repos\/(\d+)\/sessions\//)![1]}/sessions`
                    : undefined
                }
                onSelectSession={(sessionID) => {
                  // Navigate to the correct repo session URL pattern
                  const currentPath = window.location.pathname
                  const repoMatch = currentPath.match(/\/repos\/(\d+)\/sessions\//)
                  if (repoMatch) {
                    const repoId = repoMatch[1]
                    navigate(`/repos/${repoId}/sessions/${sessionID}`)
                  } else {
                    // Fallback for direct session access
                    navigate(`/session/${sessionID}`)
                  }
                  setSessionsDialogOpen(false)
                }}
              />
            )}
          </div>
        </DialogContent>
      </Dialog>

      <CommandsPanel
        open={commandsOpen}
        onClose={() => setCommandsOpen(false)}
        opcodeUrl={opcodeUrl}
        sessionID={sessionId}
        directory={repoDirectory}
        repoId={repoId}
        onExecuteCommand={handleExecuteCommand}
        onScrollToMessage={scrollToMessage}
        onUseInChat={handleRecallUseInChat}
      />
      <SessionJumpDialog
        open={jumpOpen}
        onClose={() => setJumpOpen(false)}
        sessionId={sessionId}
        onJump={(id) => {
          // 모달(스크롤 잠금·포커스 복원·닫힘 애니메이션)이 끝난 뒤 이동해야
          // smooth 스크롤이 중간에 끊기거나 무시되지 않는다.
          setJumpOpen(false);
          setTimeout(() => scrollToMessage(id), 250);
        }}
      />

      <PermissionRulesDialog
        open={permissionRulesOpen}
        onOpenChange={setPermissionRulesOpen}
        repoId={repoId}
        sessionId={sessionId}
      />


      <AddRepoDialog open={addRepoOpen} onOpenChange={setAddRepoOpen} />

      <Dialog open={lengthModal.open} onOpenChange={(o) => setLengthModal({ open: o, messageId: o ? lengthModal.messageId : null })}>
        <DialogContent className="max-w-lg">
          <DialogTitle>{(() => {
            const m = messages?.find((x: unknown) => (x as { info: { id: string } }).info.id === lengthModal.messageId) as unknown as { info: { error?: { name?: string } } } | undefined
            const isOutput = m?.info?.error?.name === 'MessageOutputLengthError'
            return isOutput ? 'Output limit reached' : 'Context limit exceeded'
          })()}</DialogTitle>
          <div className="mt-2 space-y-3 text-sm">
            <p className="text-muted-foreground">
              {(() => {
                const m = messages?.find((x: unknown) => (x as { info: { id: string } }).info.id === lengthModal.messageId) as unknown as { info: { error?: { name?: string } } } | undefined
                const isOutput = m?.info?.error?.name === 'MessageOutputLengthError'
                if (isOutput) return <>The model hit its <span className="font-mono font-bold text-amber-500">output limit (finish=length)</span>. The response was cut off because the output token limit was reached, not the context window. Try Continue to split and continue.</>
                return <>The model response was truncated with <span className="font-mono font-bold text-red-500">finish=length</span>. The context has reached its limit ({ctx.contextLimit ? `${ctx.contextLimit.toLocaleString()} tokens` : "exceeded"}), so normal generation is no longer possible.{ctx.usagePercentage ? ` Currently using ${Math.round(ctx.usagePercentage)}% (${ctx.totalTokens.toLocaleString()} tokens).` : ""}</>
              })()}
            </p>
            <p className="text-xs text-muted-foreground">For output limit: Continue will send a follow-up to resume. For context limit: summarize (compact) reduces context by summarizing the conversation on the server. If it fails, truncate earlier messages instead.</p>
            <div className="flex gap-2 justify-end pt-2 flex-wrap">
              <button
                onClick={() => setLengthModal({ open: false, messageId: null })}
                className="px-3 py-1.5 rounded-md border text-sm"
              >
                Close
              </button>
              {(() => {
                const m = messages?.find((x: unknown) => (x as { info: { id: string } }).info.id === lengthModal.messageId) as unknown as { info: { error?: { name?: string } } } | undefined
                const isOutput = m?.info?.error?.name === 'MessageOutputLengthError'
                return isOutput ? (
                  <button onClick={handleContinueOutput} disabled={sendPromptContinue.isPending} className="px-3 py-1.5 rounded-md bg-emerald-600 text-white text-sm disabled:opacity-50 hover:bg-emerald-700"> {sendPromptContinue.isPending ? 'Continuing...' : 'Continue (split)'} </button>
                ) : null
              })()}
              <button
                onClick={handleAutoTruncate}
                disabled={truncateSession.isPending}
                className="px-3 py-1.5 rounded-md bg-yellow-500/10 border border-yellow-500/30 text-yellow-700 dark:text-yellow-400 text-sm disabled:opacity-50"
              >
                {truncateSession.isPending ? "Processing..." : "Truncate previous messages"}
              </button>
              <button
                onClick={handleCompact}
                disabled={isCompacting}
                className="px-3 py-1.5 rounded-md bg-primary text-primary-foreground text-sm disabled:opacity-50"
              >
                {isCompacting ? "Queueing..." : "Compact"}
              </button>
              <button
                onClick={handleNewSession}
                disabled={createSessionMutation.isPending}
                className="px-3 py-1.5 rounded-md bg-[#185A8C] text-white text-sm disabled:opacity-50 hover:bg-[#0F4A7E]"
              >
                {createSessionMutation.isPending ? "Creating..." : "New Session"}
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
