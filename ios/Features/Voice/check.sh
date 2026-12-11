#!/bin/sh
# Typecheck the native voice module against the iOS Simulator SDK without
# creating, booting or launching a simulator or app project.
set -eu
cd "$(dirname "$0")"
SDK="$(xcrun --sdk iphonesimulator --show-sdk-path)"
exec xcrun swiftc -typecheck -swift-version 6 \
    -sdk "$SDK" \
    -target arm64-apple-ios26.0-simulator \
    VoiceProtocol.swift VoicePCM.swift VoiceAudioEngine.swift \
    VoiceCallEngine.swift VoiceCallScreen.swift
