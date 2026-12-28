package com.example.myexodus.di

import com.example.myexodus.browser.BrowserAuth
import com.example.myexodus.browser.BrowserAuthProvider
import com.example.myexodus.browser.api.BrowserApi
import com.example.myexodus.browser.api.BrowserApiClient
import com.example.myexodus.browser.keystore.AndroidKeystorePolicyKeyBackend
import com.example.myexodus.browser.keystore.PolicyKeyBackend
import com.example.myexodus.browser.policy.BrowserPolicySource
import com.example.myexodus.browser.policy.RoomBrowserPolicySource
import com.example.myexodus.contentprotection.SafeSearchSettings
import com.example.myexodus.data.db.AppRulesStoreFactory
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent
import javax.inject.Singleton

/** Plan §8.5/§8.9 seams for the Android browser-accountability feature. */
@Module
@InstallIn(SingletonComponent::class)
object BrowserModule {

    @Provides
    @Singleton
    fun providePolicyKeyBackend(): PolicyKeyBackend = AndroidKeystorePolicyKeyBackend()

    @Provides
    @Singleton
    fun provideBrowserApiClient(): BrowserApiClient = BrowserApiClient()

    @Provides
    @Singleton
    fun provideBrowserApi(client: BrowserApiClient): BrowserApi = client

    @Provides
    @Singleton
    fun provideBrowserPolicySource(
        storeFactory: AppRulesStoreFactory,
        safeSearchSettings: SafeSearchSettings,
    ): BrowserPolicySource = RoomBrowserPolicySource(storeFactory, safeSearchSettings)

    @Provides
    @Singleton
    fun provideBrowserAuth(provider: BrowserAuthProvider): BrowserAuth = provider
}
