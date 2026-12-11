import CryptoKit
import Foundation

enum PairingStoreFailure: Error, Equatable, Sendable {
    case unavailable
}

/// One durable store per paired credential, never shared between pairings.
///
/// The directory name is a truncated SHA-256 of the origin and device token, so
/// no secret names a path and a new pairing can never read another one's events,
/// cursor or outbox. The directory and its database files carry a data-protection
/// class and owner-only permissions; the app deletes the whole store root on
/// unpair.
enum PairingStore {
    private static let rootFolder = "PedellusStores"
    private static let databaseFile = "store.sqlite"

    /// The database path for this credential. `fresh` removes every other store
    /// first, so a re-pair starts empty; restoring keeps what the credential owns.
    static func databasePath(for credential: PairCredential, fresh: Bool) throws -> String {
        let root = try rootDirectory()
        let manager = FileManager.default
        let directory = root.appendingPathComponent(namespace(for: credential), isDirectory: true)

        if fresh {
            removeOtherStores(manager: manager, root: root, keeping: directory.lastPathComponent)
            try? manager.removeItem(at: directory)
        }
        try manager.createDirectory(
            at: directory,
            withIntermediateDirectories: true,
            attributes: directoryAttributes()
        )
        try? manager.setAttributes(directoryAttributes(), ofItemAtPath: directory.path)
        return directory.appendingPathComponent(databaseFile, isDirectory: false).path
    }

    /// SQLite creates the database and its side files itself; bring each under the
    /// same protection class and permissions once it exists.
    static func protectDatabaseFiles(at path: String) {
        let manager = FileManager.default
        for suffix in ["", "-wal", "-shm"] {
            let file = path + suffix
            guard manager.fileExists(atPath: file) else { continue }
            try? manager.setAttributes(fileAttributes(), ofItemAtPath: file)
        }
    }

    /// Removes every pairing store on this iPhone. Used only after the Keychain
    /// credential is gone (unpair) or when a pairing never became the active one.
    static func removeAll() {
        guard let root = try? rootDirectory() else { return }
        try? FileManager.default.removeItem(at: root)
    }

    // MARK: Paths

    private static func rootDirectory() throws -> URL {
        guard let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            throw PairingStoreFailure.unavailable
        }
        return base.appendingPathComponent(rootFolder, isDirectory: true)
    }

    private static func namespace(for credential: PairCredential) -> String {
        let seed = "\(credential.origin.description)\u{0}\(credential.token)"
        let digest = SHA256.hash(data: Data(seed.utf8))
        return digest.prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    private static func removeOtherStores(manager: FileManager, root: URL, keeping name: String) {
        guard let entries = try? manager.contentsOfDirectory(at: root, includingPropertiesForKeys: nil) else { return }
        for entry in entries where entry.lastPathComponent != name {
            try? manager.removeItem(at: entry)
        }
    }

    private static func directoryAttributes() -> [FileAttributeKey: Any] {
        [
            .posixPermissions: 0o700,
            .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication,
        ]
    }

    private static func fileAttributes() -> [FileAttributeKey: Any] {
        [
            .posixPermissions: 0o600,
            .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication,
        ]
    }
}
