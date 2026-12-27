package com.example.myexodus.browser

import com.example.myexodus.accountability.sync.await
import com.example.myexodus.browser.api.BrowserAuthToken
import com.google.firebase.auth.FirebaseAuth
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Supplies the signed-in account's Firebase ID token for the Android browser-management routes
 * (plan §4.11). Guest sessions are anonymous and have no ACTIVE account profile, so the
 * browser routes reject them (`PROFILE_NOT_ACTIVE`); they read as absent here instead.
 */
fun interface BrowserAuth {
    suspend fun current(): BrowserAuthToken?
}

@Singleton
class BrowserAuthProvider @Inject constructor() : BrowserAuth {
    override suspend fun current(): BrowserAuthToken? {
        val user = FirebaseAuth.getInstance().currentUser ?: return null
        if (user.isAnonymous) return null
        val token = runCatching { user.getIdToken(false).await().token }.getOrNull() ?: return null
        return BrowserAuthToken(uid = user.uid, idToken = token)
    }
}
