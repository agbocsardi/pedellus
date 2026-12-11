// Host-side regression checks for the media module's pure logic. No network, no
// simulator, no device, no production gateway.
//
// Run (macOS host, from the repository root):
//
//   xcrun swiftc -o /tmp/media-host-checks \
//     ios/Features/Media/Core/MediaLimits.swift \
//     ios/Features/Media/Core/MediaUploadID.swift \
//     ios/Features/Media/Core/MediaKind.swift \
//     ios/Features/Media/Core/MediaFileInfo.swift \
//     ios/Features/Media/Core/MediaError.swift \
//     ios/Features/Media/Core/MediaName.swift \
//     ios/Features/Media/Core/MediaRequestBoundary.swift \
//     ios/Features/Media/Core/MediaSessionDelegates.swift \
//     ios/Features/Media/Artifacts/ArtifactPolicy.swift \
//     ios/Features/Media/Staging/PickedMedia.swift \
//     ios/Features/Media/Upload/MediaUploader.swift \
//     ios/Features/Media/HostChecks/main.swift \
//   && /tmp/media-host-checks
//
// These files are deliberately iOS-UIKit-free; the store, pickers, recorders and views
// are iOS-only and are covered by typecheck and review instead.

import Foundation
import WebKit

#if canImport(Darwin)
import Darwin
#endif

var failures = 0

func check(_ condition: Bool, _ name: String) {
    if condition {
        print("ok   \(name)")
    } else {
        failures += 1
        print("FAIL \(name)")
    }
}

func checkThrows(_ name: String, _ body: () throws -> Void) {
    do {
        try body()
        failures += 1
        print("FAIL \(name) (did not throw)")
    } catch {
        print("ok   \(name)")
    }
}

// MARK: Protocol bounds

check(MediaLimits.standard.uploadBytes == 20 * 1024 * 1024, "uploads are capped at 20 MiB")
check(MediaLimits.standard.uploadNameCharacters == 120, "upload names are capped at 120 characters")
check(MediaLimits.standard.maxAttachments == 10, "a send lists at most 10 attachments")
check(MediaLimits.standard.artifactBytes == 2 * 1024 * 1024, "artifacts are capped at 2 MiB")

let validID = "f_" + String(repeating: "a", count: 22)
check(MediaUploadID(rawValue: validID) != nil, "a well-formed upload id is accepted")
check(MediaUploadID(rawValue: "f_" + String(repeating: "a", count: 21)) == nil, "a short upload id is refused")
check(MediaUploadID(rawValue: "g_" + String(repeating: "a", count: 22)) == nil, "an upload id needs the f_ prefix")
check(MediaUploadID(rawValue: "f_" + String(repeating: "!", count: 22)) == nil, "non-URL-safe upload ids are refused")

// MARK: Kind comes from the announced type only

check(MediaKind.forUpload(mimeType: "image/png") == .image, "image types map to image")
check(MediaKind.forUpload(mimeType: "audio/mp4") == .audio, "audio types map to audio")
check(MediaKind.forUpload(mimeType: "application/pdf") == .file, "other types map to file")
check(MediaKind.forUpload(mimeType: "IMAGE/PNG") == .image, "type matching is case-insensitive")

// MARK: Names and X-Filename

check(MediaName.xFilename("My file (1).png") == "My%20file%20(1).png", "X-Filename matches encodeURIComponent")
check(MediaName.xFilename("café.png") == "caf%C3%A9.png", "X-Filename percent-encodes UTF-8")
check(MediaName.xFilename(String(repeating: "a", count: 120)) != nil, "a 120-character name is allowed")
check(MediaName.xFilename(String(repeating: "a", count: 121)) == nil, "a 121-character name is refused")
check(MediaName.xFilename("line\nbreak.png") == nil, "a newline in a name is refused")

let boundedName = MediaName.bounded("../../etc/passwd", mimeType: "text/plain")
check(!boundedName.contains("/"), "a bounded name never contains a path separator")
check(!boundedName.hasPrefix("."), "a bounded name never starts with a dot")
check(boundedName.count <= 120, "a bounded name stays within the protocol bound")
check(!MediaName.bounded("", mimeType: "image/png").isEmpty, "an empty name falls back rather than empty")

var components = DateComponents()
components.year = 2026
components.month = 12
components.day = 11
components.hour = 14
components.minute = 32
let calendar = Calendar(identifier: .gregorian)
if let date = calendar.date(from: components) {
    let voice = MediaName.voiceNote(at: date, calendar: calendar)
    check(voice == "Voice note 14:32.m4a", "a voice note is named Voice note HH:MM.m4a")
    check(MediaName.isVoiceNoteName(voice), "the recorder's own name is recognised")
    check(MediaName.displayName(voice) == "Voice note", "a voice note row is labelled by kind")
} else {
    failures += 1
    print("FAIL fixture date could not be built")
}
check(MediaName.fileExtension(for: "audio/mp4") == "m4a", "audio/mp4 gets an m4a extension")
check(MediaName.fileExtension(for: "image/jpeg") == "jpg", "image/jpeg gets a jpg extension")

check(MediaFormat.bytes(1536) == "1.5 KB", "byte sizes format like the PWA")
check(MediaFormat.length(65) == "1:05", "voice lengths are m:ss")

// MARK: Attachment decoding

let attachmentsJSON = """
[
  {"id":"\(validID)","name":"photo.png","type":"image/png","size":1234,"kind":"image",
   "preview":{"width":800,"height":600}},
  {"id":"bad","name":"x","type":"text/plain","size":1,"kind":"file"},
  {"id":"\(validID)","name":"doc.pdf","type":"application/pdf","size":10,"kind":"bogus"}
]
"""
let decoded = MediaFileInfoDecoder.decode(Data(attachmentsJSON.utf8))
check(decoded.count == 1, "malformed attachments are dropped, never guessed")
check(decoded.first?.preview?.width == 800, "a preview size is decoded for layout")
check(decoded.first?.kind == .image, "kind is the announced kind")

let manyJSON = "[" + Array(repeating: "{\"id\":\"\(validID)\",\"name\":\"a\",\"type\":\"text/plain\",\"size\":1,\"kind\":\"file\"}", count: 14).joined(separator: ",") + "]"
check(MediaFileInfoDecoder.decode(Data(manyJSON.utf8)).count == 10, "decoding is bounded to maxAttachments")

if let id = MediaUploadID(rawValue: validID) {
    let file = MediaFileInfo(id: id, name: "../../x y.pdf", mimeType: "application/pdf", byteCount: 3)
    check(!file.localFileName().contains("/"), "a local cache file name is never a path")
    check(file.sizeText == "3 B", "a file chip shows its size")
} else {
    failures += 1
    print("FAIL fixture id was refused")
}

// MARK: Request boundary

let goodOrigin = URL(string: "https://gw.example")!
let echoFactory: MediaRequestFactory = { path in
    URLRequest(url: URL(string: "https://gw.example" + path)!)
}
do {
    _ = try MediaRequestBoundary(origin: goodOrigin, factory: echoFactory)
    print("ok   a bare HTTPS origin is accepted")
} catch {
    failures += 1
    print("FAIL a bare HTTPS origin was refused")
}

for badOrigin in [
    "http://gw.example",
    "https://gw.example/room",
    "https://user@gw.example",
    "https://gw.example?x=1",
    "https://gw.example#frag",
] {
    let refused = (try? MediaRequestBoundary(
        origin: URL(string: badOrigin)!,
        factory: { _ in URLRequest(url: URL(string: "https://gw.example/v1/upload")!) }
    )) == nil
    check(refused, "origin refuses \(badOrigin)")
}

check(MediaRequestBoundary.validatedPath("/v1/files/f_x?view=preview") != nil, "a protocol path is accepted")
check(MediaRequestBoundary.validatedPath("//evil.example/v1/x") == nil, "a protocol-relative path is refused")
check(MediaRequestBoundary.validatedPath("/v1/../secret") == nil, "a traversal path is refused")
check(MediaRequestBoundary.validatedPath("https://evil.example/v1/x") == nil, "an absolute URL is refused")
check(MediaRequestBoundary.validatedPath("/v1/x#frag") == nil, "a fragment is refused")
check(MediaRequestBoundary.validatedPath("/other") == nil, "a non-/v1 path is refused")

do {
    let boundary = try MediaRequestBoundary(origin: goodOrigin, factory: echoFactory)
    let request = try boundary.authenticatedRequest(path: MediaPath.upload())
    check(request.url?.absoluteString == "https://gw.example/v1/upload", "a factory request keeps the origin")
} catch {
    failures += 1
    print("FAIL a valid factory request was refused")
}

do {
    let evilFactory: MediaRequestFactory = { path in
        URLRequest(url: URL(string: "https://evil.example" + path)!)
    }
    let boundary = try MediaRequestBoundary(origin: goodOrigin, factory: evilFactory)
    checkThrows("a factory request to another origin is refused") {
        _ = try boundary.authenticatedRequest(path: "/v1/upload")
    }
} catch {
    failures += 1
    print("FAIL the boundary could not be built for the foreign-origin check")
}

do {
    let boundary = try MediaRequestBoundary(origin: goodOrigin, factory: echoFactory)
    let uploadPath = MediaPath.upload()
    checkThrows("a non-GET/POST method is refused") {
        var request = try boundary.authenticatedRequest(path: uploadPath)
        request.httpMethod = "PUT"
        _ = try boundary.validated(request)
    }
    checkThrows("a header with a newline is refused") {
        var request = try boundary.authenticatedRequest(path: uploadPath)
        request.setValue("value\r\nInjected: 1", forHTTPHeaderField: "X-Test")
        _ = try boundary.validated(request)
    }
} catch {
    failures += 1
    print("FAIL the boundary could not be built for the method check")
}

// MARK: Upload answers — no phantom success

let okBody = Data("{\"id\":\"\(validID)\"}".utf8)
if let id = try? MediaUploader.validatedUploadID(status: 201, body: okBody) {
    check(id.rawValue == validID, "a 201 with a valid id is the only success")
} else {
    failures += 1
    print("FAIL a valid 201 was not accepted")
}
checkThrows("a 201 without a valid id is not success") {
    _ = try MediaUploader.validatedUploadID(status: 201, body: Data("{\"ok\":true}".utf8))
}
checkThrows("a 201 with an overflowed body is not success") {
    _ = try MediaUploader.validatedUploadID(status: 201, body: okBody, bodyOverflowed: true)
}
checkThrows("a 200 carrying an id is not success") {
    _ = try MediaUploader.validatedUploadID(status: 200, body: okBody)
}

func uploadError(status: Int, error: String?) -> MediaError? {
    let body = error.map { Data("{\"error\":\"\($0)\"}".utf8) } ?? Data()
    do {
        _ = try MediaUploader.validatedUploadID(status: status, body: body)
        return nil
    } catch let mediaError as MediaError {
        return mediaError
    } catch {
        return .network
    }
}

check(uploadError(status: 400, error: "unsupported") == .unsupportedGateway, "unsupported maps to a fixed error")
check(uploadError(status: 429, error: "rate_limited") == .rateLimited, "rate_limited maps to a retryable error")
check(uploadError(status: 401, error: "unauthorized") == .unauthorized, "unauthorized maps to re-pair copy")
check(uploadError(status: 413, error: "too_large") == .fileTooLarge(limit: MediaLimits.standard.uploadBytes), "too_large maps to the size error")
check(uploadError(status: 400, error: "bad_request") == .rejected, "bad_request maps to a refusal")
if let error = uploadError(status: 502, error: nil), case .server(let code) = error {
    check(code == 502, "an unclassified status stays an honest server error")
} else {
    failures += 1
    print("FAIL an unclassified status was not a server error")
}
check(MediaError.rateLimited.mayRetry && MediaError.rateLimited.retryDelay == 10, "rate limiting is retried after 10s")
check(!MediaError.fileTooLarge(limit: MediaLimits.standard.uploadBytes).mayRetry, "size refusals are never retried")

// MARK: Artifact sandbox policy

check(ArtifactPolicy.isInertDocumentURL(URL(string: "about:blank")!), "about:blank is inert")
check(!ArtifactPolicy.isInertDocumentURL(URL(string: "https://gw.example/v1/files/x")!), "the gateway is not a navigation target")
check(!ArtifactPolicy.isInertDocumentURL(URL(string: "http://127.0.0.1:9/x")!), "a local host is not a navigation target")
check(!ArtifactPolicy.isInertDocumentURL(URL(string: "file:///etc/passwd")!), "file: is not a navigation target")
check(!ArtifactPolicy.isInertDocumentURL(URL(string: "data:text/html,alert(1)")!), "data: is not a navigation target")
check(!ArtifactPolicy.isInertDocumentURL(URL(string: "blob:https://gw.example/x")!), "blob: is not a navigation target")

check(ArtifactPolicy.allowsNavigation(to: URL(string: "about:blank"), targetIsMainFrame: true), "the inert document may load in the main frame")
check(!ArtifactPolicy.allowsNavigation(to: URL(string: "https://gw.example/v1/upload"), targetIsMainFrame: true), "a hostile navigation is cancelled")
check(!ArtifactPolicy.allowsNavigation(to: URL(string: "about:blank"), targetIsMainFrame: false), "popups are cancelled")
check(!ArtifactPolicy.allowsResponse(url: URL(string: "https://gw.example/v1/files/x")!, isForMainFrame: true, canShowMIMEType: true), "a network response is never displayed")

let hostileHTML = "<html><head><script>fetch('https://gw.example/v1/upload')</script></head>"
    + "<body><img src='http://127.0.0.1:8080/x'><form action='https://gw.example/v1/upload'></form></body></html>"
if let hostileDocument = try? ArtifactPolicy.document(
    data: Data(hostileHTML.utf8), contentType: "text/html", fileName: "hostile.html"
) {
    check(hostileDocument.hasPrefix("<!DOCTYPE html>"), "the wrapped document starts with our own document")
    check(hostileDocument.contains("Content-Security-Policy"), "a CSP meta precedes any artifact byte")
    check(hostileDocument.contains("default-src 'none'"), "the CSP falls back to no network")
    check(hostileDocument.contains("connect-src 'none'"), "the CSP refuses fetch/WebSocket")
    check(hostileDocument.contains("form-action 'none'"), "the CSP refuses form submission")
    check(hostileDocument.contains("base-uri 'none'"), "the CSP refuses base rewriting")
    check(!hostileDocument.contains("allow-same-origin"), "nothing grants a same-origin sandbox")
} else {
    failures += 1
    print("FAIL the hostile HTML document could not be wrapped")
}

let svgMarkup = "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>"
if let svgDocument = try? ArtifactPolicy.document(
    data: Data(svgMarkup.utf8), contentType: "image/svg+xml", fileName: "x.svg"
) {
    check(svgDocument.contains("data:image/svg+xml;base64,"), "an SVG is rendered as an inert image")
    check(!svgDocument.contains("<script>"), "SVG script markup is never inlined")
} else {
    failures += 1
    print("FAIL the SVG artifact could not be wrapped")
}

check(ArtifactPolicy.contentRuleListJSON.contains("^https://"), "the content rules block https subresources")
check(ArtifactPolicy.contentRuleListJSON.contains("^http://"), "the content rules block http subresources")
check(
    (try? JSONSerialization.jsonObject(with: Data(ArtifactPolicy.contentRuleListJSON.utf8))) != nil,
    "the content rule list is valid JSON"
)

// MARK: Summary

if failures == 0 {
    print("\nall media host checks passed")
    exit(EXIT_SUCCESS)
} else {
    print("\n\(failures) media host check(s) failed")
    exit(EXIT_FAILURE)
}
