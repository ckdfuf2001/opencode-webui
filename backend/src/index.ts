import { EventEmitter } from 'events'
EventEmitter.defaultMaxListeners = 20

import path from 'node:path'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { serveStatic } from '@hono/node-server/serve-static'
import { initializeDatabase } from './db/schema'
import { createRepoRoutes } from './routes/repos'
import { createSettingsRoutes } from './routes/settings'
import { createScheduleRoutes } from './routes/schedules'
import { createPermissionRuleRoutes } from './routes/permission-rules'
import { createUntrackedSuggestionsRoutes } from './routes/untracked-suggestions'
import { createHealthRoutes } from './routes/health'
import { createEventsRoutes } from './routes/events'
import { createTTSRoutes, cleanupExpiredCache } from './routes/tts'
import { createFileRoutes } from './routes/files'
import { createRegistryRoutes } from './routes/registry'
import { createConfigFileRoutes } from './routes/config-files'
import { createProvidersRoutes } from './routes/providers'
import { createPreviewRoutes } from './routes/preview'
import { createCommandRunRoutes } from './routes/command-runs'
import { createSearchRoutes } from './routes/search'
import { createClientLogRoutes } from './routes/client-logs'
import { createSessionStatusRoutes } from './routes/session-status'
import { createSessionTrimRoutes } from './routes/session-trim'
import { createNotifyRoutes } from './routes/notify'
import { createSessionRepoRoutes } from './routes/session-repos'
import { createChatQueueRoutes } from './routes/chat-queue'
import { createCommandHooksRoutes } from './routes/command-hooks'
import { createMcpRoutes } from './routes/mcp'
import { createCollabMcpRoutes } from './routes/collab-mcp'
import { createSystemRoutes } from './routes/system'
import { createExposeRoutes, createPublicExposeRoutes } from './routes/expose'
import { createHtmlViewRoutes } from './routes/html-view'
import { createFavoriteRoutes } from './routes/favorites'
import { createSessionMessageRoutes } from './routes/session-messages'
import { createSessionHealRoutes } from './routes/session-heal'
import { createSessionModelCheckRoutes } from './routes/session-model-check'
import { createPtyRoutes } from './routes/pty'
import { createCollabRoutes, registerCollabSockets } from './routes/collab'
import { getEmbeddedAsset, hasEmbeddedAssets } from './services/embedded-frontend'
import { stopConverter } from './services/doc-converter'
import { startScheduleRunner } from './services/scheduler'
import { startSessionStatusPoller, stopSessionStatusPoller } from './services/session-status'
import { startSessionStatusEvents, stopSessionStatusEvents, type SseSubscriber } from './services/session-events'
import { startReconcileSweep, stopReconcileSweep } from './services/reconcile-wire'
import { startBashWatchdog, stopBashWatchdog } from './services/bash-watchdog'
import { startPermissionAutoApprover, stopPermissionAutoApprover } from './services/permission-auto-approver'
import { startGitCommitIndexer, stopGitCommitIndexer } from './services/git-indexer'
import { migrateCommandRunsToFiles } from './services/command-run-migration'
import { startAutomationWatcher, stopAutomationWatcher } from './services/automation-watcher'
import { ensureDirectoryExists, writeFileContent, readFileContent, fileExists } from './services/file-operations'
import { SettingsService } from './services/settings'
import { mergeDefaultMcpEntries, superviseAgentBrowserDaemon, warmUpAgentBrowserDaemon, removeRepoAgentBrowserEntry, ensureScopedSocketDir, ensureLoopbackBypass } from './services/default-mcp'
import { migrateConfigMapToFiles } from './services/config-migration'
import { opencodeServerManager, prepareBackendPort, installWindowsShutdownWatchdog } from './services/opencode-single-server'
import { cleanupOrphanedDirectories } from './services/repo'
import { listRepos } from './db/queries'
import { openApiSpec } from './services/api-docs'
import { proxyRequest, setProxyDb } from './services/proxy'
import { setChatQueueDb } from './services/chat-queue'
import { logger } from './utils/logger'
import { 
  getWorkspacePath, 
  getReposPath, 
  getConfigPath,
  getOpenCodeConfigFilePath,
  getDatabasePath,
  ENV
} from '@opencode-webui/shared'

let { PORT, HOST } = ENV.SERVER
const DB_PATH = getDatabasePath()

async function ensureEnvFile(): Promise<void> {
  const envPath = path.resolve(process.cwd(), '.env')
  // E2E 하네스용 오버라이드 (.env override보다 나중에 적용 — dev/prod에는 영향 없음).
  const applyE2EPort = (): void => {
    const p = Number(process.env.E2E_BACKEND_PORT)
    if (p > 0 && Number.isInteger(p)) PORT = p
  }
  if (await fileExists(envPath)) {
    logger.info('.env found, using existing env file')
    try {
      const { config } = await import('dotenv')
      config({ path: envPath, override: true })
      const envPort = process.env.PORT ? parseInt(process.env.PORT, 10) : NaN
      if (!Number.isNaN(envPort)) PORT = envPort
      const envHost = process.env.HOST
      if (envHost) HOST = envHost
    } catch {}
    // 0.7.2+ 신규 기본값 backfill: 파일에 키가 없고 프로세스 환경에도 없으면
    // 기본 1을 추가한다. 풀만 받고 재시작한 기존 머신도 프록시 모드로 올라온다.
    try {
      let raw = await readFileContent(envPath)
      let updated = false
      if (!/^AGENT_BROWSER_SESSION_PROXY\s*=/m.test(raw) && process.env.AGENT_BROWSER_SESSION_PROXY === undefined) {
        raw = `${raw.replace(/\s*$/, '')}\nAGENT_BROWSER_SESSION_PROXY=1\n`
        process.env.AGENT_BROWSER_SESSION_PROXY = '1'
        logger.info('Backfilled .env default: AGENT_BROWSER_SESSION_PROXY=1 (session-isolation proxy)')
        updated = true
      }
      if (!/^GOMEMLIMIT\s*=/m.test(raw) && process.env.GOMEMLIMIT === undefined) {
        raw = `${raw.replace(/\s*$/, '')}\nGOMEMLIMIT=2GiB\n`
        process.env.GOMEMLIMIT = '2GiB'
        logger.info('Backfilled .env default: GOMEMLIMIT=2GiB (Go soft memory limit)')
        updated = true
      }
      if (updated) await writeFileContent(envPath, raw)
    } catch {}
    applyE2EPort()
    return
  }
  try {
    const content = [
      `# Generated by opencode-webui on ${new Date().toISOString()}`,
      `PORT=${PORT}`,
      `HOST=${HOST}`,
      `OPENCODE_SERVER_PORT=${ENV.OPENCODE.PORT}`,
      `OPENCODE_HOST=${ENV.OPENCODE.HOST}`,
      `DATABASE_PATH=${getDatabasePath()}`,
      `WORKSPACE_PATH=${getWorkspacePath()}`,
      `CORS_ORIGIN=http://localhost:${PORT}`,
      `NODE_ENV=development`,
      `AGENT_BROWSER_SESSION_PROXY=1`,
      `GOMEMLIMIT=2GiB`,
    ].join('\n') + '\n'
    await writeFileContent(envPath, content)
    logger.info('Created .env with defaults (program handling, not script copy)')
    try {
      const { config } = await import('dotenv')
      config({ path: envPath, override: true })
      const envPort = process.env.PORT ? parseInt(process.env.PORT, 10) : NaN
      if (!Number.isNaN(envPort)) PORT = envPort
      const envHost = process.env.HOST
      if (envHost) HOST = envHost
    } catch {}
  } catch (error) {
    logger.warn('Failed to ensure .env file:', error)
  }
  applyE2EPort()
}

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection (preventing crash):', reason)
})
process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception (preventing crash):', error)
})

const app = new Hono()

app.use('/*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization'],
}))

const db = initializeDatabase(DB_PATH)
setProxyDb(db)
setChatQueueDb(db)

void migrateCommandRunsToFiles(db).catch((error) => {
  logger.error('Command runs file migration failed (will retry on next boot):', error)
})

const DEFAULT_OPENCODE_CONFIG = {
  $schema: 'https://opencode.ai/config.json',
  theme: 'opencode',
  autoupdate: true,
  share: 'disabled',
  keybinds: {
    leader: 'ctrl+x',
    app_exit: 'ctrl+c,ctrl+d,<leader>q',
    editor_open: '<leader>e',
    theme_list: '<leader>t',
    sidebar_toggle: '<leader>b',
    status_view: '<leader>s',
    session_export: '<leader>x',
    session_new: '<leader>n',
    session_list: '<leader>l',
    session_timeline: '<leader>g',
    session_share: 'none',
    session_unshare: 'none',
    session_interrupt: 'escape',
    session_compact: '<leader>c',
    messages_page_up: 'pageup',
    messages_page_down: 'pagedown',
    messages_half_page_up: 'ctrl+alt+u',
    messages_half_page_down: 'ctrl+alt+d',
    messages_first: 'ctrl+g,home',
    messages_last: 'ctrl+alt+g,end',
    messages_copy: '<leader>y',
    messages_undo: '<leader>u',
    messages_redo: '<leader>r',
    messages_toggle_conceal: '<leader>h',
    model_list: '<leader>m',
    model_cycle_recent: 'f2',
    model_cycle_recent_reverse: 'shift+f2',
    command_list: 'ctrl+p',
    agent_list: '<leader>a',
    agent_cycle: 'tab',
    agent_cycle_reverse: 'shift+tab',
    input_clear: 'ctrl+c',
    input_forward_delete: 'ctrl+d',
    input_paste: 'ctrl+v',
    input_submit: 'return',
    input_newline: 'shift+return,ctrl+j',
    history_previous: 'up',
    history_next: 'down',
    session_child_cycle: '<leader>right',
    session_child_cycle_reverse: '<leader>left',
    terminal_suspend: 'ctrl+z',
  },
  // v0.12.0: 기본 permission 비움 — ask가 기본이고, 허용은 webui 룰이
  // live 자동승인자(once 응답)로 강제한다. 파일 선행 allow는 가로채기를
  // 우회하므로 넣지 않는다 (WEBUI_PERMISSION_FILE_SYNC=1 opt-in 제외).
  permission: {},
}

async function ensureDefaultConfigExists(): Promise<void> {
  const settingsService = new SettingsService(db)
  const configs = settingsService.getOpenCodeConfigs()
  
  if (configs.configs.length === 0) {
    logger.info('No OpenCode configs found, creating default config')
    settingsService.createOpenCodeConfig({
      name: 'default',
      content: mergeDefaultMcpEntries(DEFAULT_OPENCODE_CONFIG),
      isDefault: true,
    })
    logger.info('Created default OpenCode config')
  }
}

async function ensureGlobalRulesFile(): Promise<void> {
  const source = path.join(process.cwd(), 'docs', 'agent-domain-guide.md')
  const target = path.join(getConfigPath(), 'AGENTS.md')
  if (!(await fileExists(source))) return
  if (await fileExists(target)) return
  const content = await readFileContent(source)
  await writeFileContent(target, content)
  logger.info(`Installed global rules file: ${target}`)
}

// S3: workspace 루트 AGENTS.md (workspace 좌표계 규약). 없으면 tracked
// 템플릿에서 설치, 있으면 사용자 편집본 유지.
async function ensureWorkspaceAgentsFile(): Promise<void> {
  try {
    const source = path.join(process.cwd(), 'docs', 'workspace-agents.md')
    const target = path.join(getWorkspacePath(), 'AGENTS.md')
    if (!(await fileExists(source))) return
    if (await fileExists(target)) return
    const content = await readFileContent(source)
    await writeFileContent(target, content)
    logger.info(`Installed workspace rules file: ${target}`)
  } catch (e) {
    logger.debug('workspace AGENTS.md install skipped:', e)
  }
}

async function syncDefaultConfigToDisk(): Promise<void> {
  // opencode.json을 쓰는 모든 경로와 같은 큐를 탄다 (룰 CRUD·수기 저장).
  // 각자 자기 시점 content 전체를 쓰므로 직렬화하지 않으면 나중 쓰기가 앞선 쓰기를 덮는다.
  const { queueConfigWrite } = await import('./services/permission-config')
  await queueConfigWrite(async () => {
    const settingsService = new SettingsService(db)
    const defaultConfig = settingsService.getDefaultOpenCodeConfig()
    if (!defaultConfig) {
      logger.info('No default OpenCode config found in database')
      return
    }
    const merged = mergeDefaultMcpEntries(defaultConfig.content)
    if (JSON.stringify(merged.mcp) !== JSON.stringify(defaultConfig.content.mcp)) {
      settingsService.updateOpenCodeConfig(defaultConfig.name, { content: merged }, 'default')
      logger.info('Merged default MCP servers into default config')
    }
    // v0.12.0: 파일 동기화는 기본 OFF — 룰은 live 자동승인자(once)가 강제하고,
    // 여기서의 sync는 이전 렌더분 정리(sidecar diff) + opt-in 시 전역 룰 반영용.
    // 최종 파일 쓰기는 여기서 한 번만 한다 — 위에서 직접 쓰면 permission 병합을 덮어쓴다.
    try {
      const { syncPermissionConfigToDisk } = await import('./services/permission-config')
      await syncPermissionConfigToDisk(db)
    } catch (e) {
      logger.debug('Permission config sync skipped:', e instanceof Error ? e.message : e)
    }
    logger.info(`Synced default config '${defaultConfig.name}' to: ${getOpenCodeConfigFilePath()}`)
  })
}

try {
  await ensureEnvFile()
  await ensureDirectoryExists(getWorkspacePath())
  await ensureDirectoryExists(getReposPath())
  await ensureDirectoryExists(getConfigPath())
  logger.info('Workspace directories initialized')
  
  await cleanupOrphanedDirectories(db)
  logger.info('Orphaned directory cleanup completed')
  
  await cleanupExpiredCache()
  
  PORT = await prepareBackendPort(PORT)
  
  await ensureDefaultConfigExists()
  await syncDefaultConfigToDisk()
  await migrateConfigMapToFiles(db)
  await syncDefaultConfigToDisk()
  await ensureGlobalRulesFile()
} catch (error) {
  logger.error('Failed to initialize workspace:', error)
}
void ensureWorkspaceAgentsFile()

app.route('/api/repos', createRepoRoutes(db))
app.route('/api/settings', createSettingsRoutes(db))
app.route('/api/schedules', createScheduleRoutes(db))
  app.route('/api/permission-rules', createPermissionRuleRoutes(db))
  app.route('/api/untracked-suggestions', createUntrackedSuggestionsRoutes(db))
  app.route('/api/health', createHealthRoutes(db))
  app.route('/api/events', createEventsRoutes(db))
app.route('/api/files', createFileRoutes(db))
app.route('/api/providers', createProvidersRoutes(db))
app.route('/api/tts', createTTSRoutes(db))
app.route('/api/registry', createRegistryRoutes())
app.route('/api/config-files', createConfigFileRoutes(db))
app.route('/api/preview', createPreviewRoutes())
app.route('/api/command-runs', createCommandRunRoutes(db))
app.route('/api/search', createSearchRoutes(db))
  app.route('/api/session-status', createSessionStatusRoutes(db))
  app.route('/api/session-trim', createSessionTrimRoutes(db))
  app.route('/api/notify', createNotifyRoutes(db))
  app.route('/api/session-repos', createSessionRepoRoutes(db))
  app.route('/api/chat-queue', createChatQueueRoutes())
  app.route('/api/command-hooks', createCommandHooksRoutes(db))
  app.route('/api/mcp', createMcpRoutes(db))
  app.route('/api/mcp/collab', createCollabMcpRoutes())
  app.route('/api/system', createSystemRoutes(db))
  app.route('/api/expose', createExposeRoutes(db))
  app.route('/api/public', createPublicExposeRoutes(db))
  app.route('/api/html-view', createHtmlViewRoutes(db))
  app.route('/api/favorites', createFavoriteRoutes(db))
  app.route('/api/session-messages', createSessionMessageRoutes())
  app.route('/api/session-heal', createSessionHealRoutes())
  app.route('/api/session-model-check', createSessionModelCheckRoutes())
app.route('/api/pty', createPtyRoutes())
app.route('/api/logs', createClientLogRoutes())
app.route('/api/collab', createCollabRoutes(db))
// y-websocket 호환 릴레이는 루트 앱 업그레이드 라우팅이 필요해서 별도 등록.
const { injectWebSocket } = registerCollabSockets(app)

app.get('/api/openapi.json', (c) => c.json(openApiSpec))

app.get('/api/docs', (c) => {
  return c.html(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>OpenCode WebUI - Backend API</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css">
  <style>
    body { margin: 0; }
    .swagger-ui .topbar { display: none; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    window.onload = () => {
      SwaggerUIBundle({
        url: '/api/openapi.json',
        dom_id: '#swagger-ui',
        deepLinking: true,
        persistAuthorization: true,
      })
    }
  </script>
</body>
</html>`)
})

app.all('/api/opencode/*', async (c) => {
  return proxyRequest(c.req.raw, c.req.method, c.req.path, c.req.query())
})

const isProduction = ENV.SERVER.NODE_ENV === 'production'

if (isProduction) {
  // Embedded frontend first: when the exe was packaged with
  // scripts/generate-frontend-embed.ts, everything is served from memory and
  // no frontend/dist folder needs to ship next to the binary. When embedded
  // assets exist, the disk fallback is disabled entirely so a stale dist
  // folder can never serve mismatched chunks.
  app.use('/*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next()
    if (c.req.path.startsWith('/api/')) return next()
    const route = c.req.path === '/' ? '/index.html' : decodeURIComponent(c.req.path)
    const asset = await getEmbeddedAsset(route)
    if (!asset) return next()
    c.header('Content-Type', asset.contentType)
    c.header('Cache-Control', asset.immutable ? 'public, max-age=31536000, immutable' : 'no-cache')
    return c.body(new Uint8Array(asset.body))
  })

  const embeddedAvailable = await hasEmbeddedAssets()
  if (!embeddedAvailable) {
    app.use('/*', serveStatic({ root: './frontend/dist' }))
  }

  app.get('*', async (c) => {
    if (c.req.path.startsWith('/api/')) {
      return c.notFound()
    }
    const embeddedIndex = await getEmbeddedAsset('/index.html')
    if (embeddedIndex) {
      c.header('Content-Type', 'text/html; charset=utf-8')
      c.header('Cache-Control', 'no-cache')
      return c.body(new Uint8Array(embeddedIndex.body))
    }
    const fs = await import('fs/promises')
    const path = await import('path')
    const indexPath = path.join(process.cwd(), 'frontend/dist/index.html')
    const html = await fs.readFile(indexPath, 'utf-8')
    return c.html(html)
  })
} else {
  app.get('/', (c) => {
    return c.json({
      name: 'OpenCode WebUI',
      version: '2.0.0',
      status: 'running',
      endpoints: {
        health: '/api/health',
        repos: '/api/repos',
        settings: '/api/settings',
        schedules: '/api/schedules',
        sessions: '/api/sessions',
        files: '/api/files',
        providers: '/api/providers',
        opencode_proxy: '/api/opencode/*',
        command_runs: '/api/command-runs'
      }
    })
  })

  app.get('/api/network-info', async (c) => {
    const os = await import('os')
    const interfaces = os.networkInterfaces()
    const ips = Object.values(interfaces)
      .flat()
      .filter(info => info && !info.internal && info.family === 'IPv4')
      .map(info => info!.address)
    
    const requestHost = c.req.header('host') || `localhost:${PORT}`
    const protocol = c.req.header('x-forwarded-proto') || 'http'
    
    return c.json({
      host: HOST,
      port: PORT,
      requestHost,
      protocol,
      availableIps: ips,
      apiUrls: [
        `${protocol}://localhost:${PORT}`,
        ...ips.map(ip => `${protocol}://${ip}:${PORT}`)
      ]
    })
  })
}

let isShuttingDown = false
let healthCheckInterval: NodeJS.Timeout | null = null
let scheduleRunner: NodeJS.Timeout | null = null
let sessionEventsSubscriber: SseSubscriber | null = null

const shutdown = async (signal: string) => {
  if (isShuttingDown) return
  isShuttingDown = true
  
  logger.info(`${signal} received, shutting down gracefully...`)
  if (healthCheckInterval) clearInterval(healthCheckInterval)
  if (agentBrowserWarmupInterval) clearInterval(agentBrowserWarmupInterval)
  if (scheduleRunner) clearInterval(scheduleRunner)
  stopSessionStatusPoller()
  stopSessionStatusEvents(sessionEventsSubscriber)
  stopReconcileSweep()
  stopBashWatchdog()
  stopAutomationWatcher()
  stopPermissionAutoApprover()
  stopGitCommitIndexer()
  try {
    await opencodeServerManager.stop()
    logger.info('OpenCode server stopped')
  } catch (error) {
    logger.error('Error stopping OpenCode server:', error)
  }
  if (httpServer) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        logger.warn('HTTP server close timed out (5s); forcing exit')
        resolve()
      }, 5000)
      httpServer?.close(() => {
        clearTimeout(timer)
        resolve()
      })
    })
    httpServer = null
  }
  stopConverter()
  process.exit(0)
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
for (const signal of ['SIGBREAK', 'SIGHUP']) {
  try {
    process.on(signal, () => shutdown(signal))
  } catch {
    // signal not supported on this runtime/platform
  }
}

let httpServer: ReturnType<typeof serve> | null = null

const startServer = async (retries = 2): Promise<void> => {
  try {
    await new Promise<void>((resolve, reject) => {
      const server = serve({
        fetch: app.fetch,
        port: PORT,
        hostname: HOST,
      })
      httpServer = server
      injectWebSocket(server)
      server.on('listening', () => resolve())
      server.on('error', (err: NodeJS.ErrnoException) => reject(err))
    })
  } catch (error: any) {
    if (error.code === 'EADDRINUSE' && retries > 0) {
      logger.error(`Port ${PORT} is already in use. Free it or change PORT in .env and restart.`)
      await prepareBackendPort(PORT)
      return startServer(retries - 1)
    }
    throw error
  }
  logger.info(`🚀 OpenCode WebUI API running on http://${HOST}:${PORT}`)
}

const startupSettings = new SettingsService(db)
opencodeServerManager.setPreferredBinPath(startupSettings.getSettings().preferences.opencodeBin ?? null)

for (const repo of listRepos(db)) {
  try {
    if (removeRepoAgentBrowserEntry(repo.localPath)) {
      logger.info(`Removed per-repo agent-browser MCP for repo ${repo.localPath} (single global MCP now)`)
    }
  } catch (error) {
    logger.warn(`Failed to remove per-repo agent-browser MCP for ${repo.localPath}:`, error)
  }
}

async function warmUpAllAgentBrowserDaemons(_db: Database): Promise<void> {
  // Namespace mode shares ONE daemon + ONE Chrome across every session
  // (per-session isolation is a cheap CDP BrowserContext created lazily on
  // first use). Warm the shared daemon once: per-repo parallel warmups only
  // contend on first launch and, on pre-v0.35 binaries, restart-loop the
  // daemon and leak a Chrome tree per restart (dozens of chrome processes
  // → OOM). Same-key calls attach to the in-flight warmup via
  // warmUpInFlight, so the 60s re-warm tick never piles onto a running cycle.
  await warmUpAgentBrowserDaemon()
}

const scopedSocketDir = ensureScopedSocketDir()
if (scopedSocketDir) {
  logger.info(`Agent-browser socket isolated at: ${scopedSocketDir}`)
}
// backend 자신의 스폰(CLI 직접 호출·warmup)도 loopback bypass 적용
ensureLoopbackBypass()
opencodeServerManager.spawnNow()
warmUpAllAgentBrowserDaemons(db).catch((error) => {
  logger.error('Agent-browser daemon warm-up error:', error)
})

await startServer()

// Windows orphans children when the backend is force-killed (window close,
// taskkill /F), leaving opencode/agent-browser processes and stale ports
// behind. The watchdog reaps our children whenever this PID exits.
installWindowsShutdownWatchdog()

opencodeServerManager.start()
  .then(() => {
    logger.info(`OpenCode server running on port ${opencodeServerManager.getPort()}`)
  })
  .catch((error) => {
    logger.error('Failed to start OpenCode server:', error)
  })

healthCheckInterval = setInterval(() => {
  opencodeServerManager.ensureRunning().catch((error) => {
    logger.error('Failed to ensure OpenCode server is running:', error)
  })
}, ENV.TIMEOUTS.HEALTH_CHECK_INTERVAL_MS)

let agentBrowserWarmupInterval: NodeJS.Timeout | null = null
agentBrowserWarmupInterval = setInterval(() => {
  superviseAgentBrowserDaemon().catch((error) => {
    logger.error('Agent-browser daemon supervise error:', error)
  })
}, 60_000)

scheduleRunner = startScheduleRunner(db)
logger.info('Schedule runner started')

startSessionStatusPoller(db)
logger.info('Session status poller started')

sessionEventsSubscriber = startSessionStatusEvents(db)
logger.info('Session status event subscription started')

startReconcileSweep(db)
logger.info('Reconcile sweep started')

startBashWatchdog(db)
logger.info('Bash watchdog started')

// 문서 변환기 백그라운드 예열 — 첫 미리보기 1분 대기를 없앤다 (부팅은 막지 않는다).
try {
  const { prewarmDocConverter } = await import('./services/doc-converter')
  prewarmDocConverter()
} catch (e) {
  logger.debug('Doc converter prewarm skipped:', e instanceof Error ? e.message : e)
}

// S1 백필: 기존 세션의 소속 레포를 현재 directory로 역산해 1회 기록.
// opencode 부팅을 기다렸다가 1회만 (S2 이전 directory 값이 유효할 때).
setTimeout(() => {
  import('./services/session-repo-backfill')
    .then((m) => m.backfillSessionRepoMap(db))
    .catch((e) => logger.debug('session-repo backfill skipped:', e))
}, 30_000)

startPermissionAutoApprover(db)
logger.info('Permission auto-approver started')

startGitCommitIndexer(db)
logger.info('Git commit indexer started')

startAutomationWatcher()

// opencode 후크 플러그인 등록 — 스폰되는 모든 서버에 자동 적용된다 (dev·portable·docker 공통).
// 플러그인은 관측만 하고 판단은 백엔드가 한다.
try {
  const { ensureWebuiPlugin } = await import('./services/webui-plugin')
  ensureWebuiPlugin()
} catch (e) {
  logger.warn('WebUI hooks plugin ensure skipped:', e)
}