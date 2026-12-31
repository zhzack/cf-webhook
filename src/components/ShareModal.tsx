import React, { useState, useEffect } from 'react';
import {
  Copy,
  Check,
  RotateCw,
  Users,
  Link,
  UserPlus,
  Trash2,
  ShieldCheck,
  Eye,
  Edit3,
  LogOut,
} from 'lucide-react';
import {
  Badge,
  Button,
  ConfirmDialog,
  Input,
  Label,
  Modal,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  toast,
} from '@b1uegrey/ui';
import { Bin, User, BinMember } from '../types';
import { fetchApi } from '../api';

interface ShareModalProps {
  isOpen: boolean;
  onClose: () => void;
  bin: Bin | null;
  currentUser: User | null;
  onResetShareToken: () => Promise<string>;
  onMembersChange?: () => void;
}

export const ShareModal: React.FC<ShareModalProps> = ({
  isOpen,
  onClose,
  bin,
  currentUser,
  onResetShareToken,
  onMembersChange,
}) => {
  const [activeTab, setActiveTab] = useState<'link' | 'members'>('link');
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedToken, setCopiedToken] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);

  const [members, setMembers] = useState<BinMember[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newRole, setNewRole] = useState<'viewer' | 'editor'>('viewer');
  const [isAdding, setIsAdding] = useState(false);
  const [removingTarget, setRemovingTarget] = useState<{
    userId: string;
    username?: string;
    isSelf: boolean;
  } | null>(null);

  const isOwner = bin?.role === 'owner' || !bin?.user_id;
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const shareLink = bin?.share_token ? `${origin}/#join=${bin.share_token}` : '';

  useEffect(() => {
    if (isOpen && bin?.id) {
      loadMembers();
    }
  }, [isOpen, bin?.id]);

  const loadMembers = async () => {
    if (!bin?.id) return;
    setLoadingMembers(true);
    try {
      const data = await fetchApi<{ success: boolean; members: BinMember[] }>(
        `/api/bins/${bin.id}/members`
      );
      if (data.success && Array.isArray(data.members)) {
        setMembers(data.members);
      }
    } catch {
      // ignore unauthorized view error
    } finally {
      setLoadingMembers(false);
    }
  };

  if (!bin) return null;

  const handleCopyLink = () => {
    if (!shareLink) return;
    navigator.clipboard.writeText(shareLink);
    setCopiedLink(true);
    toast.success('协作链接已复制');
    setTimeout(() => setCopiedLink(false), 2000);
  };

  const handleCopyToken = () => {
    if (!bin.share_token) return;
    navigator.clipboard.writeText(bin.share_token);
    setCopiedToken(true);
    toast.success('协作口令已复制');
    setTimeout(() => setCopiedToken(false), 2000);
  };

  const handleResetToken = async () => {
    setIsResetting(true);
    try {
      await onResetShareToken();
      toast.success('协作口令已重置');
      setConfirmResetOpen(false);
    } catch (e: any) {
      toast.error(e.message || '重置口令失败');
    } finally {
      setIsResetting(false);
    }
  };

  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newUsername.trim()) return;
    setIsAdding(true);
    try {
      await fetchApi(`/api/bins/${bin.id}/members`, {
        method: 'POST',
        body: JSON.stringify({
          username: newUsername.trim(),
          role: newRole,
        }),
      });
      toast.success(
        `已邀请 @${newUsername.trim()} 为${newRole === 'editor' ? '协作者' : '只读查看者'}`
      );
      setNewUsername('');
      await loadMembers();
      onMembersChange?.();
    } catch (e: any) {
      toast.error(e.message || '添加成员失败');
    } finally {
      setIsAdding(false);
    }
  };

  const confirmRemoveMember = async () => {
    if (!removingTarget) return;
    try {
      await fetchApi(`/api/bins/${bin.id}/members/${removingTarget.userId}`, {
        method: 'DELETE',
      });
      toast.success(removingTarget.isSelf ? '已退出协作频道' : '成员已移除');
      setRemovingTarget(null);
      if (removingTarget.isSelf) {
        onClose();
        onMembersChange?.();
      } else {
        await loadMembers();
        onMembersChange?.();
      }
    } catch (e: any) {
      toast.error(e.message || '操作失败');
    }
  };

  return (
    <>
      <Modal
        open={isOpen}
        onOpenChange={(open) => !open && onClose()}
        title={`频道协作与分享 · #${bin.id}`}
        description={bin.name || `Bin ${bin.id}`}
        className="max-w-lg"
        footer={
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            完成
          </Button>
        }
      >
        <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as 'link' | 'members')}>
          <TabsList className="w-full grid grid-cols-2">
            <TabsTrigger value="link">
              <Link className="w-3.5 h-3.5" />
              口令与链接
            </TabsTrigger>
            <TabsTrigger value="members">
              <Users className="w-3.5 h-3.5" />
              协作成员 ({members.length})
            </TabsTrigger>
          </TabsList>

          <TabsContent value="link" className="space-y-4 text-xs">
            <div className="p-3 rounded-lg bg-muted/50 border border-border text-muted-foreground leading-relaxed">
              <p className="font-medium text-foreground mb-1 flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-emerald-500" />
                安全免密协作链接
              </p>
              将链接发给团队成员，打开后即可加入频道实时查看同步 Webhook 报文。
            </div>

            <div className="space-y-1.5">
              <Label>一键加入链接</Label>
              <div className="flex items-center gap-2">
                <Input
                  readOnly
                  value={shareLink || '未分配口令'}
                  className="font-mono text-xs select-all"
                />
                <Button size="sm" onClick={handleCopyLink} disabled={!shareLink} className="shrink-0">
                  {copiedLink ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedLink ? '已复制' : '复制'}
                </Button>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label>协作口令 (Share Token)</Label>
              <div className="flex items-center gap-2">
                <Input
                  readOnly
                  value={bin.share_token || ''}
                  className="font-mono text-xs select-all"
                />
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleCopyToken}
                  disabled={!bin.share_token}
                  className="shrink-0"
                >
                  {copiedToken ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedToken ? '已复制' : '复制'}
                </Button>
              </div>
            </div>

            {isOwner && (
              <div className="pt-3 border-t border-border flex items-center justify-between gap-2">
                <div>
                  <p className="text-foreground font-medium">重置协作口令</p>
                  <p className="text-[11px] text-muted-foreground">
                    重置后旧链接立即失效，已加入成员不受影响
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => setConfirmResetOpen(true)}
                  className="text-rose-400 hover:text-rose-300"
                >
                  <RotateCw className={`w-3 h-3 ${isResetting ? 'animate-spin' : ''}`} />
                  重置口令
                </Button>
              </div>
            )}
          </TabsContent>

          <TabsContent value="members" className="space-y-4 text-xs">
            {isOwner ? (
              <form onSubmit={handleAddMember} className="p-3 bg-muted/40 rounded-lg border border-border space-y-2.5">
                <Label className="flex items-center gap-1.5">
                  <UserPlus className="w-3.5 h-3.5" />
                  按账号邀请成员
                </Label>
                <div className="flex gap-2">
                  <Input
                    placeholder="输入成员账号"
                    value={newUsername}
                    onChange={(e) => setNewUsername(e.target.value)}
                    className="h-8 text-xs flex-1"
                  />
                  <Select value={newRole} onValueChange={(v) => setNewRole(v as 'viewer' | 'editor')}>
                    <SelectTrigger className="w-32 h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="viewer">只读查看</SelectItem>
                      <SelectItem value="editor">协作编辑</SelectItem>
                    </SelectContent>
                  </Select>
                  <Button type="submit" size="sm" loading={isAdding} disabled={!newUsername.trim()}>
                    添加
                  </Button>
                </div>
              </form>
            ) : (
              <div className="p-2.5 bg-muted/40 rounded-lg border border-border text-muted-foreground flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 shrink-0" />
                <span>您当前为协作者，仅所有者可直接调整成员权限。</span>
              </div>
            )}

            <div className="space-y-2 max-h-56 overflow-y-auto">
              {loadingMembers ? (
                <div className="py-6 text-center text-muted-foreground">加载成员列表中...</div>
              ) : members.length > 0 ? (
                <div className="divide-y divide-border border border-border rounded-lg overflow-hidden">
                  {members.map((m) => {
                    const isSelf = currentUser?.id === m.user_id;
                    const isOwnerRole = m.role === 'owner';
                    return (
                      <div key={m.user_id} className="p-2.5 flex items-center justify-between hover:bg-accent/40">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <div className="w-7 h-7 rounded-lg bg-secondary border border-border text-foreground flex items-center justify-center font-semibold text-[11px] shrink-0">
                            {(m.nickname || m.username || 'U').slice(0, 1).toUpperCase()}
                          </div>
                          <div className="min-w-0">
                            <div className="font-medium text-foreground truncate flex items-center gap-1.5">
                              <span>{m.nickname || m.username || '成员'}</span>
                              {isSelf && <Badge variant="secondary" className="text-[9px] px-1 py-0">我</Badge>}
                            </div>
                            <p className="text-[10px] text-muted-foreground font-mono truncate">
                              @{m.username || m.user_id}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5">
                          {isOwnerRole ? (
                            <Badge variant="warning">
                              <ShieldCheck className="w-3 h-3" /> 所有者
                            </Badge>
                          ) : m.role === 'editor' ? (
                            <Badge variant="default">
                              <Edit3 className="w-3 h-3" /> 可编辑
                            </Badge>
                          ) : (
                            <Badge variant="secondary">
                              <Eye className="w-3 h-3" /> 只读
                            </Badge>
                          )}

                          {isOwner && !isOwnerRole && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7 hover:text-destructive"
                              onClick={() =>
                                setRemovingTarget({
                                  userId: m.user_id,
                                  username: m.username,
                                  isSelf: false,
                                })
                              }
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </Button>
                          )}

                          {!isOwner && isSelf && (
                            <Button
                              variant="ghost"
                              size="xs"
                              className="text-rose-400 hover:text-rose-300"
                              onClick={() =>
                                setRemovingTarget({
                                  userId: m.user_id,
                                  username: m.username,
                                  isSelf: true,
                                })
                              }
                            >
                              <LogOut className="w-3 h-3" />
                              退出
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="py-6 text-center text-muted-foreground border border-border rounded-lg">
                  暂无其他成员
                </div>
              )}
            </div>
          </TabsContent>
        </Tabs>
      </Modal>

      <ConfirmDialog
        open={confirmResetOpen}
        onOpenChange={setConfirmResetOpen}
        title="确认重置协作口令？"
        description="重置后，原先发出的邀请链接与口令将立即失效，已加入成员不受影响。"
        confirmLabel="确认重置"
        loading={isResetting}
        onConfirm={handleResetToken}
      />

      <ConfirmDialog
        open={Boolean(removingTarget)}
        onOpenChange={(open) => !open && setRemovingTarget(null)}
        title={removingTarget?.isSelf ? '确认退出协作频道？' : '确认移除该成员？'}
        description={
          removingTarget?.isSelf
            ? '退出后将无法再查看此频道的 Webhook 报文。'
            : `确定要将 @${removingTarget?.username || removingTarget?.userId} 从频道中移除吗？`
        }
        confirmLabel={removingTarget?.isSelf ? '确认退出' : '确认移除'}
        onConfirm={confirmRemoveMember}
      />
    </>
  );
};
