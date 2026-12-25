package pro.unkey.cchive

import android.view.View
import com.journeyapps.barcodescanner.CaptureActivity
import com.journeyapps.barcodescanner.DecoratedBarcodeView

/** 应用内扫码宿主：库默认取景层是白方框＋红激光线闪烁——整体隐藏
 *  （ViewfinderView GONE），遮罩＋琥珀色四角框由 ScanOverlay 自绘，
 *  几何直接复用 BarcodeView 的 framingRect（与解码区永远对齐）。
 *  其余行为（解码、返回键、prompt 状态行）全继承库实现 */
class ScanActivity : CaptureActivity() {
  override fun initializeContent(): DecoratedBarcodeView {
    setContentView(R.layout.activity_scan)
    // 覆写 initializeContent 后 id 归我们定，无需迁就库资源名
    val v = findViewById<DecoratedBarcodeView>(R.id.scan_barcode)
    v.viewFinder.visibility = View.GONE
    return v
  }
}
