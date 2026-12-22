package com.example.myexodus.ui.settings

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.example.myexodus.data.db.AppRulesStoreFactory
import com.example.myexodus.data.db.entity.DomainDatasetActivation
import com.example.myexodus.domainintel.CategoryDefinition
import com.example.myexodus.domainintel.CategoryTaxonomy
import com.example.myexodus.domainintel.DomainIntelRuntime
import com.example.myexodus.domainintel.DomainIntelStatus
import com.example.myexodus.domainintel.DomainIntelSuggestions
import com.example.myexodus.domainintel.DatasetUpdater
import com.example.myexodus.telemetry.ProductAnalytics
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Settings driver for global category blocking (plan §8.2): the per-category opt-in and
 * partner-sharing state, the FR-03 suggestions derived from the user's own local rules, the
 * activation record for the status line, and the consent writes through the runtime.
 * Every write re-reads the store so the screen never shows an intent that failed to persist.
 */
@HiltViewModel
class DomainIntelViewModel @Inject constructor(
    private val runtime: DomainIntelRuntime,
    private val storeFactory: AppRulesStoreFactory,
    private val datasetUpdater: DatasetUpdater,
    private val analytics: ProductAnalytics,
) : ViewModel() {

    data class CategoryUi(
        val definition: CategoryDefinition,
        val enabled: Boolean,
        val shared: Boolean,
        /** The user's own rule hosts that classified into this category — never uploaded. */
        val origins: List<String>,
    )

    data class UiState(
        val categories: List<CategoryUi> = emptyList(),
        val protectionSharing: Boolean = false,
        val ageVerified: Boolean = false,
        val activation: DomainDatasetActivation? = null,
        /** Owner directive 2026-12-21: the default-on YouTube Strict switch inside Adult. */
        val youtubeRestricted: Boolean = true,
    )

    val status: StateFlow<DomainIntelStatus> = runtime.status

    private val _state = MutableStateFlow(UiState())
    val state: StateFlow<UiState> = _state.asStateFlow()

    private class Loaded(
        val preferences: Map<Int, com.example.myexodus.data.db.entity.GlobalCategoryPreference>,
        val activation: DomainDatasetActivation?,
        val protectionSharing: Boolean,
        val ageVerified: Boolean,
        val rules: List<com.example.myexodus.data.db.entity.RestrictionRule>,
        val youtubeRestricted: Boolean,
    )

    fun refresh() {
        runtime.ensureLoaded()
        // Plan §8.9: a screen open counts as a manifest trigger only through the shared 24-hour
        // slot; the updater no-ops when the slot is not due.
        datasetUpdater.requestCheckIfDue()
        viewModelScope.launch {
            val loaded = withContext(Dispatchers.IO) { read() } ?: return@launch
            // Classification reads the published snapshot; independent of local rules, so it
            // cannot loop back into a rules rebuild.
            val suggestions = DomainIntelSuggestions.compute(
                loaded.rules, System.currentTimeMillis(), runtime::classifyAny,
            )
            val originsById = suggestions.associate { it.categoryId to it.origins }
            _state.value = UiState(
                categories = CategoryTaxonomy.optInCategories().map { definition ->
                    val pref = loaded.preferences[definition.id]
                    CategoryUi(
                        definition = definition,
                        enabled = pref?.globalCategoryBlockEnabled == true,
                        shared = pref?.shareWithPartner == true,
                        origins = originsById[definition.id].orEmpty(),
                    )
                },
                protectionSharing = loaded.protectionSharing,
                ageVerified = loaded.ageVerified,
                activation = loaded.activation,
                youtubeRestricted = loaded.youtubeRestricted,
            )
        }
    }

    private suspend fun read(): Loaded? {
        val store = runCatching { storeFactory.open() }.getOrNull() ?: return null
        return runCatching {
            val dao = store.domainIntelDao()
            val sharing = dao.protectionSharing()
            Loaded(
                preferences = dao.preferences().associateBy { it.categoryId },
                activation = dao.activation(),
                protectionSharing = sharing?.enabled == true,
                ageVerified = sharing?.ageVerified == true,
                rules = store.restrictionRuleDao().getActiveRules(),
                youtubeRestricted = runtime.youtubeRestricted,
            )
        }.getOrNull()
    }

    fun setEnabled(categoryId: Int, enabled: Boolean) = write {
        runtime.setCategoryBlockEnabled(categoryId, enabled)
    }

    fun setShared(categoryId: Int, share: Boolean) = write {
        runtime.setCategorySharing(categoryId, share)
    }

    fun setProtectionSharing(enabled: Boolean) = write {
        runtime.setProtectionSharing(enabled)
    }

    fun setYoutubeRestricted(enabled: Boolean) = write {
        runtime.youtubeRestricted = enabled
        analytics.logEvent(
            ProductAnalytics.EVENT_TOGGLE_CHANGED,
            "toggle" to "youtube_strict",
            "enabled" to enabled.toString(),
        )
    }

    fun confirmAge() = write { runtime.setAgeVerified(true) }

    /** §8.2 immediate revocation, one tap: every share consent off in one pass. */
    fun stopAllSharing() = write {
        runtime.setProtectionSharing(false)
        for (category in state.value.categories.filter { it.shared }) {
            runtime.setCategorySharing(category.definition.id, false)
        }
    }

    private fun write(block: suspend () -> Unit) {
        viewModelScope.launch {
            block()
            refresh()
        }
    }
}
