package dev.portablevoice

import android.content.Context
import android.media.AudioManager
import org.json.JSONObject
import android.app.Activity
import android.app.Application
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.graphics.Color
import android.view.ViewGroup

/** Reuses the existing audio browser while the host page owns visible call controls. */
object InlineVoice {
    private val main = Handler(Looper.getMainLooper())
    private var control: ((String) -> Unit)? = null
    fun deliver(payload: String) { main.post { control?.invoke(payload) } }
    private var release: (() -> Unit)? = null
    val running: Boolean get() = release != null
    fun close() { main.post { release?.invoke() } }
    fun open(activity: Activity?, address: String, callback: (String) -> Unit, lanHost: String? = null, lanPort: Int = 0) {
        main.post {
            if (activity == null || activity.isFinishing || running || VoiceSurface.hasAppSurface || VoiceDesktopService.running) {
                callback("error"); return@post
            }
            var browser: VoiceBrowser? = null
            var released = false
            val audio = activity.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            val previousMode = audio.mode
            val previousSpeaker = audio.isSpeakerphoneOn
            fun send(event: String) { try { callback(event) } catch (_: Exception) {} }
            val lifecycle = object : Application.ActivityLifecycleCallbacks {
                override fun onActivityPaused(owner: Activity) { if (owner === activity) close() }
                override fun onActivityDestroyed(owner: Activity) { if (owner === activity) close() }
                override fun onActivityCreated(owner: Activity, state: Bundle?) {}
                override fun onActivityStarted(owner: Activity) {}
                override fun onActivityResumed(owner: Activity) {}
                override fun onActivityStopped(owner: Activity) {}
                override fun onActivitySaveInstanceState(owner: Activity, state: Bundle) {}
            }
            release = {
                if (!released) {
                    released = true; release = null; control = null
                    audio.isSpeakerphoneOn = previousSpeaker
                    audio.mode = previousMode
                    activity.application.unregisterActivityLifecycleCallbacks(lifecycle)
                    browser?.view?.let { (it.parent as? ViewGroup)?.removeView(it) }
                    browser?.close(); send("closed")
                }
            }
            try {
                audio.mode = AudioManager.MODE_IN_COMMUNICATION
                audio.isSpeakerphoneOn = true
                control = { payload ->
                    try {
                        val command = JSONObject(payload)
                        if (command.optString("type") == "call-control") {
                            if (command.has("speaker")) audio.isSpeakerphoneOn = command.getBoolean("speaker")
                            browser?.deliver(payload)
                        }
                    } catch (_: Exception) {}
                }
                activity.application.registerActivityLifecycleCallbacks(lifecycle)
                // The existing desktop query mode starts the same browser audio engine automatically.
                browser = VoiceBrowser(activity, address, true, lanHost, lanPort, inline = true) { event ->
                    if (event == "error" || event == "closed" || event == "microphone-error") { if (event != "closed") send(event); close() }
                    else send(event)
                }
                browser!!.view.setBackgroundColor(Color.TRANSPARENT)
                // A 1x1 WebView can be treated as an invisible media surface by some
                // Android builds and never receives an audio sink. Keep the engine
                // non-interactive but give it a real (though imperceptible) window.
                browser!!.view.alpha = 0.01f
                browser!!.view.isClickable = false
                browser!!.view.isFocusable = false
                activity.addContentView(browser!!.view, ViewGroup.LayoutParams(16, 16))
            } catch (_: Exception) { send("error"); release?.invoke() }
        }
    }
}
