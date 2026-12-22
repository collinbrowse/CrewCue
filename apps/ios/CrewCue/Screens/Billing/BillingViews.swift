import SwiftUI
import CrewCueClientCore

/// Paywall (`crewcue.billing-purchase`). Live with a model; fixture copy when `fixture` is set.
/// `crewcue://dev/billing-web-checkout` is the same page under its own identifiers.
struct BillingPurchaseView: View {
    static let racePassIdentifier = "crewcue.billing-purchase"
    static let webCheckoutIdentifier = "crewcue.billing-web-checkout"

    var model: BillingPurchaseModel?
    var fixture: FeatureScreen?
    var roomId: String?
    var onContinue: () -> Void = {}
    /// The X at the top right: back to wherever the page was opened from (`ShellModel.leaveBilling`).
    var onClose: (() -> Void)?
    var identifier = BillingPurchaseView.racePassIdentifier
    @Environment(\.crew) private var theme

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                // One title and one subtitle. An unpaid race shows no extra status line: the
                // subtitle already says what the page is for.
                ProductTitle(title: OnboardingCopy.racePassTitle, subtitle: OnboardingCopy.racePassSubtitle)
                if !status.isEmpty {
                    Text(verbatim: status)
                        .font(CrewFont.bodyLarge)
                        .foregroundStyle(theme.ink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("\(identifier).status")
                }
                if unlocked {
                    Button("Open race", action: onContinue)
                        .buttonStyle(.crewPrimary)
                        .accessibilityIdentifier("\(identifier).continue")
                } else {
                    plan(.racePass, id: "buy-pass")
                    plan(.racePassFullCrew, id: "buy-full-crew")
                    PurchaseConfirmButton(
                        product: selected,
                        price: price(selected),
                        route: route,
                        busy: model?.working == true,
                        enabled: canBuy,
                        identifier: "\(identifier).confirm"
                    ) {
                        Task { await model?.buy() }
                    }
                    BillingRedeemSection(
                        status: model?.redeemStatus ?? BillingRedeemCopy.empty,
                        enabled: canBuy,
                        action: { Task { await model?.redeem() } }
                    )
                }
            }
            .frame(maxWidth: .infinity, alignment: .topLeading)
        }
        .crewCueScreen(identifier: identifier, label: OnboardingCopy.racePassTitle)
        .refreshable {
            if fixture == nil {
                await model?.activate(roomId: roomId)
            }
        }
        .barClose(identifier: "\(identifier).close", enabled: model?.working != true, action: onClose)
        .task(id: roomId ?? "") {
            if fixture == nil {
                await model?.activate(roomId: roomId)
            }
        }
    }

    private func plan(_ product: BillingProduct, id: String) -> some View {
        PurchasePlanCard(
            title: product.title,
            detail: product.detail,
            price: price(product),
            selected: selected == product,
            enabled: canBuy,
            identifier: "\(identifier).\(id)"
        ) {
            model?.select(product)
        }
    }

    private var status: String {
        fixture?.body ?? model?.status ?? ""
    }

    private var unlocked: Bool {
        fixture == nil && model?.unlocked == true
    }

    private var selected: BillingProduct { model?.selected ?? .racePass }

    private var route: PurchaseRoute {
        model?.route ?? (identifier == Self.webCheckoutIdentifier ? .web : .store)
    }

    private var canBuy: Bool { fixture == nil && model?.canBuy == true }

    private func price(_ product: BillingProduct) -> String {
        model?.price(product) ?? product.fallbackPrice
    }
}

/// One plan on a paywall: what it covers and its price. Tapping picks it; Confirm Purchase buys it.
struct PurchasePlanCard: View {
    let title: String
    let detail: String
    let price: String
    var selected: Bool
    var enabled: Bool
    let identifier: String
    let action: () -> Void
    @Environment(\.crew) private var theme

    var body: some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: CrewSpace.stackSm) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .font(.system(.title3, weight: .semibold))
                    .foregroundStyle(selected ? theme.primary : theme.body)
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: title)
                        .font(CrewFont.headline)
                        .foregroundStyle(theme.ink)
                    Text(verbatim: detail)
                        .font(CrewFont.body)
                        .foregroundStyle(theme.body)
                    Text(verbatim: price)
                        .font(CrewFont.button)
                        .foregroundStyle(theme.ink)
                }
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .crewCard()
            .overlay {
                RoundedRectangle(cornerRadius: CrewRadius.card, style: .continuous)
                    .strokeBorder(selected ? theme.primary : .clear, lineWidth: 2)
            }
            .contentShape(RoundedRectangle(cornerRadius: CrewRadius.card, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .animation(.snappy(duration: 0.15), value: selected)
        .accessibilityLabel(Text(verbatim: "\(title), \(price). \(detail)"))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier(identifier)
    }
}

/// The paywall's one way to pay. The web route ends with the open-externally symbol, because the
/// purchase continues in Safari (clients/behavior/billing-web-checkout.md).
struct PurchaseConfirmButton: View {
    let product: BillingProduct
    let price: String
    let route: PurchaseRoute
    var busy: Bool
    var enabled: Bool
    let identifier: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: CrewSpace.base) {
                Text(verbatim: PurchaseButton.title)
                if PurchaseButton.showsExternalSymbol(route) {
                    Image(systemName: PurchaseButton.externalSymbol)
                }
            }
        }
        .buttonStyle(.crewPrimary)
        .disabled(!enabled)
        .crewBusy(busy)
        .accessibilityLabel(Text(verbatim: PurchaseButton.accessibilityLabel(route: route, product: product, price: price)))
        .accessibilityIdentifier(identifier)
    }
}

/// Redeem code (`crewcue.billing-redeem`). Apple's offer code sheet in Release; a fake redemption in Debug.
struct BillingRedeemSection: View {
    let status: String
    var enabled: Bool
    let action: () -> Void
    @Environment(\.crew) private var theme

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: status)
                .font(CrewFont.body)
                .foregroundStyle(theme.body)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button("Redeem code", action: action)
                .buttonStyle(.crewPill)
                .disabled(!enabled)
                .accessibilityIdentifier("crewcue.billing-redeem.open")
        }
        .crewCard()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("crewcue.billing-redeem")
        .accessibilityLabel("Redeem code")
    }
}

/// The `crewcue://dev/billing-redeem` screen: the paywall's redeem step on its own.
struct BillingRedeemView: View {
    var model: BillingPurchaseModel?
    var fixture: FeatureScreen?
    var roomId: String?
    var onContinue: () -> Void = {}
    @Environment(\.crew) private var theme

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                ProductTitle(title: "Redeem code", subtitle: "A code from CrewCue unlocks this race through the App Store.")
                if let status = model?.status, fixture == nil, !status.isEmpty {
                    Text(verbatim: status)
                        .font(CrewFont.bodyLarge)
                        .foregroundStyle(theme.ink)
                        .accessibilityIdentifier("crewcue.billing-purchase.status")
                }
                BillingRedeemSection(
                    status: fixture?.body ?? model?.redeemStatus ?? BillingRedeemCopy.empty,
                    enabled: fixture == nil && model?.billing != nil && model?.working == false && model?.unlocked == false,
                    action: { Task { await model?.redeem() } }
                )
                if fixture == nil, model?.unlocked == true {
                    Button("Open race", action: onContinue)
                        .buttonStyle(.crewPrimary)
                        .accessibilityIdentifier("crewcue.billing-purchase.continue")
                }
            }
            .frame(maxWidth: .infinity, alignment: .topLeading)
        }
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(CrewBackground())
        .task(id: roomId ?? "") {
            if fixture == nil {
                await model?.activate(roomId: roomId)
            }
        }
    }
}

/// Full Crew upgrade card (`crewcue.billing-upgrade`), shown on Room members.
struct CrewUpgradeCard: View {
    var model: CrewUpgradeModel?
    var fixture: FeatureScreen?
    @Environment(\.crew) private var theme

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            CrewSectionHeader(title: "Crew size")
            Text(verbatim: fixture?.body ?? model?.status ?? "")
                .font(CrewFont.bodyLarge)
                .foregroundStyle(theme.ink)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("crewcue.billing-upgrade.status")
            if fixture == nil, let limit = model?.runnerLimitMessage {
                Text(verbatim: limit)
                    .font(CrewFont.body)
                    .foregroundStyle(theme.body)
                    .accessibilityIdentifier("crewcue.billing-upgrade.limit")
            }
            if fixture != nil || model?.offered == true {
                let price = model?.price ?? BillingProduct.crewUpgrade.fallbackPrice
                Text(verbatim: "\(BillingProduct.crewUpgrade.title) \u{00B7} \(price)")
                    .font(CrewFont.headline)
                    .foregroundStyle(theme.ink)
                Text(verbatim: BillingProduct.crewUpgrade.detail)
                    .font(CrewFont.body)
                    .foregroundStyle(theme.body)
                PurchaseConfirmButton(
                    product: .crewUpgrade,
                    price: price,
                    route: model?.route ?? .store,
                    busy: model?.working == true,
                    enabled: fixture == nil && model?.canBuy == true,
                    identifier: "crewcue.billing-upgrade.buy"
                ) {
                    Task { await model?.buy() }
                }
            }
        }
        .crewCard()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("crewcue.billing-upgrade")
        .accessibilityLabel("Full Crew")
    }
}

/// The `crewcue://dev/billing-upgrade` screen: the Room members upgrade card on its own.
struct CrewUpgradeView: View {
    var model: CrewUpgradeModel?
    var fixture: FeatureScreen?
    var roomId: String?
    var role: String?
    /// The X at the top right: back to where the page was opened from.
    var onBack: (() -> Void)?
    @Environment(\.crew) private var theme

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                ProductTitle(title: "Full Crew", subtitle: "Room for your whole crew on race day.")
                CrewUpgradeCard(model: model, fixture: fixture)
            }
            .frame(maxWidth: .infinity, alignment: .topLeading)
        }
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(CrewBackground())
        .refreshable {
            if fixture == nil {
                await model?.activate(roomId: roomId, role: role)
            }
        }
        .barClose(identifier: "crewcue.billing-upgrade.close", action: onBack)
        .task(id: "\(roomId ?? "")|\(role ?? "")") {
            if fixture == nil {
                await model?.activate(roomId: roomId, role: role)
            }
        }
    }
}
