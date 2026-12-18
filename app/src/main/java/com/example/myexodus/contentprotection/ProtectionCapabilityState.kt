package com.example.myexodus.contentprotection

/**
 * Content-level plan §4.1 I / §8.2: independent component states plus one deterministic
 * aggregate reducer. Component state is the source of truth; the aggregate is derived and
 * never stored. No production wiring yet — the visual classifier stays disabled.
 */

enum class PrivateDnsState { OFF, AUTOMATIC, STRICT, UNOBSERVABLE }

/**
 * Plan §8.3: API 26–27 Private DNS is unobservable (not "off"); API 28+ strict is active
 * with a server name, opportunistic/automatic is active with a null name. Read the values
 * from the tracked upstream network — `ConnectivityManager.getActiveNetwork()` may be the
 * VPN itself.
 */
fun privateDnsState(
    apiLevel: Int,
    isPrivateDnsActive: Boolean,
    privateDnsServerName: String?,
): PrivateDnsState = when {
    apiLevel < 28 -> PrivateDnsState.UNOBSERVABLE
    !isPrivateDnsActive -> PrivateDnsState.OFF
    privateDnsServerName != null -> PrivateDnsState.STRICT
    else -> PrivateDnsState.AUTOMATIC
}

enum class ComponentState { OFF, PERMISSION_REQUIRED, UNSUPPORTED, OPERATIONAL, DEGRADED, FAILED }

enum class AggregateStatus {
    PERMISSION_REQUIRED,
    UNAVAILABLE,
    DEGRADED,
    NETWORK_ONLY,
    VISUAL_ONLY,
    CONFIGURED_BEST_EFFORT,
}

/**
 * Plan §4.1 I: component reason/status values, never competing aggregate enum values.
 * [PARTIAL_ANIMATION] is a coverage status only — it never marks a component degraded.
 */
enum class ProtectionReason {
    UNSUPPORTED_API,
    STRICT_PRIVATE_DNS_CONFLICT,
    DNS_TCP53_UNSUPPORTED,
    PRIVATE_DNS_UNOBSERVABLE,
    PARTIAL_ANIMATION,
    UNINSPECTABLE,
}

data class ComponentStatus(
    val state: ComponentState,
    val reasons: Set<ProtectionReason> = emptySet(),
)

data class ProtectionCapabilityState(
    val network: ComponentStatus,
    val accessibility: ComponentStatus,
    val capture: ComponentStatus,
    val classifier: ComponentStatus,
    val overlay: ComponentStatus,
    val delivery: ComponentStatus,
    /** Plan §8.2: installed DNS rules are not proof traffic was observed or that the user is protected. */
    val dnsRulesInstalled: Boolean = false,
    val dnsTrafficObserved: Boolean = false,
) {
    val aggregate: AggregateStatus get() = reduce()

    /** Precedence: PERMISSION_REQUIRED > UNAVAILABLE > DEGRADED > NETWORK_ONLY/VISUAL_ONLY > CONFIGURED_BEST_EFFORT. */
    private fun reduce(): AggregateStatus {
        val components = listOf(network, accessibility, capture, classifier, overlay, delivery)
        if (components.any { it.state == ComponentState.PERMISSION_REQUIRED }) return AggregateStatus.PERMISSION_REQUIRED
        val protection = listOf(network, accessibility, capture, classifier, overlay)
            .filter { it.state != ComponentState.OFF }
        if (protection.none { it.state == ComponentState.OPERATIONAL || it.state == ComponentState.DEGRADED }) {
            return AggregateStatus.UNAVAILABLE
        }
        if (components.any {
                it.state == ComponentState.UNSUPPORTED ||
                    it.state == ComponentState.FAILED ||
                    it.state == ComponentState.DEGRADED
            }
        ) return AggregateStatus.DEGRADED
        val networkOn = network.state != ComponentState.OFF
        val visualOn = listOf(accessibility, capture, classifier, overlay).any { it.state != ComponentState.OFF }
        return when {
            networkOn && visualOn -> AggregateStatus.CONFIGURED_BEST_EFFORT
            networkOn -> AggregateStatus.NETWORK_ONLY
            else -> AggregateStatus.VISUAL_ONLY
        }
    }
}
