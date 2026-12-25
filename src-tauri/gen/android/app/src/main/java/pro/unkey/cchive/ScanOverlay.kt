package pro.unkey.cchive

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.util.AttributeSet
import android.view.View
import com.journeyapps.barcodescanner.DecoratedBarcodeView

/** 取景层（库 ViewfinderView 已 GONE，这里全权自绘）：
 *  框外四块暗场遮罩＋琥珀色四角框，几何读 BarcodeView 的 framingRect
 *  ——角标永远与实际解码区对齐，不重复实现取景数学；静态无闪烁 */
class ScanOverlay(context: Context, attrs: AttributeSet? = null) :
  View(context, attrs) {

  private var decorated: DecoratedBarcodeView? = null
  private val bracket = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = AMBER
    style = Paint.Style.STROKE
    strokeWidth = dp(3.5f)
    strokeCap = Paint.Cap.ROUND
  }
  private val scrim = Paint().apply { color = SCRIM }
  private val cornerLen = dp(26f)

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    val p = parent as? android.view.ViewGroup ?: return
    for (i in 0 until p.childCount) {
      (p.getChildAt(i) as? DecoratedBarcodeView)?.let { decorated = it; break }
    }
  }

  override fun onSizeChanged(w: Int, h: Int, ow: Int, oh: Int) {
    super.onSizeChanged(w, h, ow, oh)
    invalidate()
  }

  override fun onDraw(canvas: Canvas) {
    val r: Rect? = decorated?.barcodeView?.framingRect
    if (r == null) {
      // 相机预览未布局完时 framing 还没算出——排一帧重试，算出即停
      postInvalidateOnAnimation()
      return
    }
    val w = width.toFloat()
    val h = height.toFloat()
    // 暗场遮罩：取景框外的四块
    canvas.drawRect(0f, 0f, w, r.top.toFloat(), scrim)
    canvas.drawRect(0f, r.bottom.toFloat(), w, h, scrim)
    canvas.drawRect(0f, r.top.toFloat(), r.left.toFloat(), r.bottom.toFloat(), scrim)
    canvas.drawRect(r.right.toFloat(), r.top.toFloat(), w, r.bottom.toFloat(), scrim)
    // 四角 L 形角标
    drawCorner(canvas, r.left.toFloat(), r.top.toFloat(), 1f, 1f)
    drawCorner(canvas, r.right.toFloat(), r.top.toFloat(), -1f, 1f)
    drawCorner(canvas, r.left.toFloat(), r.bottom.toFloat(), 1f, -1f)
    drawCorner(canvas, r.right.toFloat(), r.bottom.toFloat(), -1f, -1f)
  }

  /** 单个 L 形角标：dx/dy 指向框内 */
  private fun drawCorner(c: Canvas, x: Float, y: Float, dx: Float, dy: Float) {
    c.drawLine(x, y + dy * cornerLen, x, y, bracket)
    c.drawLine(x, y, x + dx * cornerLen, y, bracket)
  }

  private fun dp(v: Float): Float = v * resources.displayMetrics.density

  private companion object {
    /** app 主色 amber-500（F59E0B）——与前端 accent 同源 */
    private const val AMBER = 0xFFF59E0B.toInt()
    /** 70% 黑：取景框外暗场（原库遮罩 37%，略淡） */
    private const val SCRIM = 0xB3000000.toInt()
  }
}
