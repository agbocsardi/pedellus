import SwiftUI

/// The six expressive states of the built-in robot, matching `Avatar.tsx`.
enum AvatarState: String, CaseIterable, Sendable {
    case idle
    case queued
    case thinking
    case tool
    case error
    case offline
}

/// The steel-and-brass robot ported from the PWA's 64×64 vector composition.
/// Two frames per state, switched crisply; no tweening or perpetual bounce.
/// Reduce Motion keeps the expressive hold frame.
struct RobotAvatar: View {
    let state: AvatarState

    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var accentFrame = false

    var body: some View {
        Canvas { context, size in
            let scale = min(size.width, size.height) / 64
            var canvas = context
            canvas.scaleBy(x: scale, y: scale)
            draw(pose: accentFrame ? Pose.accent(for: state) : Pose.hold(for: state), in: &canvas)
        }
        .task(id: "\(state.rawValue)-\(reduceMotion)") {
            await animate()
        }
        .accessibilityHidden(true)
    }

    private var materials: Materials {
        Materials(
            stroke: palette.avatarStroke,
            steel: state == .offline ? palette.offlineSteel : palette.steel,
            steelShade: palette.steelShade,
            steelShine: palette.steelShine,
            accent: palette.accent,
            brass: state == .offline ? palette.steelShade : palette.brass,
            visor: palette.visor,
            visorStroke: palette.visorStroke,
            glint: palette.glint,
            alert: palette.alert
        )
    }

    @MainActor
    private func animate() async {
        accentFrame = false
        guard !reduceMotion else { return }

        switch state {
        case .error, .offline:
            // `avatar-settle`: the expressive frame settles to the hold frame once.
            accentFrame = true
            try? await Task.sleep(for: .milliseconds(260))
            if !Task.isCancelled { accentFrame = false }
        default:
            while !Task.isCancelled {
                try? await Task.sleep(for: holdDuration)
                guard !Task.isCancelled else { return }
                accentFrame = true
                try? await Task.sleep(for: accentDuration)
                guard !Task.isCancelled else { return }
                accentFrame = false
            }
        }
    }

    private var holdDuration: Duration {
        switch state {
        case .idle: .milliseconds(6_530)
        case .queued: .milliseconds(4_220)
        case .thinking: .milliseconds(1_850)
        case .tool: .milliseconds(960)
        case .error, .offline: .zero
        }
    }

    private var accentDuration: Duration {
        switch state {
        case .idle: .milliseconds(270)
        case .queued: .milliseconds(180)
        case .thinking: .milliseconds(950)
        case .tool: .milliseconds(490)
        case .error, .offline: .milliseconds(260)
        }
    }
}

// MARK: - Drawing

private struct Materials {
    let stroke: Color
    let steel: Color
    let steelShade: Color
    let steelShine: Color
    let accent: Color
    let brass: Color
    let visor: Color
    let visorStroke: Color
    let glint: Color
    let alert: Color
}

private enum Eyes {
    case open
    case blink
    case glanceRight
    case squint
    case focus
    case error
    case shut
}

private enum Beacon {
    case on
    case bright
    case alert
    case off
}

private enum Extra {
    case dotsA
    case dotsB
    case thoughtA
    case thoughtB
    case gearA
    case gearB
    case jolt
    case zzz
}

private struct Pose {
    var dx: CGFloat = 0
    var dy: CGFloat = 0
    var angle: Double = 0
    var eyes: Eyes = .open
    var gaze: CGPoint = .zero
    var beacon: Beacon = .on
    var extra: Extra?

    static func hold(for state: AvatarState) -> Pose {
        switch state {
        case .idle:
            Pose()
        case .queued:
            Pose(dx: -1, dy: 0.5, angle: -3, eyes: .glanceRight,
                 gaze: CGPoint(x: 2.2, y: 0.4), extra: .dotsA)
        case .thinking:
            Pose(dx: 1, dy: 0.5, angle: 4, eyes: .squint,
                 gaze: CGPoint(x: 1.8, y: -1.2), beacon: .bright, extra: .thoughtA)
        case .tool:
            Pose(dx: -1.5, angle: -5, eyes: .focus,
                 gaze: CGPoint(x: 1.6, y: 0.8), beacon: .bright, extra: .gearA)
        case .error:
            Pose(dy: 1, angle: -7, eyes: .error, beacon: .alert)
        case .offline:
            Pose(dy: 4, angle: 3, eyes: .shut, beacon: .off, extra: .zzz)
        }
    }

    static func accent(for state: AvatarState) -> Pose {
        switch state {
        case .idle:
            Pose(dy: 0.5, eyes: .blink)
        case .queued:
            Pose(dx: -1, dy: -0.5, angle: -5, eyes: .glanceRight,
                 gaze: CGPoint(x: 2.4, y: -0.8), beacon: .bright, extra: .dotsB)
        case .thinking:
            Pose(dx: 1.5, dy: 1, angle: 6, eyes: .squint,
                 gaze: CGPoint(x: 2.2, y: -1.6), extra: .thoughtB)
        case .tool:
            Pose(dx: -1, dy: 0.8, angle: -8, eyes: .focus,
                 gaze: CGPoint(x: 2, y: 1), extra: .gearB)
        case .error:
            Pose(dy: -2, angle: -10, eyes: .error, beacon: .alert, extra: .jolt)
        case .offline:
            Pose(dy: 3, angle: 2, eyes: .shut, beacon: .off, extra: .zzz)
        }
    }
}

private extension RobotAvatar {
    func draw(pose: Pose, in base: inout GraphicsContext) {
        let m = materials

        var body = base
        body.translateBy(x: 32 + pose.dx, y: 34 + pose.dy)
        body.rotate(by: .degrees(pose.angle))
        body.translateBy(x: -32, y: -34)

        // Antenna and beacon.
        stroke(
            path { $0.move(to: CGPoint(x: 32, y: 19)); $0.addLine(to: CGPoint(x: 32, y: 12.5)) },
            color: m.stroke, in: &body
        )
        fillStroke(
            Path(ellipseIn: CGRect(x: 29, y: 7, width: 6, height: 6)),
            fill: beaconColor(pose.beacon, m), stroke: m.stroke, width: 1.6, in: &body
        )

        // Side ear caps.
        fillStroke(
            Path(roundedRect: CGRect(x: 8.5, y: 29, width: 4.5, height: 10), cornerRadius: 2),
            fill: m.steelShade, stroke: m.stroke, width: 1.65, in: &body
        )
        fillStroke(
            Path(roundedRect: CGRect(x: 51, y: 29, width: 4.5, height: 10), cornerRadius: 2),
            fill: m.steelShade, stroke: m.stroke, width: 1.65, in: &body
        )

        // Rounded chassis.
        fillStroke(
            Path(roundedRect: CGRect(x: 13, y: 19, width: 38, height: 30), cornerRadius: 10),
            fill: m.steel, stroke: m.stroke, in: &body
        )

        var shade = Path()
        shade.move(to: CGPoint(x: 45, y: 20.5))
        shade.addCurve(
            to: CGPoint(x: 50, y: 29.3),
            control1: CGPoint(x: 48.2, y: 22.3),
            control2: CGPoint(x: 50, y: 25.5)
        )
        shade.addLine(to: CGPoint(x: 50, y: 39.5))
        shade.addCurve(
            to: CGPoint(x: 41.5, y: 48),
            control1: CGPoint(x: 50, y: 44.3),
            control2: CGPoint(x: 46.2, y: 48)
        )
        shade.addLine(to: CGPoint(x: 21.5, y: 48))
        shade.addCurve(
            to: CGPoint(x: 42.5, y: 45.5),
            control1: CGPoint(x: 23.7, y: 48),
            control2: CGPoint(x: 39.5, y: 48)
        )
        shade.addCurve(
            to: CGPoint(x: 45, y: 20.5),
            control1: CGPoint(x: 46.3, y: 42.3),
            control2: CGPoint(x: 46.8, y: 28.7)
        )
        shade.closeSubpath()
        body.fill(shade, with: .color(m.steelShade.opacity(0.45)))

        var shine = Path()
        shine.move(to: CGPoint(x: 18.5, y: 23.5))
        shine.addCurve(
            to: CGPoint(x: 27, y: 22),
            control1: CGPoint(x: 20.5, y: 22.3),
            control2: CGPoint(x: 23.3, y: 22)
        )
        stroke(shine, color: m.steelShine, width: 1.5, in: &body)

        // Recessed visor.
        fillStroke(
            Path(roundedRect: CGRect(x: 17.5, y: 26.5, width: 29, height: 15), cornerRadius: 6.5),
            fill: m.visor, stroke: m.visorStroke, width: 1.6, in: &body
        )

        drawEyes(pose, m: m, in: &body)
        stroke(
            path { $0.move(to: CGPoint(x: 26, y: 45)); $0.addLine(to: CGPoint(x: 38, y: 45)) },
            color: m.stroke, width: 1.5, in: &body
        )

        if let extra = pose.extra {
            drawExtra(extra, m: m, in: &base)
        }
    }

    func drawEyes(_ pose: Pose, m: Materials, in context: inout GraphicsContext) {
        switch pose.eyes {
        case .blink:
            for startX in [21.0, 37.0] {
                var eye = Path()
                eye.move(to: CGPoint(x: startX, y: 34.5))
                eye.addQuadCurve(
                    to: CGPoint(x: startX + 6, y: 34.5),
                    control: CGPoint(x: startX + 3, y: 32.3)
                )
                stroke(eye, color: m.accent, width: 2.1, in: &context)
            }
        case .shut:
            for startX in [21.0, 37.0] {
                stroke(
                    path {
                        $0.move(to: CGPoint(x: startX, y: 35))
                        $0.addLine(to: CGPoint(x: startX + 6, y: 35))
                    },
                    color: m.steelShine, width: 1.9, opacity: 0.7, in: &context
                )
            }
        case .error:
            for startX in [21.5, 37.5] {
                stroke(
                    path {
                        $0.move(to: CGPoint(x: startX, y: 31.5))
                        $0.addLine(to: CGPoint(x: startX + 5, y: 36.5))
                        $0.move(to: CGPoint(x: startX + 5, y: 31.5))
                        $0.addLine(to: CGPoint(x: startX, y: 36.5))
                    },
                    color: m.alert, width: 2.2, in: &context
                )
            }
        case .open, .glanceRight, .squint, .focus:
            var eyes = context
            eyes.translateBy(x: pose.gaze.x, y: pose.gaze.y)
            let radius: CGFloat = pose.eyes == .squint ? 2.5 : pose.eyes == .focus ? 2.7 : 3

            for centerX in [24.0, 40.0] {
                eyes.fill(
                    Path(ellipseIn: CGRect(
                        x: centerX - radius, y: 34 - radius,
                        width: radius * 2, height: radius * 2
                    )),
                    with: .color(m.accent)
                )
            }
            for centerX in [23.0, 39.0] {
                eyes.fill(
                    Path(ellipseIn: CGRect(x: centerX - 0.9, y: 32 - 0.9, width: 1.8, height: 1.8)),
                    with: .color(m.glint)
                )
            }

            if pose.eyes == .squint {
                for rect in [
                    CGRect(x: 20, y: 30.8, width: 8, height: 2.2),
                    CGRect(x: 36, y: 30.8, width: 8, height: 2.2),
                ] {
                    eyes.fill(Path(rect), with: .color(m.visor))
                }
            } else if pose.eyes == .focus {
                var left = Path()
                left.move(to: CGPoint(x: 20, y: 30.5))
                left.addLine(to: CGPoint(x: 28, y: 32.3))
                left.addLine(to: CGPoint(x: 28, y: 30.3))
                left.addLine(to: CGPoint(x: 20, y: 30.3))
                left.closeSubpath()
                eyes.fill(left, with: .color(m.visor))

                var right = Path()
                right.move(to: CGPoint(x: 44, y: 30.5))
                right.addLine(to: CGPoint(x: 36, y: 32.3))
                right.addLine(to: CGPoint(x: 36, y: 30.3))
                right.addLine(to: CGPoint(x: 44, y: 30.3))
                right.closeSubpath()
                eyes.fill(right, with: .color(m.visor))
            }
        }
    }

    func drawExtra(_ extra: Extra, m: Materials, in context: inout GraphicsContext) {
        switch extra {
        case .dotsA, .dotsB:
            let dy: CGFloat = extra == .dotsB ? -1.4 : 0
            let centers: [(CGFloat, CGFloat)] = [
                (26, 56.5 + dy),
                (32, 56.5 - dy * 0.6),
                (38, 56.5 + dy),
            ]
            for (x, y) in centers {
                context.fill(
                    Path(ellipseIn: CGRect(x: x - 1.4, y: y - 1.4, width: 2.8, height: 2.8)),
                    with: .color(m.accent.opacity(0.85))
                )
            }
        case .thoughtA, .thoughtB:
            let shift: CGFloat = extra == .thoughtB ? -1 : 0
            let bubbles: [(CGFloat, CGFloat, CGFloat)] = [
                (49, 16 + shift, 1.4),
                (54, 11.5 + shift, 2.1),
                (59, 6.5 + shift, 2.7),
            ]
            for (x, y, r) in bubbles {
                context.fill(
                    Path(ellipseIn: CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2)),
                    with: .color(m.accent.opacity(0.85))
                )
            }
        case .gearA, .gearB:
            var gear = context
            gear.translateBy(x: 54, y: 46)
            gear.rotate(by: .degrees(extra == .gearB ? 30 : 0))
            fillStroke(
                Path(ellipseIn: CGRect(x: -5.2, y: -5.2, width: 10.4, height: 10.4)),
                fill: m.brass, stroke: m.stroke, width: 1.5, in: &gear
            )
            stroke(
                path {
                    $0.move(to: CGPoint(x: 0, y: -7.2)); $0.addLine(to: CGPoint(x: 0, y: -5.1))
                    $0.move(to: CGPoint(x: 0, y: 5.1)); $0.addLine(to: CGPoint(x: 0, y: 7.2))
                    $0.move(to: CGPoint(x: -7.2, y: 0)); $0.addLine(to: CGPoint(x: -5.1, y: 0))
                    $0.move(to: CGPoint(x: 5.1, y: 0)); $0.addLine(to: CGPoint(x: 7.2, y: 0))
                    $0.move(to: CGPoint(x: -5.1, y: -5.1)); $0.addLine(to: CGPoint(x: -3.6, y: -3.6))
                    $0.move(to: CGPoint(x: 3.6, y: 3.6)); $0.addLine(to: CGPoint(x: 5.1, y: 5.1))
                    $0.move(to: CGPoint(x: 5.1, y: -5.1)); $0.addLine(to: CGPoint(x: 3.6, y: -3.6))
                    $0.move(to: CGPoint(x: -3.6, y: 3.6)); $0.addLine(to: CGPoint(x: -5.1, y: 5.1))
                },
                color: m.stroke, width: 1.5, in: &gear
            )
            fillStroke(
                Path(ellipseIn: CGRect(x: -2.1, y: -2.1, width: 4.2, height: 4.2)),
                fill: m.visor, stroke: m.stroke, width: 1.6, in: &gear
            )
        case .jolt:
            stroke(
                path {
                    $0.move(to: CGPoint(x: 12, y: 13)); $0.addLine(to: CGPoint(x: 8.5, y: 9.5))
                    $0.move(to: CGPoint(x: 52, y: 13)); $0.addLine(to: CGPoint(x: 55.5, y: 9.5))
                },
                color: m.stroke, width: 1.5, in: &context
            )
        case .zzz:
            var sleep = context
            sleep.opacity = 0.7
            stroke(
                path {
                    $0.move(to: CGPoint(x: 47, y: 16))
                    $0.addLine(to: CGPoint(x: 51.5, y: 16))
                    $0.addLine(to: CGPoint(x: 47, y: 20.5))
                    $0.addLine(to: CGPoint(x: 51.5, y: 20.5))
                    $0.move(to: CGPoint(x: 54, y: 9.5))
                    $0.addLine(to: CGPoint(x: 57.5, y: 9.5))
                    $0.addLine(to: CGPoint(x: 54, y: 13))
                    $0.addLine(to: CGPoint(x: 57.5, y: 13))
                },
                color: m.stroke, width: 1.5, in: &sleep
            )
        }
    }

    func beaconColor(_ beacon: Beacon, _ m: Materials) -> Color {
        switch beacon {
        case .on: m.accent
        case .bright: m.brass
        case .alert: m.alert
        case .off: m.steelShade
        }
    }

    func path(_ build: (inout Path) -> Void) -> Path {
        var path = Path()
        build(&path)
        return path
    }

    func stroke(
        _ path: Path,
        color: Color,
        width: CGFloat = 1.95,
        opacity: Double = 1,
        in context: inout GraphicsContext
    ) {
        context.stroke(
            path,
            with: .color(color.opacity(opacity)),
            style: StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round)
        )
    }

    func fillStroke(
        _ path: Path,
        fill: Color,
        stroke color: Color,
        width: CGFloat = 1.95,
        in context: inout GraphicsContext
    ) {
        context.fill(path, with: .color(fill))
        stroke(path, color: color, width: width, in: &context)
    }
}
