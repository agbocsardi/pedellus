import Foundation
import PedellusCore

/// Owner-facing copy for every pairing and local-store failure. Each string is
/// fixed: a raw `PairingError`, a Keychain status or a server body never reaches
/// the interface, a log or a notice. Gateway and device details come from the
/// credential, never from an error.
enum PairingCopy {
    static let invalidOrigin = "Use a private HTTPS address with no path, query or sign-in details."
    static let missingAddress = "Enter your gateway's HTTPS address."
    static let invalidCode = "The pairing code is eight characters. Run pedellus app pair on your gateway."
    static let invalidDeviceName = "Give this iPhone a name of 1–40 characters."
    static let genericFailure = "Pairing couldn't be completed. Check the address and code, then try again."
    static let credentialUnreadable = "This iPhone's saved pairing couldn't be read. Pair again to reconnect."
    static let storeUnavailable = "The local message store couldn't be opened, so this pairing wasn't kept. Try again."
    static let keychainUnavailable = "The device credential couldn't be saved in the iPhone's Keychain. Nothing was kept."
    static let keychainRemovalFailed = "This iPhone is unpaired, but its saved credential couldn't be removed from the Keychain. It may reconnect on the next launch."

    /// The fixed explanation for one pairing failure.
    static func message(for error: PairingError) -> String {
        switch error {
        case .invalidOrigin(.notHTTPS):
            return "Your gateway must use HTTPS."
        case .invalidOrigin:
            return invalidOrigin
        case .invalidCode:
            return invalidCode
        case .invalidLabel:
            return invalidDeviceName
        case .rejected(.invalidCode):
            return "The gateway didn't recognise that code. Run pedellus app pair again for a fresh one."
        case .rejected(.rateLimited):
            return "Too many pairing attempts. Wait a minute, then try again."
        case .rejected(.badRequest):
            return "The gateway couldn't read the pairing request. Check the code and try again."
        case .unexpectedStatus:
            return "The gateway answered unexpectedly. Check the address, then try again."
        case .redirectRefused:
            return "That address redirects somewhere else. Enter the gateway's own HTTPS address."
        case .missingCookie:
            return "The gateway didn't return a device credential. Check that app pairing is enabled on it."
        case .transport:
            return "Couldn't reach the gateway. Check your connection and the address, then try again."
        case .keychain:
            return keychainUnavailable
        case .corruptCredential:
            return credentialUnreadable
        }
    }
}
