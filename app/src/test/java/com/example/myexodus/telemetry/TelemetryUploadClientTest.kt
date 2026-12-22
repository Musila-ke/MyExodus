package com.example.myexodus.telemetry

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TelemetryUploadClientTest {

    @Suppress("UNCHECKED_CAST")
    @Test
    fun payloadCarriesClosedVocabularyFieldsAndSanitizedOem() {
        val payload = TelemetryUploadClient.payload(
            installId = "fid_install-0001",
            events = listOf(
                PendingTelemetry("abc123", "vpn", "start", "mode:always_on", 1_700_000_000_000),
                PendingTelemetry("def456", "backup", "upload_ok", null, 1_700_000_001_000),
            ),
            versionCode = 85,
            versionName = "1.1.83",
            api = 35,
            oem = "TECNO MOBILE",
        )
        assertEquals("fid_install-0001", payload["installId"])
        val app = payload["app"] as Map<String, Any>
        assertEquals(85, app["versionCode"])
        assertEquals("1.1.83", app["versionName"])
        assertEquals(35, app["api"])
        assertEquals("TECNO_MOBILE", app["oem"])

        val events = payload["events"] as List<Map<String, Any>>
        assertEquals(2, events.size)
        assertEquals("abc123", events[0]["id"])
        assertEquals("vpn", events[0]["area"])
        assertEquals("start", events[0]["code"])
        assertEquals("mode:always_on", events[0]["detail"])
        assertEquals(1_700_000_000_000L, events[0]["atMs"])
        assertFalse(events[1].containsKey("detail"))
        assertEquals("backup", events[1]["area"])
        assertTrue(TelemetryUploadClient.MAX_EVENTS_PER_CALL == 100)
    }
}
