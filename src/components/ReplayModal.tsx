import React, { useState } from 'react';
import { Send, CheckCircle, AlertCircle } from 'lucide-react';
import { Button, Input, Label, Modal, toast } from '@b1uegrey/ui';
import { WebhookRecord } from '../types';
import { fetchApi } from '../api';

interface ReplayModalProps {
  isOpen: boolean;
  onClose: () => void;
  request: WebhookRecord | null;
  binId: string;
}

export const ReplayModal: React.FC<ReplayModalProps> = ({
  isOpen,
  onClose,
  request,
  binId,
}) => {
  const [targetUrl, setTargetUrl] = useState('http://localhost:3000/api/webhook');
  const [method, setMethod] = useState('POST');
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<{
    success: boolean;
    status?: number;
    statusText?: string;
    body?: string;
    error?: string;
  } | null>(null);

  React.useEffect(() => {
    if (request) {
      setMethod(request.method || 'POST');
      setResult(null);
    }
  }, [request]);

  if (!request) return null;

  const handleReplay = async (e: React.FormEvent) => {
    e.preventDefault();
    setSending(true);
    setResult(null);

    let headersObj: Record<string, string> = {};
    try {
      headersObj = JSON.parse(request.headers || '{}');
    } catch {
      // ignore invalid JSON
    }

    try {
      const data = await fetchApi<{
        success: boolean;
        status?: number;
        statusText?: string;
        body?: string;
        error?: string;
      }>(`/api/bins/${binId}/replay`, {
        method: 'POST',
        body: JSON.stringify({
          targetUrl,
          method,
          headers: headersObj,
          body: request.body,
        }),
      });

      if (data.success) {
        setResult({
          success: true,
          status: data.status,
          statusText: data.statusText,
          body: data.body,
        });
        toast.success(`重放成功 · HTTP ${data.status}`);
      } else {
        setResult({
          success: false,
          error: data.error || '请求失败',
        });
        toast.error(data.error || '请求失败');
      }
    } catch (err: any) {
      setResult({
        success: false,
        error: err.message || '网络连接错误',
      });
      toast.error(err.message || '网络连接错误');
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal
      open={isOpen}
      onOpenChange={(open) => !open && onClose()}
      title="请求重放与转发 (Replay / Forward)"
      description="将捕获的原始 Webhook 请求头与报文原样重发到目标地址"
      className="max-w-lg"
    >
      <form onSubmit={handleReplay} className="space-y-4 text-xs">
        <div className="space-y-1.5">
          <Label htmlFor="replay-url">目标转发地址 (Target URL)</Label>
          <Input
            id="replay-url"
            value={targetUrl}
            onChange={(e) => setTargetUrl(e.target.value)}
            placeholder="http://localhost:3000/api/webhook"
            className="font-mono text-xs"
            required
          />
          <p className="text-[11px] text-muted-foreground">
            支持发送到内网穿透地址、本地开发服务或任意公网 API。
          </p>
        </div>

        <div className="p-3 bg-muted/40 rounded-lg border border-border text-muted-foreground font-mono space-y-1">
          <div className="flex justify-between">
            <span>Method</span>
            <span className="text-foreground font-semibold">{method}</span>
          </div>
          <div className="flex justify-between">
            <span>Payload</span>
            <span className="text-foreground">
              {request.body ? `${new Blob([request.body]).size} bytes` : '0 bytes'}
            </span>
          </div>
        </div>

        {result && (
          <div
            className={`p-3.5 rounded-lg border text-xs font-mono space-y-1 ${
              result.success
                ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-400'
                : 'bg-rose-500/10 border-rose-500/25 text-rose-400'
            }`}
          >
            <div className="flex items-center gap-1.5 font-semibold">
              {result.success ? (
                <>
                  <CheckCircle className="w-4 h-4 shrink-0" />
                  <span>
                    HTTP {result.status} {result.statusText}
                  </span>
                </>
              ) : (
                <>
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>发送失败: {result.error}</span>
                </>
              )}
            </div>
            {result.body && (
              <pre className="mt-2 p-2 bg-background/80 rounded max-h-32 overflow-auto text-[11px] text-foreground">
                {result.body}
              </pre>
            )}
          </div>
        )}

        <div className="pt-2 flex items-center justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            关闭
          </Button>
          <Button type="submit" size="sm" loading={sending}>
            {!sending && <Send className="w-3.5 h-3.5" />}
            {sending ? '发送中...' : '立刻发送'}
          </Button>
        </div>
      </form>
    </Modal>
  );
};
