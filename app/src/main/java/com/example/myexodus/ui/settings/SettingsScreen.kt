package com.example.myexodus.ui.settings

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.foundation.selection.selectable
import androidx.compose.material.icons.outlined.BugReport
import androidx.compose.material.icons.outlined.Category
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.DarkMode
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.Widgets
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.ui.semantics.Role
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.example.myexodus.BuildConfig
import com.example.myexodus.R
import com.example.myexodus.account.AccountOperation
import com.example.myexodus.account.AuthState
import com.example.myexodus.accountability.delivery.needsAttention
import com.example.myexodus.applock.AppLockController
import com.example.myexodus.blocking.EnhancedModeHealthMonitor
import com.example.myexodus.blocking.ProtectionDegradation
import com.example.myexodus.blocking.usage.AccountingOutage
import com.example.myexodus.blocking.usage.AccountingOutageSource
import com.example.myexodus.settings.IntegrityStatus
import com.example.myexodus.settings.ProtectionChecks
import com.example.myexodus.settings.ThemeMode
import com.example.myexodus.settings.WidgetSettings
import com.example.myexodus.settings.readProtectionChecks
import com.example.myexodus.settings.requestBatteryExemption
import com.example.myexodus.telemetry.CrashReporting
import com.example.myexodus.ui.BrandMark
import com.example.myexodus.ui.WindowWidth
import com.example.myexodus.ui.rememberWindowWidth
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Settings as an index (owner sign-off 2026-09-22, porting the reference's flat row list): one
 * row per thing the user can check or change, and the six permission/enforcement rows — the only
 * ones carrying a live status word and an action — behind the Protection row. Everything else is
 * one tap: switches toggle in place, destinations open a pane.
 */
@Composable
fun SettingsScreen(
    monitor: EnhancedModeHealthMonitor,
    crashReporting: CrashReporting,
    widgetSettings: WidgetSettings,
    onWidgetSettingsChanged: () -> Unit,
    themeMode: ThemeMode,
    onThemeModeChange: (ThemeMode) -> Unit,
    accountingOutageSource: AccountingOutageSource,
    /** Account plan §8.3: the optional-account pane's driver. */
    account: AccountViewModel,
    /** Account plan §7 Release 2 step 12: the ABK key-bundle pane. */
    backupKey: BackupKeyViewModel,
    /** ADR #171: the GitHub Releases check-and-install state machine. */
    update: UpdateViewModel,
    /** §8 Step 6: the published protection state behind Home's banner, so the Protection pane
     *  and the index row agree with Home instead of implying all is well. */
    degradation: ProtectionDegradation?,
    onReenable: () -> Unit,
    /** App Lock plan §5: the feature's current on/off state and its enable/disable driver. */
    appLockEnabled: Boolean,
    appLockController: AppLockController,
    /** Domain-intel plan §8.2: the category opt-in, sharing and status pane. */
    domainIntel: DomainIntelViewModel,
    /** Browser-accountability plan §8.9: pairing and enrolled-browser management. */
    browser: BrowserProtectionViewModel,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val serviceEnabled by monitor.enabled.collectAsStateWithLifecycle()
    val advancedProtection by monitor.advancedProtection.collectAsStateWithLifecycle()
    var checks by remember { mutableStateOf<ProtectionChecks?>(null) }
    // §8.7/D1's Settings surface input: re-read on every resume beside the permission rows,
    // since the exemption the user just granted is exactly what changes this answer.
    var outage by remember { mutableStateOf<AccountingOutage?>(null) }
    // Every destination is a full-screen pane of this tab (the Recovery tab's own pattern):
    // null = the index, otherwise the open pane.
    var pane by remember { mutableStateOf<String?>(null) }
    // System back leaves a pane the way its BackRow does; at the index the shell's own
    // handler takes over (tab → Home).
    BackHandler(enabled = pane != null) { pane = null }

    // Permissions change in system Settings while this screen is backgrounded; re-read on
    // every resume so a granted permission is never shown as missing.
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                monitor.refresh()
                scope.launch { checks = withContext(Dispatchers.IO) { readProtectionChecks(context) } }
                scope.launch { outage = withContext(Dispatchers.IO) { accountingOutageSource.current() } }
                update.onResume()
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    // Tab entry is not a resume (the activity never left).
    LaunchedEffect(Unit) {
        update.onResume()
    }

    val loaded = checks
    when (pane) {
        // Finding #53: the pane can be opened before the resume re-read lands (the index
        // renders with no checks), and only this pane renders from `loaded` — without a
        // fallback the tap produced a blank frame.
        PANE_PROTECTION -> if (loaded == null) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
        } else {
            ProtectionScreen(
                checks = loaded,
                serviceEnabled = serviceEnabled,
                advancedProtection = advancedProtection,
                degradation = degradation,
                onReenable = onReenable,
                onRecheck = {
                    monitor.refresh()
                    scope.launch { checks = withContext(Dispatchers.IO) { readProtectionChecks(context) } }
                },
                // D1: the offer, and the one place its request is fired from. Consuming the
                // offer is part of firing it — the eligibility it came from is spent.
                batteryPrompt = outage?.promptRoute,
                onRequestExemption = {
                    accountingOutageSource.markOfferShown()
                    requestBatteryExemption(context)
                },
                onBack = { pane = null },
                modifier = modifier,
            )
        }
        PANE_ABOUT -> AboutScreen(onBack = { pane = null }, modifier = modifier)
        PANE_SUPPORT -> SupportReportScreen(onBack = { pane = null }, modifier = modifier)
        PANE_ACCOUNT -> AccountPane(
            viewModel = account,
            onBack = { pane = null },
            onOpenBackupKey = { pane = PANE_BACKUP_KEY },
            modifier = modifier,
        )
        PANE_BACKUP_KEY -> BackupKeyScreen(
            viewModel = backupKey,
            onBack = { pane = PANE_ACCOUNT },
            modifier = modifier,
        )
        PANE_APP_LOCK -> AppLockPane(
            enabled = appLockEnabled,
            controller = appLockController,
            onBack = { pane = null },
            modifier = modifier,
        )
        PANE_CATEGORIES -> CategorySettingsScreen(
            viewModel = domainIntel,
            onBack = { pane = null },
            modifier = modifier,
        )
        PANE_BROWSER -> BrowserProtectionPane(
            viewModel = browser,
            onNeedsReauth = {
                account.requireReauth(AccountOperation.REAUTHENTICATE)
                pane = PANE_ACCOUNT
            },
            onOpenAccount = { pane = PANE_ACCOUNT },
            onBack = { pane = null },
            modifier = modifier,
        )
        else -> SettingsIndex(
            modifier = modifier,
            serviceEnabled = serviceEnabled,
            degradation = degradation,
            checks = loaded,
            appLockEnabled = appLockEnabled,
            domainIntel = domainIntel,
            browser = browser,
            account = account,
            update = update,
            monitor = monitor,
            crashReporting = crashReporting,
            widgetSettings = widgetSettings,
            onWidgetSettingsChanged = onWidgetSettingsChanged,
            themeMode = themeMode,
            onThemeModeChange = onThemeModeChange,
            onOpenPane = { pane = it },
        )
    }
}

private const val PANE_PROTECTION = "protection"
private const val PANE_ABOUT = "about"
private const val PANE_SUPPORT = "support"
private const val PANE_ACCOUNT = "account"
private const val PANE_BACKUP_KEY = "backup_key"
private const val PANE_APP_LOCK = "app_lock"
private const val PANE_CATEGORIES = "categories"
private const val PANE_BROWSER = "browser"

@Composable
private fun SettingsIndex(
    serviceEnabled: Boolean,
    degradation: ProtectionDegradation?,
    checks: ProtectionChecks?,
    appLockEnabled: Boolean,
    domainIntel: DomainIntelViewModel,
    browser: BrowserProtectionViewModel,
    account: AccountViewModel,
    update: UpdateViewModel,
    monitor: EnhancedModeHealthMonitor,
    crashReporting: CrashReporting,
    widgetSettings: WidgetSettings,
    onWidgetSettingsChanged: () -> Unit,
    themeMode: ThemeMode,
    onThemeModeChange: (ThemeMode) -> Unit,
    onOpenPane: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val sidePadding = if (rememberWindowWidth() == WindowWidth.COMPACT) 16.dp else 24.dp
    var discreet by remember { mutableStateOf(widgetSettings.discreetMode) }
    var crashReportsOn by remember { mutableStateOf(crashReporting.enabled) }
    var themeDialogOpen by remember { mutableStateOf(false) }
    // Null until the checks land: the row shows no status rather than claiming one it hasn't read.
    // A published degradation counts too: every permission can read granted while an explicit
    // stop still holds blocks down.
    val attention = checks?.let {
        attentionCount(it, serviceEnabled) + if (degradation != null) 1 else 0
    }
    // §8.3: the identity row states the current mode without implying an account is required.
    val accountState by account.state.collectAsStateWithLifecycle()
    val accountSubtitle = when (val current = accountState) {
        is AuthState.PersistentActive -> stringResource(
            if (current.email != null && !current.emailVerified) {
                R.string.account_settings_subtitle_unverified
            } else {
                R.string.account_settings_subtitle_signed_in
            },
            current.email ?: stringResource(R.string.account_google_account),
        )
        AuthState.Initializing, is AuthState.Authenticating, is AuthState.AuthError,
        is AuthState.ReauthRequired -> null
        AuthState.SignedOut, is AuthState.GuestActive ->
            stringResource(R.string.account_settings_subtitle_guest)
    }
    val protectionSubtitle = when (attention) {
        null -> null
        0 -> stringResource(R.string.settings_protection_summary_ok)
        else -> pluralStringResource(R.plurals.settings_protection_summary_attention, attention, attention)
    }
    // Fix A discoverability (owner 2026-11-15): a paused partner registration puts the
    // attention dot on the Account row that leads to the card and its Verify action.
    val deliveryBlock by account.deliveryBlock.collectAsStateWithLifecycle()
    // FR-16: the category row states the same live status the pane's hero does.
    val categoryStatus by domainIntel.status.collectAsStateWithLifecycle()

    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = sidePadding, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            BrandMark()
            Column {
                Text(stringResource(R.string.settings_title), style = MaterialTheme.typography.headlineSmall)
                Text(
                    stringResource(R.string.settings_subtitle),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        Surface(
            color = MaterialTheme.colorScheme.surfaceContainerLow,
            shape = MaterialTheme.shapes.medium,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column {
                IndexRow(
                    icon = Icons.Outlined.Person,
                    title = stringResource(R.string.account_settings_title),
                    subtitle = accountSubtitle,
                    tone = if (deliveryBlock?.needsAttention == true) {
                        StatusTone.ATTENTION
                    } else {
                        null
                    },
                    onClick = { onOpenPane(PANE_ACCOUNT) },
                )

                RowDivider()
                IndexRow(
                    icon = Icons.Outlined.Shield,
                    title = stringResource(R.string.settings_protection_header),
                    subtitle = protectionSubtitle,
                    tone = when (attention) {
                        null -> null
                        0 -> StatusTone.GOOD
                        else -> StatusTone.ATTENTION
                    },
                    onClick = { onOpenPane(PANE_PROTECTION) },
                )

                RowDivider()
                IndexRow(
                    icon = Icons.Outlined.Category,
                    title = stringResource(R.string.categories_title),
                    subtitle = stringResource(statusLabelRes(categoryStatus)),
                    tone = statusTone(categoryStatus),
                    onClick = { onOpenPane(PANE_CATEGORIES) },
                )

                RowDivider()
                IndexRow(
                    icon = Icons.Outlined.Lock,
                    title = stringResource(R.string.settings_app_lock_title),
                    subtitle = stringResource(
                        if (appLockEnabled) R.string.settings_app_lock_summary_on
                        else R.string.settings_app_lock_summary_off,
                    ),
                    tone = if (appLockEnabled) StatusTone.GOOD else null,
                    onClick = { onOpenPane(PANE_APP_LOCK) },
                )

                RowDivider()
                IndexRow(
                    icon = Icons.Outlined.Computer,
                    title = stringResource(R.string.browser_settings_title),
                    subtitle = stringResource(R.string.browser_settings_subtitle),
                    onClick = { onOpenPane(PANE_BROWSER) },
                )

                RowDivider()
                ToggleRow(
                    icon = Icons.Outlined.Widgets,
                    title = stringResource(R.string.settings_widget_discreet_title),
                    subtitle = stringResource(R.string.settings_widget_discreet_body),
                    checked = discreet,
                    enabled = true,
                    onCheckedChange = { enabled ->
                        widgetSettings.discreetMode = enabled
                        discreet = enabled
                        onWidgetSettingsChanged()
                    },
                )

                RowDivider()
                IndexRow(
                    icon = Icons.Outlined.DarkMode,
                    title = stringResource(R.string.settings_appearance_title),
                    subtitle = stringResource(
                        when (themeMode) {
                            ThemeMode.SYSTEM -> R.string.settings_theme_system
                            ThemeMode.LIGHT -> R.string.settings_theme_light
                            ThemeMode.DARK -> R.string.settings_theme_dark
                        },
                    ),
                    onClick = { themeDialogOpen = true },
                )

                RowDivider()
                ToggleRow(
                    icon = Icons.Outlined.BugReport,
                    title = stringResource(R.string.settings_crash_reports_title),
                    subtitle = stringResource(R.string.settings_crash_reports_body),
                    checked = crashReportsOn,
                    enabled = true,
                    onCheckedChange = { enabled ->
                        crashReporting.enabled = enabled
                        crashReportsOn = enabled
                    },
                )

                RowDivider()
                UpdateSettingsSection(
                    update = update,
                    onOpenProtection = { onOpenPane(PANE_PROTECTION) },
                )

                RowDivider()
                IndexRow(
                    icon = Icons.Outlined.Description,
                    title = stringResource(R.string.settings_support_title),
                    subtitle = stringResource(R.string.settings_support_summary),
                    onClick = { onOpenPane(PANE_SUPPORT) },
                )

                RowDivider()
                IndexRow(
                    icon = Icons.Outlined.Info,
                    title = stringResource(R.string.settings_about_title),
                    subtitle = stringResource(R.string.settings_about_version, BuildConfig.VERSION_NAME),
                    onClick = { onOpenPane(PANE_ABOUT) },
                )
            }
        }
    }

    if (themeDialogOpen) {
        AlertDialog(
            onDismissRequest = { themeDialogOpen = false },
            title = { Text(stringResource(R.string.settings_appearance_title)) },
            text = {
                Column {
                    ThemeMode.entries.forEach { mode ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .selectable(
                                    selected = mode == themeMode,
                                    role = Role.RadioButton,
                                    onClick = {
                                        onThemeModeChange(mode)
                                        themeDialogOpen = false
                                    },
                                )
                                .padding(vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(selected = mode == themeMode, onClick = null)
                            Text(
                                stringResource(
                                    when (mode) {
                                        ThemeMode.SYSTEM -> R.string.settings_theme_system
                                        ThemeMode.LIGHT -> R.string.settings_theme_light
                                        ThemeMode.DARK -> R.string.settings_theme_dark
                                    },
                                ),
                                style = MaterialTheme.typography.bodyLarge,
                                modifier = Modifier.padding(start = 12.dp),
                            )
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { themeDialogOpen = false }) {
                    Text(stringResource(R.string.db_health_cancel))
                }
            },
        )
    }
}

/**
 * How many of the Protection rows carry an ATTENTION tone — the index row's own claim, so it has
 * to mirror them exactly: the five that can be wrong, with integrity counted only when it has
 * actually failed (unverified and unavailable are informational, and the OEM row never reports).
 */
internal fun attentionCount(checks: ProtectionChecks, serviceEnabled: Boolean): Int = listOf(
    !serviceEnabled,
    !checks.usageAccess,
    !checks.batteryExempt,
    !checks.overlayGranted,
    checks.integrity == IntegrityStatus.FAILED,
).count { it }
