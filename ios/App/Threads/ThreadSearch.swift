import Foundation
import PedellusCore

/// This device's own thread search: cached titles and cached messages, plus the ids of the
/// gateway's title search when one answered the query currently typed. It reads only what the
/// shell already holds, so an offline search still finds every message this iPhone has.
///
/// `local` is the whole result: there is no claim of full server-history search, because the
/// gateway's `threads {query}` searches titles only.
enum ThreadSearch {
    /// The window a snippet keeps around a match, in characters: what the PWA shows under a hit.
    static let leadChars = 24
    static let trailChars = 44

    // MARK: Query field

    /// PWA `normalize`: trimmed, with runs of whitespace collapsed to one space. A pasted line of
    /// chat text then matches the same words with any spacing.
    static func normalized(_ text: String) -> String {
        text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    /// Whether the gateway's title search would take this query. PWA `QUERY_CONTROL`: a query
    /// carrying a control character or a line separator is never sent (it could only be refused,
    /// and the local search already ran).
    static func isSendable(_ query: String) -> Bool {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.utf16.count <= Wire.Limit.threadTitleQueryChars else {
            return false
        }
        return !trimmed.unicodeScalars.contains { scalar in
            switch scalar.properties.generalCategory {
            case .control, .lineSeparator, .paragraphSeparator:
                return true
            default:
                return false
            }
        }
    }

    // MARK: Snippets

    /// The line to show under a hit, or nil when this text does not contain the query.
    ///
    /// The snippet is built from the normalized text, as the PWA builds it, so its ellipses mean
    /// "there is more of this message" rather than "the match was clipped".
    static func snippet(in text: String, query: String) -> String? {
        let needle = normalized(query)
        guard !needle.isEmpty else { return nil }
        let line = normalized(text)
        guard let match = line.range(of: needle, options: [.caseInsensitive, .diacriticInsensitive]) else {
            return nil
        }
        let before = line[..<match.lowerBound]
        let after = line[match.upperBound...]
        let lead = before.suffix(leadChars)
        let trail = after.prefix(trailChars)
        var snippet = lead.isEmpty ? "" : String(lead)
        if lead.count < before.count { snippet = "…" + snippet }
        snippet += String(line[match])
        snippet += String(trail)
        if trail.count < after.count { snippet += "…" }
        return snippet
    }

    // MARK: Local search

    /// Every thread whose title matches, whose cached messages match, or that the gateway's title
    /// search named (`remote`). Main first, then newest activity, exactly as the list is ordered.
    ///
    /// - Parameters:
    ///   - threads: the rows this device already shows; nothing is fetched here.
    ///   - query: the owner's raw field text.
    ///   - remote: the gateway's ids for this same query, empty when none answered it.
    ///   - agentName: Main's searchable title includes the agent's name, as in the PWA.
    static func local(
        threads: [CompanionThread],
        query: String,
        remote: Set<String>,
        agentName: String
    ) -> [ThreadSearchHit] {
        let titleQuery = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var hits: [ThreadSearchHit] = []
        for thread in threads {
            let snippet = newestSnippet(in: thread, query: query)
            let title = ThreadPresentation.title(thread)
            // Main's searchable title carries the agent's name, as the PWA's does, so searching
            // for the agent finds the conversation the owner actually has with it.
            let searchable = thread.isMain ? "Main \(agentName) \(thread.title)" : title
            let titleMatches = !titleQuery.isEmpty
                && searchable.lowercased().contains(titleQuery)
            let named = remote.contains(thread.id)
            guard snippet != nil || titleMatches || named else { continue }
            hits.append(
                ThreadSearchHit(
                    threadID: thread.id,
                    title: title,
                    snippet: snippet,
                    isRemoteOnly: snippet == nil && !titleMatches
                )
            )
        }
        return hits.sorted { lhs, rhs in
            let leftMain = lhs.threadID == Wire.mainThread
            let rightMain = rhs.threadID == Wire.mainThread
            if leftMain != rightMain { return leftMain }
            let left = threads.first { $0.id == lhs.threadID }
            let right = threads.first { $0.id == rhs.threadID }
            return (left?.lastActivity ?? .distantPast) > (right?.lastActivity ?? .distantPast)
        }
    }

    /// The newest cached message of one thread that contains the query, as a snippet.
    private static func newestSnippet(in thread: CompanionThread, query: String) -> String? {
        for item in thread.items.reversed() {
            guard case .message(let message) = item else { continue }
            // Assistant text is shown without its speech tags, so it is searched that way too.
            let text = message.role == .assistant ? SpeechTags.strip(from: message.text) : message.text
            if let snippet = snippet(in: text, query: query) { return snippet }
        }
        return nil
    }
}
