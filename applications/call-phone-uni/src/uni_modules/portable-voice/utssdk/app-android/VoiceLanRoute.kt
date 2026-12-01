package dev.portablevoice

import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.net.Proxy
import java.net.URL
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection

/** Connect to the paired LAN address and verify the original HTTPS hostname. */
internal class VoiceLanRoute(origin: Uri, private val host: String, private val port: Int) {
    private val tlsHost = requireNotNull(origin.host)
    private val ticket = requireNotNull(origin.getQueryParameter("ticket"))
    private val hostnameVerifier = HttpsURLConnection.getDefaultHostnameVerifier()
    private val active = mutableSetOf<HttpsURLConnection>()
    private var closed = false

    init {
        require(origin.scheme == "https" && origin.userInfo == null && port in 1..65535)
        val parts = host.split('.').mapNotNull { it.toIntOrNull() }
        require(parts.size == 4 && parts.all { it in 0..255 } && parts.joinToString(".") == host)
        require(parts[0] == 10 || (parts[0] == 172 && parts[1] in 16..31) || (parts[0] == 192 && parts[1] == 168))
    }

    fun resource(request: WebResourceRequest, sameOrigin: Boolean): WebResourceResponse {
        val path = request.url.encodedPath
        if (!sameOrigin || request.method != "GET" || (path != "/" && path != "/client.js")) {
            return unavailable(403)
        }
        val bytes = exchange(path) ?: return unavailable(502)
        val headers = mapOf(
            "Cache-Control" to "no-store",
            "Content-Security-Policy" to "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
            "Referrer-Policy" to "no-referrer",
            "X-Content-Type-Options" to "nosniff"
        )
        val mime = if (path == "/") "text/html" else "application/javascript"
        return WebResourceResponse(mime, "UTF-8", 200, "OK", headers, ByteArrayInputStream(bytes))
    }

    fun offer(payload: String): String {
        val bytes = payload.toByteArray(Charsets.UTF_8)
        if (bytes.size > 64000) return ""
        return exchange("/offer", bytes)?.toString(Charsets.UTF_8) ?: ""
    }

    private fun exchange(path: String, offer: ByteArray? = null): ByteArray? {
        val connection = URL("https", host, port, path).openConnection(Proxy.NO_PROXY) as HttpsURLConnection
        synchronized(active) {
            if (closed) return null
            active.add(connection)
        }
        try {
            // The platform trust manager still validates the certificate chain during TLS setup.
            connection.hostnameVerifier = HostnameVerifier { _, session -> hostnameVerifier.verify(tlsHost, session) }
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 2500
            connection.readTimeout = if (offer == null) 3500 else 16000
            connection.setRequestProperty("Connection", "close")
            if (offer != null) {
                connection.requestMethod = "POST"
                connection.setRequestProperty("Authorization", "Bearer $ticket")
                connection.setRequestProperty("Content-Type", "application/json")
                connection.setFixedLengthStreamingMode(offer.size)
                connection.doOutput = true
                connection.outputStream.use { it.write(offer) }
            }
            if (connection.responseCode != 200) return null
            return connection.inputStream.use { input ->
                val output = ByteArrayOutputStream()
                val buffer = ByteArray(4096)
                var count = input.read(buffer)
                while (count != -1) {
                    if (output.size() + count > 65536) return null
                    output.write(buffer, 0, count)
                    count = input.read(buffer)
                }
                output.toByteArray()
            }
        } catch (_: Exception) {
            return null
        } finally {
            synchronized(active) { active.remove(connection) }
            connection.disconnect()
        }
    }

    fun close() {
        val connections = synchronized(active) {
            closed = true
            active.toList()
        }
        connections.forEach { it.disconnect() }
    }

    private fun unavailable(code: Int): WebResourceResponse {
        return WebResourceResponse("text/plain", "UTF-8", code, "Unavailable", emptyMap(), ByteArrayInputStream(ByteArray(0)))
    }
}
