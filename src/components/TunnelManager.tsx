import React, { useState, useEffect, useCallback } from 'react';
import {
  Globe,
  Terminal,
  Copy,
  Check,
  RefreshCw,
  Trash2,
  ExternalLink,
  Lock,
  Shield,
  Unlock,
  PowerOff,
  Activity,
  Plus,
  Send,
  Clock,
  ChevronDown,
  ChevronRight,
  Save,
  Sparkles,
  AlertCircle,
} from 'lucide-react';
import { TunnelItem, TunnelTrafficLog, OutboundRequestPayload } from '../types';
import { fetchApi } from '../api';

interface TunnelManagerProps {
  token?: string | null;
  onOpenInClient?: (payload: OutboundRequestPayload) => void;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatRelativeTime(ts?: number | null): string {
  if (!ts) return '从未连接';
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60_000) return `${Math.floor(diff / 1000)}秒前`;
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)}分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)}小时前`;
  return new Date(ts).toLocaleDateString('zh-CN');
}

function getMethodBadgeClass(method: string): string {
  switch (method.toUpperCase()) {
    case 'WS':
      return 'bg-cyan-500/15 text-cyan-300 border-cyan-500/40';
    case 'GET':
      return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
    case 'POST':
      return 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30';
    case 'PUT':
    case 'PATCH':
      return 'bg-amber-500/15 text-amber-300 border-amber-500/30';
    case 'DELETE':
      return 'bg-rose-500/15 text-rose-300 border-rose-500/30';
    default:
      return 'bg-slate-700/40 text-slate-300 border-slate-600/40';
  }
}

function getStatusBadgeClass(status: number): string {
  if (status === 101) return 'text-cyan-300 bg-cyan-500/15 border-cyan-500/40';
  if (status >= 200 && status < 300) return 'text-emerald-400 bg-emerald-500/10 border-emerald-500/30';
  if (status >= 300 && status < 400) return 'text-cyan-400 bg-cyan-500/10 border-cyan-500/30';
  if (status >= 400 && status < 500) return 'text-amber-400 bg-amber-500/10 border-amber-500/30';
  return 'text-rose-400 bg-rose-500/10 border-rose-500/30';
}

export const TunnelManager: React.FC<TunnelManagerProps> = ({ token, onOpenInClient }) => {
  const [tunnels, setTunnels] = useState<TunnelItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [meta, setMeta] = useState({ appDomain: 'net.b1uegrey.xyz', rootDomain: 'b1uegrey.xyz', tunnelPrefix: 't-' });

  // 快速一键暴露表单
  const [quickPort, setQuickPort] = useState('3000');
  const [quickSlug, setQuickSlug] = useState('demo');
  const [quickMode, setQuickMode] = useState<'public' | 'password' | 'sso'>('public');
  const [quickPassword, setQuickPassword] = useState('');
  const [quickRunAsService, setQuickRunAsService] = useState(false);
  const [creating, setCreating] = useState(false);

  // 选中的隧道与流量检查器
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [logs, setLogs] = useState<TunnelTrafficLog[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [expandedLogId, setExpandedLogId] = useState<string | null>(null);

  // 选中隧道的权限热更新表单
  const [editMode, setEditMode] = useState<'public' | 'password' | 'sso'>('public');
  const [editPassword, setEditPassword] = useState('');
  const [savingConfig, setSavingConfig] = useState(false);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const isLocal =
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
  const serverOrigin = isLocal ? window.location.origin : `https://${meta.appDomain}`;

  const copyText = (text: string, key: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1800);
  };

  const buildCliCommand = (
    target: string,
    slug: string,
    mode: 'public' | 'password' | 'sso',
    pwd?: string,
    asService = false
  ) => {
    const cleanSlug = slug.trim().toLowerCase().replace(/^t-/, '').replace(/--+/g, '-') || 'demo';
    const rawTarget = target.trim() || '3000';
    const cleanTarget = rawTarget.includes('*') ? `'${rawTarget}'` : rawTarget;
    const modeFlag = mode !== 'public' ? ` --mode ${mode}` : '';
    const pwdFlag = mode === 'password' && pwd ? ` --password ${pwd}` : '';
    const tokenFlag = token ? ` -k ${token}` : ' -k <YOUR_TOKEN>';
    const serverFlag = isLocal ? ` -s ${serverOrigin}` : '';
    const prefixCmd = asService ? 'service install expose' : 'expose';
    return `curl -sL ${serverOrigin}/cli.mjs | node - ${prefixCmd} ${cleanTarget} -n ${cleanSlug}${modeFlag}${pwdFlag}${tokenFlag}${serverFlag}`;
  };

  const buildServiceControlCmd = (action: 'list' | 'stop' | 'start' | 'logs' | 'remove', slug?: string) => {
    if (action === 'list') return 'node ~/.edgenet/cli.mjs service list';
    const cleanSlug = (slug || 'demo').trim().toLowerCase().replace(/^t-/, '').replace(/--+/g, '-') || 'demo';
    return `node ~/.edgenet/cli.mjs service ${action} ${cleanSlug}`;
  };

  const loadTunnels = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const data = await fetchApi<{
        tunnels: TunnelItem[];
        meta?: { appDomain: string; rootDomain: string; tunnelPrefix: string };
      }>('/api/tunnels');
      setTunnels(data.tunnels || []);
      if (data.meta) setMeta(data.meta);
      setError(null);

      setSelectedSlug((prev) => {
        if (prev && (data.tunnels || []).some((t) => t.slug === prev)) return prev;
        return data.tunnels && data.tunnels.length > 0 ? data.tunnels[0].slug : null;
      });
    } catch (err: any) {
      setError(err.message || '加载隧道列表失败');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  const loadSelectedLogs = useCallback(
    async (slug: string, silent = false) => {
      if (!silent) setLogsLoading(true);
      try {
        const data = await fetchApi<{
          online: boolean;
          requestCount: number;
          activeWsCount?: number;
          logs: TunnelTrafficLog[];
        }>(`/api/tunnels/${encodeURIComponent(slug)}/logs`);
        setLogs(data.logs || []);
        setTunnels((prev) =>
          prev.map((t) =>
            t.slug === slug
              ? {
                  ...t,
                  status: data.online ? 'online' : 'offline',
                  request_count: data.requestCount ?? t.request_count,
                  active_ws_count: data.activeWsCount ?? 0,
                }
              : t
          )
        );
      } catch {
      } finally {
        if (!silent) setLogsLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    loadTunnels();
  }, [loadTunnels]);

  const selectedTunnel = tunnels.find((t) => t.slug === selectedSlug) || null;

  useEffect(() => {
    if (selectedTunnel) {
      setEditMode(selectedTunnel.access_mode);
      setEditPassword(selectedTunnel.access_password || '');
      loadSelectedLogs(selectedTunnel.slug);
    } else {
      setLogs([]);
    }
  }, [selectedTunnel?.slug, loadSelectedLogs]);

  // 自动轮询：当开启自动刷新时，每 3 秒同步一次选中隧道日志与在线列表
  useEffect(() => {
    if (!autoRefresh) return;
    const timer = setInterval(() => {
      loadTunnels(true);
      if (selectedSlug) {
        loadSelectedLogs(selectedSlug, true);
      }
    }, 3500);
    return () => clearInterval(timer);
  }, [autoRefresh, selectedSlug, loadTunnels, loadSelectedLogs]);

  const handleReserveTunnel = async () => {
    const cleanSlug = quickSlug.trim().toLowerCase().replace(/^t-/, '');
    if (!cleanSlug) return;
    if (quickMode === 'password' && !quickPassword.trim()) {
      setError('口令保护模式请填写访问密码');
      return;
    }

    setCreating(true);
    setError(null);
    try {
      const normalizedTarget = /^\d+$/.test(quickPort.trim())
        ? `http://127.0.0.1:${quickPort.trim()}`
        : quickPort.trim();
      await fetchApi('/api/tunnels', {
        method: 'POST',
        body: JSON.stringify({
          slug: cleanSlug,
          name: cleanSlug,
          local_target: normalizedTarget,
          access_mode: quickMode,
          access_password: quickMode === 'password' ? quickPassword.trim() : null,
        }),
      });
      await loadTunnels(true);
      setSelectedSlug(cleanSlug);
    } catch (err: any) {
      setError(err.message || '预留隧道失败');
    } finally {
      setCreating(false);
    }
  };

  const handleSaveAccessConfig = async () => {
    if (!selectedTunnel) return;
    if (editMode === 'password' && !editPassword.trim()) {
      setError('口令保护模式必须设置访问密码');
      return;
    }
    setSavingConfig(true);
    setError(null);
    try {
      await fetchApi(`/api/tunnels/${encodeURIComponent(selectedTunnel.slug)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          access_mode: editMode,
          access_password: editMode === 'password' ? editPassword.trim() : null,
        }),
      });
      await loadTunnels(true);
    } catch (err: any) {
      setError(err.message || '保存配置失败');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleDisconnect = async (slug: string) => {
    try {
      await fetchApi(`/api/tunnels/${encodeURIComponent(slug)}/disconnect`, { method: 'POST' });
      await loadTunnels(true);
    } catch (err: any) {
      setError(err.message || '断开失败');
    }
  };

  const handleDeleteTunnel = async (slug: string) => {
    if (!window.confirm(`确定删除隧道 t-${slug} 及其配置吗？若当前在线将立即断开。`)) return;
    try {
      await fetchApi(`/api/tunnels/${encodeURIComponent(slug)}`, { method: 'DELETE' });
      if (selectedSlug === slug) setSelectedSlug(null);
      await loadTunnels(true);
    } catch (err: any) {
      setError(err.message || '删除失败');
    }
  };

  const handleClearLogs = async () => {
    if (!selectedTunnel) return;
    try {
      await fetchApi(`/api/tunnels/${encodeURIComponent(selectedTunnel.slug)}/logs`, { method: 'DELETE' });
      setLogs([]);
    } catch {}
  };

  const isQuickWildcard = /^(https?:\/\/)?\*\./i.test(quickPort.trim());
  const cleanQuickSlug = quickSlug.trim().toLowerCase().replace(/^t-/, '').replace(/--+/g, '-') || 'demo';
  const quickPreviewUrl = isLocal
    ? isQuickWildcard
      ? `${window.location.origin}/_t/${cleanQuickSlug}--<子域>`
      : `${window.location.origin}/_t/${cleanQuickSlug}`
    : isQuickWildcard
      ? `https://${meta.tunnelPrefix}${cleanQuickSlug}--<子域>.${meta.rootDomain}`
      : `https://${meta.tunnelPrefix}${cleanQuickSlug}.${meta.rootDomain}`;

  const quickOneLineCmd = buildCliCommand(quickPort, quickSlug, quickMode, quickPassword, quickRunAsService);
  const onlineCount = tunnels.filter((t) => t.status === 'online').length;

  return (
    <div className="flex-1 flex flex-col h-full bg-slate-950 text-slate-100 overflow-hidden">
      {/* 顶部栏 */}
      <header className="h-14 flex-shrink-0 border-b border-slate-800/80 bg-slate-900/60 backdrop-blur px-5 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center flex-shrink-0">
            <Globe className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-sm font-bold text-slate-100 tracking-tight truncate">
                EdgeNet · 内网 Web 穿透网关
              </h1>
              <span className="px-2 py-0.5 text-[10px] font-mono rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                {onlineCount} 在线 / {tunnels.length} 隧道
              </span>
            </div>
            <p className="text-[11px] text-slate-400 truncate">
              一行命令将本地或局域网 Web 服务暴露至 <span className="font-mono text-indigo-300">{meta.tunnelPrefix}&lt;name&gt;.{meta.rootDomain}</span>，支持 HTTP + WebSocket 全双工透传、口令/SSO 保护与实时流量审计
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-shrink-0">
          <button
            onClick={() => setAutoRefresh((v) => !v)}
            className={`px-2.5 py-1.5 rounded-lg text-xs font-medium border transition flex items-center gap-1.5 ${
              autoRefresh
                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                : 'bg-slate-900 text-slate-400 border-slate-800 hover:text-slate-200'
            }`}
            title="自动每 3.5 秒刷新在线状态与实时访问日志"
          >
            <Activity className={`w-3.5 h-3.5 ${autoRefresh ? 'animate-pulse' : ''}`} />
            <span>{autoRefresh ? '实时监控中' : '已暂停刷新'}</span>
          </button>
          <button
            onClick={() => {
              loadTunnels(true);
              if (selectedSlug) loadSelectedLogs(selectedSlug, true);
            }}
            className="p-2 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 transition"
            title="手动刷新"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </header>

      {error && (
        <div className="mx-5 mt-3 px-3 py-2 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center justify-between">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 flex-shrink-0" />
            <span>{error}</span>
          </div>
          <button onClick={() => setError(null)} className="text-rose-400 hover:text-rose-200 text-xs">
            关闭
          </button>
        </div>
      )}

      {/* 主工作区：左列（一键命令生成 + 隧道列表） / 右列（选中隧道权限与实时访问日志） */}
      <div className="flex-1 flex flex-col lg:flex-row min-h-0 overflow-hidden">
        {/* 左侧栏 */}
        <div className="w-full lg:w-[440px] xl:w-[480px] flex-shrink-0 border-b lg:border-b-0 lg:border-r border-slate-800/80 flex flex-col min-h-0 overflow-y-auto p-4 space-y-4">
          {/* 一键穿透命令生成器 */}
          <section className="bg-slate-900/80 border border-slate-800 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-indigo-400" />
                <h2 className="text-xs font-bold text-slate-100">一键暴露内网 Web 服务</h2>
              </div>
              <span className="text-[10px] font-mono text-slate-500">Node.js 18+ 免安装</span>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">内网端口、网址或通配域名</label>
                <input
                  type="text"
                  value={quickPort}
                  onChange={(e) => {
                    const val = e.target.value;
                    setQuickPort(val);
                    if (/^(https?:\/\/)?\*\./i.test(val.trim()) && quickMode === 'public') {
                      setQuickMode('sso');
                    }
                  }}
                  placeholder="3000 / http://192.168.1.5:8080 / https://*.corp.com"
                  className="w-full bg-slate-950 border border-slate-800 focus:border-indigo-500 rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-100 outline-none"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">公网子域标识 (Slug)</label>
                <div className="flex items-center bg-slate-950 border border-slate-800 focus-within:border-indigo-500 rounded-lg overflow-hidden">
                  <span className="px-2 py-1.5 text-xs font-mono text-slate-500 bg-slate-900/80 border-r border-slate-800">
                    {meta.tunnelPrefix}
                  </span>
                  <input
                    type="text"
                    value={quickSlug}
                    onChange={(e) => setQuickSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))}
                    placeholder="demo"
                    className="w-full bg-transparent px-2 py-1.5 text-xs font-mono text-indigo-300 outline-none"
                  />
                </div>
              </div>
            </div>

            {/* 常用端口快捷填入 */}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] text-slate-500">常用端口:</span>
              {['3000', '5173', '8000', '8080', '8888'].map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setQuickPort(p)}
                  className={`px-2 py-0.5 rounded text-[10px] font-mono border transition ${
                    quickPort === p
                      ? 'bg-indigo-600/20 text-indigo-300 border-indigo-500/40'
                      : 'bg-slate-950 text-slate-400 border-slate-800 hover:text-slate-200'
                  }`}
                >
                  :{p}
                </button>
              ))}
            </div>

            {/* 访问权限模式 */}
            <div className="grid grid-cols-3 gap-1.5">
              {[
                { id: 'public' as const, label: '公开展示', icon: Unlock },
                { id: 'password' as const, label: '口令保护', icon: Lock },
                { id: 'sso' as const, label: '仅限本人 SSO', icon: Shield },
              ].map((m) => {
                const Icon = m.icon;
                const active = quickMode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setQuickMode(m.id)}
                    className={`flex items-center justify-center gap-1.5 py-1.5 rounded-lg text-[11px] font-medium border transition ${
                      active
                        ? 'bg-indigo-600/20 text-indigo-200 border-indigo-500/50'
                        : 'bg-slate-950 text-slate-400 border-slate-800 hover:text-slate-200'
                    }`}
                  >
                    <Icon className="w-3 h-3" />
                    <span>{m.label}</span>
                  </button>
                );
              })}
            </div>

            {quickMode === 'password' && (
              <input
                type="text"
                value={quickPassword}
                onChange={(e) => setQuickPassword(e.target.value)}
                placeholder="输入访客打开页面所需的访问密码"
                className="w-full bg-slate-950 border border-slate-800 focus:border-amber-500 rounded-lg px-2.5 py-1.5 text-xs font-mono text-amber-200 outline-none"
              />
            )}

            {/* 预览公网地址 */}
            <div className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-slate-950/90 border border-slate-800/80 text-[11px]">
              <span className="text-slate-500">{isQuickWildcard ? '通配公网地址:' : '公网地址:'}</span>
              <span className="font-mono text-emerald-400 truncate ml-2">{quickPreviewUrl}</span>
            </div>
            {isQuickWildcard && (
              <div className="px-2.5 py-1.5 rounded-lg bg-indigo-950/40 border border-indigo-500/30 text-[11px] text-indigo-200 leading-relaxed">
                已识别为<strong className="text-indigo-300">通配域名穿透</strong>（自动切换为仅限 SSO 访问）：访问{' '}
                <code className="text-emerald-300">t-{cleanQuickSlug}--gitlab.{meta.rootDomain}</code> 将自动反代至{' '}
                <code className="text-cyan-300">{quickPort.trim().replace('*', 'gitlab')}</code>（多级子域用 <code className="text-amber-300">--</code> 代替点号）。
              </div>
            )}

            {/* 运行方式选择：前台临时运行 vs 注册为后台常驻服务 */}
            <div className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-slate-950/70 border border-slate-800/80">
              <div>
                <div className="text-[11px] font-medium text-slate-200">注册为系统后台服务（可选）</div>
                <div className="text-[10px] text-slate-500">
                  {quickRunAsService
                    ? '支持 Linux systemd / macOS launchd / 后台守护，关闭终端不掉线，随时可停止与删除'
                    : '默认前台运行，终端按 Ctrl+C 即停止'}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setQuickRunAsService((v) => !v)}
                className={`relative inline-flex h-5 w-9 flex-shrink-0 items-center rounded-full transition-colors ${
                  quickRunAsService ? 'bg-emerald-500' : 'bg-slate-700'
                }`}
                aria-label="切换后台服务模式"
              >
                <span
                  className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                    quickRunAsService ? 'translate-x-4' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            {/* 一行运行命令 */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] text-slate-300 font-medium flex items-center gap-1.5">
                  <Terminal className="w-3.5 h-3.5 text-emerald-400" />
                  {quickRunAsService ? '一行注册并启动后台服务' : '在目标内网终端粘贴运行'}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={handleReserveTunnel}
                    disabled={creating}
                    className="px-2 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-medium transition flex items-center gap-1 disabled:opacity-50"
                    title="提前在控制台保存此隧道配置（也可直接运行命令自动创建）"
                  >
                    <Plus className="w-3 h-3" />
                    <span>{creating ? '保存中...' : '预留隧道'}</span>
                  </button>
                  <button
                    onClick={() => copyText(quickOneLineCmd, 'quick-cmd')}
                    className="px-2.5 py-1 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-semibold transition flex items-center gap-1"
                  >
                    {copiedKey === 'quick-cmd' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                    <span>{copiedKey === 'quick-cmd' ? '已复制' : quickRunAsService ? '复制注册命令' : '复制一行命令'}</span>
                  </button>
                </div>
              </div>
              <pre className="p-2.5 bg-slate-950 border border-slate-800 rounded-lg text-[11px] font-mono text-emerald-300 whitespace-pre-wrap break-all select-all leading-relaxed">
                {quickOneLineCmd}
              </pre>

              {quickRunAsService && (
                <div className="pt-1 space-y-1.5">
                  <div className="text-[10px] text-slate-400">后台服务快捷管理命令（点击即可复制）：</div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {[
                      { key: 'svc-list', label: '查看服务列表', cmd: buildServiceControlCmd('list') },
                      { key: 'svc-logs', label: '查看运行日志', cmd: buildServiceControlCmd('logs', cleanQuickSlug) },
                      { key: 'svc-stop', label: '关闭/暂停服务', cmd: buildServiceControlCmd('stop', cleanQuickSlug) },
                      { key: 'svc-rm', label: '彻底删除服务', cmd: buildServiceControlCmd('remove', cleanQuickSlug), danger: true },
                    ].map((act) => (
                      <button
                        key={act.key}
                        type="button"
                        onClick={() => copyText(act.cmd, act.key)}
                        className={`px-2 py-1.5 rounded-lg border text-[11px] font-medium flex items-center justify-between transition ${
                          act.danger
                            ? 'bg-rose-950/30 hover:bg-rose-950/50 border-rose-500/30 text-rose-300'
                            : 'bg-slate-950 hover:bg-slate-800 border-slate-800 text-slate-300'
                        }`}
                        title={act.cmd}
                      >
                        <span>{act.label}</span>
                        {copiedKey === act.key ? (
                          <Check className="w-3 h-3 text-emerald-400" />
                        ) : (
                          <Copy className="w-3 h-3 opacity-60" />
                        )}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* 隧道列表 */}
          <section className="space-y-2">
            <div className="flex items-center justify-between px-1">
              <h3 className="text-xs font-semibold text-slate-300">我的穿透隧道 ({tunnels.length})</h3>
              <span className="text-[10px] text-slate-500">点击卡片查看实时流量</span>
            </div>

            {loading && tunnels.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500 bg-slate-900/40 rounded-xl border border-slate-800/60">
                正在加载隧道列表...
              </div>
            ) : tunnels.length === 0 ? (
              <div className="p-6 text-center space-y-2 bg-slate-900/40 rounded-xl border border-dashed border-slate-800">
                <Globe className="w-7 h-7 text-slate-600 mx-auto" />
                <div className="text-xs font-medium text-slate-300">还没有穿透隧道</div>
                <p className="text-[11px] text-slate-500">
                  复制上方的一行命令到内网终端运行，隧道将自动上线并出现在这里。
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {tunnels.map((item) => {
                  const isSelected = selectedSlug === item.slug;
                  const isOnline = item.status === 'online';
                  const itemCmd = buildCliCommand(
                    item.local_target || '3000',
                    item.slug,
                    item.access_mode,
                    item.access_password
                  );

                  return (
                    <div
                      key={item.slug}
                      onClick={() => setSelectedSlug(item.slug)}
                      className={`p-3 rounded-xl border cursor-pointer transition-all ${
                        isSelected
                          ? 'bg-indigo-950/30 border-indigo-500/60 shadow-lg shadow-indigo-950/30'
                          : 'bg-slate-900/60 border-slate-800/80 hover:border-slate-700'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span
                              className={`w-2 h-2 rounded-full flex-shrink-0 ${
                                isOnline ? 'bg-emerald-400 animate-pulse shadow-sm shadow-emerald-400' : 'bg-slate-600'
                              }`}
                            />
                            <span className="text-xs font-bold font-mono text-slate-100 truncate">
                              {meta.tunnelPrefix}
                              {item.slug}
                            </span>
                            <span
                              className={`px-1.5 py-0.5 text-[10px] rounded border font-medium ${
                                item.access_mode === 'password'
                                  ? 'bg-amber-500/10 text-amber-300 border-amber-500/30'
                                  : item.access_mode === 'sso'
                                    ? 'bg-purple-500/10 text-purple-300 border-purple-500/30'
                                    : 'bg-slate-800 text-slate-400 border-slate-700'
                              }`}
                            >
                              {item.access_mode === 'password' ? '口令' : item.access_mode === 'sso' ? 'SSO' : '公开'}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center gap-1.5 text-[11px] font-mono text-indigo-300 truncate">
                            <a
                              href={item.public_url}
                              target="_blank"
                              rel="noreferrer"
                              onClick={(e) => e.stopPropagation()}
                              className="hover:underline truncate flex items-center gap-1"
                            >
                              <span className="truncate">{item.public_url}</span>
                              <ExternalLink className="w-3 h-3 flex-shrink-0 opacity-70" />
                            </a>
                          </div>
                          <div className="mt-1 flex items-center gap-3 text-[10px] text-slate-500 font-mono">
                            <span className="truncate">→ {item.local_target || 'http://127.0.0.1:3000'}</span>
                            <span className="flex-shrink-0">{item.request_count} 请求</span>
                            {(item.active_ws_count || 0) > 0 && (
                              <span className="flex-shrink-0 text-cyan-400">{item.active_ws_count} WS</span>
                            )}
                            <span className="flex-shrink-0">{formatRelativeTime(item.last_connected_at)}</span>
                          </div>
                        </div>

                        <div className="flex items-center gap-1 flex-shrink-0" onClick={(e) => e.stopPropagation()}>
                          <button
                            onClick={() => copyText(item.public_url, `url-${item.slug}`)}
                            className="p-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-300 transition"
                            title="复制公网访问地址"
                          >
                            {copiedKey === `url-${item.slug}` ? (
                              <Check className="w-3.5 h-3.5 text-emerald-400" />
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                          </button>
                          <button
                            onClick={() => copyText(itemCmd, `cmd-${item.slug}`)}
                            className="p-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-emerald-300 transition"
                            title="复制一行启动命令"
                          >
                            {copiedKey === `cmd-${item.slug}` ? (
                              <Check className="w-3.5 h-3.5 text-emerald-400" />
                            ) : (
                              <Terminal className="w-3.5 h-3.5" />
                            )}
                          </button>
                          {isOnline && (
                            <button
                              onClick={() => handleDisconnect(item.slug)}
                              className="p-1.5 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 transition"
                              title="主动断开在线隧道"
                            >
                              <PowerOff className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            onClick={() => handleDeleteTunnel(item.slug)}
                            className="p-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 transition"
                            title="删除隧道"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* 右侧栏：隧道权限热配置 + 实时流量审计 (Inspector) */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden bg-slate-950">
          {selectedTunnel ? (
            <>
              {/* 选中隧道信息与实时权限配置条 */}
              <div className="p-4 border-b border-slate-800/80 bg-slate-900/30 space-y-3 flex-shrink-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border flex items-center gap-1.5 ${
                        selectedTunnel.status === 'online'
                          ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                          : 'bg-slate-800 text-slate-400 border-slate-700'
                      }`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          selectedTunnel.status === 'online' ? 'bg-emerald-400 animate-pulse' : 'bg-slate-500'
                        }`}
                      />
                      {selectedTunnel.status === 'online' ? '在线服务中' : '离线'}
                    </span>
                    {(selectedTunnel.active_ws_count || 0) > 0 && (
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-mono bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                        {selectedTunnel.active_ws_count} 活跃 WS
                      </span>
                    )}
                    <a
                      href={selectedTunnel.public_url}
                      target="_blank"
                      rel="noreferrer"
                      className="text-sm font-mono font-bold text-indigo-300 hover:text-indigo-200 hover:underline flex items-center gap-1 truncate"
                    >
                      {selectedTunnel.public_url}
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      onClick={() => copyText(selectedTunnel.public_url, 'detail-url')}
                      className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 flex items-center gap-1.5 transition"
                    >
                      {copiedKey === 'detail-url' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                      <span>复制链接</span>
                    </button>
                    <button
                      onClick={() =>
                        copyText(
                          buildCliCommand(
                            selectedTunnel.local_target || '3000',
                            selectedTunnel.slug,
                            selectedTunnel.access_mode,
                            selectedTunnel.access_password,
                            true
                          ),
                          'detail-svc-install'
                        )
                      }
                      className="px-2.5 py-1 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 text-xs text-emerald-300 flex items-center gap-1.5 transition"
                      title="复制一行命令，将此隧道注册为机器后台常驻服务"
                    >
                      {copiedKey === 'detail-svc-install' ? <Check className="w-3.5 h-3.5" /> : <Terminal className="w-3.5 h-3.5" />}
                      <span>{copiedKey === 'detail-svc-install' ? '已复制注册命令' : '注册后台服务'}</span>
                    </button>
                    <button
                      onClick={() => copyText(buildServiceControlCmd('stop', selectedTunnel.slug), 'detail-svc-stop')}
                      className="px-2 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-xs text-amber-300 transition"
                      title={buildServiceControlCmd('stop', selectedTunnel.slug)}
                    >
                      {copiedKey === 'detail-svc-stop' ? '已复制' : '停服命令'}
                    </button>
                    <button
                      onClick={() => copyText(buildServiceControlCmd('remove', selectedTunnel.slug), 'detail-svc-rm')}
                      className="px-2 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-xs text-rose-300 transition"
                      title={buildServiceControlCmd('remove', selectedTunnel.slug)}
                    >
                      {copiedKey === 'detail-svc-rm' ? '已复制' : '删服命令'}
                    </button>
                    <button
                      onClick={handleClearLogs}
                      className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-xs text-slate-400 hover:text-slate-200 transition"
                    >
                      清空日志
                    </button>
                  </div>
                </div>

                {/* 热更新权限控制栏（无需重启 CLI 即刻生效） */}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <span className="text-[11px] text-slate-400">访问权限 (热生效):</span>
                  <select
                    value={editMode}
                    onChange={(e) => setEditMode(e.target.value as 'public' | 'password' | 'sso')}
                    className="bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1 text-xs text-slate-200 outline-none focus:border-indigo-500"
                  >
                    <option value="public">公开展示 (任何人可访问)</option>
                    <option value="password">口令保护 (需输入密码)</option>
                    <option value="sso">仅限本人 SSO 登录访问</option>
                  </select>

                  {editMode === 'password' && (
                    <input
                      type="text"
                      value={editPassword}
                      onChange={(e) => setEditPassword(e.target.value)}
                      placeholder="设置访问密码"
                      className="bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1 text-xs font-mono text-amber-200 outline-none focus:border-amber-500 w-40"
                    />
                  )}

                  <button
                    onClick={handleSaveAccessConfig}
                    disabled={savingConfig}
                    className="px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium flex items-center gap-1 transition disabled:opacity-50"
                  >
                    <Save className="w-3 h-3" />
                    <span>{savingConfig ? '应用中...' : '应用权限'}</span>
                  </button>
                </div>
              </div>

              {/* 实时流量审计列表 */}
              <div className="flex-1 overflow-y-auto p-4 space-y-2">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-semibold text-slate-300 flex items-center gap-2">
                    <Activity className="w-3.5 h-3.5 text-emerald-400" />
                    实时访问流量审计 (最近 {logs.length} 条)
                  </span>
                  {logsLoading && <span className="text-[11px] text-slate-500">刷新中...</span>}
                </div>

                {logs.length === 0 ? (
                  <div className="py-16 text-center space-y-2 border border-dashed border-slate-800/80 rounded-xl bg-slate-900/20">
                    <Clock className="w-7 h-7 text-slate-600 mx-auto" />
                    <div className="text-xs font-medium text-slate-300">暂无公网访问流量</div>
                    <p className="text-[11px] text-slate-500">
                      在浏览器打开 <span className="font-mono text-indigo-400">{selectedTunnel.public_url}</span> 后，所有 HTTP 请求、状态码与耗时将在此实时呈现。
                    </p>
                  </div>
                ) : (
                  logs.map((log) => {
                    const isExpanded = expandedLogId === log.id;
                    return (
                      <div
                        key={log.id}
                        className="rounded-xl border border-slate-800/80 bg-slate-900/50 overflow-hidden"
                      >
                        <div
                          onClick={() => setExpandedLogId(isExpanded ? null : log.id)}
                          className="px-3 py-2.5 flex items-center gap-2.5 cursor-pointer hover:bg-slate-800/40 transition text-xs"
                        >
                          {isExpanded ? (
                            <ChevronDown className="w-3.5 h-3.5 text-slate-500 flex-shrink-0" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5 text-slate-500 flex-shrink-0" />
                          )}
                          <span
                            className={`px-1.5 py-0.5 rounded border font-mono text-[10px] font-bold flex-shrink-0 ${getMethodBadgeClass(
                              log.method
                            )}`}
                          >
                            {log.method}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded border font-mono text-[10px] font-bold flex-shrink-0 ${getStatusBadgeClass(
                              log.status
                            )}`}
                          >
                            {log.status}
                          </span>
                          <span className="font-mono text-slate-200 truncate flex-1">{log.path}</span>
                          <span className="text-[11px] font-mono text-slate-400 flex-shrink-0">{log.durationMs}ms</span>
                          <span className="text-[11px] font-mono text-slate-500 flex-shrink-0 hidden sm:inline">
                            {formatBytes(log.resBytes)}
                          </span>
                          <span className="text-[10px] font-mono text-slate-500 flex-shrink-0">
                            {new Date(log.timestamp).toLocaleTimeString('zh-CN')}
                          </span>
                        </div>

                        {isExpanded && (
                          <div className="px-4 py-3 border-t border-slate-800/80 bg-slate-950/70 space-y-3 text-xs">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 font-mono">
                              <div className="flex flex-wrap gap-3">
                                <span>访客 IP: {log.ip}</span>
                                <span>上行: {formatBytes(log.reqBytes)}</span>
                                <span>下行: {formatBytes(log.resBytes)}</span>
                                {log.contentType && <span>类型: {log.contentType}</span>}
                              </div>
                              {onOpenInClient && (
                                <button
                                  onClick={() =>
                                    onOpenInClient({
                                      url: `${selectedTunnel.public_url}${log.path}`,
                                      method: log.method,
                                      headers: log.reqHeaders || {},
                                    })
                                  }
                                  className="px-2.5 py-1 rounded-md bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-300 font-sans font-medium flex items-center gap-1 transition"
                                >
                                  <Send className="w-3 h-3" />
                                  <span>在 API 调试器中重放</span>
                                </button>
                              )}
                            </div>

                            {log.error && (
                              <div className="p-2 rounded bg-rose-500/10 border border-rose-500/30 text-rose-300 font-mono text-[11px]">
                                Error: {log.error}
                              </div>
                            )}

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                              <div>
                                <div className="text-[11px] font-semibold text-slate-400 mb-1">Request Headers</div>
                                <pre className="p-2 rounded-lg bg-slate-900 border border-slate-800 text-[10px] font-mono text-slate-300 overflow-x-auto max-h-40">
                                  {JSON.stringify(log.reqHeaders || {}, null, 2)}
                                </pre>
                              </div>
                              <div>
                                <div className="text-[11px] font-semibold text-slate-400 mb-1">Response Headers</div>
                                <pre className="p-2 rounded-lg bg-slate-900 border border-slate-800 text-[10px] font-mono text-slate-300 overflow-x-auto max-h-40">
                                  {JSON.stringify(log.resHeaders || {}, null, 2)}
                                </pre>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3">
              <div className="w-14 h-14 rounded-2xl bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center">
                <Globe className="w-7 h-7 text-indigo-400" />
              </div>
              <h3 className="text-sm font-bold text-slate-200">选择或启动一条内网穿透隧道</h3>
              <p className="text-xs text-slate-400 max-w-md leading-relaxed">
                在左侧填入你的内网服务端口（如 <code className="text-emerald-400">3000</code>）与自定义名称，复制一行命令在终端运行，即可通过{' '}
                <code className="text-indigo-300">https://{meta.tunnelPrefix}&lt;name&gt;.{meta.rootDomain}</code> 直接向外部展示你的内网 Web 应用。
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
