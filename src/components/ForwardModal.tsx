import React, { useState } from 'react';
import { Copy, Check, Terminal, Laptop, ShieldCheck } from 'lucide-react';
import { Badge, Button, Input, Label, Modal, toast } from '@b1uegrey/ui';
import { Bin } from '../types';

interface ForwardModalProps {
  isOpen: boolean;
  onClose: () => void;
  bin: Bin | null;
  token?: string | null;
}

export const ForwardModal: React.FC<ForwardModalProps> = ({
  isOpen,
  onClose,
  bin,
  token,
}) => {
  const [targetUrl, setTargetUrl] = useState('http://localhost:3000/api/webhook');
  const [copiedType, setCopiedType] = useState<string | null>(null);

  if (!bin) return null;

  const isLocal =
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
  const serverOrigin = isLocal ? window.location.origin : 'https://net.b1uegrey.xyz';
  const tokenFlag = token ? ` -k ${token}` : '';

  const oneLineCmd = `curl -sL ${serverOrigin}/cli.mjs | node - -b ${bin.id} -t ${targetUrl}${tokenFlag}`;
  const localProjectCmd = `node scripts/forward.mjs -b ${bin.id} -t ${targetUrl}${tokenFlag}`;

  const copyToClipboard = (text: string, type: string) => {
    navigator.clipboard.writeText(text);
    setCopiedType(type);
    toast.success('命令已复制到剪贴板');
    setTimeout(() => setCopiedType(null), 2000);
  };

  const presets = [
    'http://localhost:3000/api/webhook',
    'http://localhost:8000/webhook',
    'http://localhost:8080/api/callback',
    'http://127.0.0.1:5000/webhook',
  ];

  return (
    <Modal
      open={isOpen}
      onOpenChange={(open) => !open && onClose()}
      title="内网机器实时转发 (Local Forwarder)"
      description="内网客户端通过 SSE 长连接主动连接云端，无需公网 IP 毫秒级复刻 Webhook 请求"
      className="max-w-xl"
      footer={
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          关闭
        </Button>
      }
    >
      <div className="space-y-4 max-h-[68vh] overflow-y-auto pr-1 text-xs">
        <div className="p-3 rounded-xl bg-muted/50 border border-border flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-foreground font-medium">
            <ShieldCheck className="w-4 h-4 text-emerald-500 shrink-0" />
            <span>穿透一切内网与防火墙 · Node.js 18+ 零依赖运行</span>
          </div>
          {token && <Badge variant="success">已注入 SSO 凭证</Badge>}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="forward-target">内网服务接收地址 (Local Target URL)</Label>
          <Input
            id="forward-target"
            value={targetUrl}
            onChange={(e) => setTargetUrl(e.target.value)}
            placeholder="http://localhost:3000/api/webhook"
            className="font-mono text-xs"
          />
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <span className="text-[11px] text-muted-foreground">预设:</span>
            {presets.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setTargetUrl(preset)}
                className="px-2 py-0.5 bg-secondary hover:bg-accent border border-border rounded-md text-[11px] font-mono text-muted-foreground hover:text-foreground transition-colors"
              >
                {preset}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="font-medium text-foreground flex items-center gap-1.5">
              <Terminal className="w-3.5 h-3.5 text-emerald-500" />
              方式一：免克隆一行命令运行（推荐）
            </span>
            <Button
              type="button"
              size="xs"
              onClick={() => copyToClipboard(oneLineCmd, 'oneline')}
            >
              {copiedType === 'oneline' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
              {copiedType === 'oneline' ? '已复制' : '复制命令'}
            </Button>
          </div>
          <pre className="p-3 bg-background border border-border rounded-lg text-emerald-400 font-mono text-[11px] overflow-x-auto whitespace-pre-wrap break-all select-all">
            {oneLineCmd}
          </pre>
        </div>

        <div className="space-y-1.5 pt-2 border-t border-border">
          <div className="flex items-center justify-between">
            <span className="font-medium text-muted-foreground flex items-center gap-1.5">
              <Laptop className="w-3.5 h-3.5" />
              方式二：在本地代码仓库内运行
            </span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => copyToClipboard(localProjectCmd, 'local')}
            >
              {copiedType === 'local' ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
              {copiedType === 'local' ? '已复制' : '复制'}
            </Button>
          </div>
          <pre className="p-3 bg-background border border-border rounded-lg text-muted-foreground font-mono text-[11px] overflow-x-auto whitespace-pre-wrap break-all select-all">
            {localProjectCmd}
          </pre>
        </div>
      </div>
    </Modal>
  );
};
