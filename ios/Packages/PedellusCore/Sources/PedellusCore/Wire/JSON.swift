import CoreFoundation
import Foundation

/// Minimal dynamic-JSON helpers for decoding untrusted frames. Frames are read as
/// `[String: Any]` and every value is checked before it becomes a typed field, so an
/// unknown field is never carried forward and a wrongly typed one never crashes.
enum JSON {
    static func object(_ data: Data) throws -> [String: Any] {
        let value: Any
        do {
            value = try JSONSerialization.jsonObject(with: data, options: [])
        } catch {
            throw WireError.malformedJSON
        }
        guard let object = value as? [String: Any] else { throw WireError.malformedJSON }
        return object
    }

    /// An integer exactly as JSON carried it: no fraction, within the JavaScript-safe range.
    static func integer(_ value: Any?) -> Int64? {
        guard let number = value as? NSNumber else { return nil }
        if CFGetTypeID(number) == CFBooleanGetTypeID() { return nil }
        if CFNumberIsFloatType(number) {
            let double = number.doubleValue
            guard double.isFinite, double.rounded() == double else { return nil }
            return integer(double)
        }
        let value = number.int64Value
        guard Double(value) <= Double(Wire.Limit.maxCursor), Double(value) >= -Double(Wire.Limit.maxCursor) else {
            return nil
        }
        return value
    }

    static func integer(_ value: Double) -> Int64? {
        guard value.isFinite, value >= -Double(Wire.Limit.maxCursor), value <= Double(Wire.Limit.maxCursor) else {
            return nil
        }
        return Int64(value)
    }

    static func bool(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber else { return nil }
        guard CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }

    static func string(_ value: Any?) -> String? { value as? String }

    static func array(_ value: Any?) -> [Any]? { value as? [Any] }

    static func object(_ value: Any?) -> [String: Any]? { value as? [String: Any] }

    static func encode(_ object: [String: Any]) throws -> Data {
        do {
            return try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        } catch {
            throw WireError.unencodable
        }
    }
}

extension Dictionary where Key == String, Value == Any {
    func string(_ key: String) -> String? { JSON.string(self[key]) }
    func integer(_ key: String) -> Int64? { JSON.integer(self[key]) }
    func bool(_ key: String) -> Bool? { JSON.bool(self[key]) }
    func array(_ key: String) -> [Any]? { JSON.array(self[key]) }
    func object(_ key: String) -> [String: Any]? { JSON.object(self[key]) }
    func has(_ key: String) -> Bool { self[key] != nil }
}

/// A decode/encode failure on the wire boundary. Descriptions are fixed strings: a
/// malformed frame's own text is never echoed, so nothing untrusted reaches a log.
public enum WireError: Error, Equatable, Sendable, CustomStringConvertible {
    case malformedJSON
    case notAnObject
    case unsupportedVersion
    case invalidField(String)
    case responseWithoutRequest
    case unencodable

    public var description: String {
        switch self {
        case .malformedJSON: return "malformed JSON"
        case .notAnObject: return "not a JSON object"
        case .unsupportedVersion: return "unsupported protocol version"
        case .invalidField(let name): return "invalid field: \(name)"
        case .responseWithoutRequest: return "response without a request"
        case .unencodable: return "unencodable request"
        }
    }
}
