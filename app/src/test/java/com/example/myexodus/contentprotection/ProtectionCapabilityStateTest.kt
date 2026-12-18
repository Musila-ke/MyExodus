package com.example.myexodus.contentprotection

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtectionCapabilityStateTest {

    private val off = ComponentStatus(ComponentState.OFF)

    private fun snapshot(
        network: ComponentStatus = off,
        accessibility: ComponentStatus = off,
        capture: ComponentStatus = off,
        classifier: ComponentStatus = off,
        overlay: ComponentStatus = off,
        delivery: ComponentStatus = off,
        dnsRulesInstalled: Boolean = false,
        dnsTrafficObserved: Boolean = false,
    ) = ProtectionCapabilityState(
        network, accessibility, capture, classifier, overlay, delivery,
        dnsRulesInstalled, dnsTrafficObserved,
    )

    private fun visual(component: ComponentStatus) =
        snapshot(accessibility = component, capture = component, classifier = component, overlay = component)

    @Test
    fun privateDnsState_api26And27AreUnobservable() {
        assertEquals(PrivateDnsState.UNOBSERVABLE, privateDnsState(26, true, "dns.google"))
        assertEquals(PrivateDnsState.UNOBSERVABLE, privateDnsState(27, false, null))
    }

    @Test
    fun privateDnsState_api28Plus() {
        assertEquals(PrivateDnsState.OFF, privateDnsState(28, false, null))
        assertEquals(PrivateDnsState.OFF, privateDnsState(34, false, "ignored"))
        assertEquals(PrivateDnsState.STRICT, privateDnsState(28, true, "dns.google"))
        assertEquals(PrivateDnsState.STRICT, privateDnsState(34, true, "dns.google"))
        assertEquals(PrivateDnsState.AUTOMATIC, privateDnsState(28, true, null))
        assertEquals(PrivateDnsState.AUTOMATIC, privateDnsState(34, true, null))
    }

    @Test
    fun permissionRequiredOutranksEverything() {
        val s = snapshot(
            network = ComponentStatus(ComponentState.FAILED),
            accessibility = ComponentStatus(ComponentState.PERMISSION_REQUIRED),
            capture = ComponentStatus(ComponentState.OPERATIONAL),
            classifier = ComponentStatus(ComponentState.OPERATIONAL),
            overlay = ComponentStatus(ComponentState.FAILED),
        )
        assertEquals(AggregateStatus.PERMISSION_REQUIRED, s.aggregate)
    }

    @Test
    fun unavailableWhenNoEnabledProtectionComponentIsOperational() {
        assertEquals(AggregateStatus.UNAVAILABLE, snapshot().aggregate)
        assertEquals(
            AggregateStatus.UNAVAILABLE,
            snapshot(network = ComponentStatus(ComponentState.FAILED)).aggregate,
        )
        assertEquals(
            AggregateStatus.UNAVAILABLE,
            visual(ComponentStatus(ComponentState.UNSUPPORTED)).aggregate,
        )
        // Accountability delivery alone is not a protection component.
        assertEquals(
            AggregateStatus.UNAVAILABLE,
            snapshot(delivery = ComponentStatus(ComponentState.OPERATIONAL)).aggregate,
        )
    }

    @Test
    fun unavailableOutranksDegraded() {
        val s = snapshot(
            network = ComponentStatus(ComponentState.FAILED),
            classifier = ComponentStatus(ComponentState.FAILED),
        )
        assertEquals(AggregateStatus.UNAVAILABLE, s.aggregate)
    }

    @Test
    fun degradedWhenAnyEnabledComponentIsUnsupportedFailedOrDegraded() {
        val visualOperational = ComponentStatus(ComponentState.OPERATIONAL)
        assertEquals(
            AggregateStatus.DEGRADED,
            snapshot(
                network = visualOperational,
                capture = ComponentStatus(ComponentState.UNSUPPORTED, setOf(ProtectionReason.UNSUPPORTED_API)),
            ).aggregate,
        )
        assertEquals(
            AggregateStatus.DEGRADED,
            snapshot(
                network = visualOperational,
                delivery = ComponentStatus(ComponentState.FAILED),
            ).aggregate,
        )
        assertEquals(
            AggregateStatus.DEGRADED,
            snapshot(
                network = ComponentStatus(ComponentState.DEGRADED, setOf(ProtectionReason.DNS_TCP53_UNSUPPORTED)),
            ).aggregate,
        )
        assertEquals(
            AggregateStatus.DEGRADED,
            snapshot(
                network = ComponentStatus(
                    ComponentState.DEGRADED,
                    setOf(ProtectionReason.PRIVATE_DNS_UNOBSERVABLE),
                ),
            ).aggregate,
        )
        assertEquals(
            AggregateStatus.DEGRADED,
            snapshot(
                network = ComponentStatus(ComponentState.DEGRADED, setOf(ProtectionReason.STRICT_PRIVATE_DNS_CONFLICT)),
                accessibility = visualOperational,
                capture = visualOperational,
                classifier = visualOperational,
                overlay = visualOperational,
            ).aggregate,
        )
    }

    @Test
    fun networkOnlyWhenNetworkOperationalAndVisualDisabled() {
        assertEquals(
            AggregateStatus.NETWORK_ONLY,
            snapshot(network = ComponentStatus(ComponentState.OPERATIONAL)).aggregate,
        )
    }

    @Test
    fun visualOnlyWhenVisualOperationalAndNetworkDisabled() {
        assertEquals(
            AggregateStatus.VISUAL_ONLY,
            visual(ComponentStatus(ComponentState.OPERATIONAL)).aggregate,
        )
    }

    @Test
    fun configuredBestEffortWhenBothTiersOperational() {
        val on = ComponentStatus(ComponentState.OPERATIONAL)
        assertEquals(
            AggregateStatus.CONFIGURED_BEST_EFFORT,
            snapshot(network = on, accessibility = on, capture = on, classifier = on, overlay = on).aggregate,
        )
        assertEquals(
            AggregateStatus.CONFIGURED_BEST_EFFORT,
            snapshot(network = on, accessibility = on, capture = on, classifier = on, overlay = on, delivery = on).aggregate,
        )
    }

    @Test
    fun partialAnimationIsCoverageStatusNotDegradation() {
        val on = ComponentStatus(ComponentState.OPERATIONAL)
        val animated = ComponentStatus(ComponentState.OPERATIONAL, setOf(ProtectionReason.PARTIAL_ANIMATION))
        assertEquals(
            AggregateStatus.CONFIGURED_BEST_EFFORT,
            snapshot(network = on, accessibility = on, capture = on, classifier = animated, overlay = on).aggregate,
        )
    }

    @Test
    fun dnsRulesInstalledAndTrafficObservedAreSeparateFlags() {
        val s = snapshot(
            network = ComponentStatus(ComponentState.OPERATIONAL),
            dnsRulesInstalled = true,
            dnsTrafficObserved = false,
        )
        assertTrue(s.dnsRulesInstalled)
        assertFalse("installed rules must not claim observed traffic", s.dnsTrafficObserved)
        assertEquals(AggregateStatus.NETWORK_ONLY, s.aggregate)
    }

    @Test
    fun reasonsWithoutDegradedStateDoNotChangeTheAggregate() {
        assertEquals(
            AggregateStatus.NETWORK_ONLY,
            snapshot(
                network = ComponentStatus(ComponentState.OPERATIONAL, setOf(ProtectionReason.STRICT_PRIVATE_DNS_CONFLICT)),
            ).aggregate,
        )
    }

    @Test
    fun deliveryPermissionRequiredSurfacesAsPermissionRequired() {
        val on = ComponentStatus(ComponentState.OPERATIONAL)
        assertEquals(
            AggregateStatus.PERMISSION_REQUIRED,
            snapshot(
                network = on,
                accessibility = on,
                capture = on,
                classifier = on,
                overlay = on,
                delivery = ComponentStatus(ComponentState.PERMISSION_REQUIRED),
            ).aggregate,
        )
    }

    @Test
    fun reducerIsDeterministic() {
        val on = ComponentStatus(ComponentState.OPERATIONAL)
        val s = snapshot(network = on, accessibility = on, capture = on, classifier = on, overlay = on)
        assertEquals(s.aggregate, s.aggregate)
        assertEquals(s, s.copy())
    }
}
