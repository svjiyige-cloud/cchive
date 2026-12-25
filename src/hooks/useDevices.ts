import { useCallback, useRef, useState } from "react";
import { call } from "@/lib/ipc";
import { tCurrent } from "@/i18n";

export interface DeviceRow {
	id: string;
	name: string;
	online: boolean;
}

/**
 * 多设备：设备表（打开菜单时惰性拉取，30s TTL）＋会话委托/回拉动作。
 * 委托＝本机冻结＋传输远端续跑；回拉＝远端覆盖本机＋清标记。
 * 结果态（徽标/入口切换）由 delegated_changed 事件驱动 useFeed 校准，
 * 这里只负责动作与 toast。
 */
export function useDevices(onToast: (t: string) => void) {
	const [devices, setDevices] = useState<DeviceRow[]>([]);
	// 委托/回拉执行中的 sid（按钮 busy；同会话防重复触发）
	const [busySid, setBusySid] = useState<string | null>(null);
	const atRef = useRef(0);

	const refreshDevices = useCallback(async (force = false) => {
		if (!force && Date.now() - atRef.current < 30_000) return;
		atRef.current = Date.now();
		try {
			const r = await call<{ devices?: DeviceRow[] }>("device_list");
			setDevices(r?.devices ?? []);
		} catch {
			/* 拉取失败静默：菜单显示已知列表 */
		}
	}, []);

	const onlineDevices = devices.filter((d) => d.online);

	const delegate = useCallback(
		async (id: string, deviceId: string) => {
			if (busySid) return;
			setBusySid(id);
			onToast(tCurrent("lib.delegating"));
			try {
				const r = await call<{ device?: { name?: string } }>("delegate_session", {
					sid: id,
					device: deviceId,
				});
				onToast(tCurrent("lib.delegated", { dev: r?.device?.name ?? deviceId }));
			} catch (e) {
				onToast(tCurrent("lib.delegateFail", { err: String(e) }));
			} finally {
				setBusySid(null);
			}
		},
		[busySid, onToast],
	);

	const recall = useCallback(
		async (id: string) => {
			if (busySid) return;
			setBusySid(id);
			onToast(tCurrent("lib.pulling"));
			try {
				const r = await call<{ bytes?: number }>("recall_session", { sid: id });
				onToast(tCurrent("lib.pulled", { kb: Math.round((r?.bytes ?? 0) / 1024) }));
			} catch (e) {
				onToast(tCurrent("lib.pullFail", { err: String(e) }));
			} finally {
				setBusySid(null);
			}
		},
		[busySid, onToast],
	);

	return { devices, onlineDevices, refreshDevices, delegate, recall, busySid };
}
