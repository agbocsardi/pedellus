import Foundation

/// Compiled alongside the native wire sources, independently of the app target.
@main
struct ProtocolFixtureCheck {
    static func main() {
        do {
            try check()
        } catch {
            FileHandle.standardError.write(Data("Protocol oracle failed.\n".utf8))
            exit(1)
        }
    }

    private static func check() throws {
        guard CommandLine.arguments.count == 2 else {
            throw CheckError.invalidArguments
        }
        let data = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
        guard let cases = try JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
            throw CheckError.invalidFixture
        }
        var failures: [String] = []
        for fixture in cases {
            guard let name = fixture["name"] as? String,
                  let raw = fixture["raw"] as? [String: Any],
                  let expected = fixture["expected"] else {
                throw CheckError.invalidFixture
            }
            let actual = DurableEvent.parse(raw)
            if expected is NSNull {
                if actual != nil { failures.append(name) }
            } else if let actual {
                let expectedBytes = try JSONSerialization.data(withJSONObject: expected, options: [.sortedKeys])
                let actualBytes = try JSONSerialization.data(withJSONObject: actual.wireObject, options: [.sortedKeys])
                if expectedBytes != actualBytes { failures.append(name) }
            } else {
                failures.append(name)
            }
        }
        for name in failures { print("FAIL: \(name)") }
        print("Protocol oracle: \(cases.count) cases, \(failures.count) failures")
        if !failures.isEmpty { throw CheckError.mismatch }
    }

    enum CheckError: Error {
        case invalidArguments
        case invalidFixture
        case mismatch
    }
}
