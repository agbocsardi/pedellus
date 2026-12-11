import Foundation
import Security

/// Where the device credential lives. Kept behind a protocol so tests never touch the real
/// keychain, and so the app can hand in a store of its own later.
public protocol CredentialStore: Sendable {
    func load() throws -> PairCredential?
    func save(_ credential: PairCredential) throws
    func delete() throws
}

/// The one pairing this app holds: origin, device token and label in a single
/// ThisDeviceOnly keychain item. Nothing is written to defaults, the database or logs, and
/// the item is not synchronised to other devices.
public struct KeychainCredentialStore: CredentialStore {
    public static let defaultService = "app.pedellus.device"
    public static let defaultAccount = "active"

    private let backend: any KeychainBackend
    private let service: String
    private let account: String

    public init(service: String = KeychainCredentialStore.defaultService,
                account: String = KeychainCredentialStore.defaultAccount) {
        self.init(backend: SystemKeychain(), service: service, account: account)
    }

    init(backend: any KeychainBackend, service: String = KeychainCredentialStore.defaultService,
         account: String = KeychainCredentialStore.defaultAccount) {
        self.backend = backend
        self.service = service
        self.account = account
    }

    public func load() throws -> PairCredential? {
        guard let data = try backend.read(service: service, account: account) else { return nil }
        guard let object = try? JSONSerialization.jsonObject(with: data), let fields = object as? [String: Any],
              let originText = fields["origin"] as? String,
              let token = fields["token"] as? String,
              let label = fields["label"] as? String else {
            throw PairingError.corruptCredential
        }
        do {
            return try PairCredential(origin: GatewayOrigin(parsing: originText), token: token, label: label)
        } catch {
            throw PairingError.corruptCredential
        }
    }

    public func save(_ credential: PairCredential) throws {
        let object: [String: Any] = [
            "v": 1,
            "origin": credential.origin.description,
            "token": credential.token,
            "label": credential.label,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else {
            throw PairingError.corruptCredential
        }
        try backend.write(service: service, account: account, data: data)
    }

    public func delete() throws {
        try backend.delete(service: service, account: account)
    }
}

protocol KeychainBackend: Sendable {
    func read(service: String, account: String) throws -> Data?
    func write(service: String, account: String, data: Data) throws
    func delete(service: String, account: String) throws
}

/// The platform keychain: one generic-password item in the data protection keychain,
/// readable after the first unlock and never migrated to another device.
struct SystemKeychain: KeychainBackend {
    private func baseQuery(service: String, account: String) -> [CFString: Any] {
        [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
            kSecUseDataProtectionKeychain: true,
        ]
    }

    func read(service: String, account: String) throws -> Data? {
        var query = baseQuery(service: service, account: account)
        query[kSecReturnData] = true
        query[kSecMatchLimit] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        switch status {
        case errSecSuccess:
            return result as? Data
        case errSecItemNotFound:
            return nil
        default:
            throw PairingError.keychain(status)
        }
    }

    func write(service: String, account: String, data: Data) throws {
        let query = baseQuery(service: service, account: account)
        let values: [CFString: Any] = [
            kSecValueData: data,
            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let updated = SecItemUpdate(query as CFDictionary, values as CFDictionary)
        if updated == errSecSuccess { return }
        guard updated == errSecItemNotFound else { throw PairingError.keychain(updated) }
        var attributes = query.merging(values) { _, value in value }
        attributes[kSecAttrSynchronizable] = false
        let status = SecItemAdd(attributes as CFDictionary, nil)
        guard status == errSecSuccess else { throw PairingError.keychain(status) }
    }

    func delete(service: String, account: String) throws {
        let status = SecItemDelete(baseQuery(service: service, account: account) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw PairingError.keychain(status)
        }
    }
}
