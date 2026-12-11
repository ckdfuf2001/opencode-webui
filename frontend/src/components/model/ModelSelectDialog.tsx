import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Loader2, Search, Check, RefreshCw, Trash2 } from "lucide-react";
import {
  getProvidersWithModels,
  fetchProviderModels,
  fetchProviderUpstreamIds,
  formatModelName,
  formatProviderName,
  invalidateProvidersCache,
  modelExistsIn,
} from "@/api/providers";
import { classifyModelSnapshot } from "@/lib/modelSnapshots";
import { settingsApi } from "@/api/settings";
import { useSettings } from "@/hooks/useSettings";
import { getSessionModelOverride, setSessionModelOverride } from "@/lib/sessionModelOverride";
import { useOpenCodeClient, useSession } from "@/hooks/useOpenCode";
import { useQueryClient } from "@tanstack/react-query";
import { useParams } from "react-router-dom";
import type { ProviderWithModels, Model } from "@/api/providers";
import { showToast } from "@/lib/toast";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { updateQueuedChatsModel } from "@/api/chat-queue";
import { chatQueueKeys } from "@/hooks/useChatQueue";

const LAST_REFRESH_STORAGE_KEY = "model-last-refresh-by-provider";

function readLastRefreshMap(): Record<string, number> {
  try {
    const raw = localStorage.getItem(LAST_REFRESH_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const result: Record<string, number> = {};
    for (const [id, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value)) result[id] = value;
    }
    return result;
  } catch {
    return {};
  }
}

function writeLastRefreshMap(map: Record<string, number>): void {
  try {
    localStorage.setItem(LAST_REFRESH_STORAGE_KEY, JSON.stringify(map));
  } catch {
    void 0
  }
}

interface ModelSelectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  opcodeUrl?: string | null;
  directory?: string;
  forDefault?: boolean;
}

export function ModelSelectDialog({
  open,
  onOpenChange,
  opcodeUrl,
  directory,
  forDefault = false,
}: ModelSelectDialogProps) {
  const [providers, setProviders] = useState<ProviderWithModels[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshingProvider, setRefreshingProvider] = useState<string | null>(null);
  const [lastRefreshByProvider, setLastRefreshByProvider] = useState<Record<string, number>>({});
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedProvider, setSelectedProvider] = useState<string>("");
  const [useAsDefault, setUseAsDefault] = useState(false);
  // F1-1: config에 있는 provider id 집합 (커스텀 판정용).
  const [customProviderIds, setCustomProviderIds] = useState<Set<string>>(new Set());
  // F1-1: 삭제 2단계 확인 중인 "provider/model".
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const { preferences, updateSettingsAsync } = useSettings();
  const client = useOpenCodeClient(opcodeUrl, directory);
  const queryClient = useQueryClient();
  const { sessionId } = useParams<{ sessionId: string }>();
  const { data: sessionData } = useSession(opcodeUrl ?? null, sessionId ?? "", directory);

  // 세션에서는 세션 모델을 현재 모델로 표시, 없으면 default fallback — useSession으로 반응형 로딩
  const sessionModelKey = (() => {
    const m = (sessionData as unknown as { model?: { providerID: string; id: string } })?.model;
    return m?.providerID && m?.id ? `${m.providerID}/${m.id}` : null;
  })();
  // 세션 오버라이드(직접 선택)가 서버값보다 우선 — 서버 session.model은
  // 제공 중지된 옛값일 수 있고 opencode에 변경 API가 없다.
  const sessionOverride = sessionId ? getSessionModelOverride(sessionId) : null;
  const currentModel = forDefault
    ? preferences?.defaultModel || ""
    : sessionId
      ? sessionOverride || sessionModelKey || preferences?.defaultModel || ""
      : preferences?.defaultModel || "";

  const loadProviders = useCallback(async () => {
    try {
      setLoading(true);
      const data = await getProvidersWithModels();
      // 커스텀 provider 를 config 에 models 없이 등록하면 모델 목록이 비어
      // 필터(모델 1개 이상)에서 통째로 사라진다. baseURL 의 /models 로 채운다.
      const filled = await Promise.all(
        data.map(async (p) => (p.models.length > 0 ? p : { ...p, models: await fetchProviderModels(p.id) })),
      );
      setProviders(filled);
      // F1-1: 커스텀 판정용 config provider 목록.
      try {
        const cfg = await settingsApi.getDefaultOpenCodeConfig();
        const ids = Object.keys((cfg?.content as { provider?: Record<string, unknown> } | undefined)?.provider ?? {});
        setCustomProviderIds(new Set(ids));
      } catch {
        /* 무시 */
      }

      if (currentModel) {
        const [providerId] = currentModel.split("/");
        setSelectedProvider(providerId);
      }
    } catch {
      // Ignore errors when loading providers
    } finally {
      setLoading(false);
    }
  }, [opcodeUrl, currentModel]);

  const refreshProvider = useCallback(async (providerId: string) => {
    if (refreshingProvider) return;
    setRefreshingProvider(providerId);
    try {
      const target = providers.find((p) => p.id === providerId);
      const label = target ? formatProviderName(target) : providerId;
      const isCustom = customProviderIds.has(providerId);
      let upstream: string[] = [];
      if (isCustom) {
        try {
          upstream = await fetchProviderUpstreamIds(providerId);
        } catch {
          showToast.error(`새로고침 실패: ${label}`, { duration: 4000 });
          return;
        }
      }
      invalidateProvidersCache();
      const fresh = await getProvidersWithModels();
      const filled = await Promise.all(
        fresh.map(async (p) => (p.models.length > 0 ? p : { ...p, models: await fetchProviderModels(p.id) })),
      );
      setProviders(filled);
      if (isCustom) {
        setUpstreamById((prev) => {
          const next = new Map(prev);
          next.set(providerId, upstream);
          return next;
        });
      }
      const now = Date.now();
      const refreshed = readLastRefreshMap();
      refreshed[providerId] = now;
      setLastRefreshByProvider(refreshed);
      writeLastRefreshMap(refreshed);
      if (isCustom) {
        const prevSnapshots = (preferences?.modelSnapshots ?? {}) as Record<string, string[]>;
        const nextSnapshots: Record<string, string[]> = {
          ...prevSnapshots,
          [providerId]: [...new Set([...(prevSnapshots[providerId] ?? []), ...upstream])],
        };
        try {
          await updateSettingsAsync({ modelSnapshots: nextSnapshots } as Parameters<typeof updateSettingsAsync>[0]);
        } catch {
          void 0
        }
      }
    } finally {
      setRefreshingProvider(null);
    }
  }, [refreshingProvider, providers, customProviderIds, preferences, updateSettingsAsync]);

  // F1-1: 없어진 모델 삭제. 커스텀은 config 에서 지우고, 카탈로그는 스냅샷에서만 지운다.
  const deleteRemovedModel = useCallback(async (providerId: string, modelId: string) => {
    const isCustom = customProviderIds.has(providerId);
    if (isCustom) {
      const cfg = await settingsApi.getDefaultOpenCodeConfig();
      if (!cfg) {
        showToast.error("설정을 불러오지 못했습니다");
        return;
      }
      const content = (cfg.content ?? {}) as { provider?: Record<string, { models?: Record<string, unknown> }> };
      const entry = content.provider?.[providerId];
      if (entry?.models && modelId in entry.models) {
        const { [modelId]: _removed, ...rest } = entry.models;
        await settingsApi.updateOpenCodeConfig("default", {
          content: {
            ...content,
            provider: { ...(content.provider ?? {}), [providerId]: { ...entry, models: rest } },
          },
        } as Parameters<typeof settingsApi.updateOpenCodeConfig>[1]);
      }
    }
    // 스냅샷에서도 지운다 (두 경로 공통).
    const prev = (preferences?.modelSnapshots ?? {}) as Record<string, string[]>;
    const cur = prev[providerId] ?? [];
    const next = { ...prev, [providerId]: cur.filter((id) => id !== modelId) };
    try {
      await updateSettingsAsync({ modelSnapshots: next } as Parameters<typeof updateSettingsAsync>[0]);
    } catch {
      /* 무시 */
    }
    invalidateProvidersCache();
    await loadProviders();
    setConfirmDeleteKey(null);
  }, [customProviderIds, preferences, updateSettingsAsync, loadProviders]);

  useEffect(() => {
    if (open) {
      loadProviders();
      // 다이얼로그 열 때마다 "Use as default" 초기화
      setUseAsDefault(false);
      setLastRefreshByProvider(readLastRefreshMap());
    }
  }, [open, loadProviders]);

// Compute match rank for sorting: lower rank = better match
    const getModelMatchRank = (model: Model): number | null => {
      const queryLower = searchQuery.toLowerCase();
      if (model.name.toLowerCase().includes(queryLower)) return 0;
      if (model.id.toLowerCase().includes(queryLower)) return 1;
      return null;
    };

    const getProviderMatchRank = (provider: ProviderWithModels): number | null => {
      const queryLower = searchQuery.toLowerCase();
      if (provider.name.toLowerCase().includes(queryLower)) return 0;
      return null;
    };

    const filteredProviders = providers
      .map((provider) => {
        const providerRank = getProviderMatchRank(provider);
        const filteredModels = provider.models
          .map((model) => ({ model, rank: getModelMatchRank(model) }))
          .filter(({ rank }) => rank !== null || !searchQuery)
          .sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999))
          .map(({ model }) => model);
        
        const bestModelRank = filteredModels.length > 0 
          ? getModelMatchRank(filteredModels[0]) 
          : null;
        
        const bestRank = providerRank !== null 
          ? Math.min(providerRank, bestModelRank ?? 999)
          : bestModelRank;

        return { provider, filteredModels, bestRank };
      })
      .filter(({ filteredModels, bestRank, provider }) => {
        const matchesSearch = !searchQuery || bestRank !== null;
        const matchesProvider = !selectedProvider || provider.id === selectedProvider;
        return matchesSearch && matchesProvider && filteredModels.length > 0;
      })
      .sort((a, b) => (a.bestRank ?? 999) - (b.bestRank ?? 999))
      .map(({ provider, filteredModels }) => ({ ...provider, models: filteredModels }));

  // 다이얼로그를 열면 현재 모델 행이 보이도록 한 번만 스크롤한다.
  // 검색/필터 후에는 사용자가 목록을 조작 중이므로 다시 끌어오지 않는다.
  const selectedModelRef = useRef<HTMLDivElement | null>(null);
  const didAutoScrollRef = useRef(false);
  useEffect(() => {
    if (!open) {
      didAutoScrollRef.current = false;
      return;
    }
    if (didAutoScrollRef.current || loading) return;
    const el = selectedModelRef.current;
    if (!el) return;
    didAutoScrollRef.current = true;
    requestAnimationFrame(() => el.scrollIntoView({ block: "center" }));
  }, [open, loading, currentModel, filteredProviders]);

  // 경고 없이 바로 전환한다. 크로스모델 오염은 전송 경로의 pre-send strip이
  // 자동으로 정리하므로, 전환 시점에 사용자를 붙잡지 않는다.
  const handleModelSelect = async (providerId: string, modelId: string) => {
    await applyModelSwitch(providerId, modelId);
  };

  const applyModelSwitch = async (providerId: string, modelId: string) => {
    const newModel = `${providerId}/${modelId}`;
    const shouldUpdateDefault = forDefault || !sessionId || useAsDefault;

    // default는 세션 전환 성공/실패와 무관하게 먼저 저장한다.
    // 기존에는 세션 switch 실패 시 early-return 되면서 default 갱신이 스킵됐다.
    if (shouldUpdateDefault) {
      try {
        const updated = await updateSettingsAsync({ defaultModel: newModel });
        const prefs = (updated as unknown as { preferences?: { defaultModel?: string } })?.preferences;
        if (prefs?.defaultModel && prefs.defaultModel !== newModel) {
          throw new Error(`server returned ${prefs.defaultModel}`);
        }
        try { localStorage.setItem('opencode-default-model', newModel); } catch {}
        queryClient.setQueryData(['settings'], (old: unknown) => {
          if (!old || typeof old !== 'object') return old;
          return { ...(old as Record<string, unknown>), preferences: { ...((old as { preferences?: object }).preferences ?? {}), defaultModel: newModel } };
        });
        await queryClient.invalidateQueries({ queryKey: ['settings'] });
      } catch (e) {
        showToast.error(`Failed to update default: ${e instanceof Error ? e.message : 'unknown'}`);
        return;
      }
    }

    // 세션 전용: 기본은 세션에만 적용
    if (sessionId && client && !forDefault) {
      const sessionKey = ["opencode", "session", opcodeUrl, sessionId, directory] as const;
      const sessionsKey = ["opencode", "sessions", opcodeUrl, directory] as const;
      // 낙천 업데이트: 현재 모델이 존재하지 않는(지원 중단된) 모델이어도
      // 클릭 즉시 컴포저 라벨이 바뀌게 한다. 실패하면 되돌리고 사유를 표시한다.
      setSessionModelOverride(sessionId, newModel);
      queryClient.setQueryData(sessionKey, (old: unknown) => {
        if (!old || typeof old !== "object") return old;
        return { ...(old as Record<string, unknown>), model: { providerID: providerId, id: modelId } };
      });
      // 세션 목록의 모델 표시도 즉시 갱신
      queryClient.setQueryData(sessionsKey, (old: unknown) => {
        if (!Array.isArray(old)) return old;
        return (old as Array<Record<string, unknown>>).map((s) =>
          (s as { id?: string }).id === sessionId ? { ...s, model: { providerID: providerId, id: modelId } } : s
        );
      });
      // opencode에 세션 모델 변경 API가 없다 (POST /session/:id/model은
      // 스펙에 없고 HTML 200만 돌려줘서 persist가 안 된다 — 전환 후
      // refetch 때 옛 모델로 되돌아가던 원인). 서버 호출 없이 낙관 캐시+
      // 오버라이드+큐 동기화만 한다. 전송마다 모델을 명시하므로 실동작은 보장된다.
      // 큐에 enqueue 시점에 박아둔 모델이 있으면 새 모델로 동기화한다.
      // (안 하면 세션을 바꿔도 대기열이 실패했던 옛 모델로 발송된다.)
      // sending 항목은 서버에서 제외한다 — 이미 발송된 슬롯이라 회수 불가.
      // 큐 동기화 실패가 세션 전환까지 되돌리면 안 되므로 경고만 남긴다.
      try {
        const updated = await updateQueuedChatsModel(sessionId, { providerID: providerId, modelID: modelId });
        queryClient.setQueryData(chatQueueKeys.session(sessionId), updated);
      } catch (e) {
        showToast.warning(
          `Session model switched, but queued messages may still use the previous model: ${e instanceof Error ? e.message : "unknown error"}`,
          { duration: 6000 },
        );
      }
    }

    onOpenChange(false);
  };

  const handleProviderChange = (providerId: string) => {
    setSelectedProvider(providerId);
  };

  const getStatusBadge = (model: Model) => {
    if (model.experimental)
      return <Badge variant="secondary">Experimental</Badge>;
    if (model.status === "alpha")
      return <Badge variant="destructive">Alpha</Badge>;
    if (model.status === "beta") return <Badge variant="secondary">Beta</Badge>;
    return null;
  };

  const getModelCapabilities = (model: Model) => {
    const capabilities = [];
    if (model.reasoning) capabilities.push("Reasoning");
    if (model.tool_call) capabilities.push("Tools");
    if (model.attachment) capabilities.push("Files");
    return capabilities;
  };

  // F1-1: 이번 마운트에 새로고침한 업스트림 id (없으면 현재 목록으로 폴백).
  const [upstreamByProvider, setUpstreamById] = useState<Map<string, string[]>>(new Map());

  // F1-1: 스냅샷에는 있는데 업스트림(없으면 현재 목록)에 없는 모델 (provider별).
  const snapshots = (preferences?.modelSnapshots ?? {}) as Record<string, string[]>;
  const removedByProvider = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const p of providers) {
      const base = upstreamByProvider.get(p.id) ?? p.models.map((m) => m.id);
      const gone = classifyModelSnapshot(snapshots[p.id] ?? [], base.map((id) => ({ id }))).removed;
      if (gone.length > 0) map.set(p.id, gone);
    }
    return map;
  }, [providers, snapshots, upstreamByProvider]);
  // F1-1: 사용 중이거나 기본값인 모델이 없어졌으면 맨 위에 경고.
  // 제공 중지 행에 있거나 목록에 없으면 경고 (resolveUsableModel과 같은 판정 기준).
  const missingCurrent = (() => {
    // 목록 로딩 중·로딩 실패(빈 목록)에는 "없어진 모델"로 오판하지 않는다.
    if (loading || providers.length === 0 || !currentModel) return null
    const slash = currentModel.indexOf("/")
    if (slash > 0) {
      const removedIds = removedByProvider.get(currentModel.slice(0, slash)) ?? []
      if (removedIds.includes(currentModel.slice(slash + 1))) return currentModel
    }
    return modelExistsIn(providers, currentModel) ? null : currentModel
  })()

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl h-[80vh] max-h-[85vh] flex flex-col overflow-hidden bg-[#1a1a1a] border-[#333] text-white">
        <DialogHeader className="shrink-0">
          <DialogTitle className="text-xl font-semibold">
            Select Model
          </DialogTitle>
          {missingCurrent && (
            <div data-testid="model-removed-warning" className="mt-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">
              사용 중인 모델 {missingCurrent} 이(가) 제공 중지되었습니다. 다른 모델을 선택하세요.
            </div>
          )}
        </DialogHeader>

        <div className="flex flex-col flex-1 min-h-0 space-y-4 overflow-hidden">
          {/* Search */}
          <div className="relative">
            <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-zinc-400" />
            <Input
              placeholder="Search models or providers..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-10 bg-[#0a0a0a] border-[#333] text-white placeholder-zinc-500"
            />
          </div>

          {/* Provider Filter */}
          <div className="flex gap-2 flex-wrap">
            <Button
              variant={!selectedProvider ? "default" : "outline"}
              size="sm"
              onClick={() => handleProviderChange("")}
              className={
                !selectedProvider
                  ? "bg-blue-600 text-white"
                  : "bg-[#2a2a2a] border-[#333] text-zinc-300 hover:bg-[#333]"
              }
            >
              All Providers
            </Button>
            {providers.map((provider) => (
              <Button
                key={provider.id}
                variant={
                  selectedProvider === provider.id ? "default" : "outline"
                }
                size="sm"
                onClick={() => handleProviderChange(provider.id)}
                className={
                  selectedProvider === provider.id
                    ? "bg-blue-600 text-white"
                    : "bg-[#2a2a2a] border-[#333] text-zinc-300 hover:bg-[#333]"
                }
              >
                {formatProviderName(provider)}
              </Button>
            ))}
          </div>

          {/* Models List */}
          <div className="flex-1 min-h-0 overflow-y-auto">
            {loading ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="h-8 w-8 animate-spin text-zinc-500" />
              </div>
            ) : filteredProviders.length === 0 ? (
              <div className="text-center py-12 text-zinc-500">
                No providers or models found
              </div>
            ) : (
              <div className="space-y-4">
                {filteredProviders.map((provider) => (
                  <div key={provider.id} className="space-y-2">
                    <h3 className="font-medium text-zinc-200 flex items-center gap-2">
                      {formatProviderName(provider)}
                      {provider.api && (
                        <Badge variant="outline" className="text-xs">
                          API
                        </Badge>
                      )}
                      <>
                        <span
                          role="button"
                          tabIndex={0}
                          data-testid={`model-refresh-${provider.id}`}
                          data-provider-id={provider.id}
                          onClick={() => void refreshProvider(provider.id)}
                          className="inline-flex items-center justify-center rounded border border-[#333] bg-[#2a2a2a] px-1.5 py-0.5 text-xs text-zinc-300 hover:bg-[#333] cursor-pointer"
                          title="이 provider 모델 새로고침"
                        >
                          <RefreshCw className={`h-3 w-3 ${refreshingProvider === provider.id ? 'animate-spin' : ''}`} />
                        </span>
                        <span className="sr-only" data-testid="model-refresh-provider" data-provider-id={provider.id} onClick={() => void refreshProvider(provider.id)}>
                          refresh
                        </span>
                        <span className="sr-only" data-testid="model-refresh" data-provider-id={provider.id} onClick={() => void refreshProvider(provider.id)}>
                          refresh
                        </span>
                        {lastRefreshByProvider[provider.id] && (
                          <span className="text-xs font-normal text-zinc-500">
                            마지막 로드: {new Date(lastRefreshByProvider[provider.id] as number).toLocaleString()}
                          </span>
                        )}
                      </>
                    </h3>
                    <div className="grid gap-2 pl-4">
                      {provider.models.map((model) => {
                        const modelKey = `${provider.id}/${model.id}`;
                        const isSelected = currentModel === modelKey;
                        const capabilities = getModelCapabilities(model);

                        return (
                          <div
                            key={model.id}
                            ref={isSelected ? selectedModelRef : undefined}
                            className={`p-3 rounded-lg border cursor-pointer transition-colors ${
                              isSelected
                                ? "bg-blue-600/20 border-blue-500"
                                : "bg-[#0a0a0a] border-[#333] hover:bg-[#1a1a1a] hover:border-[#444]"
                            }`}
                            onClick={() =>
                              handleModelSelect(provider.id, model.id)
                            }
                          >
                            <div className="flex items-start justify-between">
                              <div className="flex-1">
                                <div className="flex items-center gap-2 mb-1">
                                  <h4 className="font-medium text-white">
                                    {formatModelName(model)}
                                  </h4>
                                  {isSelected && (
                                    <Check className="h-4 w-4 text-blue-400" />
                                  )}
                                  {getStatusBadge(model)}
                                </div>
                                <p className="text-sm text-zinc-400 mb-2">
                                  {model.id}
                                </p>

                                {/* Capabilities */}
                                {capabilities.length > 0 && (
                                  <div className="flex gap-1 flex-wrap mb-2">
                                    {capabilities.map((cap) => (
                                      <Badge
                                        key={cap}
                                        variant="secondary"
                                        className="text-xs"
                                      >
                                        {cap}
                                      </Badge>
                                    ))}
                                  </div>
                                )}

                                {/* Model Info */}
                                <div className="text-xs text-zinc-500 space-y-1">
                                  <div>
                                    Context:{" "}
                                    {model.limit?.context?.toLocaleString() ||
                                      "N/A"}{" "}
                                    tokens
                                  </div>
                                  <div>
                                    Output:{" "}
                                    {model.limit?.output?.toLocaleString() ||
                                      "N/A"}{" "}
                                    tokens
                                  </div>
                                  {model.cost && (
                                    <div>
                                      Cost: ${model.cost.input.toFixed(6)}
                                      /input, ${model.cost.output.toFixed(6)}
                                      /output
                                    </div>
                                  )}
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                      {/* F1-1: 없어진 모델 — 회색 행, 메타는 --, 선택 불가, 삭제만 가능. */}
                      {(removedByProvider.get(provider.id) ?? []).map((removedId) => {
                        const confirmKey = `${provider.id}/${removedId}`;
                        const confirming = confirmDeleteKey === confirmKey;
                        const inUse = currentModel === confirmKey;
                        return (
                          <div
                            key={`removed-${removedId}`}
                            data-testid="model-row-removed"
                            className="p-3 rounded-lg border border-[#333] bg-[#111] opacity-60"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-2 mb-1">
                                  <h4 className="font-medium text-zinc-400">
                                    {removedId}
                                  </h4>
                                  <Badge variant="outline" className="text-xs border-amber-500/40 text-amber-300">
                                    제공 중지
                                  </Badge>
                                </div>
                                <p className="text-xs text-zinc-500">메타 정보 없음 (--)</p>
                              </div>
                              {confirming ? (
                                <Button
                                  size="sm"
                                  variant="destructive"
                                  data-testid="model-delete-confirm"
                                  onClick={() => void deleteRemovedModel(provider.id, removedId)}
                                  className="shrink-0"
                                >
                                  {inUse ? '사용 중 — 정말 삭제' : '삭제 확인'}
                                </Button>
                              ) : (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  data-testid={`model-delete-${provider.id}-${removedId}`}
                                  onClick={() => setConfirmDeleteKey(confirmKey)}
                                  className="shrink-0 bg-[#2a2a2a] border-[#333] text-zinc-300 hover:bg-[#333]"
                                >
                                  <Trash2 className="h-4 w-4" />
                                </Button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Use as default — 세션에서만 노출, 체크 시에만 전체 적용 / 하단 모델명 표기 위 */}
          {sessionId && !forDefault && (
            <div className="flex items-center gap-2 px-1 py-1.5 rounded-md bg-[#0a0a0a] border border-[#333] shrink-0">
              <Checkbox
                id="use-as-default"
                checked={useAsDefault}
                onCheckedChange={(v) => setUseAsDefault(v === true)}
                className="border-zinc-500 data-[state=checked]:bg-blue-600 data-[state=checked]:border-blue-600"
              />
              <Label htmlFor="use-as-default" className="text-sm text-zinc-300 cursor-pointer flex-1">
                Use as default <span className="text-zinc-500">— also update default model for new sessions</span>
              </Label>
            </div>
          )}

          {/* Current Selection */}
          <div className="pt-4 border-t border-[#333] space-y-1 shrink-0">
            {sessionId && !forDefault ? (
              <>
                <p className="text-sm text-zinc-400">
                  Session model: <span className="text-white font-medium">{sessionModelKey || "— (uses default)"}</span>
                </p>
                <p className="text-sm text-zinc-400">
                  Default model: <span className="text-zinc-300 font-medium">{preferences?.defaultModel || "—"}</span>
                </p>
                {currentModel && (
                  <p className="text-xs text-zinc-500">Selected (highlighted): {currentModel}</p>
                )}
              </>
            ) : (
              currentModel && (
                <p className="text-sm text-zinc-400">
                  Current model: <span className="text-white font-medium">{currentModel}</span>
                </p>
              )
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

