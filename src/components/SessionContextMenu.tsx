import {
  Archive,
  Bell,
  BellOff,
  Check,
  Copy,
  FolderOpen,
  RotateCw,
  Terminal,
  Trash2,
  X,
  CloudDownload,
  CloudUpload,
} from "lucide-react";
import { ipcMode } from "@/lib/ipc";
import type { DelegatedInfo, SessionMeta } from "@/lib/types";

export interface CtxMenu {
  x: number;
  y: number;
  s: SessionMeta;
  kind: "dir" | "import";
  /** 会话进程在跑：删除禁止（防误删生成中的记录），先停止或归档 */
  running?: boolean;
}

interface Props {
  ctx: CtxMenu;
  onClose: () => void;
  onToast: (t: string) => void;
  /** 归档（侧栏隐藏，记录保留）：运行中会先自动终止进程 */
  onArchive: (id: string) => void;
  onRemoveImport: (id: string) => void;
  onRestartSession: (id: string, cwd: string) => void;
  onTrashSession: (file: string, id: string) => void;
  /** 在线设备（委托目标；空则显示引导灰字） */
  devices?: { id: string; name: string }[];
  /** 本会话委托标记：有则菜单切到「回拉」形态 */
  delegated?: DelegatedInfo | null;
  /** 完成提醒已挂（turn 收尾响铃＋跳转横幅）：菜单项切换态 */
  watched?: boolean;
  /** 完成提醒打/清（协议层 set_watch；会话级 kind="session"） */
  onToggleWatch?: (kind: "session" | "dir", value: string, on: boolean) => void;
  onDelegate?: (id: string, deviceId: string) => void;
  onRecall?: (id: string) => void;
}

/** 会话右键菜单（定位/关闭逻辑由 Sidebar 的 ctx state 承担，这里只渲染本体）。
 *  移动端长按同入口：触摸端无 hover，归档等操作以此菜单为正主 */
export default function SessionContextMenu({
  ctx,
  onClose,
  onToast,
  onArchive,
  onRemoveImport,
  onRestartSession,
  onTrashSession,
  devices,
  delegated,
  watched,
  onToggleWatch,
  onDelegate,
  onRecall,
}: Props) {
  const copyText = (label: string, text: string) => {
    navigator.clipboard
      .writeText(text)
      .then(() => onToast(`已复制${label}`))
      .catch(() => onToast("复制失败"));
  };

  // 空会话：jsonl 未落盘的占位（file 为空）或 Rust 侧复核过的无消息会话
  const emptySession = !ctx.s.file || ctx.s.is_empty;

  const item =
    "flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left hover:bg-accent";

  return (
    <div
      className="fixed z-50 min-w-52 overflow-hidden rounded-2xl bg-popover p-1.5 text-[13px] text-popover-foreground shadow-lg ring-1 ring-foreground/5 dark:ring-foreground/10"
      style={{
        left: Math.min(ctx.x, window.innerWidth - 220),
        top: Math.min(ctx.y, window.innerHeight - 380),
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className={item}
        onClick={() => {
          copyText("标题", ctx.s.title);
          onClose();
        }}
      >
        <Copy className="size-3.5 text-muted-foreground" />
        复制标题
      </button>
      <button
        type="button"
        className={item}
        onClick={() => {
          copyText("项目路径", ctx.s.cwd);
          onClose();
        }}
      >
        <FolderOpen className="size-3.5 text-muted-foreground" />
        <span className="flex min-w-0 flex-col">
          复制项目路径
          <span className="truncate font-mono text-[11px] text-muted-foreground">
            {ctx.s.cwd.replace(/^\/Users\/[^/]+/, "~")}
          </span>
        </span>
      </button>
      <button
        type="button"
        className={item}
        onClick={() => {
          copyText("会话 ID", ctx.s.id);
          onClose();
        }}
      >
        <Check className="size-3.5 text-muted-foreground" />
        <span className="flex min-w-0 flex-col">
          复制会话 ID
          <span className="truncate font-mono text-[11px] text-muted-foreground">
            {ctx.s.id}
          </span>
        </span>
      </button>
      <button
        type="button"
        className={item}
        onClick={() => {
          copyText("resume 命令", `claude --resume ${ctx.s.id}`);
          onClose();
        }}
      >
        <Terminal className="size-3.5 text-muted-foreground" />
        <span className="flex min-w-0 flex-col">
          复制 resume 命令
          <span className="truncate font-mono text-[11px] text-muted-foreground">
            claude --resume {ctx.s.id}
          </span>
        </span>
      </button>
      {/* 完成提醒：turn 收尾响铃＋右上角横幅（不在本会话视图时），点横幅
          「切换过去」直跳——盯着看的会话不打扰 */}
      <button
        type="button"
        className={item}
        onClick={() => {
          onToggleWatch?.("session", ctx.s.id, !watched);
          onClose();
        }}
      >
        {watched ? (
          <BellOff className="size-3.5 text-muted-foreground" />
        ) : (
          <Bell className="size-3.5 text-muted-foreground" />
        )}
        <span className="flex min-w-0 flex-col">
          {watched ? "取消完成提醒" : "完成时提醒"}
          <span className="text-[11px] text-muted-foreground">
            {watched ? "不再响铃提示" : "响铃＋横幅，点击跳转"}
          </span>
        </span>
      </button>
      {/* 移除导入条目远程未开放（失败静默）：远程端不渲染 */}
      {ctx.kind === "import" && ipcMode() !== "remote" && (
        <button
          type="button"
          className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => {
            onRemoveImport(ctx.s.id);
            onClose();
          }}
        >
          <X className="size-3.5" />
          <span className="flex min-w-0 flex-col">
            从列表移除
            <span className="text-[11px] text-muted-foreground">保留记录</span>
          </span>
        </button>
      )}
      <div className="mx-1.5 my-1.5 h-px bg-border/50" />
      {delegated ? (
        <>
          <div className="flex items-center gap-2 px-3 pb-1 pt-0.5 text-[11px] text-muted-foreground">
            <CloudUpload className="size-3" />
            已委托 → {delegated.device_name}
          </div>
          <button
            type="button"
            className={item}
            onClick={() => {
              onRecall?.(ctx.s.id);
              onClose();
            }}
          >
            <CloudDownload className="size-3.5 text-muted-foreground" />
            <span className="flex min-w-0 flex-col">
              从 {delegated.device_name} 回拉
              <span className="text-[11px] text-muted-foreground">
                覆盖本机
              </span>
            </span>
          </button>
          <button
            type="button"
            disabled
            title="已委托的会话本机已冻结，回拉后可重启"
            className="flex w-full cursor-not-allowed items-center gap-2.5 rounded-xl px-3 py-2 text-left text-muted-foreground/60"
          >
            <RotateCw className="size-3.5" />
            <span className="flex min-w-0 flex-col">
              重启会话
              <span className="text-[11px] text-muted-foreground">已冻结</span>
            </span>
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            className={item}
            onClick={() => {
              onArchive(ctx.s.id);
              onClose();
            }}
          >
            <Archive className="size-3.5 text-muted-foreground" />
            <span className="flex min-w-0 flex-col">
              归档
              <span className="text-[11px] text-muted-foreground">
                侧栏隐藏，记录保留
              </span>
            </span>
          </button>
          <button
            type="button"
            className={item}
            onClick={() => {
              onRestartSession(ctx.s.id, ctx.s.cwd);
              onClose();
            }}
          >
            <RotateCw className="size-3.5 text-muted-foreground" />
            <span className="flex min-w-0 flex-col">
              重启会话
              <span className="text-[11px] text-muted-foreground">
                resume 唤醒
              </span>
            </span>
          </button>
          {/* 委托到设备（出门场景：服务器 agent 接着跑，Mac 可睡） */}
          <div className="mx-1.5 my-1.5 h-px bg-border/50" />
          {(devices ?? []).length > 0 ? (
            <>
              <div className="px-3 pb-1 pt-0.5 text-[11px] text-muted-foreground">
                委托到设备（本机冻结，远端续跑）
              </div>
              {devices!.map((dv) => (
                <button
                  key={dv.id}
                  type="button"
                  className={item}
                  onClick={() => {
                    onDelegate?.(ctx.s.id, dv.id);
                    onClose();
                  }}
                >
                  <CloudUpload className="size-3.5 text-muted-foreground" />
                  {dv.name}
                </button>
              ))}
            </>
          ) : (
            <div className="px-3 py-1.5 text-[12px] text-muted-foreground/70">
              无在线设备（设备表经 agent 会话的 device_manage 配置）
            </div>
          )}
        </>
      )}
      {/* 空会话（jsonl 未落盘的占位/无任何消息）运行中也可直删：没有可丢的
          记录，先停止再确认是纯摩擦；运行中的非空会话仍禁止（防误删生成中记录） */}
      <button
        type="button"
        disabled={ctx.running && !emptySession}
        title={
          ctx.running && !emptySession
            ? "会话正在运行，先停止（或归档会自动终止）再删除"
            : ctx.running
              ? "空会话：终止进程并移入回收站"
              : undefined
        }
        className={
          "flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-destructive hover:bg-destructive/10 " +
          (ctx.running && !emptySession
            ? "cursor-not-allowed opacity-40 hover:bg-transparent"
            : "")
        }
        onClick={() => {
          if (ctx.running && !emptySession) return;
          onTrashSession(ctx.s.file, ctx.s.id);
          onClose();
        }}
      >
        <Trash2 className="size-3.5" />
        {ctx.running && !emptySession
          ? "删除会话（运行中禁止）"
          : ctx.running
            ? "删除会话（终止并回收）"
            : "删除会话（回收站）"}
      </button>
    </div>
  );
}
