package com.example.myexodus.telemetry

/**
 * Wire shape for the `ingestTelemetry` callable (observability directive §3D, 2026-12-22).
 * The server validates the same closed vocabulary and rejects anything else — this side
 * sanitizes the one free-form field (manufacturer) so a real device never gets its own
 * batch refused. Pure, so the shape is JVM-testable without Firebase.
 */
object TelemetryUploadClient {

    const val CALLABLE = "ingestTelemetry"
    const val MAX_EVENTS_PER_CALL = 100

    private val NON_TOKEN = Regex("[^A-Za-z0-9_.:+-]")

    fun payload(
        installId: String,
        events: List<PendingTelemetry>,
        versionCode: Int,
        versionName: String,
        api: Int,
        oem: String,
    ): Map<String, Any> = mapOf(
        "installId" to installId,
        "app" to mapOf(
            "versionCode" to versionCode,
            "versionName" to versionName,
            "api" to api,
            "oem" to oem.replace(NON_TOKEN, "_").take(32).ifBlank { "unknown" },
        ),
        "events" to events.map { event ->
            buildMap {
                put("id", event.id)
                put("area", event.area)
                put("code", event.code)
                put("atMs", event.atMs)
                event.detail?.let { put("detail", it) }
            }
        },
    )
}
