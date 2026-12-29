import SwiftUI

@main
struct ThalixVisionApp: App {
    var body: some Scene {
        WindowGroup {
            ThalixWebHostView()
                .ignoresSafeArea()
                .background(Color(red: 0.031, green: 0.031, blue: 0.039))
        }
    }
}

private struct ThalixWebHostView: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> WebViewController {
        return WebViewController()
    }

    func updateUIViewController(_ uiViewController: WebViewController, context: Context) {}
}
