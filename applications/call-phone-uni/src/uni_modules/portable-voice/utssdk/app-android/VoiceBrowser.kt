package dev.portablevoice

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.*
import org.json.JSONObject

/** One browser session for either the App surface or the foreground desktop service. */
class VoiceBrowser(context: Context, address: String, desktop: Boolean, lanHost: String? = null, lanPort: Int = 0, private val inline: Boolean = false, private val emit: (String) -> Unit) {
    val view = WebView(context)
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var released = false
    @Volatile private var recordingAllowed = false
    private val origin = Uri.parse(address)
    private val lan = lanHost?.let { VoiceLanRoute(origin, it, lanPort) }
    private fun allowed(uri: Uri) = uri.scheme == "https" && uri.host == origin.host && uri.port == origin.port && uri.userInfo == null
    init {
        require(origin.scheme == "https" && !origin.host.isNullOrBlank() && origin.userInfo == null)
        view.settings.apply {
            javaScriptEnabled = true; domStorageEnabled = false
            allowFileAccess = false; allowContentAccess = false
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
        }
        view.addJavascriptInterface(object {
            @JavascriptInterface fun saveVoiceClip(id: String, data: String): Boolean {
                if (!recordingAllowed || released || !id.matches(Regex("[0-9]{1,32}")) || data.length > 9000000) return false
                return try {
                    val bytes = android.util.Base64.decode(data, android.util.Base64.NO_WRAP)
                    if (bytes.size < 44 || String(bytes, 0, 4, Charsets.US_ASCII) != "RIFF") return false
                    val dir = java.io.File(context.noBackupFilesDir, "voice-clips")
                    dir.mkdirs()
                    val file = java.io.File(dir, java.util.UUID.randomUUID().toString() + ".wav")
                    try { file.writeBytes(bytes) } catch (e: Exception) { file.delete(); throw e }
                    main.post {
                        if (released) file.delete()
                        else emit("voice-clip:" + id + ":" + Uri.fromFile(file).toString())
                    }
                    true
                } catch (_: Exception) { false }
            }
            @JavascriptInterface fun transcript(role: String, text: String) {
                if (role !in listOf("user", "assistant") || text.length > 6000) return
                main.post { if (!released) emit(JSONObject().put("type", "transcript").put("role", role).put("text", text).toString()) }
            }
            @JavascriptInterface fun capabilities(): String = "plugin-host-v1"
            @JavascriptInterface fun hasLanRoute(): Boolean = lan != null
            @JavascriptInterface fun lanOffer(payload: String): String = lan?.offer(payload) ?: ""
            @JavascriptInterface fun task(payload: String) {
                if (payload.length > 10000 || payload.startsWith("voice-clip:")) return
                main.post { if (!released) emit(payload) }
            }
            @JavascriptInterface fun activity(value: String) {
                if (value !in listOf("listening", "thinking", "speaking", "working")) return
                main.post { if (!released) emit(JSONObject().put("type", "activity").put("state", value).toString()) }
            }
            @JavascriptInterface fun state(value: String) {
                if (value !in listOf("recording", "recording-error", "connected", "closed", "error", "microphone-error")) return
                main.post { if (!released) emit(if (value == "microphone-error" && !inline) "error" else value) }
            }
        }, "PortableVoice")
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(v: WebView, request: WebResourceRequest) = !allowed(request.url)
            override fun shouldInterceptRequest(v: WebView, request: WebResourceRequest): WebResourceResponse? {
                val route = lan ?: return null
                return route.resource(request, allowed(request.url))
            }
            override fun onReceivedError(v: WebView, request: WebResourceRequest, error: WebResourceError) { if (request.isForMainFrame && !released) emit("error") }
            override fun onReceivedHttpError(v: WebView, request: WebResourceRequest, response: WebResourceResponse) { if (request.isForMainFrame && response.statusCode >= 400 && !released) emit("error") }
            override fun onReceivedSslError(v: WebView, handler: SslErrorHandler, error: android.net.http.SslError) { handler.cancel(); if (!released) emit("error") }
        }
        view.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                main.post {
                    if (!released && allowed(request.origin) && request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                    else request.deny()
                }
            }
        }
        val url = origin.buildUpon().apply { if (desktop) appendQueryParameter("desktop", "1") }.build().toString()
        view.loadUrl(url)
    }
    fun deliver(payload: String) {
        if (inline && !released && payload.length <= 10000) {
            val command = runCatching { JSONObject(payload) }.getOrNull()
            if (command != null && command.optString("type") == "call-control" && command.has("record")) recordingAllowed = command.optBoolean("record")
        }
        if (!released && payload.length <= 10000) view.evaluateJavascript("window.portableHost && window.portableHost(" + JSONObject.quote(payload) + ")", null)
    }
    fun close() {
        if (released) return
        released = true
        lan?.close()
        view.removeJavascriptInterface("PortableVoice")
        view.stopLoading(); view.loadUrl("about:blank"); view.onPause(); view.removeAllViews(); view.destroy()
    }
}
