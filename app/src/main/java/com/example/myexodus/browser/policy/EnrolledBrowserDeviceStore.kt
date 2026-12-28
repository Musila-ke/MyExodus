package com.example.myexodus.browser.policy

import android.content.Context
import androidx.core.content.edit
import com.example.myexodus.browser.crypto.CryptoFormatException
import com.example.myexodus.browser.crypto.Jcs
import com.example.myexodus.browser.crypto.Json
import com.example.myexodus.browser.crypto.JsonValue
import com.example.myexodus.browser.crypto.requireExactObject
import com.example.myexodus.browser.crypto.requireIntegerField
import com.example.myexodus.browser.crypto.requireStringField
import com.example.myexodus.browser.crypto.requireUncompressedPointBase64Url
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton

/** One paired browser device as the Android publisher needs it: the per-device browser ECDH
 *  public key from the scanned QR (the device list route carries no browser key, plan §8.9). */
data class EnrolledBrowserDevice(
    val deviceId: String,
    val browserEcdhPublicKey: String,
    val browserFamily: String,
    val browserLabel: String,
    val policyEpoch: String,
    val pairedAtMs: Long,
)

@Singleton
class EnrolledBrowserDeviceStore @Inject constructor(
    @ApplicationContext context: Context,
) {
    private val prefs = context.applicationContext
        .getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    @Synchronized
    fun record(accountUid: String, device: EnrolledBrowserDevice) {
        val current = read(accountUid).filterNot { it.deviceId == device.deviceId }
        write(accountUid, current + device)
    }

    @Synchronized
    fun list(accountUid: String): List<EnrolledBrowserDevice> = read(accountUid)

    @Synchronized
    fun remove(accountUid: String, deviceId: String) {
        val current = read(accountUid)
        if (current.none { it.deviceId == deviceId }) return
        write(accountUid, current.filterNot { it.deviceId == deviceId })
    }

    private fun read(accountUid: String): List<EnrolledBrowserDevice> {
        val text = prefs.getString(prefKey(accountUid), null) ?: return emptyList()
        val array = runCatching { Json.parse(text) }.getOrNull() as? JsonValue.Arr ?: return emptyList()
        return array.value.mapNotNull { item -> runCatching { fromJson(item) }.getOrNull() }
    }

    private fun write(accountUid: String, devices: List<EnrolledBrowserDevice>) {
        val array = JsonValue.Arr(devices.map(::toJson))
        prefs.edit { putString(prefKey(accountUid), Jcs.canonicalize(array)) }
    }

    private fun toJson(device: EnrolledBrowserDevice): JsonValue.Obj = JsonValue.Obj(
        linkedMapOf(
            "deviceId" to JsonValue.Str(device.deviceId),
            "browserEcdhPublicKey" to JsonValue.Str(device.browserEcdhPublicKey),
            "browserFamily" to JsonValue.Str(device.browserFamily),
            "browserLabel" to JsonValue.Str(device.browserLabel),
            "policyEpoch" to JsonValue.Str(device.policyEpoch),
            "pairedAtMs" to JsonValue.Num(device.pairedAtMs),
        )
    )

    private fun fromJson(value: JsonValue): EnrolledBrowserDevice {
        val fields = requireExactObject(value, KEYS, "enrolled browser device")
        val browserFamily = requireStringField(fields.getValue("browserFamily"), "enrolled browser device.browserFamily")
        if (browserFamily !in FAMILIES) throw CryptoFormatException("enrolled browser device.browserFamily: unsupported")
        val pairedAtMs = requireIntegerField(fields.getValue("pairedAtMs"), "enrolled browser device.pairedAtMs")
        if (pairedAtMs < 0) throw CryptoFormatException("enrolled browser device.pairedAtMs: negative")
        return EnrolledBrowserDevice(
            deviceId = requireStringField(fields.getValue("deviceId"), "enrolled browser device.deviceId"),
            browserEcdhPublicKey = requireUncompressedPointBase64Url(
                requireStringField(
                    fields.getValue("browserEcdhPublicKey"),
                    "enrolled browser device.browserEcdhPublicKey",
                ),
                "enrolled browser device.browserEcdhPublicKey",
            ),
            browserFamily = browserFamily,
            browserLabel = requireStringField(fields.getValue("browserLabel"), "enrolled browser device.browserLabel"),
            policyEpoch = requireStringField(fields.getValue("policyEpoch"), "enrolled browser device.policyEpoch"),
            pairedAtMs = pairedAtMs,
        )
    }

    private fun prefKey(accountUid: String): String = "$PREFIX$accountUid"

    private companion object {
        const val PREFS = "browser_enrolled_devices"
        const val PREFIX = "acct:"
        val FAMILIES = setOf("chromium", "firefox")
        val KEYS = listOf(
            "deviceId", "browserEcdhPublicKey", "browserFamily", "browserLabel", "policyEpoch", "pairedAtMs",
        )
    }
}
