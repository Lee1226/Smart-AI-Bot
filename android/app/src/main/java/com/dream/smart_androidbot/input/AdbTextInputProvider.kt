package com.dream.smart_androidbot.input

import android.Manifest
import android.content.ContentProvider
import android.content.ContentValues
import android.content.pm.PackageManager
import android.database.Cursor
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Narrow ADB-only bridge for Unicode text input.
 *
 * The provider is protected by android.permission.DUMP: the Android shell UID
 * used by an authorized ADB host holds this permission, while ordinary apps do
 * not. Text is delivered to the already-selected AgentKeyboardIME; this provider
 * does not change the active keyboard or bypass Android's input-method lifecycle.
 */
class AdbTextInputProvider : ContentProvider() {

    override fun onCreate(): Boolean = true

    override fun call(method: String, arg: String?, extras: Bundle?): Bundle {
        if (context?.checkCallingPermission(Manifest.permission.DUMP) != PackageManager.PERMISSION_GRANTED) {
            return failure("ADB shell permission is required")
        }
        if (method != METHOD_INPUT_TEXT) {
            return failure("Unsupported ADB input method")
        }

        val encoded = arg?.takeIf { it.isNotBlank() }
            ?: return failure("Missing Base64 text")
        val text = try {
            String(Base64.decode(encoded, Base64.DEFAULT), Charsets.UTF_8)
        } catch (_: IllegalArgumentException) {
            return failure("Invalid Base64 UTF-8 text")
        }
        val clear = extras?.getBoolean("clear", false) ?: false

        val completed = CountDownLatch(1)
        var accepted = false
        Handler(Looper.getMainLooper()).post {
            try {
                accepted = AgentKeyboardIME.inputText(text, clear)
            } finally {
                completed.countDown()
            }
        }

        if (!completed.await(CALL_TIMEOUT_SECONDS, TimeUnit.SECONDS)) {
            return failure("Timed out waiting for the Android input method")
        }
        return if (accepted) {
            Bundle().apply { putBoolean("ok", true) }
        } else {
            failure("AgentKeyboardIME is not active or no editable field is focused")
        }
    }

    override fun query(
        uri: Uri, projection: Array<out String>?, selection: String?,
        selectionArgs: Array<out String>?, sortOrder: String?
    ): Cursor? = null

    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
    override fun update(
        uri: Uri, values: ContentValues?, selection: String?,
        selectionArgs: Array<out String>?
    ): Int = 0

    private fun failure(message: String) = Bundle().apply {
        putBoolean("ok", false)
        putString("error", message)
    }

    companion object {
        private const val METHOD_INPUT_TEXT = "inputText"
        private const val CALL_TIMEOUT_SECONDS = 4L
    }
}
