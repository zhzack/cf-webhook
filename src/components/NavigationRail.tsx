import React from 'react';
import {
  Globe,
  Radio,
  Send,
  Activity,
  Terminal,
  User as UserIcon,
  LogOut,
  ExternalLink,
  Shield,
} from 'lucide-react';
import {
  AppSwitcher,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
} from '@b1uegrey/ui';
import { User } from '../types';

export type MainNavMode = 'expose' | 'inspector' | 'client' | 'tcp';

interface NavigationRailProps {
  activeMode: MainNavMode;
  onModeChange: (mode: MainNavMode) => void;
  onOpenForward: () => void;
  requestCount: number;
  user: User | null;
  onLogout: () => void;
  ssoAuthUrl?: string;
}

export const NavigationRail: React.FC<NavigationRailProps> = ({
  activeMode,
  onModeChange,
  onOpenForward,
  requestCount,
  user,
  onLogout,
  ssoAuthUrl = 'https://auth.b1uegrey.xyz',
}) => {
  const navItems = [
    {
      id: 'expose' as MainNavMode,
      name: '内网 Web 穿透',
      icon: Globe,
      badge: null,
      desc: '一行命令暴露内网 Web 服务至公网 HTTPS',
    },
    {
      id: 'inspector' as MainNavMode,
      name: 'Webhook 监听',
      icon: Radio,
      badge: requestCount > 0 ? (requestCount > 99 ? '99+' : String(requestCount)) : null,
      desc: '入站 Webhook 实时捕获、自动应答与回放',
    },
    {
      id: 'client' as MainNavMode,
      name: 'API 发包调试',
      icon: Send,
      badge: null,
      desc: '出站 HTTP / REST 请求测试与 cURL 导入',
    },
    {
      id: 'tcp' as MainNavMode,
      name: 'TCP 网络探针',
      icon: Activity,
      badge: null,
      desc: 'Cloudflare 边缘 TCP 端口连通性探测',
    },
  ];

  return (
    <nav className="w-15 px-2.5 flex-shrink-0 bg-card border-r border-border flex flex-col items-center justify-between py-3 select-none z-30">
      {/* 顶部 Logo 与主导航 */}
      <div className="flex flex-col items-center gap-4">
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={() => onModeChange('expose')}
              className="w-9 h-9 rounded-lg bg-primary text-primary-foreground flex items-center justify-center shadow-sm transition-transform hover:scale-105"
              aria-label="EdgeNet"
            >
              <Globe className="w-4 h-4" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="right">EdgeNet · 边缘穿透与网络调试</TooltipContent>
        </Tooltip>

        <div className="flex flex-col items-center gap-1.5">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeMode === item.id;
            return (
              <Tooltip key={item.id}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => onModeChange(item.id)}
                    className={cn(
                      'w-10 h-10 rounded-lg flex items-center justify-center transition-colors relative',
                      isActive
                        ? 'bg-accent text-foreground shadow-[inset_0_0_0_1px_hsl(var(--border))]'
                        : 'text-muted-foreground hover:text-foreground hover:bg-accent/60'
                    )}
                    aria-label={item.name}
                  >
                    <Icon className="w-[18px] h-[18px]" />
                    {item.badge && (
                      <span className="absolute -top-1 -right-1 px-1.5 min-w-[18px] h-4 text-[10px] font-semibold font-mono bg-primary text-primary-foreground rounded-full flex items-center justify-center">
                        {item.badge}
                      </span>
                    )}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="right" className="max-w-xs">
                  <div className="font-semibold text-foreground">{item.name}</div>
                  <div className="text-[11px] text-muted-foreground mt-0.5">{item.desc}</div>
                </TooltipContent>
              </Tooltip>
            );
          })}

          <div className="pt-2 mt-1 border-t border-border w-full flex justify-center">
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={onOpenForward}
                  className="w-10 h-10 rounded-lg flex items-center justify-center text-muted-foreground hover:text-emerald-400 hover:bg-accent/60 transition-colors"
                  aria-label="EdgeNet CLI 工具"
                >
                  <Terminal className="w-[18px] h-[18px]" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">
                <div className="font-semibold text-emerald-400">EdgeNet CLI</div>
                <div className="text-[11px] text-muted-foreground mt-0.5">
                  获取 cli.mjs 一行穿透/转发命令
                </div>
              </TooltipContent>
            </Tooltip>
          </div>
        </div>
      </div>

      {/* 底部生态切换与用户菜单（Radix DropdownMenu） */}
      <div className="flex flex-col items-center gap-2.5">
        <AppSwitcher currentApp="net" darkSurface compact side="right" align="end" />

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="w-9 h-9 rounded-lg bg-secondary border border-border hover:border-foreground/30 flex items-center justify-center text-foreground transition-colors"
              title={user ? `${user.nickname || user.username} (@${user.username})` : '点击登录'}
            >
              {user ? (
                <span className="font-semibold text-xs">
                  {(user.nickname || user.username || 'U')[0].toUpperCase()}
                </span>
              ) : (
                <UserIcon className="w-4 h-4 text-muted-foreground" />
              )}
            </button>
          </DropdownMenuTrigger>

          <DropdownMenuContent side="right" align="end" className="w-60">
            {user ? (
              <>
                <DropdownMenuLabel className="font-normal">
                  <div className="text-xs font-semibold text-foreground truncate">
                    {user.nickname || user.username}
                  </div>
                  <div className="text-[11px] font-mono text-muted-foreground truncate">
                    @{user.username}
                  </div>
                  <div className="mt-1 flex items-center gap-1 text-[10px] text-muted-foreground">
                    <Shield className="w-3 h-3 text-emerald-500" />
                    <span>{user.role === 'admin' ? '管理员' : '授权成员'} · SSO</span>
                  </div>
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={() => window.open(ssoAuthUrl, '_blank', 'noopener,noreferrer')}
                  className="justify-between"
                >
                  <span>SSO 统一认证中心</span>
                  <ExternalLink className="w-3.5 h-3.5 opacity-60" />
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={onLogout}
                  className="text-rose-400 focus:text-rose-300 focus:bg-rose-500/10"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span>退出当前账号</span>
                </DropdownMenuItem>
              </>
            ) : (
              <div className="p-2 space-y-2 text-center">
                <div className="text-xs font-semibold text-foreground">本地模式</div>
                <p className="text-[11px] text-muted-foreground">
                  登录后可享有多端同步、频道管理与协作权限。
                </p>
                <a
                  href={`${ssoAuthUrl}/?redirect=${encodeURIComponent(
                    typeof window !== 'undefined' ? window.location.href : ''
                  )}`}
                  className="block w-full py-1.5 bg-primary text-primary-foreground rounded-lg text-xs font-medium hover:opacity-90 transition"
                >
                  统一身份登录
                </a>
              </div>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </nav>
  );
};
