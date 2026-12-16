import Foundation
import SQLite3

/// A bound SQL value. Only the shapes this store writes exist.
enum SQLValue {
    case null
    case int(Int64)
    case text(String)
}

/// A thin wrapper over platform SQLite: one connection, prepared statements, and
/// explicit transactions. No connection pooling or threading of its own — the
/// owning actor serialises every call.
final class SQLiteDatabase {
    private var handle: OpaquePointer?

    init(path: String) throws {
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX
        let status = sqlite3_open_v2(path, &handle, flags, nil)
        guard status == SQLITE_OK, handle != nil else {
            let message = handle.map { String(cString: sqlite3_errmsg($0)) } ?? "open failed"
            sqlite3_close_v2(handle)
            throw StoreError.open(code: status, message: message)
        }
        self.handle = handle
        sqlite3_busy_timeout(handle, 5_000)
        // Durable commits, bounded growth: a checkpoint is only acknowledged once its
        // transaction (events, projections, receipts) is on disk.
        try exec("PRAGMA journal_mode=WAL")
        try exec("PRAGMA synchronous=FULL")
        try exec("PRAGMA foreign_keys=ON")
    }

    deinit {
        close()
    }

    func close() {
        guard let handle else { return }
        sqlite3_close_v2(handle)
        self.handle = nil
    }

    var isClosed: Bool { handle == nil }

    /// Rows changed by the last statement on this connection.
    var changes: Int32 {
        guard let handle else { return 0 }
        return sqlite3_changes(handle)
    }

    private func error() -> StoreError {
        guard let handle else { return .closed }
        return .sqlite(code: sqlite3_errcode(handle), message: String(cString: sqlite3_errmsg(handle)))
    }

    func exec(_ sql: String) throws {
        guard let handle else { throw StoreError.closed }
        var raw: UnsafeMutablePointer<CChar>?
        let status = sqlite3_exec(handle, sql, nil, nil, &raw)
        guard status == SQLITE_OK else {
            let message = raw.map { String(cString: $0) } ?? String(cString: sqlite3_errmsg(handle))
            sqlite3_free(raw)
            throw StoreError.sqlite(code: status, message: message)
        }
        sqlite3_free(raw)
    }

    func prepare(_ sql: String) throws -> SQLiteStatement {
        guard let handle else { throw StoreError.closed }
        var statement: OpaquePointer?
        let status = sqlite3_prepare_v2(handle, sql, -1, &statement, nil)
        guard status == SQLITE_OK, let statement else { throw error() }
        return SQLiteStatement(handle: statement)
    }

    /// Run `body` inside one transaction; anything thrown rolls the whole thing back.
    func transaction<T>(_ body: () throws -> T) throws -> T {
        try exec("BEGIN IMMEDIATE")
        let value: T
        do {
            value = try body()
        } catch {
            try? exec("ROLLBACK")
            throw error
        }
        do {
            try exec("COMMIT")
        } catch {
            try? exec("ROLLBACK")
            throw error
        }
        return value
    }

    func run(_ sql: String, _ values: [SQLValue] = []) throws {
        let statement = try prepare(sql)
        try statement.bind(values)
        _ = try statement.step()
    }

    func query<T>(_ sql: String, _ values: [SQLValue] = [], _ row: (SQLiteStatement) throws -> T) throws -> [T] {
        let statement = try prepare(sql)
        try statement.bind(values)
        var out: [T] = []
        while try statement.step() {
            out.append(try row(statement))
        }
        return out
    }

    func scalar<T>(_ sql: String, _ values: [SQLValue] = [], _ read: (SQLiteStatement) -> T) throws -> T? {
        let rows = try query(sql, values) { read($0) }
        return rows.first
    }
}

final class SQLiteStatement {
    private let handle: OpaquePointer

    init(handle: OpaquePointer) {
        self.handle = handle
    }

    deinit {
        sqlite3_finalize(handle)
    }

    func bind(_ values: [SQLValue]) throws {
        sqlite3_reset(handle)
        sqlite3_clear_bindings(handle)
        for (offset, value) in values.enumerated() {
            let index = Int32(offset + 1)
            let status: Int32
            switch value {
            case .null:
                status = sqlite3_bind_null(handle, index)
            case .int(let number):
                status = sqlite3_bind_int64(handle, index, number)
            case .text(let text):
                status = sqlite3_bind_text(handle, index, text, -1, Self.transient)
            }
            guard status == SQLITE_OK else { throw StoreError.sqlite(code: status, message: "bind failed") }
        }
    }

    /// `true` when a row is available.
    func step() throws -> Bool {
        let status = sqlite3_step(handle)
        switch status {
        case SQLITE_ROW: return true
        case SQLITE_DONE: return false
        default: throw StoreError.sqlite(code: status, message: String(cString: sqlite3_errmsg(sqlite3_db_handle(handle))))
        }
    }

    func text(_ column: Int32) -> String {
        guard let pointer = sqlite3_column_text(handle, column) else { return "" }
        return String(cString: pointer)
    }

    func optionalText(_ column: Int32) -> String? {
        sqlite3_column_type(handle, column) == SQLITE_NULL ? nil : text(column)
    }

    func int64(_ column: Int32) -> Int64 { sqlite3_column_int64(handle, column) }
    func int(_ column: Int32) -> Int { Int(sqlite3_column_int64(handle, column)) }
    func isNull(_ column: Int32) -> Bool { sqlite3_column_type(handle, column) == SQLITE_NULL }

    private static let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
}
