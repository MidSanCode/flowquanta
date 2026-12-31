package dev.flowquanta.flowquanta_mobile

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.content.ContentResolver
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.IOException
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.Executors

class MainActivity : FlutterActivity() {
    private enum class OperationKind { OPEN, SAVE }

    private data class PendingOperation(
        val kind: OperationKind,
        val result: MethodChannel.Result,
        val suggestedName: String? = null,
        val bytes: ByteArray? = null,
        val expectedSha256: String? = null,
    )

    private var pendingOperation: PendingOperation? = null
    private val ioExecutor = Executors.newSingleThreadExecutor()

    @Suppress("DEPRECATION")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQUEST_ARCHIVE) return
        val operation = pendingOperation ?: return
        if (resultCode != Activity.RESULT_OK) {
            finishOperation(operation, if (operation.kind == OperationKind.OPEN) null else false)
            return
        }

        val uri = data?.data
        if (uri == null || uri.scheme != ContentResolver.SCHEME_CONTENT) {
            failOperation(operation, "invalid_document", "未收到可访问的文档。")
            return
        }

        when (operation.kind) {
            OperationKind.OPEN -> readArchive(uri, operation)
            OperationKind.SAVE -> writeArchive(uri, operation)
        }
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, CHANNEL)
            .setMethodCallHandler { call, result ->
                if (call.method != "openArchive" && call.method != "saveArchive") {
                    result.notImplemented()
                    return@setMethodCallHandler
                }
                if (pendingOperation != null) {
                    result.error("operation_in_progress", "An archive picker operation is already active.", null)
                    return@setMethodCallHandler
                }

                when (call.method) {
                    "openArchive" -> startOpen(result)
                    "saveArchive" -> {
                        val args = call.arguments as? Map<*, *>
                        val name = args?.get("suggestedName") as? String
                        val bytes = args?.get("bytes") as? ByteArray
                        val sha256 = args?.get("sha256") as? String
                        if (name == null || bytes == null || bytes.isEmpty() ||
                            bytes.size > MAX_ARCHIVE_BYTES || sha256 == null ||
                            !SHA256_PATTERN.matches(sha256) || sha256Of(bytes) != sha256
                        ) {
                            result.error("invalid_arguments", "导出需提供文件名和不超过 8 MiB 的归档。", null)
                        } else {
                            startSave(name, bytes, sha256, result)
                        }
                    }
                }
            }
    }

    @Suppress("DEPRECATION")
    private fun startOpen(result: MethodChannel.Result) {
        val operation = PendingOperation(OperationKind.OPEN, result)
        pendingOperation = operation
        try {
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
            }
            startActivityForResult(intent, REQUEST_ARCHIVE)
        } catch (_: Exception) {
            failOperation(operation, "picker_unavailable", "无法打开 Android 文件选择器。")
        }
    }

    @Suppress("DEPRECATION")
    private fun startSave(
        name: String,
        bytes: ByteArray,
        sha256: String,
        result: MethodChannel.Result,
    ) {
        val safeName = name.substringAfterLast('/').substringAfterLast('\\')
            .filterNot { it.isISOControl() }
            .take(180)
            .ifBlank { "archive.lgdf" }
        val operation = PendingOperation(
            kind = OperationKind.SAVE,
            result = result,
            suggestedName = safeName,
            bytes = bytes,
            expectedSha256 = sha256,
        )
        pendingOperation = operation
        try {
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            }
            startActivityForResult(intent, REQUEST_ARCHIVE)
        } catch (_: Exception) {
            failOperation(operation, "picker_unavailable", "无法打开 Android 文件选择器。")
        }
    }

    private fun readArchive(uri: Uri, operation: PendingOperation) {
        ioExecutor.execute {
            try {
                val bytes = contentResolver.openInputStream(uri)?.use { input ->
                    val output = java.io.ByteArrayOutputStream()
                    val buffer = ByteArray(8192)
                    var total = 0
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        total += count
                        if (total > MAX_ARCHIVE_BYTES) {
                            throw ArchiveTooLargeException()
                        }
                        output.write(buffer, 0, count)
                    }
                    output.toByteArray()
                } ?: throw IOException("Unable to open selected document.")
                runOnUiThread { finishOperation(operation, bytes) }
            } catch (_: ArchiveTooLargeException) {
                runOnUiThread { failOperation(operation, "archive_too_large", "LGDF ZIP 超过 8 MiB 导入限制。") }
            } catch (_: Exception) {
                runOnUiThread { failOperation(operation, "archive_read_failed", "无法读取所选文档。") }
            }
        }
    }

    private fun writeArchive(uri: Uri, operation: PendingOperation) {
        ioExecutor.execute {
            var stagedArchiveUri: Uri? = null
            var stagedSidecarUri: Uri? = null
            var finalArchiveUri: Uri? = null
            var finalSidecarUri: Uri? = null
            try {
                val bytes = operation.bytes ?: throw IOException("Archive data is unavailable.")
                val expectedSha256 = operation.expectedSha256
                    ?: throw IOException("Archive digest is unavailable.")
                val actualSha256 = sha256Of(bytes)
                if (actualSha256 != expectedSha256) {
                    throw IOException("Archive digest changed before export.")
                }
                val suggestedName = operation.suggestedName
                    ?: throw IOException("Archive filename is unavailable.")
                val parentId = DocumentsContract.getTreeDocumentId(uri)
                val parent = DocumentsContract.buildDocumentUriUsingTree(uri, parentId)
                // SAF has no transaction spanning two documents. Stage both documents
                // under private names, verify each closed stream by reading it back,
                // and only then rename them into their user-visible names. A failure
                // still gets best-effort cleanup below; providers may not guarantee
                // cross-document atomicity or support rename/delete.
                val stagingId = UUID.randomUUID().toString()
                val archiveStage = DocumentsContract.createDocument(
                    contentResolver,
                    parent,
                    "application/zip",
                    ".flowquanta-$stagingId.archive.part",
                ) ?: throw IOException("Unable to create the archive staging document.")
                stagedArchiveUri = archiveStage
                val sidecarStage = DocumentsContract.createDocument(
                    contentResolver,
                    parent,
                    "application/octet-stream",
                    ".flowquanta-$stagingId.sidecar.part",
                ) ?: throw IOException("Unable to create the sidecar staging document.")
                stagedSidecarUri = sidecarStage
                writeAndVerify(archiveStage, bytes, MAX_ARCHIVE_BYTES)
                val provisionalSidecar = "$actualSha256  $suggestedName\n".toByteArray(Charsets.UTF_8)
                writeAndVerify(sidecarStage, provisionalSidecar, MAX_SIDECAR_BYTES)
                // The archive name is only known after the provider resolves a
                // possible collision during the final rename.
                val archiveFinal = DocumentsContract.renameDocument(
                    contentResolver,
                    archiveStage,
                    suggestedName,
                ) ?: throw IOException("Unable to finalize the archive document.")
                finalArchiveUri = archiveFinal
                stagedArchiveUri = null
                val actualName = queryDisplayName(archiveFinal) ?: suggestedName
                val sidecar = "$actualSha256  $actualName\n".toByteArray(Charsets.UTF_8)
                if (!sidecar.contentEquals(provisionalSidecar)) {
                    writeAndVerify(sidecarStage, sidecar, MAX_SIDECAR_BYTES)
                }
                finalSidecarUri = DocumentsContract.renameDocument(
                    contentResolver,
                    sidecarStage,
                    "$actualName.sha256",
                ) ?: throw IOException("Unable to finalize the SHA-256 sidecar.")
                stagedSidecarUri = null
                runOnUiThread { finishOperation(operation, true) }
            } catch (_: Exception) {
                listOf(finalSidecarUri, finalArchiveUri, stagedSidecarUri, stagedArchiveUri)
                    .filterNotNull()
                    .distinct()
                    .forEach { document ->
                        runCatching { DocumentsContract.deleteDocument(contentResolver, document) }
                    }
                runOnUiThread { failOperation(operation, "archive_write_failed", "无法写入所选文档。") }
            }
        }
    }

    private fun writeAndVerify(uri: Uri, bytes: ByteArray, maxBytes: Int) {
        if (bytes.isEmpty() || bytes.size > maxBytes) {
            throw IOException("Document exceeds the bounded export size.")
        }
        contentResolver.openOutputStream(uri, "wt")?.use { output ->
            output.write(bytes)
            output.flush()
        } ?: throw IOException("Unable to open the document for writing.")
        val readBack = contentResolver.openInputStream(uri)?.use { input ->
            val output = java.io.ByteArrayOutputStream(bytes.size)
            val buffer = ByteArray(8192)
            var total = 0
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                if (count == 0) continue
                total += count
                if (total > maxBytes) throw IOException("Document grew beyond its bound.")
                output.write(buffer, 0, count)
            }
            output.toByteArray()
        } ?: throw IOException("Unable to reopen the document for verification.")
        if (!readBack.contentEquals(bytes)) {
            throw IOException("Document verification failed after writing.")
        }
    }

    private fun queryDisplayName(uri: Uri): String? = contentResolver.query(
        uri,
        arrayOf(OpenableColumns.DISPLAY_NAME),
        null,
        null,
        null,
    )?.use { cursor ->
        if (cursor.moveToFirst()) cursor.getString(0) else null
    }

    private fun sha256Of(bytes: ByteArray): String = MessageDigest
        .getInstance("SHA-256")
        .digest(bytes)
        .joinToString("") { byte -> "%02x".format(byte.toInt() and 0xff) }

    private fun finishOperation(operation: PendingOperation, value: Any?) {
        if (pendingOperation !== operation) return
        pendingOperation = null
        operation.result.success(value)
    }

    private fun failOperation(operation: PendingOperation, code: String, message: String) {
        if (pendingOperation !== operation) return
        pendingOperation = null
        operation.result.error(code, message, null)
    }

    override fun onDestroy() {
        pendingOperation?.let { operation ->
            failOperation(operation, "activity_destroyed", "归档操作因页面关闭而取消。")
        }
        ioExecutor.shutdownNow()
        super.onDestroy()
    }

    private class ArchiveTooLargeException : IOException("Selected archive exceeds the 8 MiB limit.")

    private companion object {
        const val CHANNEL = "dev.flowquanta/lgdf_archive"
        const val REQUEST_ARCHIVE = 0x4c47
        const val MAX_ARCHIVE_BYTES = 8 * 1024 * 1024
        const val MAX_SIDECAR_BYTES = 512
        val SHA256_PATTERN = Regex("[0-9a-f]{64}")
    }
}
