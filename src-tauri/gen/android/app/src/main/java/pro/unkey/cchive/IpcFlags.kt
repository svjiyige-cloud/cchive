package pro.unkey.cchive

import android.content.Context
import java.io.File

/**
 * 文件 IPC（cacheDir 标记文件，拉模型轮询消费）——自 unified-collector
 * 移植精简（2026-10-13，仅应用内更新一条链路）。
 *
 * 平台陷阱（collector 实锤，改动前先读）：
 * - Rust（tauri path resolver）/前端写的 cacheDir 在 Android 是 **external**
 *   （/storage/emulated/0/...），Kotlin Context.cacheDir 是 internal——两端
 *   路径错位，external 为权威 + internal 兜底双读。
 * - external 在 FUSE 文件系统上，inotify/FileObserver 事件时传时不传——
 *   只轮询读（1s），勿用 FileObserver。
 */
object IpcFlags {
    /** 应用内更新唤安装器上行（前端写 APK 绝对路径 → MainActivity 起安装
     * Intent）。opener 插件 mobile 的 open_path 有 payload 序列化 bug
     * （2.5.5：字符串直发 Kotlin Jackson 构造 OpenArgs 必炸），绕开走文件。 */
    const val INSTALL_APK = "install-apk.flag"

    /** IPC 目录（external 权威 + internal 兜底）。 */
    fun dirs(ctx: Context): List<File> {
        val out = mutableListOf<File>()
        ctx.externalCacheDir?.let { if (it.isDirectory || it.mkdirs()) out += it }
        out += ctx.cacheDir
        return out
    }

    /** 任一目录读 flag 内容（无/空 = null）。 */
    fun read(ctx: Context, name: String): String? =
        dirs(ctx).firstNotNullOfOrNull { d ->
            try {
                File(d, name).readText().trim().takeIf { it.isNotEmpty() }
            } catch (_: Exception) {
                null
            }
        }

    /** 写 flag 到 external（Rust/前端读的权威目录）。扫码配对 deep link 用：
     *  冷启动页面 JS 未就绪，参数落文件由前端 initIpc 启动时消费兜底。 */
    fun write(ctx: Context, name: String, content: String) {
        try {
            val d = ctx.externalCacheDir ?: ctx.cacheDir
            if (d.isDirectory || d.mkdirs()) File(d, name).writeText(content)
        } catch (_: Exception) {
        }
    }

    /** 消费型 flag：读即删（防轮询重复触发）。 */
    fun consume(ctx: Context, name: String) {
        dirs(ctx).forEach { d ->
            try {
                File(d, name).delete()
            } catch (_: Exception) {
            }
        }
    }
}
