package pro.unkey.cchive

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  /** 「安装未知应用」引导跳设的冷却（防 1s 轮询循环每秒重跳设置页） */
  private var lastInstallNudge = 0L

  // —— 断连铃声看护（WebView 版重做，2026-10-13；原生 Compose 版删档实现留档落地）——
  // 连接状态在前端 JS（SSE），但 WebView 后台时 JS 冻结——铃声必须落原生层：
  // onStop 后起看护线程，按前端写在 IPC flag 的连接参数直接 POST 探活，
  // 「连着→断」跳变播系统通知音（恢复重新武装但不响）；onStart 停——前台
  // 时前端自己管连接显示，双轨不重叠。每拍重读 flag，前端换址（断连自愈）
  // 自动跟进。5s 一拍即断连感知粒度。
  private val linkWatchOn = java.util.concurrent.atomic.AtomicBoolean(false)

  override fun onStart() {
    super.onStart()
    linkWatchOn.set(false)
  }

  override fun onStop() {
    super.onStop()
    // 【归档 2026-10-14】断连铃声+通知整套逻辑用户拍板暂停——总开关在此断开，
    // 下方看护/探活/播音/通知代码全量留档（重启＝LINK_WATCH 置 true）。
    // 机制备忘：前端 ipc.ts writeLinkParams 写 link-params.json（连接参数）；
    // 本层 5s 拍 POST 探活，「连着→断」跳变播音（playLinkSound：四内置音源
    // res/raw/link_drop_*.wav，可经 link-sound.flag 配 soft/alert/chime/low/off）
    // + 无声系统通知 notifyLinkDown（IMPORTANCE_LOW，恢复时 cancel）。
    // probeLink 带 lastCfg 缓存防 FUSE 读撕裂误判（曾致重复响铃）。
    // 真机验证过：飞行模式断源后 dumpsys audio 命中
    // USAGE_NOTIFICATION+CONTENT_TYPE_SONIFICATION 播放记录。
    if (LINK_WATCH) startLinkWatch()
  }

  private companion object {
    /** 断连看护总开关（false＝归档暂停；置 true 即恢复全套铃声+通知） */
    private const val LINK_WATCH = false
  }

  private fun startLinkWatch() {
    if (!linkWatchOn.compareAndSet(false, true)) return
    Thread {
      var armed = false // 见过成功拍后才判「断」；恢复重 arm 不响铃
      while (linkWatchOn.get()) {
        val ok = probeLink()
        if (ok) {
          if (!armed) Handler(Looper.getMainLooper()).post { notifyLinkDown(false) } // 恢复：撤断连通知
          armed = true
        } else if (armed) {
          armed = false
          Handler(Looper.getMainLooper()).post {
            playLinkSound()
            notifyLinkDown(true)
          }
        }
        var slept = 0
        while (linkWatchOn.get() && slept < 5_000) {
          Thread.sleep(200); slept += 200
        }
      }
    }.apply { name = "link-watch"; isDaemon = true }.start()
  }

  /** 断连系统通知（无声——声音由内置提示音承担，通知只做视觉溯源：
   *  后台时听到铃声,下拉能看到「CCHive 连接中断」才知道是什么响了）。
   *  IMPORTANCE_LOW：不响铃不弹 heads-up。恢复时 cancel。 */
  private fun notifyLinkDown(down: Boolean) {
    val nm = applicationContext.getSystemService(android.app.NotificationManager::class.java) ?: return
    if (!down) {
      nm.cancel(1)
      return
    }
    if (Build.VERSION.SDK_INT >= 33 &&
      checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
        android.content.pm.PackageManager.PERMISSION_GRANTED
    ) return // 未授权通知（装完没点过允许）——只响铃,不炸
    val ch = android.app.NotificationChannel("link", "连接状态", android.app.NotificationManager.IMPORTANCE_LOW)
    ch.description = "与桌面端断连的系统通知"
    nm.createNotificationChannel(ch)
    val pi = android.app.PendingIntent.getActivity(
      this, 0, Intent(this, MainActivity::class.java),
      android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE
    )
    val n = android.app.Notification.Builder(applicationContext, "link")
      .setSmallIcon(R.mipmap.ic_launcher)
      .setContentTitle("CCHive 连接中断")
      .setContentText("与桌面端的连接已断开，恢复后会自动重连")
      .setAutoCancel(true)
      .setContentIntent(pi)
      .build()
    nm.notify(1, n)
  }

  /** 读 link-params.json（前端经 write_cache_flag 写）直连桌面端探活。
   *  参数缓存（lastCfg）防 FUSE 读撕裂：externalCacheDir 在 FUSE 上偶发读
   *  失败/半写——读到失败沿用上一拍参数，不做「无参数=闲」误判（实测曾因此
   *  arm 抖动重复响铃）。显式清空（合法 JSON 但 host 空，resetRemotePairing）
   *  才真正解除。无参数（从未配对）返回 true——看护空转不参与判活。 */
  private var lastCfg: Triple<String, Int, String>? = null

  private fun probeLink(): Boolean {
    IpcFlags.read(this, "link-params.json")?.let { cfg ->
      runCatching { org.json.JSONObject(cfg) }.getOrNull()?.let { obj ->
        val host = obj.optString("host")
        val token = obj.optString("token")
        val port = obj.optInt("port", 17883)
        if (host.isEmpty() || token.isEmpty()) lastCfg = null // 显式清空
        else lastCfg = Triple(host, port, token)
      } // JSON 解析失败（半写）→ 保留旧缓存
    } // 读失败 → 保留旧缓存
    val c = lastCfg ?: return true
    return runCatching {
      val conn = java.net.URL("http://${c.first}:${c.second}/?op=app_info")
        .openConnection() as java.net.HttpURLConnection
      conn.connectTimeout = 4_000
      conn.readTimeout = 4_000
      conn.requestMethod = "POST"
      conn.setRequestProperty("Authorization", "Bearer ${c.third}")
      conn.doOutput = true
      conn.outputStream.use { it.write(ByteArray(0)) }
      val code = conn.responseCode
      conn.disconnect()
      code in 200..299
    }.getOrDefault(false)
  }

  /** 断连提示音：内置音源（res/raw，自生成——与系统通知流里的铃声音色区分，
   *  用户生意通知也走通知流，默认通知音会混）+ link-sound.flag 可配
   *  （soft/alert/chime/low/off，前端设置写；缺省 soft）。MediaPlayer 播
   *  raw 资源，播完自 release。 */
  private fun playLinkSound() {
    val name = IpcFlags.read(this, "link-sound.flag")?.trim()?.takeIf { it.isNotEmpty() } ?: "soft"
    if (name == "off") return
    val res = when (name) {
      "alert" -> R.raw.link_drop_alert
      "chime" -> R.raw.link_drop_chime
      "low" -> R.raw.link_drop_low
      else -> R.raw.link_drop_soft
    }
    runCatching {
      val mp = android.media.MediaPlayer.create(applicationContext, res) ?: return
      mp.setAudioAttributes(
        android.media.AudioAttributes.Builder()
          .setUsage(android.media.AudioAttributes.USAGE_NOTIFICATION)
          .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SONIFICATION)
          .build()
      )
      mp.setOnCompletionListener { it.release() }
      mp.start()
    }
  }

  /** 当前是否夜间（uiMode 判定）——状态栏图标与前端主题推送共用 */
  private fun isNight(): Boolean =
    (resources.configuration.uiMode and
      android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
      android.content.res.Configuration.UI_MODE_NIGHT_YES

  /** 状态栏图标外观按 uiMode 实时设定（translucent 主题在部分 ROM 上 DayNight
   *  判定失效——collector 同款双保险；窗口底色由透明主题+WebView 透明透内容，
   *  不再代码设色）。 */
  private fun applyWindowChrome() {
    val night = isNight()
    val ctl = androidx.core.view.WindowInsetsControllerCompat(window, window.decorView)
    ctl.isAppearanceLightStatusBars = !night
    ctl.isAppearanceLightNavigationBars = !night
  }

  /** WebView 引用——主题推送 evaluateJavascript 用 */
  private var themeWeb: android.webkit.WebView? = null

  /** 系统暗色切换推给前端：activity 声明 uiMode 不重建，此时 WebView 不会
   *  重评估 prefers-color-scheme（Android WebView 已知行为）——前端 matchMedia
   *  永远收不到 change 事件，由原生在 uiMode 变化/回前台时主动推
   *  window.__setNativeTheme(dark)（前端 App.tsx 接收，语义与 matchMedia 同）。
   *  onResume 也推：后台期间的部分 ROM 定时切换不触发 onConfigurationChanged。 */
  private fun pushNativeTheme() {
    val js = "window.__setNativeTheme && window.__setNativeTheme(${isNight()})"
    themeWeb?.evaluateJavascript(js, null)
  }

  override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
    super.onConfigurationChanged(newConfig)
    applyWindowChrome()
    pushNativeTheme()
  }

  override fun onResume() {
    super.onResume()
    // 图标色多时点校正：translucent 窗口在部分 ROM 的定时夜间切换不触发
    // onConfigurationChanged，回前台重判一次（collector 同款思路）
    applyWindowChrome()
    pushNativeTheme()
  }

  override fun onWebViewCreate(webView: android.webkit.WebView) {
    // 窗口透明路线配套（collector 同款）：WebView 控件底色透明——body 的
    // bg-background 直接成为状态栏透出的「窗口背景」（wry 不总是自设）
    webView.setBackgroundColor(android.graphics.Color.TRANSPARENT)
    themeWeb = webView
    // 应用内扫码 JS 桥（前端 hasNativeScan 探测、nativeScan 唤起）
    webView.addJavascriptInterface(NativeBridge(), "CCHiveNative")
  }

  // —— 应用内扫码（2026-10-19：系统相机扫 cchive:// 配对码在国产 ROM 上常
  // 无效——相机结果页不认自定义 scheme，扫了也没用。前端「扫码配对」按钮经
  // CCHiveNative.scanQR 到这里，ZXing CaptureActivity 扫完回推结果）——
  private val scanLauncher = registerForActivityResult(
    com.journeyapps.barcodescanner.ScanContract()
  ) { result -> handleScanResult(result?.contents) }

  /** 扫码结果分流：配对码走 deep link 同一条消费路径（写 flag＋推
   *  __pairDeepLink，前端 consumePair 落配置 reload）；其余内容推
   *  __qrScanResult 给前端展示（JSONObject 编码防注入） */
  private fun handleScanResult(text: String?) {
    if (text.isNullOrBlank()) return // 用户按返回取消
    val uri = runCatching { Uri.parse(text.trim()) }.getOrNull()
    if (uri?.scheme == "cchive" && uri.host == "pair") {
      handlePairUri(uri)
      return
    }
    val safe = org.json.JSONObject().put("text", text).toString()
    themeWeb?.evaluateJavascript("window.__qrScanResult && window.__qrScanResult($safe)", null)
  }

  /** WebView JS 桥。@JavascriptInterface 在 binder 线程回调——起 Activity
   *  必须跳主线程（否则 CalledFromWrongThreadException） */
  private inner class NativeBridge {
    @android.webkit.JavascriptInterface
    fun scanQR() {
      Handler(Looper.getMainLooper()).post {
        runCatching {
          scanLauncher.launch(
            com.journeyapps.barcodescanner.ScanOptions().apply {
              setCaptureActivity(ScanActivity::class.java)
              setDesiredBarcodeFormats(com.journeyapps.barcodescanner.ScanOptions.QR_CODE)
              setPrompt("对准 Mac 上的配对二维码")
              setBeepEnabled(false)
              setOrientationLocked(true)
            }
          )
        }.onFailure {
          android.widget.Toast.makeText(
            this@MainActivity, "打开相机失败：${it.message}", android.widget.Toast.LENGTH_LONG
          ).show()
        }
      }
    }
  }

  /** 扫码配对 deep link（cchive://pair?h=..&p=..&s=..&t=..，主渠道 2026-10-15）：
   *  Mac 设置→远程访问的二维码内容。热启动（onNewIntent）页面 JS 在——
   *  evaluateJavascript 即推 __pairDeepLink；冷启动 JS 未就绪——写
   *  pair-params.json，前端 initIpc 启动时消费兜底。 */
  private fun handlePairUri(uri: Uri?) {
    if (uri?.scheme != "cchive" || uri.host != "pair") return
    val h = uri.getQueryParameter("h") ?: return
    val t = uri.getQueryParameter("t") ?: return
    val p = uri.getQueryParameter("p")?.toIntOrNull() ?: 17883
    val s = uri.getQueryParameter("s")?.toIntOrNull() ?: 0
    // token 是 hex（Mac 侧 gen_token 产物）——无需 JSON 转义，直接拼
    val json = """{"h":"$h","p":$p,"s":$s,"t":"$t"}"""
    IpcFlags.write(this, "pair-params.json", json)
    themeWeb?.evaluateJavascript(
      "window.__pairDeepLink && window.__pairDeepLink($json)", null)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    handlePairUri(intent.data)
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    applyWindowChrome()
    handlePairUri(intent?.data)
    // dev 构建开 WebView devtools（adb-mcp webview 工具/chrome inspect 的
    // 调试通道）；release 保持关闭——装机验证用 --debug 变体，正式分发走
    // release（dev/release 区分，2026-10-14 用户定调）
    if (BuildConfig.DEBUG) android.webkit.WebView.setWebContentsDebuggingEnabled(true)
    // 键盘避让（collector 同款）：透明主题窗口不被 adjustResize 缩放，手动把
    // IME 高度 pad 到内容根。状态栏/导航栏避让不再 native padding——窗口透明
    // 透 WebView 内容（真正的 edge-to-edge 融合），前端 env(safe-area-inset-*)
    // 处理（viewport-fit=cover，WebView 153 支持）。
    WindowCompat.setDecorFitsSystemWindows(window, false)
    val root = findViewById<android.view.ViewGroup>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
      val imeBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      v.setPadding(0, 0, 0, imeBottom)
      insets
    }
    startIpcPoll()
    startNotifyWatch()
  }

  /**
   * 应用内更新唤安装器（文件 IPC，1s 轮询——FUSE 上 FileObserver 不可靠）：
   * 前端写 APK 路径 → FileProvider content URI + ACTION_VIEW 系统安装器。
   * ⚠️ Android 8+ 先过「安装未知应用」门（collector 真机实锤：未授权时
   * startActivity 被系统静默拒绝——下载完成后什么都不发生，前端永远
   * 「安装中」）：未授权 → 跳设置页引导，flag 保留（授权回来后下一拍
   * 自动重试装）；60s 冷却防轮询每秒重跳设置页
   */
  private fun startIpcPoll() {
    val handler = Handler(Looper.getMainLooper())
    handler.post(object : Runnable {
      override fun run() {
        IpcFlags.read(this@MainActivity, IpcFlags.INSTALL_APK)?.let { path ->
          if (Build.VERSION.SDK_INT >= 26 && !packageManager.canRequestPackageInstalls()) {
            if (System.currentTimeMillis() - lastInstallNudge > 60_000) {
              lastInstallNudge = System.currentTimeMillis()
              runCatching {
                startActivity(Intent(
                  Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                  Uri.parse("package:$packageName")
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
              }
              android.widget.Toast.makeText(
                this@MainActivity, "请允许「安装未知应用」后回来重点更新",
                android.widget.Toast.LENGTH_LONG
              ).show()
            }
          } else {
            IpcFlags.consume(this@MainActivity, IpcFlags.INSTALL_APK)
            runCatching {
              val uri = androidx.core.content.FileProvider.getUriForFile(
                this@MainActivity, "$packageName.fileprovider", java.io.File(path.trim())
              )
              startActivity(
                Intent(Intent.ACTION_VIEW)
                  .setDataAndType(uri, "application/vnd.android.package-archive")
                  .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
              )
            }.onFailure {
              android.widget.Toast.makeText(
                this@MainActivity, "打开安装器失败：${it.message}", android.widget.Toast.LENGTH_LONG
              ).show()
            }
          }
          Unit // let 尾语句显式 Unit：内层 if 无 else 不被当 lambda 返回值
        }
        handler.postDelayed(this, 1000)
      }
    })
  }

  // —— Agent→手机通知看护（2026-10-14，MCP phone_notify）——
  // 常驻线程（不随前后台停——通知可能在任何时刻来）：10s 一拍 GET 国内
  // 中转 /notify/<key>（key＝link-params token 的 sha256 前 32，与 announce/
  // discover 同套派生；Worker KV 取即焚，TTL 10 分钟），取到 → 系统通知
  // （IMPORTANCE_DEFAULT 默认提示音）+ 点击打开 app。未配对（无 token）
  // 空转不请求。与 link-watch 探活同款 HttpURLConnection（IP 直连无 SNI，
  // LE IP 证书 Conscrypt 信任）。
  private val notifyWatchOn = java.util.concurrent.atomic.AtomicBoolean(false)

  private fun startNotifyWatch() {
    if (!notifyWatchOn.compareAndSet(false, true)) return
    Thread {
      while (notifyWatchOn.get()) {
        val key = notifyKey()
        if (key != null) {
          val msg = pollNotify(key)
          if (msg != null) Handler(Looper.getMainLooper()).post { showAgentNotify(msg) }
        }
        var slept = 0
        while (notifyWatchOn.get() && slept < 10_000) {
          Thread.sleep(200); slept += 200
        }
      }
    }.apply { name = "notify-watch"; isDaemon = true }.start()
  }

  /** link-params.json 的 token → 通知 key（读失败/未配对返回 null 空转） */
  private fun notifyKey(): String? {
    val cfg = IpcFlags.read(this, "link-params.json") ?: return null
    val token = runCatching { org.json.JSONObject(cfg).optString("token") }.getOrNull() ?: return null
    if (token.isEmpty()) return null
    val d = java.security.MessageDigest.getInstance("SHA-256").digest(token.toByteArray())
    // Byte 是有符号：%02x 直接 format 负字节会带 8 位 ffffff 前缀（Java 经典
    // 坑）——先 and 0xFF 转无符号再格式化
    return d.joinToString("") { "%02x".format(it.toInt() and 0xFF) }.take(32)
  }

  /** GET 取即焚：200 返回 title/body，404（无待取）与其余错误都 null */
  private fun pollNotify(key: String): Pair<String, String>? {
    return try {
      val conn = java.net.URL("https://cchive-relay.example.invalid/cchive/notify/$key")
        .openConnection() as java.net.HttpURLConnection
      conn.connectTimeout = 5_000
      conn.readTimeout = 5_000
      conn.requestMethod = "GET"
      val code = conn.responseCode
      if (code == 200) {
        val body = conn.inputStream.bufferedReader().readText()
        conn.disconnect()
        val o = org.json.JSONObject(body)
        Pair(o.optString("title"), o.optString("body"))
      } else {
        conn.disconnect()
        null
      }
    } catch (e: Exception) {
      android.util.Log.w("cchive-notify", "poll failed: ${e.message}")
      null
    }
  }

  /** 系统通知：默认提示音（IMPORTANCE_DEFAULT channel）+ 点击打开 app。
   *  未授权通知权限（装完没点过允许）时静默丢弃——通知属增值非关键路径，
   *  不做权限强引导（响铃兜底可后续需要时再加）。 */
  private fun showAgentNotify(msg: Pair<String, String>) {
    if (Build.VERSION.SDK_INT >= 33 &&
      checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
        android.content.pm.PackageManager.PERMISSION_GRANTED
    ) return
    val nm = applicationContext.getSystemService(android.app.NotificationManager::class.java) ?: return
    val ch = android.app.NotificationChannel(
      "agent-notify", "Agent 通知", android.app.NotificationManager.IMPORTANCE_DEFAULT
    )
    ch.description = "Agent 经 MCP 发来的通知（任务完成/需确认）"
    nm.createNotificationChannel(ch)
    val pi = android.app.PendingIntent.getActivity(
      this, 1, Intent(this, MainActivity::class.java),
      android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE
    )
    val n = android.app.Notification.Builder(applicationContext, "agent-notify")
      .setSmallIcon(R.mipmap.ic_launcher)
      .setContentTitle(msg.first)
      .setContentText(msg.second)
      .setAutoCancel(true)
      .setContentIntent(pi)
      .build()
    nm.notify(2, n)
  }
}
