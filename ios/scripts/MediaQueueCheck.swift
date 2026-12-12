import Foundation

@main
struct MediaQueueCheck {
    static func main() async throws {
        let root = URL(fileURLWithPath: CommandLine.arguments[1])
        let store = try MediaPickStore(directory: root)
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let send = StoredQueuedSend(key: "queued-1", thread: "main", text: "Two photos",
                                    localIDs: ["second", "first"], createdAt: now,
                                    state: .waiting, note: nil)
        let picks = send.localIDs.map { id in
            StoredMediaPick(localID: id, thread: "main", fileName: id, name: "Photo.png",
                            mimeType: "image/png", byteCount: 2, pixelWidth: nil, pixelHeight: nil,
                            duration: nil, stagedAt: now, queueKey: send.key)
        }
        for pick in picks { try await store.write(Data([1, 2]), fileName: pick.fileName) }
        let saved = await store.save(MediaPickIndex(picks: picks, sends: [send]))
        precondition(saved)
        let restored = try MediaPickStore(directory: root)
        let nextDay = now.addingTimeInterval(86_401)
        let loaded = await restored.load(now: nextDay)
        precondition(loaded.sends == [send] && loaded.picks == picks)
        await restored.delete(fileNames: ["first"])
        let incomplete = await restored.load(now: nextDay)
        precondition(incomplete.sends.isEmpty && incomplete.picks.isEmpty && incomplete.droppedSends == 1)
        print("Media queue restored the complete send and dropped the incomplete send.")
    }
}
