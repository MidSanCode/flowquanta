import CryptoKit
import Flutter
import UIKit
import UniformTypeIdentifiers

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate,
  UIDocumentPickerDelegate
{
  private let archiveChannelName = "dev.flowquanta/lgdf_archive"
  private let maxArchiveBytes = 8 * 1024 * 1024
  private var archiveResult: FlutterResult?
  private var archiveOperation: String?
  private var exportURLs: [URL] = []

  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    let channel = FlutterMethodChannel(
      name: archiveChannelName,
      binaryMessenger: engineBridge.applicationRegistrar.messenger()
    )
    channel.setMethodCallHandler { [weak self] call, result in
      self?.handleArchiveCall(call, result: result)
    }
  }

  private func handleArchiveCall(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    guard archiveResult == nil else {
      result(FlutterError(code: "BUSY", message: "Another LGDF picker operation is active.", details: nil))
      return
    }
    guard let controller = activeViewController() else {
      result(FlutterError(code: "NO_UI", message: "Document picker is unavailable.", details: nil))
      return
    }
    switch call.method {
    case "openArchive":
      let picker: UIDocumentPickerViewController
      if #available(iOS 14.0, *) {
        picker = UIDocumentPickerViewController(
          forOpeningContentTypes: [.archive, .json, .item],
          asCopy: false
        )
      } else {
        picker = UIDocumentPickerViewController(
          documentTypes: ["public.zip-archive", "public.json", "public.data"],
          in: .open
        )
      }
      picker.delegate = self
      picker.allowsMultipleSelection = false
      archiveResult = result
      archiveOperation = "open"
      controller.present(picker, animated: true)
    case "saveArchive":
      guard let args = call.arguments as? [String: Any],
        let rawName = args["suggestedName"] as? String,
        let bytes = args["bytes"] as? FlutterStandardTypedData,
        let expectedHash = args["sha256"] as? String
      else {
        result(FlutterError(code: "ARGUMENTS", message: "Invalid LGDF export arguments.", details: nil))
        return
      }
      guard !bytes.data.isEmpty, bytes.data.count <= maxArchiveBytes else {
        result(FlutterError(code: "SIZE", message: "LGDF ZIP must be between 1 byte and 8 MiB.", details: nil))
        return
      }
      let digest = SHA256.hash(data: bytes.data).map { String(format: "%02x", $0) }.joined()
      guard digest == expectedHash else {
        result(FlutterError(code: "HASH", message: "LGDF archive SHA-256 mismatch.", details: nil))
        return
      }
      let safeStem = rawName
        .replacingOccurrences(of: "[^A-Za-z0-9_-]", with: "_", options: .regularExpression)
      let stem = String(safeStem.prefix(80))
      guard !stem.isEmpty else {
        result(FlutterError(code: "NAME", message: "Invalid LGDF archive name.", details: nil))
        return
      }
      let folder = FileManager.default.temporaryDirectory
        .appendingPathComponent("flowquanta-lgdf-\(UUID().uuidString)", isDirectory: true)
      do {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let archiveURL = folder.appendingPathComponent("\(stem).lgdf")
        try bytes.data.write(to: archiveURL, options: .atomic)
        let sidecarURL = folder.appendingPathComponent("\(stem).lgdf.sha256")
        let sidecar = "\(digest)  \(stem).lgdf\n"
        try Data(sidecar.utf8).write(to: sidecarURL, options: .atomic)
        exportURLs = [archiveURL, sidecarURL]
        let picker: UIDocumentPickerViewController
        if #available(iOS 14.0, *) {
          picker = UIDocumentPickerViewController(forExporting: exportURLs, asCopy: true)
        } else {
          picker = UIDocumentPickerViewController(urls: exportURLs, in: .exportToService)
        }
        picker.delegate = self
        archiveResult = result
        archiveOperation = "save"
        controller.present(picker, animated: true)
      } catch {
        try? FileManager.default.removeItem(at: folder)
        result(FlutterError(code: "WRITE", message: error.localizedDescription, details: nil))
      }
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  private func activeViewController() -> UIViewController? {
    let sceneWindow = UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap(\.windows)
      .first(where: \.isKeyWindow)
    var controller = window?.rootViewController ?? sceneWindow?.rootViewController
    while let presented = controller?.presentedViewController {
      controller = presented
    }
    return controller
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    guard let operation = archiveOperation, let result = archiveResult else { return }
    if operation == "open" {
      guard let url = urls.first else {
        finishArchiveOperation(result: nil)
        return
      }
      let scoped = url.startAccessingSecurityScopedResource()
      defer { if scoped { url.stopAccessingSecurityScopedResource() } }
      do {
        let values = try url.resourceValues(forKeys: [.fileSizeKey])
        guard let size = values.fileSize, size > 0, size <= maxArchiveBytes else {
          finishArchiveOperation(error: FlutterError(code: "SIZE", message: "LGDF ZIP must be between 1 byte and 8 MiB.", details: nil))
          return
        }
        let data = try Data(contentsOf: url, options: .mappedIfSafe)
        guard data.count <= maxArchiveBytes else {
          finishArchiveOperation(error: FlutterError(code: "SIZE", message: "LGDF ZIP exceeds 8 MiB.", details: nil))
          return
        }
        finishArchiveOperation(result: FlutterStandardTypedData(bytes: data))
      } catch {
        finishArchiveOperation(error: FlutterError(code: "READ", message: error.localizedDescription, details: nil))
      }
    } else {
      finishArchiveOperation(result: true)
    }
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    finishArchiveOperation(result: archiveOperation == "open" ? nil : false)
  }

  private func finishArchiveOperation(result: Any?) {
    let callback = archiveResult
    archiveResult = nil
    archiveOperation = nil
    cleanupExportFiles()
    callback?(result)
  }

  private func finishArchiveOperation(error: FlutterError) {
    let callback = archiveResult
    archiveResult = nil
    archiveOperation = nil
    cleanupExportFiles()
    callback?(error)
  }

  private func cleanupExportFiles() {
    guard let folder = exportURLs.first?.deletingLastPathComponent() else { return }
    try? FileManager.default.removeItem(at: folder)
    exportURLs = []
  }
}
