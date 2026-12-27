package com.example.myexodus.browser.crypto

private val RFC3339_UTC = Regex("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$")

fun requireExactObject(value: JsonValue, keys: List<String>, what: String): Map<String, JsonValue> {
    val fields = (value as? JsonValue.Obj)?.value ?: throw CryptoFormatException("$what: expected object")
    if (fields.size != keys.size || keys.any { !fields.containsKey(it) }) {
        throw CryptoFormatException("$what: unexpected field set")
    }
    return fields
}

fun requireStringField(value: JsonValue, what: String): String {
    val text = (value as? JsonValue.Str)?.value
    if (text == null || text.isEmpty()) throw CryptoFormatException("$what: expected non-empty string")
    return text
}

fun requireBooleanField(value: JsonValue, what: String): Boolean =
    (value as? JsonValue.Bool)?.value ?: throw CryptoFormatException("$what: expected boolean")

fun requireIntegerField(value: JsonValue, what: String): Long =
    (value as? JsonValue.Num)?.value ?: throw CryptoFormatException("$what: expected integer")

fun requireArrayField(value: JsonValue, what: String): List<JsonValue> =
    (value as? JsonValue.Arr)?.value ?: throw CryptoFormatException("$what: expected array")

fun requireRfc3339Utc(value: String, what: String): String {
    if (!RFC3339_UTC.matches(value)) throw CryptoFormatException("$what: expected an RFC 3339 UTC timestamp")
    return value
}

fun requireUncompressedPointBase64Url(value: String, what: String): String {
    val bytes = Base64Url.decode(value)
    if (bytes.size != Ecdh.P256_UNCOMPRESSED_POINT_BYTES || bytes[0] != 0x04.toByte()) {
        throw CryptoFormatException("$what: expected a base64url uncompressed P-256 point")
    }
    return value
}
