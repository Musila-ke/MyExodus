package com.example.myexodus.di

import android.content.Context
import androidx.core.content.edit
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.streaks.HabitRepository
import com.example.myexodus.streaks.MilestoneAlerter
import com.example.myexodus.streaks.MilestoneScheduler
import com.example.myexodus.streaks.PartnerStreakCrossingCache
import com.example.myexodus.streaks.StreakAnomalyLog
import com.example.myexodus.streaks.SystemStreakClock
import com.example.myexodus.telemetry.CrashReporting
import com.example.myexodus.telemetry.DiagnosticArea
import com.example.myexodus.telemetry.DiagnosticsRecorder
import com.example.myexodus.telemetry.ProductAnalytics
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import java.io.File
import javax.inject.Singleton

/** Habit-streaks wiring (plan §8 Steps 3/4): single repository instance (its [HabitRepository.state]
 *  flow is the UI's read model) and the alarm/notification collaborators receivers inject. */
@Module
@InstallIn(SingletonComponent::class)
object StreaksModule {

    @Provides @Singleton
    fun provideStreakAnomalyLog(@ApplicationContext context: Context): StreakAnomalyLog =
        StreakAnomalyLog(File(context.filesDir, ANOMALY_LOG_FILE_NAME))

    @Provides @Singleton
    fun provideMilestoneScheduler(
        @ApplicationContext context: Context,
        storeFactory: AppRulesStoreFactory,
    ): MilestoneScheduler =
        MilestoneScheduler(context, storeFactory, readings = { SystemStreakClock.read(context) })

    @Provides @Singleton
    fun provideHabitRepository(
        storeFactory: AppRulesStoreFactory,
        anomalyLog: StreakAnomalyLog,
        scheduler: MilestoneScheduler,
        @ApplicationContext context: Context,
        crashReporting: CrashReporting,
        diagnostics: DiagnosticsRecorder,
        analytics: ProductAnalytics,
        crossingCache: PartnerStreakCrossingCache,
    ): HabitRepository = HabitRepository(
        storeFactory = storeFactory,
        anomalyLog = anomalyLog,
        readings = { SystemStreakClock.read(context) },
        scheduler = scheduler,
        featureTelemetry = { event, outcome, reason ->
            crashReporting.featureOutcome(event, outcome, reason)
            diagnostics.record(DiagnosticArea.STREAKS, event, listOfNotNull(outcome, reason).joinToString(":"))
            when (event) {
                "streak_create" -> if (outcome == "ok") analytics.logEvent(ProductAnalytics.EVENT_HABIT_ONBOARDED)
                "relapse_log" -> if (outcome == "ok") analytics.logEvent(ProductAnalytics.EVENT_RELAPSE_LOGGED)
                // Anomaly rows carry anomaly type in outcome and resolution in reason — never "ok".
                "streak_anomaly" -> analytics.logEvent(
                    ProductAnalytics.EVENT_STREAK_ANOMALY,
                    "type" to outcome,
                    "resolution" to (reason ?: "unknown"),
                )
                else -> Unit
            }
        },
        crossingCache = crossingCache,
        backdateMigrationDone = {
            context.getSharedPreferences(STREAK_MIGRATIONS_PREFS, Context.MODE_PRIVATE)
                .getBoolean(BACKDATE_CREDIT_MIGRATION_KEY, false)
        },
        markBackdateMigrationDone = {
            context.getSharedPreferences(STREAK_MIGRATIONS_PREFS, Context.MODE_PRIVATE)
                .edit { putBoolean(BACKDATE_CREDIT_MIGRATION_KEY, true) }
        },
    )

    @Provides @Singleton
    fun provideMilestoneAlerter(
        @ApplicationContext context: Context,
        storeFactory: AppRulesStoreFactory,
        repository: HabitRepository,
        anomalyLog: StreakAnomalyLog,
        diagnostics: DiagnosticsRecorder,
    ): MilestoneAlerter = MilestoneAlerter(
        context = context,
        storeFactory = storeFactory,
        repository = repository,
        anomalyLog = anomalyLog,
        readings = { SystemStreakClock.read(context) },
        diagnostics = diagnostics,
    )

    private const val ANOMALY_LOG_FILE_NAME = "streak-anomaly.log"
    private const val STREAK_MIGRATIONS_PREFS = "streak_migrations"
    private const val BACKDATE_CREDIT_MIGRATION_KEY = "backdate_credit_v1"
}
