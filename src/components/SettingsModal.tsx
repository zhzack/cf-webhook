import React, { useState, useEffect } from 'react';
import { ShieldCheck, Sparkles } from 'lucide-react';
import {
  Button,
  Input,
  Label,
  Modal,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Textarea,
  toast,
} from '@b1uegrey/ui';
import { Bin } from '../types';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  bin: Bin | null;
  onSave: (settings: {
    response_status: number;
    response_content_type: string;
    response_body: string;
    feishu_auto_challenge: boolean;
  }) => Promise<void>;
}

const STATUS_OPTIONS = [
  { value: '200', label: '200 OK' },
  { value: '201', label: '201 Created' },
  { value: '204', label: '204 No Content' },
  { value: '400', label: '400 Bad Request' },
  { value: '401', label: '401 Unauthorized' },
  { value: '404', label: '404 Not Found' },
  { value: '500', label: '500 Internal Error' },
];

export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen,
  onClose,
  bin,
  onSave,
}) => {
  const [status, setStatus] = useState(200);
  const [contentType, setContentType] = useState('application/json');
  const [body, setBody] = useState('{"status":"ok"}');
  const [feishuAuto, setFeishuAuto] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (bin) {
      setStatus(bin.response_status || 200);
      setContentType(bin.response_content_type || 'application/json');
      setBody(bin.response_body ?? '{"status":"ok"}');
      setFeishuAuto(bin.feishu_auto_challenge !== 0);
    }
  }, [bin]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await onSave({
        response_status: Number(status),
        response_content_type: contentType,
        response_body: body,
        feishu_auto_challenge: feishuAuto,
      });
      toast.success('Webhook 响应配置已保存');
      onClose();
    } catch (err: any) {
      toast.error(err?.message || '保存配置失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={isOpen}
      onOpenChange={(open) => !open && onClose()}
      title="Webhook 自定义响应配置"
      description="自定义边缘节点接收到入站 Webhook 时的 HTTP 响应内容"
      className="max-w-lg"
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {/* 飞书专属智能响应开关 */}
        <div className="p-3.5 rounded-xl bg-muted/50 border border-border flex items-start gap-3">
          <ShieldCheck className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
          <div className="flex-1 space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">
                飞书 URL 校验自动应答
              </span>
              <Switch checked={feishuAuto} onCheckedChange={setFeishuAuto} />
            </div>
            <p className="text-muted-foreground text-[11px] leading-relaxed">
              当飞书开放平台发起 <code className="font-mono text-foreground">url_verification</code> 握手挑战时，边缘节点将 10ms 极速回包。
            </p>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label>HTTP 状态码</Label>
            <Select value={String(status)} onValueChange={(v) => setStatus(Number(v))}>
              <SelectTrigger className="font-mono text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {STATUS_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="resp-ct">Content-Type</Label>
            <Input
              id="resp-ct"
              value={contentType}
              onChange={(e) => setContentType(e.target.value)}
              placeholder="application/json"
              className="font-mono text-xs"
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <Label htmlFor="resp-body">默认返回 Body (Mock 报文)</Label>
            <button
              type="button"
              onClick={() =>
                setBody(JSON.stringify({ code: 0, msg: 'success', timestamp: Date.now() }, null, 2))
              }
              className="text-[11px] text-muted-foreground hover:text-foreground inline-flex items-center gap-1 transition-colors"
            >
              <Sparkles className="w-3 h-3" />
              填入常用 JSON
            </button>
          </div>
          <Textarea
            id="resp-body"
            rows={4}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            className="font-mono text-xs"
          />
        </div>

        <div className="pt-2 flex items-center justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" size="sm" loading={saving}>
            {saving ? '保存中...' : '保存配置'}
          </Button>
        </div>
      </form>
    </Modal>
  );
};
