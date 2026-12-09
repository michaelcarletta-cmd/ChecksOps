import UIKit
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    // Covers the web view while the app is not active, so check images and
    // account details are not captured in the app-switcher snapshot. The cover is
    // black with the ChecksOps logo (CoverLogo, the white-lettered mark), like the
    // app's launch screen, rather than a blank sheet (owner 2026-12-09).
    private var privacyCover: UIView?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = CAPBridgeViewController()
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func sceneWillResignActive(_ scene: UIScene) {
        guard privacyCover == nil, let window = window else { return }
        let cover = UIView(frame: window.bounds)
        cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        cover.backgroundColor = .black
        if let logo = UIImage(named: "CoverLogo") {
            let logoView = UIImageView(image: logo)
            logoView.contentMode = .scaleAspectFit
            logoView.translatesAutoresizingMaskIntoConstraints = false
            cover.addSubview(logoView)
            // 64% of the width, at most 320 points: the size the app's launch screen uses.
            let preferredWidth = logoView.widthAnchor.constraint(equalTo: cover.widthAnchor, multiplier: 0.64)
            preferredWidth.priority = .defaultHigh
            NSLayoutConstraint.activate([
                logoView.centerXAnchor.constraint(equalTo: cover.centerXAnchor),
                logoView.centerYAnchor.constraint(equalTo: cover.centerYAnchor),
                preferredWidth,
                logoView.widthAnchor.constraint(lessThanOrEqualToConstant: 320),
                logoView.heightAnchor.constraint(equalTo: logoView.widthAnchor,
                                                 multiplier: logo.size.height / logo.size.width),
            ])
        }
        window.addSubview(cover)
        privacyCover = cover
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        privacyCover?.removeFromSuperview()
        privacyCover = nil
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
