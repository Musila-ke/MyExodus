package com.example.myexodus.domainintel

/**
 * Truthful category-layer states (plan FR-16). These describe only the global-category DNS
 * stage; the VPN service keeps its own [com.example.myexodus.vpn.VpnEngineState] and the UI
 * must show them together. Enforcement is always UDP DNS port 53 only; TCP DNS handling and
 * port 853 are untouched. Never present this as full-device protection.
 */
enum class DomainIntelStatus {
    /** No category is opted in; nothing runs. The tunnel may still run for local rules. */
    STOPPED,

    /** First policy load in progress after process start; queries forward until ready. */
    STARTING,

    /** An enabled category, a verified dataset and current preferences are all in force. */
    ACTIVE_UDP_DNS_ONLY,

    /** Enforcement is in force, but strict Private DNS (DoT) may bypass UDP-53 inspection. */
    DEGRADED_PRIVATE_DNS,

    /** Category preferences could not be read; the global set is empty and local rules work. */
    DEGRADED_POLICY_UNAVAILABLE,

    /** Categories are enabled but no dataset has ever been activated (plan addition: truthful
     *  detail FR-16 folds into "not active"; kept distinct so the UI can say "no dataset"). */
    DEGRADED_DATASET_MISSING,

    /** The committed dataset file is missing, failed its hash check, or failed validation. */
    DEGRADED_DATASET_INVALID,

    /** The active dataset's signed metadata expired; last-known-good stays enforced (plan §4.9). */
    DEGRADED_STALE_DATASET,

    /** A signed revocation or server kill instruction disabled the dataset. */
    REMOTE_DISABLED,

    /** Unexpected failure while building the policy; nothing global is enforced. */
    ERROR,
}
